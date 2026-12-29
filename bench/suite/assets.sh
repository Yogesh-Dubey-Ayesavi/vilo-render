#!/usr/bin/env bash
# Makes the benchmark's footage and photos with FFmpeg, and copies the Inter font files it uses into assets/.
# Run from anywhere. Inter must be installed (fc-match finds it), or set INTER to the folder of its .otf files.
set -euo pipefail
cd "$(dirname "$0")" && mkdir -p assets && cd assets
clip() { [ -s "$1" ] || ffmpeg -v error -y -f lavfi -i "$2" -t "$3" -pix_fmt yuv420p -c:v libx264 -crf 20 -preset fast "$1"; }
clip clipA.mp4 "mandelbrot=s=1080x1920:rate=30" 20
clip clipB.mp4 "life=s=270x480:mold=10:r=30:ratio=0.1:death_color=#C83232:life_color=#00ff00,scale=1080:1920:flags=neighbor" 20
clip clipC.mp4 "testsrc2=s=1080x1920:rate=30" 20
clip wideA.mp4 "mandelbrot=s=1920x1080:rate=30:start_x=-0.75:start_y=0.1" 10
clip wideB.mp4 "cellauto=s=1920x1080:rule=110:rate=30" 10
for i in 1 2 3 4 5; do
  [ -s img$i.jpg ] || ffmpeg -v error -y -f lavfi -i "mandelbrot=s=1920x1080:start_x=$(echo "-0.7+0.05*$i" | bc):start_y=0.$i:start_scale=$i" -frames:v 1 img$i.jpg
done
for face in Regular Bold ExtraBold Black Italic; do
  if [ -n "${INTER:-}" ]; then cp "$INTER/Inter-$face.otf" .; else cp "$(fc-match -f '%{file}' "Inter:style=$face")" "Inter-$face.otf"; fi
done
ls -l
