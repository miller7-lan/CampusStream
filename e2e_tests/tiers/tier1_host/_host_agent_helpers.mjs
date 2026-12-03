import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { killProcessTree } from '../../lib/process_manager.mjs';
import { ERROR_CODES, HarnessError } from '../../lib/report_writer.mjs';

export const CRPC_MAGIC = 'CRPC';
export const CRPC_VERSION = 1;
export const FRAME_RPC_RESPONSE = 1;
export const FRAME_STATUS_EVENT = 2;
export const FRAME_VIDEO_FRAME = 3;
export const FRAME_AUDIO_FRAME = 4;

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function resolveHostAgentEntrypoints(ctx) {
  const pythonCmd = ctx.proc.resolvePythonCmd(ctx.workspaceRoot);
  const agentPath = path.join(ctx.workspaceRoot, 'host-agent', 'agent.py');
  const ffmpegSetupPath = path.join(ctx.workspaceRoot, 'host-agent', 'ffmpeg_setup.py');
  ctx.assert.assertTargetExists(agentPath, `Missing host-agent entrypoint: ${agentPath}`);
  return { pythonCmd, agentPath, ffmpegSetupPath };
}

export function createCrpcStreamDecoder(onFrame) {
  let buf = Buffer.alloc(0);

  return function pushChunk(chunk) {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (incoming.length === 0) return;
    buf = buf.length === 0 ? incoming : Buffer.concat([buf, incoming]);

    while (buf.length >= 16) {
      const magic = buf.subarray(0, 4).toString('ascii');
      if (magic !== CRPC_MAGIC) {
        throw new HarnessError(
          ERROR_CODES.ASSERTION_FAILED,
          `Invalid CRPC magic "${magic}" (hex=${buf.subarray(0, 4).toString('hex')})`
        );
      }
      const version = buf.readUInt8(4);
      const frameType = buf.readUInt8(5);
      const reserved = buf.readUInt16LE(6);
      const jsonLen = buf.readUInt32LE(8);
      const payloadLen = buf.readUInt32LE(12);
      const totalLen = 16 + jsonLen + payloadLen;
      if (buf.length < totalLen) break;

      const jsonBytes = buf.subarray(16, 16 + jsonLen);
      const payload = Buffer.from(buf.subarray(16 + jsonLen, totalLen));
      buf = buf.subarray(totalLen);

      let meta;
      try {
        meta = JSON.parse(jsonBytes.toString('utf8'));
      } catch (err) {
        throw new HarnessError(
          ERROR_CODES.ASSERTION_FAILED,
          `Invalid CRPC JSON header: ${err.message}`
        );
      }

      onFrame({
        version,
        frameType,
        reserved,
        jsonLen,
        payloadLen,
        meta,
        payload,
        receivedAtMs: Date.now(),
      });
    }
  };
}

function attachCrpcClientLogic(ctx, { writeLine, closeTransport }) {
  let nextId = 1;
  let closed = false;
  const pendingRpc = new Map();
  const nullRpcErrors = [];
  const statusEvents = [];
  const videoFrames = [];
  const audioFrames = [];
  const waiters = new Set();

  const notifyWaiters = () => {
    for (const w of waiters) {
      try {
        w();
      } catch {
        // ignore
      }
    }
  };

  const failAllPending = (err) => {
    for (const [, p] of pendingRpc) {
      p.reject(err);
    }
    pendingRpc.clear();
    notifyWaiters();
  };

  const onFrame = (frame) => {
    if (frame.frameType === FRAME_RPC_RESPONSE) {
      const resp = frame.meta;
      if (resp.id == null) {
        nullRpcErrors.push(resp);
        notifyWaiters();
        return;
      }
      const key = String(resp.id);
      const p = pendingRpc.get(key);
      if (p) {
        pendingRpc.delete(key);
        p.resolve(resp);
      }
      notifyWaiters();
      return;
    }

    if (frame.frameType === FRAME_STATUS_EVENT) {
      statusEvents.push(frame.meta);
      notifyWaiters();
      return;
    }

    if (frame.frameType === FRAME_VIDEO_FRAME) {
      videoFrames.push(frame);
      notifyWaiters();
      return;
    }

    if (frame.frameType === FRAME_AUDIO_FRAME) {
      audioFrames.push(frame);
      notifyWaiters();
    }
  };

  const pushChunk = createCrpcStreamDecoder((frame) => {
    onFrame(frame);
  });

  function waitCondition(checkFn, timeoutMs, label) {
    const immediate = checkFn();
    if (immediate) return Promise.resolve(immediate);

    return new Promise((resolve, reject) => {
      let timer = null;
      const onNotify = () => {
        const val = checkFn();
        if (val) {
          cleanup();
          resolve(val);
        } else if (closed) {
          cleanup();
          reject(
            new HarnessError(
              ERROR_CODES.TARGET_UNAVAILABLE,
              `CRPC client closed while waiting for ${label}`
            )
          );
        }
      };

      const onAbort = () => {
        cleanup();
        reject(new HarnessError(ERROR_CODES.TIMEOUT, `Aborted while waiting for ${label}`));
      };

      const cleanup = () => {
        clearTimeout(timer);
        waiters.delete(onNotify);
        ctx.signal?.removeEventListener('abort', onAbort);
      };

      waiters.add(onNotify);
      ctx.signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => {
        cleanup();
        reject(
          new HarnessError(
            ERROR_CODES.TIMEOUT,
            `Timed out after ${timeoutMs}ms waiting for ${label}`
          )
        );
      }, timeoutMs);
    });
  }

  async function rpc(cmd, params = {}, timeoutMs = 8000) {
    if (closed) {
      throw new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, `CRPC client closed before "${cmd}"`);
    }
    const id = `req-${nextId++}`;
    const payload = JSON.stringify({ id, cmd, ...params }) + '\n';
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        reject(
          new HarnessError(
            ERROR_CODES.TIMEOUT,
            `RPC "${cmd}" (id=${id}) timed out after ${timeoutMs}ms`
          )
        );
      }, timeoutMs);
      pendingRpc.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
    });

    await writeLine(payload);
    return await promise;
  }

  async function rpcOk(cmd, params = {}, timeoutMs = 8000) {
    const resp = await rpc(cmd, params, timeoutMs);
    ctx.assert.equal(
      resp.ok,
      true,
      `Expected RPC "${cmd}" ok=true, got error: ${JSON.stringify(resp.error ?? resp)}`
    );
    return resp.result;
  }

  async function rpcErr(cmd, params = {}, expectedCode = null, timeoutMs = 8000) {
    const resp = await rpc(cmd, params, timeoutMs);
    ctx.assert.equal(
      resp.ok,
      false,
      `Expected RPC "${cmd}" ok=false, got ok=true: ${JSON.stringify(resp.result)}`
    );
    ctx.assert.ok(resp.error && typeof resp.error.code === 'string', 'Expected structured error');
    if (expectedCode) {
      ctx.assert.equal(
        resp.error.code,
        expectedCode,
        `Expected error.code=${expectedCode} for "${cmd}", got ${resp.error.code}: ${resp.error.message}`
      );
    }
    return resp.error;
  }

  async function sendRawLine(line) {
    if (closed) {
      throw new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, 'CRPC client closed before raw write');
    }
    const data = Buffer.isBuffer(line)
      ? line
      : Buffer.from(line.endsWith('\n') ? line : `${line}\n`, 'utf8');
    await writeLine(data);
  }

  function clearCapturedEvents() {
    statusEvents.length = 0;
    videoFrames.length = 0;
    audioFrames.length = 0;
    nullRpcErrors.length = 0;
  }

  function waitForVideoFrames(minCount, timeoutMs = 6000, predicate = null) {
    return waitCondition(() => {
      const matched = predicate ? videoFrames.filter(predicate) : videoFrames;
      return matched.length >= minCount ? matched.slice() : null;
    }, timeoutMs, `${minCount} video frame(s)`);
  }

  function waitForAudioFrames(minCount, timeoutMs = 5000, predicate = null) {
    return waitCondition(() => {
      const matched = predicate ? audioFrames.filter(predicate) : audioFrames;
      return matched.length >= minCount ? matched.slice() : null;
    }, timeoutMs, `${minCount} audio frame(s)`);
  }

  function waitForStatus(typeOrPredicate, timeoutMs = 5000) {
    const pred =
      typeof typeOrPredicate === 'function'
        ? typeOrPredicate
        : (ev) => ev.type === typeOrPredicate;
    return waitCondition(() => {
      return statusEvents.find(pred) ?? null;
    }, timeoutMs, `status event`);
  }

  function waitForNullRpcError(timeoutMs = 5000, predicate = null) {
    return waitCondition(() => {
      const list = predicate ? nullRpcErrors.filter(predicate) : nullRpcErrors;
      return list.length > 0 ? list[0] : null;
    }, timeoutMs, 'null-id RPC error');
  }

  return {
    statusEvents,
    videoFrames,
    audioFrames,
    nullRpcErrors,
    pushChunk,
    failAllPending,
    markClosed() {
      closed = true;
      notifyWaiters();
    },
    rpc,
    rpcOk,
    rpcErr,
    sendRawLine,
    clearCapturedEvents,
    waitForVideoFrames,
    waitForAudioFrames,
    waitForStatus,
    waitForNullRpcError,
    async close() {
      if (closed) return;
      try {
        await rpc('stop_stream', {}, 2500).catch(() => {});
        await rpc('shutdown', {}, 1500).catch(() => {});
      } catch {
        // ignore teardown errors
      }
      closed = true;
      notifyWaiters();
      await closeTransport();
    },
  };
}

export async function connectAgentTcp(ctx) {
  const { pythonCmd, agentPath } = resolveHostAgentEntrypoints(ctx);
  const handle = await ctx.proc.spawnManaged(
    pythonCmd,
    [agentPath, '--ipc-mode', 'tcp', '--tcp-port', '0'],
    {
      cwd: ctx.workspaceRoot,
      checkExistsPath: agentPath,
      readyPattern: /"listening"\s*:\s*"127\.0\.0\.1"/,
      readyTimeoutMs: 8000,
    }
  );

  const stdout = handle.getStdout();
  const match = stdout.match(/\{"listening"\s*:\s*"127\.0\.0\.1"\s*,\s*"port"\s*:\s*(\d+)\}/);
  ctx.assert.ok(match, `Expected TCP listening JSON line on stdout, got: ${stdout}`);
  const port = Number(match[1]);
  ctx.assert.ok(Number.isInteger(port) && port > 0, `Invalid agent TCP port: ${port}`);

  const socket = await new Promise((resolve, reject) => {
    const s = net.createConnection({ host: '127.0.0.1', port });
    s.setNoDelay(true);
    const timer = setTimeout(() => {
      s.destroy();
      reject(new HarnessError(ERROR_CODES.TIMEOUT, `TCP connect timed out on 127.0.0.1:${port}`));
    }, 4000);
    s.once('connect', () => {
      clearTimeout(timer);
      resolve(s);
    });
    s.once('error', (err) => {
      clearTimeout(timer);
      reject(new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, `TCP connect failed: ${err.message}`));
    });
  });

  const client = attachCrpcClientLogic(ctx, {
    writeLine(data) {
      return new Promise((resolve, reject) => {
        if (socket.destroyed || !socket.writable) {
          reject(new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, 'Agent TCP socket is not writable'));
          return;
        }
        socket.write(data, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
    async closeTransport() {
      try {
        if (!socket.destroyed) socket.destroy();
      } catch {
        // ignore
      }
      await ctx.proc.stopManaged(handle, 1200);
    },
  });

  socket.on('data', (chunk) => {
    try {
      client.pushChunk(chunk);
    } catch (err) {
      client.failAllPending(err);
    }
  });

  socket.on('error', (err) => {
    client.markClosed();
    client.failAllPending(
      new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, `Agent TCP socket error: ${err.message}`)
    );
  });

  socket.on('close', () => {
    client.markClosed();
    client.failAllPending(new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, 'Agent TCP socket closed'));
  });

  client.pid = handle.pid;
  client.port = port;
  client.handle = handle;
  client.getStderr = () => handle.getStderr();
  client.getStdout = () => handle.getStdout();
  client.getExitState = () => handle.getExitState();

  ctx.onCleanup(async () => {
    await client.close();
  });

  return client;
}

export async function connectAgentStdio(ctx) {
  const { pythonCmd, agentPath } = resolveHostAgentEntrypoints(ctx);
  const child = spawn(pythonCmd, [agentPath, '--ipc-mode', 'stdio'], {
    cwd: ctx.workspaceRoot,
    env: {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
    },
    windowsHide: true,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const stderrChunks = [];
  child.stderr.on('data', (c) => stderrChunks.push(c));
  child.stdin.on('error', () => {});

  const client = attachCrpcClientLogic(ctx, {
    writeLine(data) {
      return new Promise((resolve, reject) => {
        if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) {
          reject(new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, 'Agent stdin is closed'));
          return;
        }
        child.stdin.write(data, (err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    },
    async closeTransport() {
      try {
        if (child.stdin && !child.stdin.destroyed) child.stdin.end();
      } catch {
        // ignore
      }
      await new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }
        const t = setTimeout(resolve, 1000);
        child.once('close', () => {
          clearTimeout(t);
          resolve();
        });
      });
      if (child.exitCode === null && child.pid) {
        await killProcessTree(child.pid);
      }
    },
  });

  child.stdout.on('data', (chunk) => {
    try {
      client.pushChunk(chunk);
    } catch (err) {
      client.failAllPending(err);
    }
  });
  child.on('close', () => {
    client.markClosed();
    client.failAllPending(new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, 'Agent stdio closed'));
  });

  client.pid = child.pid;
  client.child = child;
  client.getStderr = () => Buffer.concat(stderrChunks).toString('utf8');
  client.waitExit = (timeoutMs = 2500) =>
    new Promise((resolve, reject) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve({ exitCode: child.exitCode, signal: child.signalCode });
        return;
      }
      const t = setTimeout(
        () => reject(new HarnessError(ERROR_CODES.TIMEOUT, 'Stdio agent did not exit in time')),
        timeoutMs
      );
      child.once('close', (code, sig) => {
        clearTimeout(t);
        resolve({ exitCode: code, signal: sig });
      });
    });

  ctx.onCleanup(async () => {
    await client.close();
  });

  return client;
}

export function parseAnnexBNals(buf, codec = 'h264') {
  const nals = [];
  let startCode4Count = 0;
  let startCode3Count = 0;

  let i = 0;
  const starts = [];
  while (i <= buf.length - 3) {
    if (i <= buf.length - 4 && buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 0 && buf[i + 3] === 1) {
      starts.push({ scPos: i, dataPos: i + 4, scLen: 4 });
      startCode4Count++;
      i += 4;
      continue;
    }
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      starts.push({ scPos: i, dataPos: i + 3, scLen: 3 });
      startCode3Count++;
      i += 3;
      continue;
    }
    i++;
  }

  for (let idx = 0; idx < starts.length; idx++) {
    const start = starts[idx];
    const endPos = idx + 1 < starts.length ? starts[idx + 1].scPos : buf.length;
    if (start.dataPos >= endPos) continue;
    const b0 = buf[start.dataPos];
    const nalType = codec === 'hevc' ? (b0 >> 1) & 0x3f : b0 & 0x1f;
    nals.push({
      startCodeLen: start.scLen,
      nalType,
      length: endPos - start.dataPos,
    });
  }

  return {
    startCode4Count,
    startCode3Count,
    nals,
    nalTypes: nals.map((n) => n.nalType),
  };
}

export async function runPythonProbe(ctx, code, args = []) {
  const pythonCmd = ctx.proc.resolvePythonCmd(ctx.workspaceRoot);
  const res = await ctx.proc.runCli(pythonCmd, ['-c', code, ...args], {
    cwd: ctx.workspaceRoot,
    timeoutMs: 8000,
    parseJson: true,
  });
  ctx.assert.equal(res.exitCode, 0, `Python probe failed (${res.exitCode}): ${res.stderr}`);
  return res.json;
}

const WIN32_PROBE_PY = `
import ctypes, json, os, sys
from ctypes import wintypes

user32 = ctypes.WinDLL("user32", use_last_error=True)
try:
    user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass

class POINT(ctypes.Structure):
    _fields_ = [("x", wintypes.LONG), ("y", wintypes.LONG)]

op = sys.argv[1]
if op == "snapshot":
    pt = POINT()
    user32.GetCursorPos(ctypes.byref(pt))
    fg = int(user32.GetForegroundWindow() or 0)
    vrect = {
        "x": int(user32.GetSystemMetrics(76)),
        "y": int(user32.GetSystemMetrics(77)),
        "width": int(user32.GetSystemMetrics(78)) or int(user32.GetSystemMetrics(0)),
        "height": int(user32.GetSystemMetrics(79)) or int(user32.GetSystemMetrics(1)),
    }
    print(json.dumps({"cursor": {"x": int(pt.x), "y": int(pt.y)}, "fgHwnd": fg, "virtualRect": vrect}))
elif op == "restore":
    x = int(sys.argv[2]); y = int(sys.argv[3]); fg = int(sys.argv[4])
    user32.SetCursorPos(x, y)
    if fg:
        user32.SetForegroundWindow(wintypes.HWND(fg))
    print(json.dumps({"ok": True}))
elif op == "cursor":
    pt = POINT()
    user32.GetCursorPos(ctypes.byref(pt))
    print(json.dumps({"x": int(pt.x), "y": int(pt.y)}))
elif op == "window_from_point":
    x = int(sys.argv[2]); y = int(sys.argv[3])
    pt = POINT(x, y)
    hwnd = int(user32.WindowFromPoint(pt) or 0)
    root = int(user32.GetAncestor(wintypes.HWND(hwnd), 2) or 0) if hwnd else 0
    fg = int(user32.GetForegroundWindow() or 0)
    print(json.dumps({"hwnd": hwnd, "rootHwnd": root, "fgHwnd": fg}))
elif op == "foreground":
    print(json.dumps({"fgHwnd": int(user32.GetForegroundWindow() or 0)}))
elif op == "async_keys":
    vks = json.loads(sys.argv[2])
    out = {}
    for vk in vks:
        raw = int(user32.GetAsyncKeyState(int(vk)))
        out[str(vk)] = {"raw": raw, "isDown": bool(raw & 0x8000)}
    print(json.dumps(out))
elif op == "child_ffmpeg":
    import psutil
    pid = int(sys.argv[2])
    pids = []
    try:
        p = psutil.Process(pid)
        for ch in p.children(recursive=True):
            try:
                if "ffmpeg" in (ch.name() or "").lower():
                    pids.append(int(ch.pid))
            except Exception:
                pass
    except Exception:
        pass
    print(json.dumps({"pids": pids}))
elif op == "kill_pid":
    import psutil
    pid = int(sys.argv[2])
    killed = False
    try:
        p = psutil.Process(pid)
        p.kill()
        p.wait(timeout=3.0)
        killed = True
    except Exception:
        pass
    print(json.dumps({"killed": killed}))
elif op == "desktop_info":
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    def _read_desk_name(hd):
        if not hd:
            return None
        buf = ctypes.create_unicode_buffer(256)
        needed = wintypes.DWORD(0)
        if user32.GetUserObjectInformationW(hd, 2, buf, ctypes.sizeof(buf), ctypes.byref(needed)):
            return buf.value
        return None
    h_in = user32.OpenInputDesktop(0, False, 0x0001)
    in_name = _read_desk_name(h_in)
    if h_in:
        user32.CloseDesktop(h_in)
    h_th = user32.GetThreadDesktop(k32.GetCurrentThreadId())
    th_name = _read_desk_name(h_th)
    interactive = bool(in_name and th_name and in_name.lower() == "default" and th_name.lower() == "default")
    print(json.dumps({"inputDesktop": in_name, "threadDesktop": th_name, "isInteractiveDefaultDesktop": interactive}))
`;

export async function snapshotWin32State(ctx) {
  const snap = await runPythonProbe(ctx, WIN32_PROBE_PY, ['snapshot']);
  ctx.onCleanup(async () => {
    try {
      await runPythonProbe(ctx, WIN32_PROBE_PY, [
        'restore',
        String(snap.cursor.x),
        String(snap.cursor.y),
        String(snap.fgHwnd),
      ]);
    } catch {
      // best-effort restore
    }
  });
  return snap;
}

export async function getCursorPos(ctx) {
  return await runPythonProbe(ctx, WIN32_PROBE_PY, ['cursor']);
}

export async function getWindowFromPoint(ctx, x, y) {
  return await runPythonProbe(ctx, WIN32_PROBE_PY, [
    'window_from_point',
    String(Math.round(x)),
    String(Math.round(y)),
  ]);
}

export async function getForegroundHwnd(ctx) {
  const res = await runPythonProbe(ctx, WIN32_PROBE_PY, ['foreground']);
  return res.fgHwnd;
}

export async function getAsyncKeyStates(ctx, vks) {
  return await runPythonProbe(ctx, WIN32_PROBE_PY, ['async_keys', JSON.stringify(vks)]);
}

export async function getChildFfmpegPids(ctx, agentPid) {
  const res = await runPythonProbe(ctx, WIN32_PROBE_PY, ['child_ffmpeg', String(agentPid)]);
  return res.pids;
}

export async function killSinglePid(ctx, pid) {
  return await runPythonProbe(ctx, WIN32_PROBE_PY, ['kill_pid', String(pid)]);
}

export async function getDesktopInfo(ctx) {
  return await runPythonProbe(ctx, WIN32_PROBE_PY, ['desktop_info']);
}

export function assertSendInputOutcome(ctx, res, expectedCount, isInteractiveDefaultDesktop) {
  ctx.assert.equal(res.expected, expectedCount, `Expected INPUT count=${expectedCount}, got ${res.expected}`);
  if (isInteractiveDefaultDesktop) {
    ctx.assert.equal(res.ok, true, `Expected SendInput ok=true on Default desktop, got winerr=${res.winerr}`);
    ctx.assert.equal(res.sent, expectedCount);
    ctx.assert.equal(res.winerr, 0);
  } else {
    // On isolated non-input desktops (e.g. exebox-*), Win32 SendInput fails across desktop boundary with ERROR_ACCESS_DENIED (5)
    const valid =
      (res.ok === true && res.sent === expectedCount && res.winerr === 0) ||
      (res.ok === false && res.sent === 0 && res.winerr === 5);
    ctx.assert.ok(
      valid,
      `Unexpected SendInput outcome on isolated desktop: ${JSON.stringify(res)}`
    );
  }
}

export async function setupClipboardRestore(ctx, client) {
  const initial = await client.rpcOk('get_clipboard');
  ctx.onCleanup(async () => {
    try {
      if (initial.available && typeof initial.text === 'string' && initial.byteLength <= 1_048_576) {
        await client.rpc('set_clipboard', { text: initial.text }, 4000).catch(() => {});
      }
    } catch {
      // best-effort restore
    }
  });
  return initial;
}

const TK_TARGET_PY = `
import ctypes, json, sys, threading
from ctypes import wintypes
import tkinter as tk

user32 = ctypes.WinDLL("user32", use_last_error=True)
try:
    user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))
except Exception:
    try:
        user32.SetProcessDPIAware()
    except Exception:
        pass

root = tk.Tk()
root.title("CampusStream E2E Input Target")
root.attributes("-topmost", True)
sw = root.winfo_screenwidth()
sh = root.winfo_screenheight()
w, h = 360, 260
x = max(80, (sw - w) // 2)
y = max(80, (sh - h) // 2)
root.geometry(f"{w}x{h}+{x}+{y}")

text_widget = tk.Text(root, width=40, height=12)
text_widget.pack(fill="both", expand=True)

def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\\n")
    sys.stdout.flush()

for btn in (1, 2, 3):
    text_widget.bind(f"<ButtonPress-{btn}>", lambda e, b=btn: emit({"ev": "btn_down", "button": b}))
    text_widget.bind(f"<ButtonRelease-{btn}>", lambda e, b=btn: emit({"ev": "btn_up", "button": b}))

text_widget.bind("<MouseWheel>", lambda e: emit({"ev": "wheel", "delta": int(e.delta)}))
text_widget.bind("<Shift-MouseWheel>", lambda e: emit({"ev": "hwheel", "delta": int(e.delta)}))
text_widget.bind("<KeyPress>", lambda e: emit({"ev": "key_down", "keysym": e.keysym, "keycode": int(e.keycode), "char": e.char}))
text_widget.bind("<KeyRelease>", lambda e: emit({"ev": "key_up", "keysym": e.keysym, "keycode": int(e.keycode), "char": e.char}))

def stdin_loop():
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
        except Exception:
            continue
        op = cmd.get("op")
        if op == "get_text":
            def _do_get(cid=cmd.get("id")):
                val = text_widget.get("1.0", "end-1c")
                emit({"ev": "text_val", "id": cid, "text": val})
            root.after(0, _do_get)
        elif op == "clear_text":
            def _do_clear(cid=cmd.get("id")):
                text_widget.delete("1.0", "end")
                emit({"ev": "cleared", "id": cid})
            root.after(0, _do_clear)
        elif op == "focus":
            def _do_focus(cid=cmd.get("id")):
                root.lift()
                root.attributes("-topmost", True)
                root.focus_force()
                text_widget.focus_set()
                hwnd = int(user32.GetAncestor(wintypes.HWND(root.winfo_id()), 2) or root.winfo_id())
                user32.SetForegroundWindow(wintypes.HWND(hwnd))
                fg = int(user32.GetForegroundWindow() or 0)
                emit({"ev": "focused", "id": cid, "fgHwnd": fg, "rootHwnd": hwnd})
            root.after(0, _do_focus)
        elif op == "quit":
            root.after(0, root.destroy)
            break

threading.Thread(target=stdin_loop, daemon=True).start()

def on_ready():
    root.lift()
    root.attributes("-topmost", True)
    root.focus_force()
    text_widget.focus_set()
    root.update_idletasks()
    root.update()
    child_hwnd = int(root.winfo_id())
    root_hwnd = int(user32.GetAncestor(wintypes.HWND(child_hwnd), 2) or child_hwnd)
    rx = int(root.winfo_rootx())
    ry = int(root.winfo_rooty())
    rw = int(root.winfo_width())
    rh = int(root.winfo_height())
    fg = int(user32.GetForegroundWindow() or 0)
    emit({
        "ev": "ready",
        "childHwnd": child_hwnd,
        "rootHwnd": root_hwnd,
        "fgHwnd": fg,
        "rect": {"x": rx, "y": ry, "width": rw, "height": rh},
        "center": {"x": rx + rw // 2, "y": ry + rh // 2},
    })

root.after(120, on_ready)
root.mainloop()
`;

export async function launchIsolatedTkWindow(ctx) {
  const pythonCmd = ctx.proc.resolvePythonCmd(ctx.workspaceRoot);
  const scriptPath = path.join(ctx.artifactsDir, 'tk_target.py');
  fs.writeFileSync(scriptPath, TK_TARGET_PY, 'utf8');

  // Spawn with windowsHide: false so the isolated tkinter target window is visibly mapped on screen
  const child = spawn(pythonCmd, [scriptPath], {
    cwd: ctx.workspaceRoot,
    env: {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
    },
    windowsHide: false,
    shell: false,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  child.stdin.on('error', () => {});

  const events = [];
  const waiters = new Set();
  let lineBuf = '';
  let exited = false;

  const notify = () => {
    for (const w of waiters) {
      try {
        w();
      } catch {
        // ignore
      }
    }
  };

  child.stdout.on('data', (chunk) => {
    lineBuf += chunk.toString('utf8');
    let idx;
    while ((idx = lineBuf.indexOf('\n')) !== -1) {
      const line = lineBuf.slice(0, idx).trim();
      lineBuf = lineBuf.slice(idx + 1);
      if (!line) continue;
      try {
        events.push(JSON.parse(line));
        notify();
      } catch {
        // ignore non-json
      }
    }
  });

  child.on('close', () => {
    exited = true;
    notify();
  });

  const waitEvent = (pred, timeoutMs = 5000, label = 'tk event') => {
    const hit = events.find(pred);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      let timer = null;
      const onNotify = () => {
        const found = events.find(pred);
        if (found) {
          cleanup();
          resolve(found);
        } else if (exited) {
          cleanup();
          reject(new HarnessError(ERROR_CODES.TARGET_UNAVAILABLE, `Tk window exited waiting for ${label}`));
        }
      };
      const cleanup = () => {
        clearTimeout(timer);
        waiters.delete(onNotify);
      };
      waiters.add(onNotify);
      timer = setTimeout(() => {
        cleanup();
        reject(new HarnessError(ERROR_CODES.TIMEOUT, `Timed out waiting for ${label}`));
      }, timeoutMs);
    });
  };

  ctx.onCleanup(async () => {
    try {
      if (!exited && child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        child.stdin.write(JSON.stringify({ op: 'quit' }) + '\n');
      }
    } catch {
      // ignore
    }
    if (!exited && child.pid) {
      await sleep(80);
      if (!exited) await killProcessTree(child.pid);
    }
  });

  const ready = await waitEvent((e) => e.ev === 'ready', 6000, 'tk ready');
  let cmdSeq = 1;

  return {
    pid: child.pid,
    rootHwnd: ready.rootHwnd,
    childHwnd: ready.childHwnd,
    rect: ready.rect,
    center: ready.center,
    events,
    waitEvent,
    clearEvents() {
      events.length = 0;
    },
    async focus() {
      const id = `tk-${cmdSeq++}`;
      child.stdin.write(JSON.stringify({ op: 'focus', id }) + '\n');
      return await waitEvent((e) => e.ev === 'focused' && e.id === id, 3000, 'tk focus');
    },
    async getText() {
      const id = `tk-${cmdSeq++}`;
      child.stdin.write(JSON.stringify({ op: 'get_text', id }) + '\n');
      const ev = await waitEvent((e) => e.ev === 'text_val' && e.id === id, 3000, 'tk get_text');
      return ev.text;
    },
    async clearText() {
      const id = `tk-${cmdSeq++}`;
      child.stdin.write(JSON.stringify({ op: 'clear_text', id }) + '\n');
      await waitEvent((e) => e.ev === 'cleared' && e.id === id, 3000, 'tk clear_text');
    },
  };
}
