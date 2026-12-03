"""Quartz input injection for normalized mouse and Windows key messages."""

import math
import sys
import threading
import time

from display_darwin import get_virtual_screen_rect
from keycodes_darwin import mac_key_code
from tcc_darwin import build_tcc_status_payload, format_permission_error

_BUTTONS = ("left", "right", "middle", "x1", "x2")
_MODIFIERS = {54: "Command", 55: "Command", 56: "Shift", 60: "Shift",
              58: "Alternate", 61: "Alternate", 59: "Control", 62: "Control"}


def _fraction(value):
    value = float(value)
    if not math.isfinite(value):
        raise ValueError("Normalized mouse coordinates must be finite")
    return min(1.0, max(0.0, value))


def _delta(cmd, name):
    value = int(cmd.get(name, 0))
    if not -(1 << 31) <= value < 1 << 31:
        raise ValueError(f"{name} must fit a signed 32-bit integer")
    return value


def _scroll_lines(wheel: int) -> int:
    if not wheel:
        return 0
    lines = round(wheel / 120)
    if lines == 0:
        lines = 1 if wheel > 0 else -1
    return max(-(1 << 31), min((1 << 31) - 1, lines))


class InputInjector:
    def __init__(self, *, target_rect_provider=None, status_callback=None,
                 watchdog_timeout_s=1.0, watchdog_poll_s=0.1):
        import Quartz
        from AppKit import NSEvent

        self.q = Quartz
        self.source = Quartz.CGEventSourceCreate(Quartz.kCGEventSourceStateHIDSystemState)
        if self.source is None:
            raise RuntimeError("Could not create a Quartz event source")
        self._target_rect = target_rect_provider or get_virtual_screen_rect
        self._status = status_callback
        self._timeout = watchdog_timeout_s
        self._poll = watchdog_poll_s
        self._double_click_s = NSEvent.doubleClickInterval()
        self._clicks = {}
        self._keys = set()
        self._buttons = 0
        self._lock = threading.RLock()
        self._last_activity = time.monotonic()
        self._stop = threading.Event()
        self._thread = None

    def _require_access(self):
        if not self.q.CGPreflightPostEventAccess():
            if self._status:
                try:
                    perms = {
                        "screenCapture": bool(self.q.CGPreflightScreenCaptureAccess()),
                        "postEvent": False,
                    }
                    self._status(
                        "TCC_PERMISSIONS",
                        build_tcc_status_payload(
                            perms,
                            denied_binaries=[{
                                "role": "inputPosting",
                                "path": sys.executable,
                                "permission": "postEvent",
                            }],
                        ),
                    )
                except Exception:
                    pass
            raise PermissionError(format_permission_error("postEvent", binary_path=sys.executable))

    def _post(self, event, keys=None):
        if event is None:
            raise RuntimeError("Quartz could not create an input event")
        flags = 0
        for key in self._keys if keys is None else keys:
            if key in _MODIFIERS:
                flags |= getattr(self.q, "kCGEventFlagMask" + _MODIFIERS[key])
        self.q.CGEventSetFlags(event, flags)
        self.q.CGEventPost(self.q.kCGHIDEventTap, event)

    def _post_key(self, key, down):
        held = self._keys | {key} if down else self._keys - {key}
        event = self.q.CGEventCreateKeyboardEvent(self.source, key, down)
        self._post(event, held)
        self._keys = held

    def inject_key(self, cmd):
        with self._lock:
            self._require_access()
            self._last_activity = time.monotonic()
            text = cmd.get("textUtf8")
            sent = 0
            if text:
                # Each Quartz event carries <= 16 UTF-16 units. Split on code
                # points to preserve surrogate pairs at chunk boundaries.
                for start in range(0, len(text), 8):
                    chunk = text[start:start + 8]
                    length = len(chunk.encode("utf-16-le")) // 2
                    for down in (True, False):
                        event = self.q.CGEventCreateKeyboardEvent(self.source, 0, down)
                        self.q.CGEventKeyboardSetUnicodeString(event, length, chunk)
                        self._post(event)
                        sent += 1
            else:
                self._post_key(mac_key_code(cmd), bool(cmd.get("down", True)))
                sent = 1
        return {"ok": True, "sent": sent, "expected": sent, "winerr": 0}

    def _cursor(self):
        point = self.q.CGEventGetLocation(self.q.CGEventCreate(None))
        return (point.x, point.y)

    def _mouse_event(self, action, button, point, delta=None):
        q = self.q
        kind = ("Left", "Right", "Other", "Other", "Other")[button]
        event_type = q.kCGEventMouseMoved if action == "Moved" else getattr(q, f"kCGEvent{kind}Mouse{action}")
        event = q.CGEventCreateMouseEvent(self.source, event_type, point, button)
        if delta is not None:
            q.CGEventSetIntegerValueField(event, q.kCGMouseEventDeltaX, delta[0])
            q.CGEventSetIntegerValueField(event, q.kCGMouseEventDeltaY, delta[1])
        if action != "Moved":
            q.CGEventSetIntegerValueField(event, q.kCGMouseEventButtonNumber, button)
        if action in ("Down", "Up"):
            last_time, last_point, count = self._clicks.get(button, (0, point, 0))
            if action == "Down":
                now = time.monotonic()
                repeated = now - last_time <= self._double_click_s and math.dist(last_point, point) <= 4
                count = count + 1 if repeated else 1
                self._clicks[button] = (now, point, count)
            else:
                count = max(1, count)
            q.CGEventSetIntegerValueField(event, q.kCGMouseEventClickState, count)
        self._post(event)

    def _button_mask(self, cmd):
        if cmd.get("buttons") is not None:
            return int(cmd["buttons"]) & 31
        if cmd.get("button") is not None:
            bit = 1 << _BUTTONS.index(str(cmd["button"]).lower())
            return self._buttons | bit if cmd.get("down", True) else self._buttons & ~bit
        return self._buttons

    def inject_mouse(self, cmd):
        with self._lock:
            self._require_access()
            self._last_activity = time.monotonic()
            mask = self._button_mask(cmd)
            wheel_x, wheel_y = _delta(cmd, "wheelX"), _delta(cmd, "wheelY")
            mode = str(cmd.get("mode", "abs")).lower()
            point = self._cursor()
            delta = None
            move = False
            if mode == "abs":
                if "xNorm" in cmd or "yNorm" in cmd:
                    if "xNorm" not in cmd or "yNorm" not in cmd:
                        raise ValueError("abs mode requires both xNorm and yNorm")
                    rect = self._target_rect()
                    point = (rect["x"] + _fraction(cmd["xNorm"]) * (rect["width"] - 1),
                             rect["y"] + _fraction(cmd["yNorm"]) * (rect["height"] - 1))
                    move = True
            elif mode == "rel":
                dx, dy = _delta(cmd, "dx"), _delta(cmd, "dy")
                # Controller sends CSS pixels (same unit as Quartz display points).
                point = (point[0] + dx, point[1] + dy)
                delta = (dx, dy)
                move = bool(dx or dy)
            else:
                raise ValueError(f"Unsupported mouse mode '{mode}'")
            sent = 0
            if move:
                if self._buttons:
                    button = (self._buttons & -self._buttons).bit_length() - 1
                    self._mouse_event("Dragged", button, point, delta)
                else:
                    self._mouse_event("Moved", 0, point, delta)
                sent += 1
            for button in range(len(_BUTTONS)):
                bit = 1 << button
                if (self._buttons ^ mask) & bit:
                    self._mouse_event("Down" if mask & bit else "Up", button, point)
                    self._buttons ^= bit
                    sent += 1
            if wheel_x or wheel_y:
                event = self.q.CGEventCreateScrollWheelEvent2(
                    self.source,
                    self.q.kCGScrollEventUnitLine,
                    2,
                    _scroll_lines(wheel_y),
                    _scroll_lines(-wheel_x),  # Quartz axis 2 is positive to the left
                    0,
                )
                self._post(event)
                sent += 1
        return {"ok": True, "sent": sent, "expected": sent, "winerr": 0}

    def release_all_keys(self):
        with self._lock:
            keys = sorted(self._keys, key=lambda k: k in _MODIFIERS)
            buttons = self._buttons.bit_count()
            for key in keys:
                self._post_key(key, False)
            if buttons:
                point = self._cursor()
                for button in range(len(_BUTTONS)):
                    bit = 1 << button
                    if self._buttons & bit:
                        self._mouse_event("Up", button, point)
                        self._buttons ^= bit
            self._clicks.clear()
            return {"keysReleased": len(keys), "mouseButtonsReleased": buttons,
                    "totalReleased": len(keys) + buttons}

    @property
    def held_key_count(self):
        with self._lock:
            return len(self._keys)

    @property
    def held_mouse_mask(self):
        with self._lock:
            return self._buttons

    def heartbeat(self):
        with self._lock:
            self._last_activity = time.monotonic()

    def _watchdog(self):
        while not self._stop.wait(self._poll):
            with self._lock:
                if not (self._keys or self._buttons) or time.monotonic() - self._last_activity < self._timeout:
                    continue
                released = self.release_all_keys()
            if self._status:
                try:
                    self._status("INPUT_WATCHDOG_RELEASED", released)
                except Exception:
                    pass

    def start_watchdog(self):
        with self._lock:
            if self._thread is None or not self._thread.is_alive():
                self._last_activity = time.monotonic()
                self._stop.clear()
                self._thread = threading.Thread(target=self._watchdog, name="InputWatchdog", daemon=True)
                self._thread.start()

    def stop_watchdog(self, release_held=True):
        self._stop.set()
        thread = self._thread
        if thread and thread is not threading.current_thread():
            thread.join()
        if release_held:
            self.release_all_keys()
