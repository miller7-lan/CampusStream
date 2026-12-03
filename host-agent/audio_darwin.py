"""Receive ScreenCaptureKit PCM. The caller owns stop and frame encoding."""

import errno
import os
from pathlib import Path
import queue
import select
import subprocess
import time

from clock import qpc_us

HELPER = Path(__file__).resolve().parent / "native" / "system_audio"


class SystemAudio:
    def __init__(self):
        self.proc = subprocess.Popen([HELPER], stdin=subprocess.PIPE, stdout=subprocess.PIPE)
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
                raise OSError("ScreenCaptureKit did not start; check Screen Recording permission and host logs")
        except BaseException:
            self.close()
            raise

    def read(self, stop, pcm_queue, frame_ms):
        size = (48000 * frame_ms // 1000) * 4
        while not stop.is_set():
            data = self.proc.stdout.read(size)
            if len(data) != size:
                if not stop.is_set():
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
        if self.proc.stdin.closed and self.proc.poll() is not None:
            return
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        try:
            self.proc.wait(timeout=0.5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()

    def close(self):
        self.stop()
        try:
            self.proc.stdout.close()
        except OSError:
            pass
