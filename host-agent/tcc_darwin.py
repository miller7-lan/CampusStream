"""Probe and explain macOS TCC screen, input-posting, and microphone grants."""

from __future__ import annotations

from typing import Any

PRIVACY_SETTINGS_URLS = {
    "screenCapture": (
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
        "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture",
    ),
    "postEvent": (
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    ),
    "microphone": (
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
    ),
}

PRIVACY_SETTINGS_LABELS_ZH = {
    "screenCapture": "系统设置 → 隐私与安全性 → 屏幕录制（或「屏幕与系统音频录制」）",
    "postEvent": "系统设置 → 隐私与安全性 → 辅助功能",
    "microphone": "系统设置 → 隐私与安全性 → 麦克风",
}


def read_permissions() -> dict[str, bool]:
    import Quartz
    return {
        "screenCapture": bool(Quartz.CGPreflightScreenCaptureAccess()),
        "postEvent": bool(Quartz.CGPreflightPostEventAccess()),
    }


def request_permissions() -> dict[str, bool]:
    import Quartz
    Quartz.CGRequestPostEventAccess()
    Quartz.CGRequestScreenCaptureAccess()
    return read_permissions()


def request_missing_permissions() -> dict[str, bool]:
    import Quartz
    perms = read_permissions()
    if not perms["screenCapture"]:
        Quartz.CGRequestScreenCaptureAccess()
    if not perms["postEvent"]:
        Quartz.CGRequestPostEventAccess()
    return read_permissions()


def build_tcc_status_payload(
    permissions: dict[str, bool] | None = None,
    *,
    denied_binaries: list[dict[str, str]] | None = None,
    binaries: dict[str, str] | None = None,
) -> dict[str, Any]:
    if permissions is not None:
        perms = dict(permissions)
    else:
        try:
            perms = read_permissions()
        except ImportError:
            perms = {"screenCapture": False, "postEvent": False}
    denied = [dict(item) for item in (denied_binaries or [])]
    settings_urls = {k: list(v) for k, v in PRIVACY_SETTINGS_URLS.items()}
    missing_keys = [k for k in ("screenCapture", "postEvent") if not perms.get(k, True)]
    for item in denied:
        perm = item.get("permission")
        if perm and perm not in missing_keys:
            missing_keys.append(perm)

    hints: list[str] = []
    for key in ("screenCapture", "postEvent", "microphone"):
        if key not in missing_keys:
            continue
        paths = [d["path"] for d in denied if d.get("permission") == key and d.get("path")]
        target = f"（需要授权的可执行文件: {', '.join(paths)}）" if paths else ""
        if key == "screenCapture":
            hints.append(
                f"缺少「屏幕录制」权限{target}：请打开「{PRIVACY_SETTINGS_LABELS_ZH[key]}」，勾选对应程序后重新打开本应用。"
            )
        elif key == "postEvent":
            hints.append(
                f"缺少「辅助功能」权限{target}：请打开「{PRIVACY_SETTINGS_LABELS_ZH[key]}」，勾选对应程序后重新打开本应用。"
            )
        elif key == "microphone":
            hints.append(
                f"缺少「麦克风」权限{target}：请打开「{PRIVACY_SETTINGS_LABELS_ZH[key]}」，勾选对应程序后重新打开本应用。"
            )

    payload: dict[str, Any] = {
        "screenCapture": bool(perms.get("screenCapture", False)),
        "postEvent": bool(perms.get("postEvent", False)),
        "settingsUrls": settings_urls,
        "settingsLabelsZh": dict(PRIVACY_SETTINGS_LABELS_ZH),
        "deniedBinaries": denied,
        "missingPermissions": missing_keys,
        "messageZh": "\n".join(hints),
    }
    if binaries:
        payload["binaries"] = dict(binaries)
    return payload


def format_permission_error(
    permission: str,
    *,
    binary_path: str | None = None,
    reason: str | None = None,
) -> str:
    label_zh = PRIVACY_SETTINGS_LABELS_ZH.get(permission, PRIVACY_SETTINGS_LABELS_ZH["screenCapture"])
    urls = PRIVACY_SETTINGS_URLS.get(permission, ())
    url_hint = f" ({urls[0]})" if urls else ""
    binary_hint = f" Binary: {binary_path}." if binary_path else ""
    reason_hint = f" Detail: {reason}" if reason else ""
    if permission == "postEvent":
        return (
            f"请打开「{label_zh}」允许此程序控制电脑，然后重新打开应用。"
            f" Allow this host to post input events in Privacy & Security -> Accessibility, then reopen it.{binary_hint}{url_hint}{reason_hint}"
        )
    if permission == "microphone":
        return (
            f"请打开「{label_zh}」允许访问麦克风，然后重新打开应用。"
            f" Allow Microphone access in Privacy & Security -> Microphone, then reopen it.{binary_hint}{url_hint}{reason_hint}"
        )
    return (
        f"请打开「{label_zh}」勾选允许屏幕录制，然后重新打开应用。"
        f" Allow Screen Recording in Privacy & Security -> Screen Recording, then reopen it.{binary_hint}{url_hint}{reason_hint}"
    )
