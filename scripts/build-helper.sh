#!/usr/bin/env bash
# Cross-compile the bundled lightweight Go helper for Linux amd64/arm64.
# The helper is a single small binary with no Node runtime requirement on the
# remote host. macOS helpers are intentionally out of scope (see README).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SRC="$ROOT/native/dsh-helper"
OUT="$ROOT/bin"

command -v go >/dev/null 2>&1 || { echo "go toolchain required" >&2; exit 1; }
mkdir -p "$OUT"

build() {
  local goos="$1" goarch="$2" name="$3"
  echo "building $name ($goos/$goarch)..."
  (cd "$SRC" && GOOS="$goos" GOARCH="$goarch" CGO_ENABLED=0 go build -trimpath -ldflags='-s -w' -o "$OUT/$name" .)
  chmod 755 "$OUT/$name"
  local hash
  hash="$(shasum -a 256 "$OUT/$name" | awk '{print $1}')"
  echo "  $name sha256=$hash"
}

build linux amd64 dsh-helper-linux-amd64
build linux arm64 dsh-helper-linux-arm64

echo
echo "Update bin/metadata.json with the printed digests, then commit the binaries."
