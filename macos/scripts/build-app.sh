#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MACOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
DIST_DIR="${MACOS_DIR}/dist"
APP_NAME="Anchor"
BUNDLE_ID="dev.sayori.anchor"
APP_DIR="${DIST_DIR}/${APP_NAME}.app"
INSTALL_MODE=0
DMG_MODE=0
BUILD_CONFIG="release"

for arg in "$@"; do
  case "$arg" in
    --install)
      INSTALL_MODE=1
      ;;
    --dmg)
      DMG_MODE=1
      ;;
    --debug)
      BUILD_CONFIG="debug"
      ;;
    --release)
      BUILD_CONFIG="release"
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      echo "Usage: $0 [--debug|--release] [--install] [--dmg]" >&2
      exit 1
      ;;
  esac
done

SDK_PATH="${SDKROOT:-/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk}"
if [[ ! -d "${SDK_PATH}" ]]; then
  echo "SDK not found at ${SDK_PATH}; falling back to xcrun --show-sdk-path" >&2
  SDK_PATH="$(xcrun --show-sdk-path)"
fi

echo "==> Building ${APP_NAME} (${BUILD_CONFIG}) with SDK ${SDK_PATH}"
(
  cd "${MACOS_DIR}"
  SDKROOT="${SDK_PATH}" swift build -c "${BUILD_CONFIG}" --product AnchorApp
)

BIN_DIR="$(cd "${MACOS_DIR}" && SDKROOT="${SDK_PATH}" swift build -c "${BUILD_CONFIG}" --show-bin-path)"
BIN_PATH="${BIN_DIR}/AnchorApp"
if [[ ! -x "${BIN_PATH}" ]]; then
  echo "Built binary not found at ${BIN_PATH}" >&2
  exit 1
fi

echo "==> Assembling ${APP_DIR}"
rm -rf "${APP_DIR}"
mkdir -p "${APP_DIR}/Contents/MacOS" "${APP_DIR}/Contents/Resources"
cp "${BIN_PATH}" "${APP_DIR}/Contents/MacOS/${APP_NAME}"
chmod +x "${APP_DIR}/Contents/MacOS/${APP_NAME}"

# Render crisp vector Anchor icon to .icns using AppKit/CoreGraphics + iconutil
TMP_ICON_DIR="$(mktemp -d)"
trap 'rm -rf "${TMP_ICON_DIR}"' EXIT
ICONSET_DIR="${TMP_ICON_DIR}/AppIcon.iconset"
mkdir -p "${ICONSET_DIR}"

SDKROOT="${SDK_PATH}" swift - "${ICONSET_DIR}" <<'SWIFT'
import AppKit
import Foundation

let outDir = CommandLine.arguments[1]
let sizes: [(Int, String)] = [
    (16, "icon_16x16.png"),
    (32, "icon_16x16@2x.png"),
    (32, "icon_32x32.png"),
    (64, "icon_32x32@2x.png"),
    (128, "icon_128x128.png"),
    (256, "icon_128x128@2x.png"),
    (256, "icon_256x256.png"),
    (512, "icon_256x256@2x.png"),
    (512, "icon_512x512.png"),
    (1024, "icon_512x512@2x.png"),
]

func renderIcon(px: Int) -> Data {
    let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: px,
        pixelsHigh: px,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    )!
    rep.size = NSSize(width: px, height: px)
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: rep)

    let s = CGFloat(px)
    let inset = s * 0.08
    let bgRect = NSRect(x: inset, y: inset, width: s - inset * 2, height: s - inset * 2)
    let radius = bgRect.width * 0.24
    let bgPath = NSBezierPath(roundedRect: bgRect, xRadius: radius, yRadius: radius)

    let gradient = NSGradient(
        starting: NSColor(srgbRed: 0.12, green: 0.14, blue: 0.19, alpha: 1.0),
        ending: NSColor(srgbRed: 0.20, green: 0.23, blue: 0.30, alpha: 1.0)
    )!
    gradient.draw(in: bgPath, angle: 90)

    NSColor(white: 1.0, alpha: 0.16).setStroke()
    bgPath.lineWidth = max(1, s * 0.014)
    bgPath.stroke()

    NSColor(srgbRed: 0.96, green: 0.97, blue: 0.99, alpha: 1.0).setStroke()
    let lineW = max(1.6, s * 0.068)

    let ringR = s * 0.082
    let ringRect = NSRect(x: s * 0.5 - ringR, y: s * 0.68 - ringR, width: ringR * 2, height: ringR * 2)
    let ring = NSBezierPath(ovalIn: ringRect)
    ring.lineWidth = lineW
    ring.stroke()

    let shaft = NSBezierPath()
    shaft.lineWidth = lineW
    shaft.lineCapStyle = .round
    shaft.move(to: NSPoint(x: s * 0.5, y: s * 0.68 - ringR))
    shaft.line(to: NSPoint(x: s * 0.5, y: s * 0.24))
    shaft.move(to: NSPoint(x: s * 0.35, y: s * 0.54))
    shaft.line(to: NSPoint(x: s * 0.65, y: s * 0.54))
    shaft.stroke()

    let fluke = NSBezierPath()
    fluke.lineWidth = lineW
    fluke.lineCapStyle = .round
    fluke.lineJoinStyle = .round
    fluke.move(to: NSPoint(x: s * 0.24, y: s * 0.42))
    fluke.curve(
        to: NSPoint(x: s * 0.5, y: s * 0.24),
        controlPoint1: NSPoint(x: s * 0.28, y: s * 0.25),
        controlPoint2: NSPoint(x: s * 0.40, y: s * 0.24)
    )
    fluke.curve(
        to: NSPoint(x: s * 0.76, y: s * 0.42),
        controlPoint1: NSPoint(x: s * 0.60, y: s * 0.24),
        controlPoint2: NSPoint(x: s * 0.72, y: s * 0.25)
    )
    fluke.stroke()

    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])!
}

for (px, filename) in sizes {
    let url = URL(fileURLWithPath: outDir).appendingPathComponent(filename)
    try renderIcon(px: px).write(to: url)
}
SWIFT

if command -v iconutil >/dev/null 2>&1; then
  iconutil -c icns "${ICONSET_DIR}" -o "${APP_DIR}/Contents/Resources/AppIcon.icns"
fi

cat > "${APP_DIR}/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>${APP_NAME}</string>
  <key>CFBundleExecutable</key>
  <string>${APP_NAME}</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>CFBundleIdentifier</key>
  <string>${BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>${APP_NAME}</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.2.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSMinimumSystemVersion</key>
  <string>14.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSSupportsAutomaticGraphicsSwitching</key>
  <true/>
  <key>NSAppTransportSecurity</key>
  <dict>
    <key>NSAllowsLocalNetworking</key>
    <true/>
  </dict>
</dict>
</plist>
EOF

echo "==> Ad-hoc signing ${APP_DIR}"
codesign --force --deep --sign - "${APP_DIR}"
codesign --verify --deep --strict "${APP_DIR}"

echo "==> Built ${APP_DIR}"

if [[ "${INSTALL_MODE}" -eq 1 ]]; then
  mkdir -p "${HOME}/Applications"
  rm -rf "${HOME}/Applications/${APP_NAME}.app"
  cp -R "${APP_DIR}" "${HOME}/Applications/${APP_NAME}.app"
  echo "==> Installed to ${HOME}/Applications/${APP_NAME}.app"
fi

if [[ "${DMG_MODE}" -eq 1 ]]; then
  "${SCRIPT_DIR}/build-dmg.sh"
fi
