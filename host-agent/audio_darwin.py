"""Receive ScreenCaptureKit PCM. The caller owns stop and frame encoding."""

from collections import deque
import errno
import os
from pathlib import Path
import queue
import re
import select
import subprocess
import threading
import time

from clock import qpc_us

HELPER = Path(__file__).resolve().parent / "native" / "system_audio"

_PERMISSION_ERR_RE = re.compile(
    r"screen\s*recording|microphone|operation not permitted|not authorized|permission|tcc",
    re.IGNORECASE,
)


def _detect_permission(err_text: str) -> str | None:
    if not err_text or not _PERMISSION_ERR_RE.search(err_text):
        return None
    if re.search(r"microphone", err_text, re.IGNORECASE) and not re.search(
        r"screen\s*recording", err_text, re.IGNORECASE
    ):
        return "microphone"
    return "screenCapture"


class SystemAudio:
    def __init__(self):
        helper_path = Path(HELPER)
        if not helper_path.is_file() or not os.access(helper_path, os.X_OK):
            raise FileNotFoundError(
                errno.ENOENT,
                f"Missing macOS system audio helper {helper_path.resolve()}; run 'npm run build:native' on macOS",
                str(helper_path),
            )
        self._helper_path = str(helper_path.resolve())
        self._stderr_lines: deque[str] = deque(maxlen=50)
        self._stderr_lock = threading.Lock()
        self.proc = subprocess.Popen(
            [str(helper_path)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        self._err_thread = threading.Thread(
            target=self._drain_stderr,
            name="SystemAudioStderr",
            daemon=True,
        )
        self._err_thread.start()
        try:
            marker = bytearray()
            deadline = time.monotonic() + 3.0
            fd = self.proc.stdout.fileno()
            while len(marker) < 4:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    break
                ready, _, _ = select.select([fd], [], [], remaining)
                if not ready:
                    break
                try:
                    chunk = os.read(fd, 4 - len(marker))
                except OSError as exc:
                    if exc.errno == errno.EINTR:
                        continue
                    raise
                if not chunk:
                    break
                marker.extend(chunk)
            if bytes(marker) != b"CSAU":
                self.stop()
                self._wait_stderr(0.3)
                err_text = self.stderr_text
                perm = _detect_permission(err_text)
                if perm is not None:
                    exc = PermissionError(f"{err_text} (binary: {self._helper_path})")
                    exc.binary_path = self._helper_path
                    exc.stderr_text = err_text
                    exc.permission = perm
                    raise exc
                if err_text:
                    exc = OSError(f"{err_text} (binary: {self._helper_path})")
                    exc.binary_path = self._helper_path
                    exc.stderr_text = err_text
                    raise exc
                exc = OSError(
                    f"ScreenCaptureKit did not start; check Screen Recording permission and host logs (binary: {self._helper_path})"
                )
                exc.binary_path = self._helper_path
                raise exc
        except BaseException:
            self.close()
            raise

    def _drain_stderr(self) -> None:
        pipe = self.proc.stderr
        if pipe is None:
            return
        try:
            for raw in iter(pipe.readline, b""):
                text = raw.decode("utf-8", errors="replace").strip()
                if text:
                    with self._stderr_lock:
                        self._stderr_lines.append(text)
        except OSError:
            pass

    def _wait_stderr(self, timeout_s: float = 0.2) -> None:
        if self._err_thread.is_alive() and threading.current_thread() is not self._err_thread:
            self._err_thread.join(timeout=timeout_s)

    @property
    def stderr_text(self) -> str:
        with self._stderr_lock:
            return "\n".join(self._stderr_lines)

    def read(self, stop, pcm_queue, frame_ms):
        size = (48000 * frame_ms // 1000) * 4
        while not stop.is_set():
            data = self.proc.stdout.read(size)
            if len(data) != size:
                if not stop.is_set():
                    self._wait_stderr(0.25)
                    err_text = self.stderr_text
                    if err_text:
                        perm = _detect_permission(err_text)
                        if perm is not None:
                            exc = PermissionError(f"{err_text} (binary: {self._helper_path})")
                            exc.permission = perm
                        else:
                            exc = OSError(f"ScreenCaptureKit audio stream ended: {err_text}")
                        exc.binary_path = self._helper_path
                        exc.stderr_text = err_text
                        raise exc
                    raise OSError("ScreenCaptureKit audio stream ended")
                break
            item = (qpc_us(), data, 48000, 2)
            try:
                pcm_queue.put_nowait(item)
            except queue.Full:
                try:
                    pcm_queue.get_nowait()
                except queue.Empty:
                    pass
                try:
                    pcm_queue.put_nowait(item)
                except queue.Full:
                    pass

    def stop(self):
        if self.proc.stdin and not self.proc.stdin.closed:
            try:
                self.proc.stdin.close()
            except OSError:
                pass
        if self.proc.poll() is None:
            try:
                self.proc.wait(timeout=0.5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait()

    def close(self):
        self.stop()
        for pipe in (self.proc.stdout, self.proc.stderr):
            if pipe is not None:
                try:
                    pipe.close()
                except OSError:
                    pass
        self._wait_stderr(0.2)
