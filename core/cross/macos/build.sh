#!/usr/bin/env bash
# Cross-compiles door for macOS without a Mac or the Apple SDK.
# Usage: build.sh x86_64|aarch64  (Intel or Apple Silicon, see `uname -m` on the Mac: arm64 means aarch64)
# Needs zig, cargo-zigbuild and `rustup target add <arch>-apple-darwin`.
#
# zig brings libSystem. The *.framework stubs next to this script only name the system functions door links to; the
# real frameworks are loaded on the Mac. If a new dependency fails with "undefined symbol", add it to a stub.
# The result has no trusted signature: sign it on the Mac before replacing the installed binary.
set -euo pipefail
case "${1:-}" in
  x86_64|aarch64) target="$1-apple-darwin" ;;
  *) echo "usage: $0 x86_64|aarch64" >&2; exit 2 ;;
esac
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$here/../.."
export RUSTFLAGS="${RUSTFLAGS:-} -Lframework=$here"
export MACOSX_DEPLOYMENT_TARGET="${MACOSX_DEPLOYMENT_TARGET:-15.0}"
cargo zigbuild --release -p door-cli --features vendored-openssl --target "$target"
echo "${CARGO_TARGET_DIR:-$PWD/target}/$target/release/door"
