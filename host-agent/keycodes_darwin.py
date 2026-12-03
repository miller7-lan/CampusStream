"""Translate the physical keyboard map used by client-shared/ime_bridge.js."""

# PS/2 Set 1 make code (including E0 prefix), Windows VK, Mac virtual key code.
_KEYS = [
    (0x01, 0x1B, 53),  # Escape
    (0x02, 0x31, 18),  # Digit1
    (0x03, 0x32, 19),  # Digit2
    (0x04, 0x33, 20),  # Digit3
    (0x05, 0x34, 21),  # Digit4
    (0x06, 0x35, 23),  # Digit5
    (0x07, 0x36, 22),  # Digit6
    (0x08, 0x37, 26),  # Digit7
    (0x09, 0x38, 28),  # Digit8
    (0x0A, 0x39, 25),  # Digit9
    (0x0B, 0x30, 29),  # Digit0
    (0x0C, 0xBD, 27),  # Minus
    (0x0D, 0xBB, 24),  # Equal
    (0x0E, 0x08, 51),  # Backspace
    (0x0F, 0x09, 48),  # Tab
    (0x10, 0x51, 12),  # KeyQ
    (0x11, 0x57, 13),  # KeyW
    (0x12, 0x45, 14),  # KeyE
    (0x13, 0x52, 15),  # KeyR
    (0x14, 0x54, 17),  # KeyT
    (0x15, 0x59, 16),  # KeyY
    (0x16, 0x55, 32),  # KeyU
    (0x17, 0x49, 34),  # KeyI
    (0x18, 0x4F, 31),  # KeyO
    (0x19, 0x50, 35),  # KeyP
    (0x1A, 0xDB, 33),  # BracketLeft
    (0x1B, 0xDD, 30),  # BracketRight
    (0x1C, 0x0D, 36),  # Enter
    (0x1D, 0xA2, 59),  # ControlLeft
    (0x1E, 0x41, 0),  # KeyA
    (0x1F, 0x53, 1),  # KeyS
    (0x20, 0x44, 2),  # KeyD
    (0x21, 0x46, 3),  # KeyF
    (0x22, 0x47, 5),  # KeyG
    (0x23, 0x48, 4),  # KeyH
    (0x24, 0x4A, 38),  # KeyJ
    (0x25, 0x4B, 40),  # KeyK
    (0x26, 0x4C, 37),  # KeyL
    (0x27, 0xBA, 41),  # Semicolon
    (0x28, 0xDE, 39),  # Quote
    (0x29, 0xC0, 50),  # Backquote
    (0x2A, 0xA0, 56),  # ShiftLeft
    (0x2B, 0xDC, 42),  # Backslash
    (0x2C, 0x5A, 6),  # KeyZ
    (0x2D, 0x58, 7),  # KeyX
    (0x2E, 0x43, 8),  # KeyC
    (0x2F, 0x56, 9),  # KeyV
    (0x30, 0x42, 11),  # KeyB
    (0x31, 0x4E, 45),  # KeyN
    (0x32, 0x4D, 46),  # KeyM
    (0x33, 0xBC, 43),  # Comma
    (0x34, 0xBE, 47),  # Period
    (0x35, 0xBF, 44),  # Slash
    (0x36, 0xA1, 60),  # ShiftRight
    (0x37, 0x6A, 67),  # NumpadMultiply
    (0x38, 0xA4, 58),  # AltLeft
    (0x39, 0x20, 49),  # Space
    (0x3A, 0x14, 57),  # CapsLock
    (0x3B, 0x70, 122),  # F1
    (0x3C, 0x71, 120),  # F2
    (0x3D, 0x72, 99),  # F3
    (0x3E, 0x73, 118),  # F4
    (0x3F, 0x74, 96),  # F5
    (0x40, 0x75, 97),  # F6
    (0x41, 0x76, 98),  # F7
    (0x42, 0x77, 100),  # F8
    (0x43, 0x78, 101),  # F9
    (0x44, 0x79, 109),  # F10
    (0xE045, 0x90, 71),  # NumLock
    (0x47, 0x67, 89),  # Numpad7
    (0x48, 0x68, 91),  # Numpad8
    (0x49, 0x69, 92),  # Numpad9
    (0x4A, 0x6D, 78),  # NumpadSubtract
    (0x4B, 0x64, 86),  # Numpad4
    (0x4C, 0x65, 87),  # Numpad5
    (0x4D, 0x66, 88),  # Numpad6
    (0x4E, 0x6B, 69),  # NumpadAdd
    (0x4F, 0x61, 83),  # Numpad1
    (0x50, 0x62, 84),  # Numpad2
    (0x51, 0x63, 85),  # Numpad3
    (0x52, 0x60, 82),  # Numpad0
    (0x53, 0x6E, 65),  # NumpadDecimal
    (0x57, 0x7A, 103),  # F11
    (0x58, 0x7B, 111),  # F12
    (0xE01C, 0x0D, 76),  # NumpadEnter
    (0xE01D, 0xA3, 62),  # ControlRight
    (0xE035, 0x6F, 75),  # NumpadDivide
    (0xE038, 0xA5, 61),  # AltRight
    (0xE047, 0x24, 115),  # Home
    (0xE048, 0x26, 126),  # ArrowUp
    (0xE049, 0x21, 116),  # PageUp
    (0xE04B, 0x25, 123),  # ArrowLeft
    (0xE04D, 0x27, 124),  # ArrowRight
    (0xE04F, 0x23, 119),  # End
    (0xE050, 0x28, 125),  # ArrowDown
    (0xE051, 0x22, 121),  # PageDown
    (0xE052, 0x2D, 114),  # Insert
    (0xE053, 0x2E, 117),  # Delete
    (0xE05B, 0x5B, 55),  # MetaLeft
    (0xE05C, 0x5C, 54),  # MetaRight
]
_BY_SCAN = {scan: mac for scan, vk, mac in _KEYS}
_BY_VK = {vk: mac for scan, vk, mac in _KEYS}
_BY_VK.update({0x0D: 36, 0x10: 56, 0x11: 59, 0x12: 58})  # Return, Shift, Control, Alt
_EXTENDED_VKS = {vk for scan, vk, mac in _KEYS if scan > 0xFF and vk != 0x0D}


def mac_key_code(cmd: dict) -> int:
    vk = int(cmd.get("vk") or 0)
    if cmd.get("scancode") is not None:
        scan = int(cmd["scancode"])
        extended = cmd.get("extended")
        if extended is None:
            extended = (scan >> 8 == 0xE0) or vk in _EXTENDED_VKS
        physical = (scan & 0xFF) | (0xE000 if extended else 0)
        if physical in _BY_SCAN:
            return _BY_SCAN[physical]
    if vk in _BY_VK:
        return _BY_VK[vk]
    raise ValueError("No macOS key for the supplied scancode/VK; use textUtf8 for text")
