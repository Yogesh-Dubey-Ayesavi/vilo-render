#!/usr/bin/env bash
# Usage: bash bench/suite/run.sh [video id...]
# Renders each video with HyperFrames, Remotion and vilo-render, twice each and interleaved, then compares each with
# Chrome drawing every frame. One line per run goes to results.jsonl; `node table.mjs` makes the tables from it.
# Needs: assets.sh and gen.mjs run first, npm install in remotion/ and `npx remotion bundle src/index.ts --out-dir
# bundle` there, HyperFrames installed beside this package (or HYPERFRAMES=its folder), and GNU time at /usr/bin/time.
set -uo pipefail
S=$(cd "$(dirname "$0")" && pwd); ROOT=$(cd "$S/../.." && pwd); O=$S/out; mkdir -p "$O"
HF=${HYPERFRAMES:-$ROOT}
CHROME=${VILO_RENDER_CHROME:-}
[ $# -eq 0 ] && set -- $(ls "$S/pages")
once() { # video tool run
  local id=$1 tool=$2 run=$3 out=$O/$1-$2.mp4 cmd
  rm -f "$out"
  case $tool in
    hyperframes) cmd=(npx --prefix "$HF" hyperframes render "$S/pages/$id" -o "$out" --quiet) ;;
    remotion) cmd=(npx --prefix "$S/remotion" remotion render "$S/remotion/bundle" "$id" "$out" --log=error ${CHROME:+--browser-executable=$CHROME}) ;;
    vilo) cmd=(node "$ROOT/bin/vilo-render.js" render "$S/pages/$id" -o "$out" --hyperframes "$HF" --json) ;;
  esac
  /usr/bin/time -f "%e %U %S %M" -o "$O/time.txt" "${cmd[@]}" > "$O/$id-$tool.log" 2>&1
  local rc=$? wall user sys rss
  read -r wall user sys rss < <(tail -1 "$O/time.txt")
  echo "{\"video\":\"$id\",\"tool\":\"$tool\",\"run\":$run,\"ok\":$([ $rc = 0 ] && echo true || echo false),\"wall\":$wall,\"user\":$user,\"sys\":$sys,\"rssKB\":$rss,\"bytes\":$(stat -c %s "$out" 2>/dev/null || echo 0)}" >> "$S/results.jsonl"
  echo "$id $tool run $run: $wall s"
}
for id in "$@"; do
  for run in 1 2; do for tool in hyperframes remotion vilo; do once "$id" $tool $run; done; done
  # Chrome drawing every frame whole: the picture all three are compared with
  [ -s "$O/$id-reference.mp4" ] || node "$ROOT/bin/vilo-render.js" render "$S/pages/$id" -o "$O/$id-reference.mp4" --reference --crf 10 --preset veryfast --json > "$O/$id-reference.log" 2>&1
  for tool in hyperframes remotion vilo; do
    ffmpeg -i "$O/$id-$tool.mp4" -i "$O/$id-reference.mp4" -lavfi "ssim=stats_file=$O/$id-$tool.ssim" -f null - > "$O/ssim.log" 2>&1
    all=$(grep -o 'All:[0-9.]*' "$O/ssim.log" | cut -d: -f2); low=$(grep -o 'All:[0-9.]*' "$O/$id-$tool.ssim" | cut -d: -f2 | sort -n | head -1)
    echo "{\"video\":\"$id\",\"tool\":\"$tool\",\"ssim\":${all:-0},\"lowest\":${low:-0}}" >> "$S/results.jsonl"
  done
done
