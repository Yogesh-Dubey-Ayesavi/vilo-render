#!/usr/bin/env bash
# Usage: bash bench/slow5.sh     Run from the repository root.
set -euo pipefail
OPTS="--crf 18 --preset faster --fps 30 --no-gpu --json"
OUT=$(mktemp -d)
node bin/vilo-render.js render bench/slow5 -o "$OUT/ref.mp4" $OPTS --reference > "$OUT/ref.json"
for run in 1 2 3; do
  node bin/vilo-render.js render bench/slow5 -o "$OUT/new.mp4" $OPTS > "$OUT/new.json"
  node -e '
    const j = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8").trim().split("\n").pop());
    console.log(`total ${j.totalTime}s  prepare ${j.prepareTime}s  encode ${j.encodeTime}s  screenshots ${j.screenshots}  full ${j.fullPageFrames}`);
    if (j.warnings.length) console.log("  warnings:", j.warnings);
  ' "$OUT/new.json"
done
ffmpeg -hide_banner -i "$OUT/new.mp4" -i "$OUT/ref.mp4" -lavfi "ssim=stats_file=$OUT/ssim.txt" -f null - 2> "$OUT/ssim.log"
SSIM=$(grep -o 'All:[0-9.]*' "$OUT/ssim.log" | cut -d: -f2)
LOWEST=$(grep -o 'All:[0-9.]*' "$OUT/ssim.txt" | cut -d: -f2 | sort -n | head -1)
echo "picture match with Chrome (SSIM): $SSIM, lowest frame $LOWEST"
awk -v s="$SSIM" -v l="$LOWEST" 'BEGIN { exit !(s >= 0.995 && l >= 0.98) }' && echo PASS || { echo "FAIL: the picture is wrong"; exit 1; }
