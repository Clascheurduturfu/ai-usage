#!/bin/sh
set -eu
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd "$script_dir/.."
build_root="${CARGO_TARGET_DIR:-$PWD/src-tauri/target}"
mkdir -p "$build_root"
build_root=$(CDPATH= cd -- "$build_root" && pwd)
export CARGO_TARGET_DIR="$build_root"
if [ "${AIU_BUNDLE_ONLY:-0}" = 1 ]; then
  npm run build:broker
  npx tauri bundle --config src-tauri/tauri.linux.conf.json "$@"
else
  if [ ! -d node_modules ]; then npm ci --no-audit --no-fund; fi
  node scripts/build-desktop.mjs --config src-tauri/tauri.linux.conf.json "$@"
fi
