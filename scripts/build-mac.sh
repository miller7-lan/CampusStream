#!/usr/bin/env bash
# One-click macOS arm64 DMG builder, ad-hoc signer, and verification runner.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "ERROR: scripts/build-mac.sh must run on macOS." >&2
  exit 1
fi

ARCH="${DARWIN_ARCH:-arm64}"
if [[ "$ARCH" != "arm64" ]]; then
  echo "ERROR: Expected arm64 target arch, got '$ARCH'." >&2
  exit 1
fi

for cmd in node npm uv xcrun codesign hdiutil shasum otool install_name_tool lipo file; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "ERROR: Required macOS build tool missing: $cmd" >&2
    exit 1
  fi
done

echo "==> [1/6] Checking Node dependencies..."
if [[ ! -d "$ROOT_DIR/node_modules/ws" ]]; then
  npm ci
fi
if [[ ! -d "$ROOT_DIR/apps/windows-desktop/node_modules/electron-builder" ]]; then
  npm --prefix "$ROOT_DIR/apps/windows-desktop" ci
fi

echo "==> [2/6] Building arm64 native binaries into gitignored vendor/mac-native/..."
mkdir -p "$ROOT_DIR/vendor/mac-native"
DARWIN_ARCH="$ARCH" \
DARWIN_NET_OUT="vendor/mac-native/darwin_net.node" \
DARWIN_AUDIO_OUT="vendor/mac-native/system_audio" \
  node "$ROOT_DIR/scripts/build-native.cjs"

lipo -archs "$ROOT_DIR/vendor/mac-native/darwin_net.node" | grep -q "arm64"
lipo -archs "$ROOT_DIR/vendor/mac-native/system_audio" | grep -q "arm64"
codesign --force --sign - --timestamp=none "$ROOT_DIR/vendor/mac-native/darwin_net.node"
codesign --force --sign - --timestamp=none "$ROOT_DIR/vendor/mac-native/system_audio"

echo "==> [3/6] Preparing standalone arm64 Python runtime in vendor/python-darwin/..."
MANAGED_PY="$(cd /tmp && uv python find --managed-python 3.12 2>/dev/null || true)"
if [[ -z "$MANAGED_PY" ]]; then
  (cd /tmp && uv python install --managed-python 3.12)
  MANAGED_PY="$(cd /tmp && uv python find --managed-python 3.12)"
fi
if [[ -z "$MANAGED_PY" ]] || [[ ! -x "$MANAGED_PY" ]]; then
  echo "ERROR: Unable to locate managed standalone Python 3.12 via uv." >&2
  exit 1
fi
MANAGED_PY_REAL="$(python3 -c 'import os, sys; print(os.path.realpath(sys.argv[1]))' "$MANAGED_PY")"
MANAGED_ROOT="$(cd "$(dirname "$MANAGED_PY_REAL")/.." && pwd)"

PY_STAGE="$ROOT_DIR/vendor/python-darwin"
rm -rf "$PY_STAGE"
mkdir -p "$PY_STAGE"
cp -R "$MANAGED_ROOT"/. "$PY_STAGE"/

if ! lipo -archs "$PY_STAGE/bin/python3" | grep -q "arm64"; then
  echo "ERROR: Managed Python is not arm64: $PY_STAGE/bin/python3" >&2
  exit 1
fi

(
  cd "$PY_STAGE/bin"
  if [[ ! -e python ]]; then
    ln -sf python3 python
  fi
)

rm -f "$PY_STAGE"/lib/python*/EXTERNALLY-MANAGED
mkdir -p "$ROOT_DIR/dist/mac"
REQ_FILE="$ROOT_DIR/dist/mac/requirements-mac.txt"
if uv export --frozen --no-dev --no-hashes -o "$REQ_FILE" 2>/dev/null; then
  uv pip install --python "$PY_STAGE/bin/python3" --break-system-packages --no-cache -r "$REQ_FILE"
else
  uv pip install --python "$PY_STAGE/bin/python3" --break-system-packages --no-cache \
    "av>=19.0.2" "numpy>=2.0.0" "pyobjc-framework-Quartz>=10" "pyobjc-framework-Cocoa>=10" "psutil>=5.9.0"
fi
rm -f "$REQ_FILE"

# Trim test/GUI stdlib directories and bytecode caches to keep bundle lean and clean
find "$PY_STAGE/lib" -maxdepth 3 -type d \( -name "test" -o -name "idlelib" -o -name "tkinter" -o -name "turtledemo" \) -prune -exec rm -rf {} + 2>/dev/null || true
find "$PY_STAGE" -type d -name "__pycache__" -prune -exec rm -rf {} + 2>/dev/null || true
find "$PY_STAGE" -type f \( -name "*.pyc" -o -name "*.pyo" \) -delete 2>/dev/null || true

# Verify bundled Python runs completely isolated from Homebrew/system Python
env -i PATH="/usr/bin:/bin:/usr/sbin:/sbin" PYTHONNOUSERSITE=1 PYTHONDONTWRITEBYTECODE=1 \
  "$PY_STAGE/bin/python3" -c "import av, numpy, Quartz, Cocoa, psutil, ssl; print('Standalone Python OK:', av.__version__, numpy.__version__, ssl.OPENSSL_VERSION)"

echo "==> [4/6] Bundling standalone arm64 ffmpeg & ffprobe in vendor/ffmpeg-darwin/..."
FFMPEG_SRC="${FFMPEG_BIN:-$(command -v ffmpeg || true)}"
FFPROBE_SRC="${FFPROBE_BIN:-$(command -v ffprobe || true)}"
if [[ -z "$FFMPEG_SRC" || -z "$FFPROBE_SRC" ]]; then
  echo "ERROR: ffmpeg/ffprobe not found on PATH and FFMPEG_BIN/FFPROBE_BIN not set." >&2
  exit 1
fi
"$PY_STAGE/bin/python3" "$ROOT_DIR/scripts/bundle-mac-ffmpeg.py" \
  --ffmpeg "$FFMPEG_SRC" \
  --ffprobe "$FFPROBE_SRC" \
  --dest "$ROOT_DIR/vendor/ffmpeg-darwin"

env -i PATH="/usr/bin:/bin:/usr/sbin:/sbin" \
  "$ROOT_DIR/vendor/ffmpeg-darwin/bin/ffmpeg" -hide_banner -encoders | grep -q "h264_videotoolbox"

echo "==> [5/6] Building arm64 .app and .dmg via electron-builder (ad-hoc signed)..."
rm -rf "$ROOT_DIR/dist/mac"
mkdir -p "$ROOT_DIR/dist/mac"
CSC_IDENTITY_AUTO_DISCOVERY=false npm --prefix "$ROOT_DIR/apps/windows-desktop" run build:mac

DMG_PATH="$(find "$ROOT_DIR/dist/mac" -maxdepth 1 -type f -name 'CampusStream-*-arm64.dmg' | head -n 1)"
if [[ -z "$DMG_PATH" || ! -f "$DMG_PATH" ]]; then
  echo "ERROR: Expected arm64 DMG not produced in $ROOT_DIR/dist/mac" >&2
  exit 1
fi

SHA_FILE="$ROOT_DIR/dist/mac/SHA256SUMS.txt"
(
  cd "$ROOT_DIR/dist/mac"
  shasum -a 256 "$(basename "$DMG_PATH")" > SHA256SUMS.txt
)

echo "==> [6/6] Mounting DMG, verifying Info.plist, codesign, binaries, and app launch..."
MOUNT_DIR="$(mktemp -d /tmp/campusstream-dmg-verify.XXXXXX)"
cleanup() {
  hdiutil detach "$MOUNT_DIR" -force >/dev/null 2>&1 || true
  rmdir "$MOUNT_DIR" >/dev/null 2>&1 || true
}
trap cleanup EXIT

hdiutil attach "$DMG_PATH" -readonly -nobrowse -mountpoint "$MOUNT_DIR"
MOUNTED_APP="$MOUNT_DIR/CampusStream.app"
if [[ ! -d "$MOUNTED_APP" ]]; then
  echo "ERROR: Mounted DMG does not contain CampusStream.app" >&2
  exit 1
fi

codesign --verify --deep --strict --verbose=2 "$MOUNTED_APP"

PLIST="$MOUNTED_APP/Contents/Info.plist"
for key in NSScreenCaptureUsageDescription NSMicrophoneUsageDescription NSAccessibilityUsageDescription NSLocalNetworkUsageDescription; do
  val="$(/usr/libexec/PlistBuddy -c "Print :$key" "$PLIST")"
  if [[ -z "$val" ]]; then
    echo "ERROR: Missing Info.plist key: $key" >&2
    exit 1
  fi
  echo "Info.plist $key = $val"
done
bonjour="$(/usr/libexec/PlistBuddy -c "Print :NSBonjourServices" "$PLIST")"
if ! printf '%s' "$bonjour" | grep -q "_campusrdp._udp"; then
  echo "ERROR: Info.plist NSBonjourServices missing _campusrdp._udp: $bonjour" >&2
  exit 1
fi
echo "Info.plist NSBonjourServices includes _campusrdp._udp"

CORE_RES="$MOUNTED_APP/Contents/Resources/core"
for bin in \
  "$CORE_RES/network/native/darwin_net.node" \
  "$CORE_RES/host-agent/native/system_audio" \
  "$CORE_RES/vendor/ffmpeg/bin/ffmpeg" \
  "$CORE_RES/vendor/ffmpeg/bin/ffprobe" \
  "$CORE_RES/vendor/python/bin/python3"
do
  if [[ ! -e "$bin" ]]; then
    echo "ERROR: Missing bundled runtime file: $bin" >&2
    exit 1
  fi
  lipo -archs "$bin" | grep -q "arm64"
done

# Verify zero /opt/homebrew or /usr/local dynamic dependencies in bundled binaries
if otool -L \
  "$CORE_RES/network/native/darwin_net.node" \
  "$CORE_RES/host-agent/native/system_audio" \
  "$CORE_RES/vendor/ffmpeg/bin/ffmpeg" \
  "$CORE_RES/vendor/ffmpeg/bin/ffprobe" \
  "$CORE_RES/vendor/python/bin/python3" | grep -E "/opt/homebrew|/usr/local|/Users/" >/dev/null; then
  echo "ERROR: Found non-standalone Homebrew/local library references!" >&2
  exit 1
fi

# Verify standalone .app launch & smoke test in clean PATH (no Homebrew / system Python PATH)
APP_EXE="$MOUNTED_APP/Contents/MacOS/CampusStream"
APP_ARGS=()
if [[ "${CAMPUS_MAC_NO_SANDBOX:-0}" == "1" ]]; then
  APP_ARGS+=(--no-sandbox)
fi
echo "Running smoke test from mounted DMG..."
env -i PATH="/usr/bin:/bin:/usr/sbin:/sbin" HOME="$HOME" \
  "$APP_EXE" ${APP_ARGS[@]+"${APP_ARGS[@]}"} --smoke-test

echo "Verifying GUI launch from mounted DMG..."
env -i PATH="/usr/bin:/bin:/usr/sbin:/sbin" HOME="$HOME" \
  "$APP_EXE" ${APP_ARGS[@]+"${APP_ARGS[@]}"} >/dev/null 2>&1 &
APP_PID=$!
sleep 4
if ! kill -0 "$APP_PID" >/dev/null 2>&1; then
  echo "ERROR: CampusStream.app exited prematurely during GUI launch check!" >&2
  exit 1
fi
kill -TERM "$APP_PID" >/dev/null 2>&1 || true
wait "$APP_PID" >/dev/null 2>&1 || true

DMG_BYTES="$(stat -f%z "$DMG_PATH")"
DMG_HUMAN="$(du -sh "$DMG_PATH" | awk '{print $1}')"
DMG_SHA256="$(awk '{print $1}' "$SHA_FILE")"

echo ""
echo "========================================"
echo "macOS arm64 DMG build & verification OK!"
echo "DMG path:   $DMG_PATH"
echo "DMG size:   $DMG_HUMAN ($DMG_BYTES bytes)"
echo "SHA256:     $DMG_SHA256"
echo "SHA256SUMS: $SHA_FILE"
echo "========================================"
