"""Darwin desktop backend. Simulated Quartz tests run on every platform."""

import sys
import threading
from types import SimpleNamespace
from unittest.mock import Mock, call

import pytest

import clipboard_darwin as clipboard
import display_darwin as display
from input_darwin import InputInjector
from keycodes_darwin import mac_key_code
import tcc_darwin


@pytest.fixture
def quartz(monkeypatch):
    quartz = Mock()
    quartz.kCGEventFlagMaskCommand = 8
    quartz.kCGEventFlagMaskShift = 2
    quartz.CGPreflightPostEventAccess.return_value = True
    quartz.CGEventGetLocation.return_value = SimpleNamespace(x=12, y=15)
    quartz.CGEventCreateKeyboardEvent.side_effect = lambda source, key, down: (key, down)
    quartz.CGEventCreateMouseEvent.side_effect = lambda source, kind, point, button: (kind, point, button)
    monkeypatch.setitem(sys.modules, "Quartz", quartz)
    appkit = Mock()
    appkit.NSEvent.doubleClickInterval.return_value = 0.4
    monkeypatch.setitem(sys.modules, "AppKit", appkit)
    return quartz


def test_unicode_and_physical_modifiers(quartz):
    inj = InputInjector()
    inj.inject_key({"vk": 0x5B})
    inj.inject_key({"scancode": 0x1E, "down": True})
    inj.inject_key({"vk": 0x5B, "down": False})
    quartz.CGEventSourceCreate.assert_called_with(quartz.kCGEventSourceStateHIDSystemState)
    assert quartz.CGEventSetFlags.call_args_list == [
        call((55, True), 8), call((0, True), 8), call((55, False), 0)]
    res = inj.inject_key({"textUtf8": "试🚀"})
    assert res["sent"] == 2
    assert quartz.CGEventKeyboardSetUnicodeString.call_args_list == [
        call((0, True), 3, "试🚀"), call((0, False), 3, "试🚀")]
    assert mac_key_code({"scancode": 0xE01D}) == 62
    assert mac_key_code({"scancode": 0x1C, "extended": True}) == 76
    assert mac_key_code({"scancode": 0x1C, "vk": 0x0D}) == 36
    with pytest.raises(ValueError):
        mac_key_code({"vk": 0xFFFF})


def test_deny_post_event_and_tcc_checks(quartz):
    quartz.CGPreflightPostEventAccess.return_value = False
    quartz.CGPreflightScreenCaptureAccess.return_value = True
    assert tcc_darwin.read_permissions() == {"screenCapture": True, "postEvent": False}
    quartz.CGRequestPostEventAccess.assert_not_called()
    quartz.CGRequestScreenCaptureAccess.assert_not_called()
    inj = InputInjector()
    with pytest.raises(PermissionError, match="reopen"):
        inj.inject_key({"vk": 0x41})
    with pytest.raises(PermissionError):
        inj.inject_mouse({"button": "right"})
    quartz.CGEventPost.assert_not_called()
    assert tcc_darwin.request_permissions()["postEvent"] is False
    quartz.CGRequestPostEventAccess.assert_called_once_with()
    quartz.CGRequestScreenCaptureAccess.assert_called_once_with()


def test_mouse_coordinates_drag_wheel_and_release(quartz):
    rect = {"x": -1280, "y": -10, "width": 1280, "height": 720}
    inj = InputInjector(target_rect_provider=lambda: rect)
    inj.inject_mouse({"xNorm": 1, "yNorm": 0, "buttons": 1})
    assert quartz.CGEventCreateMouseEvent.call_args_list == [
        call(inj.source, quartz.kCGEventMouseMoved, (-1, -10), 0),
        call(inj.source, quartz.kCGEventLeftMouseDown, (-1, -10), 0)]
    inj.inject_mouse({"mode": "rel", "dx": -9, "dy": 11, "wheelY": -120, "wheelX": 120})
    quartz.CGEventCreateMouseEvent.assert_called_with(inj.source, quartz.kCGEventLeftMouseDragged, (3, 26), 0)
    quartz.CGEventCreateScrollWheelEvent2.assert_called_once_with(inj.source, quartz.kCGScrollEventUnitLine,
                                                                 2, -1, -1, 0)
    assert inj.release_all_keys()["mouseButtonsReleased"] == 1
    quartz.CGEventCreateMouseEvent.assert_called_with(inj.source, quartz.kCGEventLeftMouseUp, (12, 15), 0)
    assert inj.release_all_keys()["totalReleased"] == 0


def test_retina_relative_mouse_uses_quartz_points_and_tcc_helpers(quartz):
    retina = Mock()
    retina.deviceDescription.return_value = {"NSScreenNumber": 42}
    retina.backingScaleFactor.return_value = 2.0
    sys.modules["AppKit"].NSScreen.screens.return_value = [retina]
    quartz.CGGetDisplaysWithPoint.return_value = (0, [42], 1)

    inj = InputInjector()
    inj.inject_mouse({"mode": "rel", "dx": -10, "dy": 20})
    quartz.CGEventCreateMouseEvent.assert_called_with(
        inj.source, quartz.kCGEventMouseMoved, (2, 35), 0
    )
    assert call((quartz.kCGEventMouseMoved, (2, 35), 0), quartz.kCGMouseEventDeltaX, -10) in quartz.CGEventSetIntegerValueField.call_args_list
    assert call((quartz.kCGEventMouseMoved, (2, 35), 0), quartz.kCGMouseEventDeltaY, 20) in quartz.CGEventSetIntegerValueField.call_args_list

    quartz.CGPreflightScreenCaptureAccess.return_value = False
    quartz.CGPreflightPostEventAccess.return_value = True
    tcc_darwin.request_missing_permissions()
    quartz.CGRequestScreenCaptureAccess.assert_called_once_with()
    quartz.CGRequestPostEventAccess.assert_not_called()

    payload = tcc_darwin.build_tcc_status_payload(
        {"screenCapture": False, "postEvent": True},
        denied_binaries=[{"role": "videoCapture", "path": "/opt/bin/ffmpeg", "permission": "screenCapture"}],
    )
    assert payload["settingsUrls"]["screenCapture"]
    assert payload["settingsUrls"]["postEvent"]
    assert "/opt/bin/ffmpeg" in payload["messageZh"]
    assert "屏幕录制" in payload["messageZh"]


def test_watchdog_releases_chord_and_mouse(quartz):
    statuses = []
    released = threading.Event()

    def status(kind, details):
        statuses.append((kind, details))
        released.set()

    inj = InputInjector(status_callback=status, watchdog_timeout_s=0.03, watchdog_poll_s=0.005)
    inj.start_watchdog()
    try:
        inj.inject_key({"vk": 0x10})
        inj.inject_key({"vk": 0x41})
        inj.inject_mouse({"buttons": 5})
        inj.heartbeat()
        assert released.wait(timeout=2)
        assert statuses == [("INPUT_WATCHDOG_RELEASED", {"keysReleased": 2, "mouseButtonsReleased": 2,
                                                          "totalReleased": 4})]
        assert quartz.CGEventCreateKeyboardEvent.call_args_list[-2:] == [
            call(inj.source, 0, False), call(inj.source, 56, False)]
        assert inj.release_all_keys()["totalReleased"] == 0
    finally:
        inj.stop_watchdog()


def test_pasteboard_size_sequence_and_no_text(monkeypatch):
    board = Mock()
    board.changeCount.return_value = 7
    monkeypatch.setattr(clipboard, "_pasteboard", lambda: (board, "text"))
    board.stringForType_.return_value = None
    assert clipboard.get_clipboard() == {"text": "", "available": False, "byteLength": 0, "seq": 7}
    board.stringForType_.return_value = "测🚀"
    assert clipboard.get_clipboard()["byteLength"] == 7
    assert clipboard.set_clipboard("测🚀") == {"ok": True, "seq": 7, "byteLength": 7}
    board.reset_mock()
    with pytest.raises(clipboard.ClipboardError) as exc:
        clipboard.set_clipboard("测" * (1_048_576 // 3 + 1))
    assert exc.value.code == "ERR_CLIPBOARD_TOO_LARGE"
    board.clearContents.assert_not_called()
    board.changeCount.side_effect = range(6)
    with pytest.raises(clipboard.ClipboardError) as exc:
        clipboard.get_clipboard()
    assert exc.value.code == "ERR_CLIPBOARD_LOCKED"


def test_pasteboard_restores_previous_text_on_write_failure(monkeypatch):
    board = Mock()
    board.changeCount.return_value = 9
    board.stringForType_.return_value = "previous-text"
    board.setString_forType_.side_effect = [False, True]
    monkeypatch.setattr(clipboard, "_pasteboard", lambda: (board, "text"))

    with pytest.raises(clipboard.ClipboardError) as exc:
        clipboard.set_clipboard("new-text")
    assert exc.value.code == "ERR_CLIPBOARD_WRITE"
    assert board.clearContents.call_count == 2
    assert board.setString_forType_.call_args_list == [
        call("new-text", "text"),
        call("previous-text", "text"),
    ]


def test_primary_display_lookup_and_virtual_rect(monkeypatch):
    screens = [
        {"id": "20", "isPrimary": False, "rect": {"x": -400, "y": 200, "width": 400, "height": 300}},
        {"id": "10", "isPrimary": True, "rect": {"x": 0, "y": 0, "width": 800, "height": 600}}]
    monkeypatch.setattr(display, "list_displays", lambda: screens)
    assert display.get_display_by_id(None) is screens[1]
    assert display.get_display_by_id("20") is screens[0]
    with pytest.raises(KeyError):
        display.get_display_by_id("30")
    assert display.get_virtual_screen_rect() == {"x": -400, "y": 0, "width": 1200, "height": 600}


def test_list_displays_maps_retina_points_and_visible_frame(monkeypatch):
    def rect(x, y, w, h):
        return SimpleNamespace(origin=SimpleNamespace(x=x, y=y), size=SimpleNamespace(width=w, height=h))

    q = Mock()
    q.CGGetActiveDisplayList.side_effect = lambda cap, _a, _b: (0, [10, 20], 2)
    q.CGGetOnlineDisplayList.side_effect = lambda cap, _a, _b: (0, [10, 20, 30], 3)
    q.CGMainDisplayID.return_value = 10
    bounds = {10: rect(0, 0, 1440, 900), 20: rect(1440, 0, 1920, 1080), 30: rect(3360, 0, 1280, 720)}
    q.CGDisplayBounds.side_effect = lambda did: bounds[did]
    q.CGDisplayCopyDisplayMode.side_effect = lambda did: did
    pixels = {10: (2880, 1800, 0.0), 20: (1920, 1080, 60.0), 30: (1280, 720, 60.0)}
    q.CGDisplayModeGetPixelWidth.side_effect = lambda m: pixels[m][0]
    q.CGDisplayModeGetPixelHeight.side_effect = lambda m: pixels[m][1]
    q.CGDisplayModeGetRefreshRate.side_effect = lambda m: pixels[m][2]

    builtin = Mock()
    builtin.deviceDescription.return_value = {"NSScreenNumber": 10}
    builtin.localizedName.return_value = "Built-in Retina Display"
    builtin.backingScaleFactor.return_value = 2.0
    # Bottom-left origin: dock=50 at bottom, menu bar=25 at top => height 825, y=50 => top-left y=25
    builtin.visibleFrame.return_value = rect(0, 50, 1440, 825)
    builtin.maximumFramesPerSecond.return_value = 120

    appkit = Mock()
    appkit.NSScreen.screens.return_value = [builtin]
    monkeypatch.setitem(sys.modules, "Quartz", q)
    monkeypatch.setitem(sys.modules, "AppKit", appkit)

    active = display.list_displays()
    assert [d["id"] for d in active] == ["10", "20"]
    assert active[0]["name"] == "Built-in Retina Display"
    assert active[0]["pixelWidth"] == 2880 and active[0]["pixelHeight"] == 1800
    assert active[0]["rect"] == {"x": 0, "y": 0, "width": 1440, "height": 900}
    assert active[0]["workRect"] == {"x": 0, "y": 25, "width": 1440, "height": 825}
    assert active[0]["hz"] == 120 and active[0]["scale"] == 2.0 and active[0]["isPrimary"] is True
    assert active[0]["avfoundationScreenIndex"] == 0
    assert active[1]["avfoundationScreenIndex"] == 1 and active[1]["attached"] is True

    all_online = display.list_displays(include_detached=True)
    assert [d["id"] for d in all_online] == ["10", "20", "30"]
    assert all_online[2]["attached"] is False and all_online[2]["avfoundationScreenIndex"] is None


@pytest.mark.skipif(sys.platform != "darwin", reason="requires the native AppKit pasteboard service on macOS")
def test_native_private_pasteboard(monkeypatch):
    from AppKit import NSPasteboard, NSPasteboardTypeString
    board = NSPasteboard.pasteboardWithUniqueName()
    try:
        monkeypatch.setattr(clipboard, "_pasteboard", lambda: (board, NSPasteboardTypeString))
        assert clipboard.set_clipboard("Mac 🚀")["ok"]
        assert clipboard.get_clipboard()["text"] == "Mac 🚀"
    finally:
        board.releaseGlobally()


@pytest.mark.skipif(sys.platform != "darwin", reason="requires CoreGraphics and the macOS TCC database")
def test_native_display_and_permissions():
    permissions = tcc_darwin.read_permissions()
    assert all(type(value) is bool for value in permissions.values())
    displays = display.list_displays()
    if not displays:
        pytest.skip("no active displays in this macOS WindowServer session")
    for index, screen in enumerate(displays):
        assert screen["cgDisplayId"] == int(screen["id"])
        assert screen["avfoundationScreenIndex"] == index
        assert screen["pixelWidth"] > 0 and screen["rect"]["width"] > 0


@pytest.mark.skipif(sys.platform != "darwin", reason="requires the macOS Quartz event and PyObjC APIs")
def test_native_event_marshalling(monkeypatch):
    import Quartz as q

    # Retain native events for inspection without posting anything to the desktop.
    posted = []
    monkeypatch.setattr(q, "CGEventPost", lambda tap, event: posted.append(event))
    monkeypatch.setattr(q, "CGPreflightPostEventAccess", lambda: True)
    inj = InputInjector()
    inj.inject_key({"textUtf8": "a🚀"})
    length, text = q.CGEventKeyboardGetUnicodeString(posted[0], 8, None, None)
    assert length == 3 and text == "a🚀"
    inj.inject_mouse({"mode": "rel", "dx": -3, "dy": 4, "wheelY": 12})
    assert q.CGEventGetIntegerValueField(posted[-2], q.kCGMouseEventDeltaX) == -3
    assert q.CGEventGetType(posted[-1]) == q.kCGEventScrollWheel
