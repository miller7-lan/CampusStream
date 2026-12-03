import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ERROR_CODES, HarnessError } from './report_writer.mjs';

const DEFAULT_RING_BYTES = 512 * 1024;

function createRingBuffer(maxBytes = DEFAULT_RING_BYTES) {
  let chunks = [];
  let totalBytes = 0;

  return {
    push(chunk) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (buf.length === 0) return;
      chunks.push(buf);
      totalBytes += buf.length;
      while (totalBytes > maxBytes && chunks.length > 0) {
        const overflow = totalBytes - maxBytes;
        const head = chunks[0];
        if (head.length <= overflow) {
          chunks.shift();
          totalBytes -= head.length;
        } else {
          chunks[0] = head.subarray(overflow);
          totalBytes -= overflow;
          break;
        }
      }
    },
    toString() {
      if (chunks.length === 0) return '';
      return Buffer.concat(chunks, totalBytes).toString('utf8');
    },
  };
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;

  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 4000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch {
      // taskkill exits non-zero if process already exited or Chrome sandbox child rejects TerminateProcess
    }

    const deadline = Date.now() + 500;
    while (isPidAlive(pid) && Date.now() < deadline) {
      await sleep(30);
    }
    return;
  }

  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already exited
    }
  }
}

export function resolvePythonCmd(workspaceRoot) {
  if (workspaceRoot) {
    const venvPython = path.join(workspaceRoot, '.venv', 'Scripts', 'python.exe');
    if (fs.existsSync(venvPython)) {
      return venvPython;
    }
    const unixVenvPython = path.join(workspaceRoot, '.venv', 'bin', 'python');
    if (fs.existsSync(unixVenvPython)) {
      return unixVenvPython;
    }
  }

  if (process.platform === 'win32') {
    try {
      const out = execFileSync('where.exe', ['python'], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 3000,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const firstLine = out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .find((s) => s.length > 0 && !s.toLowerCase().includes('windowsapps\\python.exe'));
      if (firstLine && fs.existsSync(firstLine)) {
        return firstLine;
      }
    } catch {
      // fall through
    }
  }

  throw new HarnessError(
    ERROR_CODES.MISSING_ENTRYPOINT,
    `Python executable not found in ${workspaceRoot ? path.join(workspaceRoot, '.venv') : 'PATH'}`
  );
}

export function createProcessManager({ defaultEnv = {} } = {}) {
  const activeHandles = new Set();
  const activeRunClis = new Set();

  function buildEnv(extraEnv) {
    return {
      ...process.env,
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      ...defaultEnv,
      ...extraEnv,
    };
  }

  async function runCli(
    cmd,
    args = [],
    { cwd, env, input = null, timeoutMs = 15000, checkExistsPath = null, parseJson = false } = {}
  ) {
    if (checkExistsPath && !fs.existsSync(checkExistsPath)) {
      throw new HarnessError(
        ERROR_CODES.MISSING_ENTRYPOINT,
        `CLI entrypoint not found: ${checkExistsPath}`,
        { checkExistsPath }
      );
    }

    const startedAt = Date.now();
    const stdoutBuf = createRingBuffer();
    const stderrBuf = createRingBuffer();

    return await new Promise((resolve, reject) => {
      let settled = false;
      let timedOut = false;
      let child;
      let timer = null;
      let stopPromise = null;

      try {
        child = spawn(cmd, args, {
          cwd,
          env: buildEnv(env),
          windowsHide: true,
          shell: false,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (err) {
        const code = err.code === 'ENOENT' ? ERROR_CODES.MISSING_ENTRYPOINT : ERROR_CODES.TARGET_UNAVAILABLE;
        reject(new HarnessError(code, `Failed to spawn "${cmd}": ${err.message}`, { cmd, args }));
        return;
      }

      // Guard stdin against EPIPE / write EOF when child exits before draining input
      child.stdin?.on('error', () => {});

      const runEntry = {
        stop(reason = `CLI "${cmd}" stopped during process manager cleanup`) {
          if (!stopPromise) {
            stopPromise = (async () => {
              clearTimeout(timer);
              timedOut = true;
              try {
                if (child.stdin && !child.stdin.destroyed) {
                  child.stdin.destroy();
                }
              } catch {
                // ignore
              }
              if (child.pid) {
                await killProcessTree(child.pid);
              }
              activeRunClis.delete(runEntry);
              if (!settled) {
                settled = true;
                reject(
                  new HarnessError(ERROR_CODES.TIMEOUT, reason, {
                    cmd,
                    args,
                    stdout: stdoutBuf.toString(),
                    stderr: stderrBuf.toString(),
                  })
                );
              }
            })();
          }
          return stopPromise;
        },
      };
      activeRunClis.add(runEntry);

      timer = setTimeout(() => {
        if (settled) return;
        void runEntry.stop(`CLI "${cmd}" timed out after ${timeoutMs}ms`);
      }, timeoutMs);

      child.stdout.on('data', (chunk) => stdoutBuf.push(chunk));
      child.stderr.on('data', (chunk) => stderrBuf.push(chunk));

      child.on('error', (err) => {
        activeRunClis.delete(runEntry);
        clearTimeout(timer);
        if (settled || timedOut) return;
        settled = true;
        const code = err.code === 'ENOENT' ? ERROR_CODES.MISSING_ENTRYPOINT : ERROR_CODES.TARGET_UNAVAILABLE;
        reject(new HarnessError(code, `Failed to execute "${cmd}": ${err.message}`, { cmd, args }));
      });

      child.on('close', (exitCode, signal) => {
        activeRunClis.delete(runEntry);
        clearTimeout(timer);
        if (settled || timedOut) return;
        settled = true;
        const stdout = stdoutBuf.toString();
        const stderr = stderrBuf.toString();
        const durationMs = Date.now() - startedAt;

        if (parseJson) {
          let json;
          try {
            json = JSON.parse(stdout);
          } catch (err) {
            reject(
              new HarnessError(
                ERROR_CODES.ASSERTION_FAILED,
                `Expected valid JSON stdout from "${cmd}", got parse error: ${err.message}`,
                { exitCode, stdout: stdout.slice(0, 1000), stderr: stderr.slice(0, 1000) }
              )
            );
            return;
          }
          resolve({ exitCode, signal, stdout, stderr, durationMs, json });
          return;
        }

        resolve({ exitCode, signal, stdout, stderr, durationMs });
      });

      try {
        if (input !== null && input !== undefined) {
          if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
            child.stdin.write(input);
          }
        }
        if (child.stdin && !child.stdin.destroyed) {
          child.stdin.end();
        }
      } catch {
        // Ignore synchronous write errors on fast-exiting child
      }
    });
  }

  async function spawnManaged(
    cmd,
    args = [],
    { cwd, env, checkExistsPath = null, readyPattern = null, readyProbe = null, readyTimeoutMs = 10000 } = {}
  ) {
    if (checkExistsPath && !fs.existsSync(checkExistsPath)) {
      throw new HarnessError(
        ERROR_CODES.MISSING_ENTRYPOINT,
        `Managed process entrypoint not found: ${checkExistsPath}`,
        { checkExistsPath }
      );
    }

    const stdoutBuf = createRingBuffer();
    const stderrBuf = createRingBuffer();
    const outputListeners = new Set();

    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env: buildEnv(env),
        windowsHide: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      const code = err.code === 'ENOENT' ? ERROR_CODES.MISSING_ENTRYPOINT : ERROR_CODES.TARGET_UNAVAILABLE;
      throw new HarnessError(code, `Failed to spawn "${cmd}": ${err.message}`, { cmd, args });
    }

    // Guard stdin against EPIPE / write EOF on fast-exiting child
    child.stdin?.on('error', () => {});

    let exited = false;
    let exitCode = null;
    let exitSignal = null;
    let spawnError = null;
    const exitWaiters = new Set();

    const notifyOutput = () => {
      for (const fn of outputListeners) {
        try {
          fn();
        } catch {
          // ignore listener errors
        }
      }
    };

    child.stdout.on('data', (chunk) => {
      stdoutBuf.push(chunk);
      notifyOutput();
    });
    child.stderr.on('data', (chunk) => {
      stderrBuf.push(chunk);
      notifyOutput();
    });

    child.on('error', (err) => {
      spawnError = err;
      exited = true;
      for (const w of exitWaiters) w();
      exitWaiters.clear();
      notifyOutput();
    });

    child.on('close', (code, signal) => {
      exited = true;
      exitCode = code;
      exitSignal = signal;
      for (const w of exitWaiters) w();
      exitWaiters.clear();
      notifyOutput();
    });

    const handle = {
      pid: child.pid ?? null,
      child,
      getStdout: () => stdoutBuf.toString(),
      getStderr: () => stderrBuf.toString(),
      getExitState: () => ({ exited, exitCode, exitSignal, spawnError }),
      sendStdin(str) {
        if (!exited && child.stdin && !child.stdin.destroyed && child.stdin.writable) {
          try {
            child.stdin.write(str);
          } catch {
            // ignore broken pipe on fast-exiting child
          }
        }
      },
      waitForOutput(pattern, timeoutMs = 5000) {
        const rawRegex = pattern instanceof RegExp ? pattern : new RegExp(String(pattern));
        const regex = new RegExp(rawRegex.source, rawRegex.flags.replace(/[gy]/g, ''));
        const matchCombined = () => {
          const combined = `${stdoutBuf.toString()}\n${stderrBuf.toString()}`;
          regex.lastIndex = 0;
          return regex.exec(combined);
        };

        const immediate = matchCombined();
        if (immediate) return Promise.resolve(immediate);

        if (exited) {
          const errCode =
            spawnError?.code === 'ENOENT' ? ERROR_CODES.MISSING_ENTRYPOINT : ERROR_CODES.TARGET_UNAVAILABLE;
          return Promise.reject(
            new HarnessError(
              errCode,
              spawnError
                ? `Spawn error for "${cmd}": ${spawnError.message}`
                : `Process exited (code=${exitCode}) before matching output ${rawRegex}`,
              { stdout: stdoutBuf.toString(), stderr: stderrBuf.toString() }
            )
          );
        }

        return new Promise((resolve, reject) => {
          let done = false;
          const cleanup = () => {
            clearTimeout(timer);
            outputListeners.delete(check);
          };

          const check = () => {
            if (done) return;
            const m = matchCombined();
            if (m) {
              done = true;
              cleanup();
              resolve(m);
              return;
            }
            if (exited) {
              done = true;
              cleanup();
              const errCode =
                spawnError?.code === 'ENOENT' ? ERROR_CODES.MISSING_ENTRYPOINT : ERROR_CODES.TARGET_UNAVAILABLE;
              reject(
                new HarnessError(
                  errCode,
                  spawnError
                    ? `Spawn error for "${cmd}": ${spawnError.message}`
                    : `Process exited (code=${exitCode}) before matching output ${rawRegex}`,
                  { stdout: stdoutBuf.toString(), stderr: stderrBuf.toString() }
                )
              );
            }
          };

          const timer = setTimeout(() => {
            if (done) return;
            done = true;
            cleanup();
            reject(
              new HarnessError(
                ERROR_CODES.TIMEOUT,
                `Timed out after ${timeoutMs}ms waiting for output ${rawRegex}`,
                { stdout: stdoutBuf.toString(), stderr: stderrBuf.toString() }
              )
            );
          }, timeoutMs);

          outputListeners.add(check);
        });
      },
      stop: (graceMs = 1500) => stopManaged(handle, graceMs),
      _waitExit(ms) {
        if (exited) return Promise.resolve(true);
        return new Promise((resolve) => {
          const onExit = () => {
            clearTimeout(t);
            resolve(true);
          };
          const t = setTimeout(() => {
            exitWaiters.delete(onExit);
            resolve(false);
          }, ms);
          exitWaiters.add(onExit);
        });
      },
    };

    activeHandles.add(handle);

    // Wait for initial 'spawn' or asynchronous 'error' (e.g. ENOENT) before returning handle
    try {
      await new Promise((resolveSpawn, rejectSpawn) => {
        if (spawnError) {
          rejectSpawn(spawnError);
          return;
        }
        if (exited && exitCode !== null) {
          resolveSpawn();
          return;
        }
        let done = false;
        const onSpawn = () => {
          if (done) return;
          done = true;
          child.removeListener('error', onError);
          resolveSpawn();
        };
        const onError = (err) => {
          if (done) return;
          done = true;
          child.removeListener('spawn', onSpawn);
          rejectSpawn(err);
        };
        child.once('spawn', onSpawn);
        child.once('error', onError);
      });
    } catch (err) {
      await stopManaged(handle, 100);
      const code = err.code === 'ENOENT' ? ERROR_CODES.MISSING_ENTRYPOINT : ERROR_CODES.TARGET_UNAVAILABLE;
      throw new HarnessError(code, `Spawn error for "${cmd}": ${err.message}`, { cmd, args, code: err.code });
    }

    handle.pid = child.pid ?? handle.pid;

    if (readyPattern || readyProbe) {
      try {
        if (readyPattern && readyProbe) {
          await Promise.all([
            handle.waitForOutput(readyPattern, readyTimeoutMs),
            pollUntilReady(readyProbe, handle, readyTimeoutMs),
          ]);
        } else if (readyPattern) {
          await handle.waitForOutput(readyPattern, readyTimeoutMs);
        } else if (readyProbe) {
          await pollUntilReady(readyProbe, handle, readyTimeoutMs);
        }
      } catch (err) {
        await stopManaged(handle, 300);
        throw err;
      }
    }

    return handle;
  }

  async function pollUntilReady(probeFn, handle, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const state = handle.getExitState();
      if (state.exited) {
        const errCode =
          state.spawnError?.code === 'ENOENT' ? ERROR_CODES.MISSING_ENTRYPOINT : ERROR_CODES.TARGET_UNAVAILABLE;
        throw new HarnessError(
          errCode,
          state.spawnError
            ? `Spawn error: ${state.spawnError.message}`
            : `Managed process exited early (code=${state.exitCode}) before readiness probe succeeded`,
          { stdout: handle.getStdout(), stderr: handle.getStderr() }
        );
      }
      try {
        const res = await probeFn(handle);
        if (res) return res;
      } catch {
        // retry until deadline
      }
      await sleep(100);
    }
    throw new HarnessError(
      ERROR_CODES.TIMEOUT,
      `Managed process readiness probe timed out after ${timeoutMs}ms`,
      { stdout: handle.getStdout(), stderr: handle.getStderr() }
    );
  }

  async function stopManaged(handle, graceMs = 1500) {
    if (!handle) return;
    activeHandles.delete(handle);

    const { child, pid } = handle;
    try {
      if (child?.stdin && !child.stdin.destroyed) {
        child.stdin.end();
      }
    } catch {
      // ignore
    }

    if (process.platform === 'win32') {
      // On Windows, run taskkill /T /F before killing parent so detached/nested child trees are not orphaned
      if (pid) {
        await killProcessTree(pid);
      }
      if (!handle.getExitState().exited && child) {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        await handle._waitExit(Math.min(graceMs, 500));
      }
      return;
    }

    const state = handle.getExitState();
    if (!state.exited && child) {
      try {
        child.kill('SIGTERM');
      } catch {
        // ignore
      }
      await handle._waitExit(graceMs);
    }

    if (pid) {
      await killProcessTree(pid);
    }
  }

  async function stopAll() {
    const handles = Array.from(activeHandles);
    const runClis = Array.from(activeRunClis);
    await Promise.allSettled([
      ...handles.map((h) => stopManaged(h, 800)),
      ...runClis.map((r) => r.stop()),
    ]);
  }

  return {
    runCli,
    spawnManaged,
    stopManaged,
    stopAll,
    resolvePythonCmd,
    killProcessTree,
    isPidAlive,
  };
}
