#!/usr/bin/env bash
set -euo pipefail

workdir=$(mktemp -d)
mountpoint="$workdir/mount"
pid=
mounted=false
cleanup() {
  if [[ -n "$pid" ]]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  if [[ "$mounted" == true ]]; then
    hdiutil detach "$mountpoint" || return
  fi
  rm -rf -- "$workdir"
}
trap cleanup EXIT

mkdir "$mountpoint"
hdiutil attach -nobrowse -readonly -mountpoint "$mountpoint" "$1"
mounted=true

app="$mountpoint/AmneziaWG Manager.app"
executable=$(plutil -extract CFBundleExecutable raw "$app/Contents/Info.plist")
binary="$app/Contents/MacOS/$executable"
lipo -verify_arch arm64 x86_64 "$binary"

"$binary" >"$workdir/app.log" 2>&1 &
pid=$!

if swift - "$pid" <<'SWIFT'
import CoreGraphics
import Darwin
import Foundation

guard let pid = Int32(CommandLine.arguments[1]) else { exit(EXIT_FAILURE) }
for _ in 0..<30 {
    guard kill(pid, 0) == 0 else { break }
    let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String: Any]] ?? []
    let visible = windows.contains { window in
        window[kCGWindowOwnerPID as String] as? Int32 == pid &&
        window[kCGWindowLayer as String] as? Int == 0
    }
    if visible {
        print("AmneziaWG Manager window is visible")
        exit(EXIT_SUCCESS)
    }
    Thread.sleep(forTimeInterval: 1)
}
exit(EXIT_FAILURE)
SWIFT
then
  exit 0
fi

echo "AmneziaWG Manager did not open a window" >&2
cat "$workdir/app.log" >&2
exit 1
