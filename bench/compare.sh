#!/usr/bin/env bash
# Usage: bash bench/compare.sh [page folder...]     Run from the repository root.
# Renders each page with HyperFrames and with vilo-render, twice each, and prints the faster time of each, for the
# whole command, and how alike the two videos are (SSIM, 1 is identical). HyperFrames must be installed beside this
# package or in the folder named by HYPERFRAMES. With no folders, every page in bench/.
set -uo pipefail
HF=${HYPERFRAMES:-$PWD}
OUT=$(mktemp -d)
[ $# -eq 0 ] && set -- $(ls -d bench/*/ | while read -r d; do [ -f "$d/index.html" ] && echo "$d"; done)
best() { # command... -> the faster of two runs, in seconds, or "failed"
  local best=""
  for run in 1 2; do
    local began=$(date +%s.%N)
    "$@" > "$OUT/log" 2>&1 || { echo failed; return; }
    local took=$(echo "$(date +%s.%N) - $began" | bc)
    [ -z "$best" ] || [ "$(echo "$took < $best" | bc)" = 1 ] && best=$took
  done
  printf "%.1f\n" "$best"
}
printf "%-14s %12s %12s %8s\n" page HyperFrames vilo-render SSIM
for page in "$@"; do
  name=$(basename "$page")
  hf=$(PRODUCER_ALLOW_SOFTWARE_WEBGPU=true best npx --prefix "$HF" hyperframes render "$page" -o "$OUT/$name-hf.mp4" --quiet)
  vilo=$(best node bin/vilo-render.js render "$page" -o "$OUT/$name.mp4" --hyperframes "$HF")
  ssim=$(ffmpeg -i "$OUT/$name.mp4" -i "$OUT/$name-hf.mp4" -lavfi ssim -f null - 2>&1 | grep -o 'All:[0-9.]*' | cut -d: -f2)
  printf "%-14s %12s %12s %8s\n" "$name" "$hf" "$vilo" "${ssim:-}"
done
rm -rf "$OUT"
