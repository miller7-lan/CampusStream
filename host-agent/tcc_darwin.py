"""Probe the host process' screen and event-posting grants without prompting."""

PRIVACY_SETTINGS_URLS = {
    "screenCapture": (
        "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
        "x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?Privacy_ScreenCapture",
    ),
    "postEvent": (
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
    ),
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
