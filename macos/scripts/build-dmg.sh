#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MACOS_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
DIST_DIR="${MACOS_DIR}/dist"
APP_NAME="Anchor"
VOL_NAME="Anchor"
APP_DIR="${DIST_DIR}/${APP_NAME}.app"
DMG_OUT="${DIST_DIR}/${APP_NAME}.dmg"
REBUILD=0
BUILD_CONFIG="release"

for arg in "$@"; do
  case "$arg" in
    --rebuild)
      REBUILD=1
      ;;
    --debug)
      BUILD_CONFIG="debug"
      REBUILD=1
      ;;
    --release)
      BUILD_CONFIG="release"
      ;;
    *)
      echo "Unknown argument: $arg" >&2
      echo "Usage: $0 [--rebuild] [--debug|--release]" >&2
      exit 1
      ;;
  esac
done

SDK_PATH="${SDKROOT:-/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk}"
if [[ ! -d "${SDK_PATH}" ]]; then
  SDK_PATH="$(xcrun --show-sdk-path)"
fi

if [[ "${REBUILD}" -eq 1 || ! -d "${APP_DIR}" ]]; then
  "${SCRIPT_DIR}/build-app.sh" "--${BUILD_CONFIG}"
fi

APP_VERSION="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "${APP_DIR}/Contents/Info.plist" 2>/dev/null || echo "0.2.0")"

TMP_DIR="$(mktemp -d)"
MOUNT_POINT=""
cleanup() {
  if [[ -n "${MOUNT_POINT}" && -d "${MOUNT_POINT}" ]]; then
    hdiutil detach "${MOUNT_POINT}" -quiet -force >/dev/null 2>&1 || true
  fi
  rm -rf "${TMP_DIR}"
}
trap cleanup EXIT

STAGING_DIR="${TMP_DIR}/staging"
BG_DIR="${STAGING_DIR}/.background"
mkdir -p "${BG_DIR}"

echo "==> Rendering Retina DMG background (${APP_NAME} v${APP_VERSION})"
SDKROOT="${SDK_PATH}" swift - "${TMP_DIR}" "${APP_VERSION}" <<'SWIFT'
import AppKit
import Foundation

let outDir = CommandLine.arguments[1]
let version = CommandLine.arguments[2]

func renderBackground(scale: Int) -> Data {
    let wPt: CGFloat = 660
    let hPt: CGFloat = 400
    let wPx = Int(wPt) * scale
    let hPx = Int(hPt) * scale

    let rep = NSBitmapImageRep(
        bitmapDataPlanes: nil,
        pixelsWide: wPx,
        pixelsHigh: hPx,
        bitsPerSample: 8,
        samplesPerPixel: 4,
        hasAlpha: true,
        isPlanar: false,
        colorSpaceName: .deviceRGB,
        bytesPerRow: 0,
        bitsPerPixel: 0
    )!
    rep.size = NSSize(width: wPt, height: hPt)

    NSGraphicsContext.saveGraphicsState()
    let ctx = NSGraphicsContext(bitmapImageRep: rep)!
    ctx.imageInterpolation = .high
    NSGraphicsContext.current = ctx

    let canvas = NSRect(x: 0, y: 0, width: wPt, height: hPt)
    let bgGradient = NSGradient(
        starting: NSColor(srgbRed: 0.980, green: 0.982, blue: 0.986, alpha: 1.0),
        ending: NSColor(srgbRed: 0.941, green: 0.946, blue: 0.956, alpha: 1.0)
    )!
    bgGradient.draw(in: canvas, angle: -90)

    // Subtle top ambient sheen
    let sheen = NSGradient(
        starting: NSColor(white: 1.0, alpha: 0.72),
        ending: NSColor(white: 1.0, alpha: 0.0)
    )!
    sheen.draw(in: NSRect(x: 0, y: hPt * 0.52, width: wPt, height: hPt * 0.48), angle: -90)

    // Top-center minimalist header: small Anchor mark + wordmark + quiet install hint
    let headerY: CGFloat = 330
    let titleAttrs: [NSAttributedString.Key: Any] = [
        .font: NSFont.systemFont(ofSize: 22, weight: .semibold),
        .foregroundColor: NSColor(srgbRed: 0.11, green: 0.12, blue: 0.15, alpha: 1.0),
        .kern: -0.35,
    ]
    let titleStr = NSAttributedString(string: "Anchor", attributes: titleAttrs)
    let titleSize = titleStr.size()
    let markSize: CGFloat = 18
    let markGap: CGFloat = 8
    let headerTotalW = markSize + markGap + titleSize.width
    let headerStartX = (wPt - headerTotalW) * 0.5

    // Vector Anchor mark beside wordmark
    let mx = headerStartX
    let my = headerY + (titleSize.height - markSize) * 0.5 - 1
    NSColor(srgbRed: 0.13, green: 0.15, blue: 0.19, alpha: 0.92).setStroke()
    let ring = NSBezierPath(ovalIn: NSRect(x: mx + 6.5, y: my + 12.2, width: 5.0, height: 5.0))
    ring.lineWidth = 1.6
    ring.stroke()
    let shaft = NSBezierPath()
    shaft.lineWidth = 1.6
    shaft.lineCapStyle = .round
    shaft.move(to: NSPoint(x: mx + 9.0, y: my + 12.2))
    shaft.line(to: NSPoint(x: mx + 9.0, y: my + 2.2))
    shaft.move(to: NSPoint(x: mx + 5.6, y: my + 9.4))
    shaft.line(to: NSPoint(x: mx + 12.4, y: my + 9.4))
    shaft.stroke()
    let fluke = NSBezierPath()
    fluke.lineWidth = 1.7
    fluke.lineCapStyle = .round
    fluke.lineJoinStyle = .round
    fluke.move(to: NSPoint(x: mx + 3.2, y: my + 6.0))
    fluke.curve(
        to: NSPoint(x: mx + 9.0, y: my + 2.2),
        controlPoint1: NSPoint(x: mx + 4.0, y: my + 2.6),
        controlPoint2: NSPoint(x: mx + 6.8, y: my + 2.2)
    )
    fluke.curve(
        to: NSPoint(x: mx + 14.8, y: my + 6.0),
        controlPoint1: NSPoint(x: mx + 11.2, y: my + 2.2),
        controlPoint2: NSPoint(x: mx + 14.0, y: my + 2.6)
    )
    fluke.stroke()

    titleStr.draw(at: NSPoint(x: headerStartX + markSize + markGap, y: headerY))

    let subtitleAttrs: [NSAttributedString.Key: Any] = [
        .font: NSFont.systemFont(ofSize: 12.5, weight: .regular),
        .foregroundColor: NSColor(srgbRed: 0.42, green: 0.45, blue: 0.50, alpha: 1.0),
    ]
    let subtitleStr = NSAttributedString(string: "将 Anchor 拖入 Applications 即可安装", attributes: subtitleAttrs)
    let subtitleSize = subtitleStr.size()
    subtitleStr.draw(at: NSPoint(x: (wPt - subtitleSize.width) * 0.5, y: 304))

    // Two quiet translucent drop-well cards framing both the 96pt Finder icon (top-left y=200) and its label below it:
    // Top-left y=134..284 (150pt tall) -> AppKit bottom-left y = 400 - 284 = 116; arrow aligns with icon center (y=200).
    let iconCenterY: CGFloat = 200
    let wellW: CGFloat = 152
    let wellH: CGFloat = 152
    let wellBottomY: CGFloat = 116
    let leftWell = NSRect(x: 190 - wellW * 0.5, y: wellBottomY, width: wellW, height: wellH)
    let rightWell = NSRect(x: 470 - wellW * 0.5, y: wellBottomY, width: wellW, height: wellH)

    for (idx, rect) in [leftWell, rightWell].enumerated() {
        let path = NSBezierPath(roundedRect: rect, xRadius: 28, yRadius: 28)
        NSColor(white: 1.0, alpha: idx == 0 ? 0.62 : 0.44).setFill()
        path.fill()
        NSColor(srgbRed: 0.12, green: 0.14, blue: 0.18, alpha: idx == 0 ? 0.08 : 0.13).setStroke()
        path.lineWidth = 1.0
        if idx == 1 {
            path.setLineDash([4.5, 4.0], count: 2, phase: 0)
        }
        path.stroke()
    }

    // Minimalist horizontal transfer arrow centered between the two icons
    let arrowStartX: CGFloat = 294
    let arrowEndX: CGFloat = 366
    let arrowY: CGFloat = iconCenterY
    let arrowColor = NSColor(srgbRed: 0.50, green: 0.53, blue: 0.59, alpha: 0.85)
    arrowColor.setStroke()

    let arrow = NSBezierPath()
    arrow.lineWidth = 1.8
    arrow.lineCapStyle = .round
    arrow.lineJoinStyle = .round
    arrow.move(to: NSPoint(x: arrowStartX, y: arrowY))
    arrow.line(to: NSPoint(x: arrowEndX, y: arrowY))
    arrow.move(to: NSPoint(x: arrowEndX - 8, y: arrowY + 7))
    arrow.line(to: NSPoint(x: arrowEndX, y: arrowY))
    arrow.line(to: NSPoint(x: arrowEndX - 8, y: arrowY - 7))
    arrow.stroke()

    // Quiet footer metadata
    let footerAttrs: [NSAttributedString.Key: Any] = [
        .font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .regular),
        .foregroundColor: NSColor(srgbRed: 0.58, green: 0.61, blue: 0.66, alpha: 1.0),
    ]
    let footerStr = NSAttributedString(string: "Anchor for macOS · v\(version)", attributes: footerAttrs)
    let footerSize = footerStr.size()
    footerStr.draw(at: NSPoint(x: (wPt - footerSize.width) * 0.5, y: 26))

    NSGraphicsContext.restoreGraphicsState()
    return rep.representation(using: .png, properties: [:])!
}

try renderBackground(scale: 1).write(to: URL(fileURLWithPath: "\(outDir)/bg_1x.png"))
try renderBackground(scale: 2).write(to: URL(fileURLWithPath: "\(outDir)/bg_2x.png"))
SWIFT

tiffutil -cathidpicheck "${TMP_DIR}/bg_1x.png" "${TMP_DIR}/bg_2x.png" -out "${BG_DIR}/background.tiff" >/dev/null
cp -R "${APP_DIR}" "${STAGING_DIR}/${APP_NAME}.app"
ln -s /Applications "${STAGING_DIR}/Applications"

if [[ -f "${APP_DIR}/Contents/Resources/AppIcon.icns" ]]; then
  cp "${APP_DIR}/Contents/Resources/AppIcon.icns" "${STAGING_DIR}/.VolumeIcon.icns"
fi

RW_DMG="${TMP_DIR}/${APP_NAME}-rw.dmg"
echo "==> Creating temporary read-write DMG"
hdiutil create \
  -srcfolder "${STAGING_DIR}" \
  -volname "${VOL_NAME}" \
  -fs HFS+ \
  -fsargs "-c c=64,a=16,e=16" \
  -format UDRW \
  -size 80m \
  "${RW_DMG}" >/dev/null

echo "==> Mounting writable DMG to configure Finder layout"
ATTACH_OUT="$(hdiutil attach -readwrite -noverify -noautoopen "${RW_DMG}")"
MOUNT_POINT="$(echo "${ATTACH_OUT}" | awk '/\/Volumes\// {print substr($0, index($0, "/Volumes/"))}' | tail -n 1)"
if [[ -z "${MOUNT_POINT}" || ! -d "${MOUNT_POINT}" ]]; then
  echo "Failed to determine DMG mount point" >&2
  exit 1
fi

if command -v SetFile >/dev/null 2>&1 && [[ -f "${MOUNT_POINT}/.VolumeIcon.icns" ]]; then
  SetFile -c icnC "${MOUNT_POINT}/.VolumeIcon.icns" || true
  SetFile -a C "${MOUNT_POINT}" || true
fi

if osascript <<EOF
tell application "Finder"
  tell disk "${VOL_NAME}"
    open
    set current view of container window to icon view
    set toolbar visible of container window to false
    set statusbar visible of container window to false
    set bounds of container window to {240, 180, 900, 608}
    set viewOptions to the icon view options of container window
    set arrangement of viewOptions to not arranged
    set icon size of viewOptions to 96
    set text size of viewOptions to 13
    set background picture of viewOptions to file ".background:background.tiff"
    set position of item "${APP_NAME}.app" of container window to {190, 200}
    set position of item "Applications" of container window to {470, 200}
    close
    open
    update without registering applications
    delay 1
    close
  end tell
end tell
EOF
then
  echo "==> Finder window layout applied"
else
  echo "warning: Finder AppleScript layout skipped (Automation permission unavailable); DMG still contains background & Applications link." >&2
fi

chmod -Rf go-w "${MOUNT_POINT}" >/dev/null 2>&1 || true
sync
hdiutil detach "${MOUNT_POINT}" -quiet
MOUNT_POINT=""

echo "==> Compressing final read-only DMG: ${DMG_OUT}"
rm -f "${DMG_OUT}"
hdiutil convert "${RW_DMG}" -format UDZO -imagekey zlib-level=9 -o "${DMG_OUT}" >/dev/null
hdiutil verify "${DMG_OUT}" >/dev/null

ls -lh "${DMG_OUT}"
echo "==> Built ${DMG_OUT}"
