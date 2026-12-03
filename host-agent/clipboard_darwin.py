"""Text clipboard IPC backed by the macOS general pasteboard."""

MAX_CLIPBOARD_BYTES = 1_048_576


class ClipboardError(RuntimeError):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


def _pasteboard():
    from AppKit import NSPasteboard, NSPasteboardTypeString
    return NSPasteboard.generalPasteboard(), NSPasteboardTypeString


def _utf8_length(text: str) -> int:
    if not isinstance(text, str):
        raise ClipboardError("ERR_CLIPBOARD_INVALID", "Clipboard text must be a string")
    try:
        size = len(text.encode("utf-8"))
    except UnicodeEncodeError as exc:
        raise ClipboardError("ERR_CLIPBOARD_INVALID", "Invalid Unicode clipboard text") from exc
    if size > MAX_CLIPBOARD_BYTES:
        raise ClipboardError("ERR_CLIPBOARD_TOO_LARGE", "Clipboard text exceeds 1 MiB UTF-8")
    return size


def get_clipboard() -> dict:
    board, text_type = _pasteboard()
    # changeCount identifies the contents the client actually receives.
    for _ in range(3):
        seq = board.changeCount()
        text = board.stringForType_(text_type)
        if seq == board.changeCount():
            plain = "" if text is None else str(text)
            return {"text": plain, "available": text is not None, "seq": seq,
                    "byteLength": _utf8_length(plain)}
    raise ClipboardError("ERR_CLIPBOARD_LOCKED", "Pasteboard changed while reading")


def set_clipboard(text: str) -> dict:
    size = _utf8_length(text)
    board, text_type = _pasteboard()
    previous = board.stringForType_(text_type)
    board.clearContents()
    if not board.setString_forType_(text, text_type):
        if previous is not None:
            board.clearContents()
            board.setString_forType_(previous, text_type)
        raise ClipboardError("ERR_CLIPBOARD_WRITE", "Failed to set pasteboard text")
    return {"ok": True, "seq": board.changeCount(), "byteLength": size}
