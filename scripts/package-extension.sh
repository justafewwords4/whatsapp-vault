#!/usr/bin/env bash
# package-extension.sh — Builds a clean Chrome Web Store submission ZIP

set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

VERSION="$(node -p "require('./manifest.json').version")"
OUTPUT="chatvault-v${VERSION}.zip"

rm -f "$OUTPUT"

zip -r "$OUTPUT" \
  manifest.json \
  _locales \
  icons \
  background \
  content \
  lib \
  sidepanel \
  viewer \
  -x "*.DS_Store" \
  -x "*Thumbs.db" \
  -x "*.map"

echo "Packaged: ${ROOT_DIR}/${OUTPUT} ($(du -h "$OUTPUT" | cut -f1))"
echo "Contents:"
unzip -l "$OUTPUT"
