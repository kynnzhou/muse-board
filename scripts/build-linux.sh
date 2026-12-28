#!/usr/bin/env bash
# Experimental native Linux x64 build. See cli/README.md for system dependencies.
set -euo pipefail
cd -- "$(dirname -- "$0")/.."

if [[ $(uname -s) != Linux || $(uname -m) != x86_64 ]]; then
  echo 'This build requires Linux x86_64.' >&2
  exit 1
fi
for tool in node npm rustc cargo pkg-config dpkg-deb file; do
  command -v "$tool" >/dev/null || { echo "Missing build tool: $tool" >&2; exit 1; }
done
node -e 'const [major, minor] = process.versions.node.split(".").map(Number); if (major !== 22 || minor < 18) { console.error("Use Node 22.18+ (22.x)"); process.exit(1); }'
pkg-config --print-errors --exists webkit2gtk-4.1 gtk+-3.0 openssl

npm ci --no-audit --no-fund
node --experimental-strip-types --test tests/*.test.mjs
# Tauri runs the configured frontend build. Override the desktop dmg/nsis targets locally.
npm run tauri -- build --ci --bundles deb,appimage -- --locked

bundle="${CARGO_TARGET_DIR:-src-tauri/target}/release/bundle"
# A previous release can still be present in a reused target directory.
version=$(node -p 'require("./package.json").version')
for deb in "$bundle"/deb/*_"${version}"_amd64.deb; do
  [[ -s $deb && $(dpkg-deb -f "$deb" Architecture) == amd64 ]] || { echo "Missing or invalid package: $deb" >&2; exit 1; }
  ls -lh -- "$deb"
done
for image in "$bundle"/appimage/*_"${version}"_amd64.AppImage; do
  [[ -x $image && $(LC_ALL=C file -b "$image") == *'ELF 64-bit'*'x86-64'* ]] || { echo "Missing or invalid AppImage: $image" >&2; exit 1; }
  ls -lh -- "$image"
done
