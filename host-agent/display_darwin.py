"""Quartz display identity, capture dimensions in pixels and event geometry in points."""

def _ids(enumerate_displays):
    capacity = 8
    while True:
        error, ids, count = enumerate_displays(capacity, None, None)
        if error:
            raise RuntimeError(f"CoreGraphics display enumeration failed ({error})")
        if count < capacity:
            return list(ids[:count])
        capacity *= 2


def _rect(frame):
    return {"x": int(frame.origin.x), "y": int(frame.origin.y),
            "width": int(frame.size.width), "height": int(frame.size.height)}


def list_displays(include_detached: bool = False) -> list[dict]:
    import Quartz as q
    from AppKit import NSScreen

    active = _ids(q.CGGetActiveDisplayList)
    screens = {int(s.deviceDescription()["NSScreenNumber"]): s for s in NSScreen.screens()}
    primary = q.CGMainDisplayID()
    main_height = q.CGDisplayBounds(primary).size.height
    displays = []
    for display_id in (_ids(q.CGGetOnlineDisplayList) if include_detached else active):
        rect = _rect(q.CGDisplayBounds(display_id))
        mode = q.CGDisplayCopyDisplayMode(display_id)
        width = q.CGDisplayModeGetPixelWidth(mode) if mode else q.CGDisplayPixelsWide(display_id)
        height = q.CGDisplayModeGetPixelHeight(mode) if mode else q.CGDisplayPixelsHigh(display_id)
        hz = q.CGDisplayModeGetRefreshRate(mode) if mode else 0
        screen = screens.get(display_id)
        work = rect.copy()
        scale = width / max(1, rect["width"])
        name = f"Display {display_id}"
        if screen is not None:
            name = str(screen.localizedName())
            scale = screen.backingScaleFactor()
            work = _rect(screen.visibleFrame())
            # NSScreen uses the bottom left of the primary screen.
            work["y"] = int(main_height - work["y"] - work["height"])
            if hz == 0 and hasattr(screen, "maximumFramesPerSecond"):
                hz = screen.maximumFramesPerSecond()
        displays.append({
            "id": str(display_id), "cgDisplayId": display_id, "name": name, "rect": rect,
            "workRect": work, "pixelWidth": int(width), "pixelHeight": int(height),
            "dpi": round(96 * scale), "scale": scale, "hz": round(hz), "hzExact": hz,
            "isPrimary": display_id == primary, "attached": display_id in active,
            "adapterName": "CoreGraphics", "dxgiAdapterIdx": None, "ddagrabOutputIdx": None,
            "avfoundationScreenIndex": active.index(display_id) if display_id in active else None,
        })
    return displays


def get_display_by_id(display_id: str | None = None) -> dict:
    displays = list_displays()
    if not displays:
        raise RuntimeError("No active attached displays found")
    if not display_id:
        return next((d for d in displays if d["isPrimary"]), displays[0])
    for display in displays:
        if display["id"] == str(display_id).strip():
            return display
    raise KeyError(f"Display '{display_id}' not found among active displays")


def get_virtual_screen_rect() -> dict[str, int]:
    rects = [d["rect"] for d in list_displays()]
    if not rects:
        raise RuntimeError("No active attached displays found")
    x = min(r["x"] for r in rects)
    y = min(r["y"] for r in rects)
    return {"x": x, "y": y,
            "width": max(r["x"] + r["width"] for r in rects) - x,
            "height": max(r["y"] + r["height"] for r in rects) - y}
