"""Pre-allocated high-entropy YUV420p test-pattern ring for CBR link saturation (F1.5)."""

from __future__ import annotations

import numpy as np


class TestPatternRing:
    """Pre-computed ring of high-entropy YUV420p frames (~66 MB for 12x 1440p frames)."""

    def __init__(
        self,
        width: int,
        height: int,
        num_frames: int = 12,
        seed: int = 0x43535450,
        block_size: int = 8,
    ) -> None:
        if width <= 0 or height <= 0 or (width % 2) != 0 or (height % 2) != 0:
            raise ValueError(f"Invalid YUV420p dimensions: {width}x{height}")
        if num_frames < 2:
            raise ValueError("num_frames must be >= 2")

        self.width = int(width)
        self.height = int(height)
        self.num_frames = int(num_frames)
        self.block_size = max(2, int(block_size))
        self.frame_bytes = (self.width * self.height * 3) // 2

        rng = np.random.Generator(np.random.PCG64(seed))
        y_size = self.width * self.height
        uv_w = self.width // 2
        uv_h = self.height // 2
        uv_size = uv_w * uv_h

        blk = self.block_size
        bh = (self.height + blk - 1) // blk
        bw = (self.width + blk - 1) // blk
        uh = (uv_h + blk - 1) // blk
        uw = (uv_w + blk - 1) // blk

        # Smooth gradient backdrop in top 20% + high-entropy 8x8 PRNG texture in lower 80%
        # keeps low/mid presets near CBR target while saturating 120-250 Mbps cleanly.
        grad_h = (self.height // 5) & ~1
        uv_grad_h = grad_h // 2
        grad_row = np.linspace(24, 224, self.width, dtype=np.uint8)
        bar_h = max(16, self.height // 16)

        self._frames: list[bytes] = []
        for idx in range(self.num_frames):
            buf = bytearray(self.frame_bytes)
            mv = memoryview(buf)

            y_view = np.frombuffer(mv[:y_size], dtype=np.uint8).reshape((self.height, self.width))
            u_view = np.frombuffer(mv[y_size : y_size + uv_size], dtype=np.uint8).reshape((uv_h, uv_w))
            v_view = np.frombuffer(mv[y_size + uv_size :], dtype=np.uint8).reshape((uv_h, uv_w))

            yb = rng.integers(16, 236, size=(bh, bw), dtype=np.uint8)
            y_noise = np.repeat(np.repeat(yb, blk, axis=0), blk, axis=1)[: self.height, : self.width]
            ub = rng.integers(32, 224, size=(uh, uw), dtype=np.uint8)
            u_noise = np.repeat(np.repeat(ub, blk, axis=0), blk, axis=1)[:uv_h, :uv_w]
            vb = rng.integers(32, 224, size=(uh, uw), dtype=np.uint8)
            v_noise = np.repeat(np.repeat(vb, blk, axis=0), blk, axis=1)[:uv_h, :uv_w]

            y_view[:] = y_noise
            u_view[:] = u_noise
            v_view[:] = v_noise

            if grad_h > 0:
                y_view[:grad_h, :] = grad_row
                u_view[:uv_grad_h, :] = 128
                v_view[:uv_grad_h, :] = 128

            # Moving high-contrast marker bar for visual frame-progression verification
            y_top = (idx * bar_h) % max(1, self.height - bar_h)
            y_view[y_top : y_top + bar_h, : min(self.width, 200)] = 235 if (idx % 2 == 0) else 16
            self._frames.append(bytes(buf))

    def get_frame(self, index: int) -> bytes:
        return self._frames[index % self.num_frames]
