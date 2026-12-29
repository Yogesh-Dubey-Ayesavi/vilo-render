<div align="center">

# V I L O &nbsp; R E N D E R

**Make videos in code. A fast renderer for Node.js that uses your GPU when there is one, and needs none.**

[Quick start](#quick-start) · [How it works](#how-it-works) · [Node.js API](#nodejs-api) · [Contributing](#contributing)

[![Tests](https://github.com/Yogesh-Dubey-Ayesavi/vilo-render/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/Yogesh-Dubey-Ayesavi/vilo-render/actions/workflows/test.yml)

![License: MIT](https://img.shields.io/badge/License-MIT-101014)
![Status: alpha](https://img.shields.io/badge/Status-alpha-E63B2E)
![Node.js 22+](https://img.shields.io/badge/Node.js-22+-101014)
![C++](https://img.shields.io/badge/C++-compositor-101014)
![FFmpeg](https://img.shields.io/badge/FFmpeg-4.4+-101014)
![No GPU needed](https://img.shields.io/badge/GPU-not_needed-E63B2E)
![macOS, Linux and Windows](https://img.shields.io/badge/macOS,_Linux_and_Windows-E63B2E)

</div>

> [!IMPORTANT]
> **Alpha: this project is at an early stage.** Options and output may change between versions, and some pages will not render correctly yet. Check your videos before you publish them, and please [report what breaks](https://github.com/Yogesh-Dubey-Ayesavi/vilo-render/issues).

## Contents

- [What it is](#what-it-is)
- [Features](#features)
- [How it works](#how-it-works)
- [Speed](#speed)
- [Quick start](#quick-start)
- [Node.js API](#nodejs-api)
- [Command line](#command-line)
- [Options](#options)
- [Building a video page](#building-a-video-page)
- [Limits](#limits)
- [Project structure](#project-structure)
- [Contributing](#contributing)
- [License](#license)

## What it is

If you edit videos, you already know the idea: footage at the bottom, then titles, captions and logos stacked on top, each with its own timing and movement.

Here you do that in code. Add video, text, images and audio as layers, and `vilo-render` composites them and encodes an H.264 MP4. You can also design the video as a web page, with HTML, CSS and [GSAP](https://gsap.com).

It is made for programmatic video: captioned reels, templates filled from data, or batch rendering on a server.

## Features

- **No GPU needed, but used when present.** It runs on a cloud server without a GPU, and [speeds up by itself](#graphics-hardware) when it finds graphics hardware
- **Video, text, images and audio** in one render, with trimming, playback speed, volume and fades
- **CSS and [GSAP](https://gsap.com) animation:** movement, scale, rotation, opacity, blur, masks and blend modes
- **[Lottie](#lottie-scripts-motion-blur-and-sound-effects), scripts, motion blur and sound effects,** written as HyperFrames pages write them
- **Self-checking:** it compares sample frames with real Chrome screenshots
- **A render report** with timings, frame counts and warnings, such as a missing file
- **A CLI and a Node.js API** with TypeScript types

## How it works

Most HTML-to-video tools use headless Chrome to screenshot the whole page for every frame. One minute at 30 fps is 1,800 screenshots, and most of them show the same title in a slightly different position.

`vilo-render` works like a compositor instead. Chrome rasterises each layer once, the engine records that layer's transform, opacity and effects for every frame, and a native C++ compositor blends the layers over the decoded footage.

```mermaid
flowchart LR
    A["HTML page"] --> B["Split into layers<br/>video, titles, captions"]
    B --> C["Rasterise each layer once,<br/>record its animation"]
    C --> D["Compare sample frames<br/>with Chrome"]
    D --> E["Composite and encode<br/>C++, x264"]
    E --> F["MP4"]
    A --> G["Mix audio<br/>FFmpeg"] --> F
```

Some layers change their own pixels in every frame, such as a counter, growing text or a line that draws itself:

- **Text on one line, with or without shadows, and SVG shapes in solid colours or linear gradients,** are drawn by the native program from their outlines. Chrome still lays out the page and says which font it used, so these layers need no screenshots. Shadows and gradients are drawn this way on the CPU; the Mac GPU and Vulkan versions still capture them.
- **Everything else** (box shadows, CSS gradients, emoji, wrapped text) is captured again whenever it changes. If most of the frame changes, one screenshot of the whole page replaces the separate ones.

Sample frames are always compared with Chrome, while the video is already being encoded. If the comparison changes any frame, that encoding is thrown away and the video is encoded again. A layer that does not match is captured by Chrome instead, and a frame that cannot be built from layers is a full screenshot. This is slower, but nothing goes missing.

## Speed

`vilo-render` rendered 14 test videos, 180 seconds of video in all, in **113 s**. HyperFrames took 412 s and Remotion 557 s, so it was 3.6× and 4.9× faster, and it was the fastest on every video. Each time is the whole command, from start to finished MP4, on a 4-core cloud machine with no GPU. The [test conditions](#test-conditions) are below.

| Video (1080×1920, 30 fps unless noted) | HyperFrames | Remotion | `vilo-render` |
| --- | --- | --- | --- |
| 60 s edit of three clips with titles | 148 s | 207 s | **32 s** |
| 20 s social reel: footage, captions, progress bar | 50 s | 72 s | **15 s** |
| 15 s footage with word-by-word captions | 41 s | 51 s | **10 s** |
| 15 s photo slideshow, 1920×1080 | 22 s | 26 s | **4.8 s** |
| 10 s picture in picture, 1920×1080 | 32 s | 52 s | **10 s** |
| 10 s kinetic typography | 11 s | 15 s | **5.5 s** |
| 5 s title card | 7.6 s | 8.6 s | **2.0 s** |
| All 14 test videos, 180 s of video | 412 s | 557 s | **113 s** |

On 30-second edits of real camera clips, the lead was larger:

| Edit (30 s, 1080×1920, 30 fps) | HyperFrames | Remotion | `vilo-render` |
| --- | --- | --- | --- |
| Three podcast clips, a fixed title, name cards and an end card | 74 s | 72 s | **14 s** |
| A talking head with its sound, word-by-word captions, zoom punch-ins and a progress bar | 81 s | 101 s | **25 s** |
| Nine 3.3 s cuts across clips from 480p to 1080p and 24 to 30 fps (one AV1), each over a blurred copy of itself, with a colour filter, captions and stickers | 196 s | 242 s | **29 s** |

`vilo-render` leads least where many separate layers move in every frame: 2.0× over HyperFrames on kinetic typography, and 2.2× on 60 drifting dots. A canvas that a script redraws every frame still needs a screenshot per frame, so there the two are close: 7.2 s against HyperFrames' 8.5 s for 5 s of video.

These HyperFrames features render here too, and faster. Remotion has no versions of them, so it isn't in this table:

| Video (640×480) | HyperFrames | `vilo-render` |
| --- | --- | --- |
| 3 s shader transition | 6.1 s | **3.7 s** |
| 3 s colour-graded footage and image (640×600) | 5.1 s | **1.8 s** |
| 2 s Three.js scene | 50.5 s | **2.7 s** |
| 2 s WebGPU | 3.7 s | **2.0 s** |

### Test conditions

- **Machine:** one cloud machine with a 4-core Intel Xeon at 2.1 GHz, 15 GB of memory, Ubuntu Linux and no GPU. All three tools drew in software, with SwiftShader in the same chrome-headless-shell 158.
- **Versions:** HyperFrames 0.10.81, Remotion 4.0.552 and `vilo-render` from `main` on December 29, 2026.
- **The videos:** each test video is written once, in [`bench/suite/spec.mjs`](bench/suite/spec.mjs), and made into a HyperFrames page (a GSAP timeline) and a Remotion composition (React, with the same eases written out), so the tools draw the same thing. All three load the same Inter font files under one name. The footage is made with FFmpeg: fractal zooms, cellular patterns and a test pattern, full of fine detail that is hard to encode. The real clips are not in the repository.
- **Times:** the wall-clock time of the whole command, measured with `/usr/bin/time`. Each tool rendered each video twice, interleaved with the others, and the faster run counts. First runs were up to 2× slower for HyperFrames, 1.4× for Remotion and 1.14× for `vilo-render`. Remotion renders from a bundle made beforehand; making it took 10.7 s and is not counted.
- **Encoder settings:** each tool's defaults. HyperFrames uses CRF 16 with settings close to x264's `faster` preset. Remotion uses CRF 18 with `medium`, and full-range colour. `vilo-render` uses CRF 16 with `veryfast`. With CRF 18 and `faster` for all three, `vilo-render` was still 2.6× to 3.6× faster than HyperFrames and 3.6× to 4.2× faster than Remotion, on the captions and social-reel videos.
- **Picture:** each video is compared frame by frame with Chrome drawing every frame whole (`--reference`, CRF 10), by SSIM, where 1 is identical. `vilo-render` averaged 0.9965 with no frame below 0.989, HyperFrames 0.9950 (worst frame 0.961) and Remotion 0.9837 (worst frame 0.873), mostly on footage. On the real clips, `vilo-render` and HyperFrames both scored 0.987 to 0.993, and Remotion 0.976 to 0.986.
- **Files:** `vilo-render`'s were the smallest or level on 12 of the 14 test videos, and 25% smaller in all.

[`bench/suite`](bench/suite) holds the test videos and the scripts: `assets.sh` makes the footage, `gen.mjs` writes the pages and the Remotion compositions, `run.sh` renders and compares them, and `table.mjs` prints the results. The single pages in [`bench/`](bench), such as the WebGPU and Three.js ones, compare with HyperFrames alone through `bash bench/compare.sh`. A [graphics card](#graphics-hardware) speeds up encoding further.

## Quick start

**1. Install what it needs.** Node.js 22 or newer, FFmpeg and a C++ compiler.

```bash
# Mac (for the compiler, run: xcode-select --install)
brew install ffmpeg pkg-config

# Ubuntu
sudo apt install ffmpeg g++ pkg-config libavcodec-dev libavformat-dev libswscale-dev

# Windows: in an MSYS2 UCRT64 shell (https://www.msys2.org), with Node.js on the PATH
pacman -S mingw-w64-ucrt-x86_64-gcc mingw-w64-ucrt-x86_64-ffmpeg mingw-w64-ucrt-x86_64-pkgconf
```

**2. Add `vilo-render`** to your project, and the browser it uses.

```bash
npm install github:Yogesh-Dubey-Ayesavi/vilo-render
npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.cache/puppeteer
```

**3. Make a video.** Save this as `video.mjs` next to a clip called `clip.mp4`:

```js
import { createVideo } from "vilo-render";

const video = createVideo({ width: 1080, height: 1920 });
video.addVideo("clip.mp4");
video.addText("Hello, world", { start: 1, style: { left: 80, bottom: 300, fontSize: 110 } });
await video.render("hello.mp4");
```

**4. Run it.**

```bash
node video.mjs
```

The first render takes a little longer, because it also compiles the engine.

## Node.js API

Build the video in code. You need no project folder and no web page, only the paths of your files.

There is little new to learn, because the names come from tools you may already use:

| For | It works like |
| --- | --- |
| Looks and position | CSS, in camelCase as in React: `style: { left: 80, fontSize: 64 }` |
| Movement | [`Element.animate()`](https://developer.mozilla.org/docs/Web/API/Element/animate) in browsers, with the same arguments |
| Clips and sound | HTML media: `volume`, `muted`, `loop`, `playbackRate` |
| Transitions | FFmpeg's [`xfade`](https://ffmpeg.org/ffmpeg-filters.html#xfade): `fade`, `wipeleft`, `slideup` |
| Captions | `.srt` and `.vtt` files |
| Encoding | FFmpeg's `crf` and `preset` |

```js
import { createVideo } from "vilo-render";

const video = createVideo({ width: 1080, height: 1920, fps: 30 });

// Videos play one after another. ss is where to start in the file, as in FFmpeg.
video.addVideo("intro.mp4", { duration: 5 });
video.addVideo("beach.mp4", { ss: 2, duration: 4, xfade: { transition: "fade", duration: 0.5 } });

const title = video.addText("Hello, world", {
    start: 1,
    duration: 3,
    style: { top: 800, width: "100%", textAlign: "center", fontSize: 110, fontWeight: 700 },
});
title.animate(
    [
        { opacity: 0, transform: "translateY(80px)" },
        { opacity: 1, transform: "none" },
    ],
    { duration: 500, easing: "ease-out", fill: "backwards" },
);

video.addImage("logo.png", { style: { left: 840, top: 60, width: 180, height: 180, objectFit: "contain" } });
video.addAudio("music.mp3", { volume: 0.4, fadeOut: 1 });

const report = await video.render("out.mp4");
console.log(report.totalTime, report.warnings);
```

### Layers

Each call adds a layer on top of the ones before it.

| Method | Adds | Options besides `start`, `duration` and `style` |
| --- | --- | --- |
| `addVideo(src)` | Footage. Fills the frame unless `style` says otherwise | `ss`, `playbackRate`, `volume`, `muted`, `loop`, `fadeIn`, `fadeOut`, `xfade` |
| `addImage(src)` | A picture. Fills the frame unless `style` says otherwise | |
| `addText(text)` | Text | |
| `addHTML(html)` | Any HTML or SVG | |
| `addGroup()` | A box that holds other layers, like a `<div>`. It has the same `add` methods | |
| `addSubtitles(src)` | An `.srt` or `.vtt` file | Only `style` |
| `addAudio(src)` | Music, voice or effects | `ss`, `playbackRate`, `volume`, `loop`, `fadeIn`, `fadeOut`, but no `style` |

- `start`, `duration`, `ss` and the fades are in **seconds**, as in FFmpeg. A layer without a `start` begins at 0, except that videos follow each other. Without a `duration` it lasts until the end.
- Times in `animate()` are in **milliseconds**, as in browsers. They count from the layer's start.
- `style` takes any CSS property. Plain numbers are pixels.

`addFont(family, src)` adds a font file, and `addStyle(css)` a style sheet.

### Examples

**Texture or light leak over the video.** Any image or footage, with a CSS blend mode:

```js
video.addImage("paper.jpg", { style: { mixBlendMode: "multiply", opacity: 0.4 } });
video.addVideo("light-leak.mp4", { start: 0, muted: true, style: { mixBlendMode: "screen" } });
```

**Mask, filter and rounded corners**

```js
video.addImage("photo.jpg", {
    style: {
        left: 100,
        top: 200,
        width: 400,
        height: 400,
        borderRadius: 40,
        filter: "contrast(1.2) saturate(0.8)",
        maskImage: "linear-gradient(#000 70%, transparent)",
    },
});
```

**A group:** a card that slides in with its text

```js
const card = video.addGroup({
    start: 2,
    duration: 4,
    style: { left: 140, top: 1400, width: 800, height: 240, background: "#14213d", borderRadius: 32 },
});
card.addText("New episode", { style: { left: 60, top: 80, fontSize: 64 } });
card.animate({ transform: ["translateX(-940px)", "none"] }, { duration: 600, easing: "ease-out", fill: "backwards" });
```

**Subtitles**

```js
video.addSubtitles("captions.srt", { style: { fontSize: 64, WebkitTextStroke: "8px black", paintOrder: "stroke fill" } });
```

**Many versions from data**

```js
for (const name of ["Asha", "Ravi", "Meera"]) {
    const video = createVideo({ width: 1080, height: 1920 });
    video.addVideo("intro.mp4");
    video.addText(`Hello, ${name}`, { style: { left: 80, top: 800, fontSize: 96 } });
    await video.render(`out/${name}.mp4`);
}
```

**Show progress and allow cancelling**

```js
const controller = new AbortController();
await video.render("out.mp4", {
    onProgress: ({ progress }) => console.log(`${Math.round(progress * 100)}%`),
    signal: controller.signal, // controller.abort() stops the render
});
```

**Transitions:** `fade`, `wipeleft`, `wiperight`, `wipeup`, `wipedown`, `slideleft`, `slideright`, `slideup`, `slidedown` and `circleopen`. A misspelt option or a missing file stops with an error that says what is wrong.

### The report

`render()` returns a report. If it fails, it throws an error that says why, and no half-finished video is left behind.

| Field | Meaning |
| --- | --- |
| `output` | Path of the finished video |
| `duration`, `frames` | Length of the video |
| `totalTime` | How long the render took, in seconds |
| `encoder` | What encoded it, such as `libx264` (CPU) or `h264_nvenc` |
| `fullPageFrames` | Frames that fell back to a full Chrome screenshot. Fewer is faster |
| `warnings` | Missing files, page errors, slow parts |

### From a web page

If you already have a page, or want full control of the HTML, render its folder:

```js
import { render } from "vilo-render";
await render({ dir: "my-video", output: "out.mp4" });
```

[Building a video page](#building-a-video-page) explains how to write one. `video.save("my-video")` turns a video built in code into such a folder.

## Command line

This renders a [page's folder](#building-a-video-page):

```bash
npx vilo-render render my-video -o out.mp4 --crf 18 --preset fast --fps 30
```

Add `--json` to print the report as JSON, so other programs can read it.

## Options

`render()` and the command line take the same options. On the command line, use dashes: `videoBitrate` becomes `--video-bitrate`.

| Option | What it does | If left out |
| --- | --- | --- |
| `dir` | The folder with your `index.html`. Not needed with `createVideo`. On the command line, just write its path | The current folder |
| `output` | Where the video goes | `renders/` in your folder |
| `fps` | Frames per second | 30, or the page's own setting |
| `start`, `end` | Render only this part, in seconds | The whole video |
| `crf`, `preset` | The same as x264's in FFmpeg. Setting either one encodes on the CPU | `16` and `veryfast` |
| `videoBitrate` | A target bitrate such as `10M`, instead of `crf` | |
| `workers` | Number of CPU threads for compositing | Automatic |
| `gpu` | `true` requires [graphics hardware](#graphics-hardware), `false` uses only the CPU (`--no-gpu`) | Used when it works |
| `vulkan` | [Experimental](#graphics-hardware): composite on the graphics card (Linux only) | Off |
| `onProgress` | A function that gets `{ progress }`, from 0 to 1 (API only) | |
| `signal` | An `AbortSignal` that stops the render (API only) | |

### Graphics hardware

Before each render, the engine test-runs the graphics hardware. If it works, it is used; if not, the CPU does the work. If it fails during a render, the CPU starts the encoding again and `warnings` says so.

| Computer | What the graphics hardware does |
| --- | --- |
| Mac | Composites and encodes, through Metal |
| Linux with NVIDIA, Intel or AMD graphics | Encodes, through FFmpeg's `h264_nvenc`, `h264_qsv`, `h264_vaapi` or `h264_amf`. **New, and not yet tested on real cards** |
| No graphics hardware | Nothing. The CPU does everything |

**Experimental: `vulkan: true`** (`--vulkan`, Linux only) also composites on the graphics card. It is off by default, because it has not been tested on real NVIDIA, Intel or AMD cards. It may be faster or slower than the CPU, so time both. It needs two more packages:

```bash
sudo apt install libvulkan-dev glslang-tools
npx vilo-render render my-video -o out.mp4 --vulkan
```

The self-check then compares the card's own frames with Chrome's. If the card cannot be used, the render stops and says why. `warnings` names the card. Please [report](https://github.com/Yogesh-Dubey-Ayesavi/vilo-render/issues) how it goes, with the name of your card.

`crf` and `preset` are x264 settings, so setting one of them uses the CPU. The default preset is `veryfast`, because encoding is the slowest step: it renders footage about 25% sooner than `faster`, and the picture measures the same (SSIM 0.998 between the two). Files can be up to about 12% larger; `quality: "delivery"` uses `fast` for the smallest files. `quality`, `videoBitrate`, `maxBitrate`, `bufferSize` and `keyframeInterval` work on both. On Intel and AMD cards, `maxBitrate` without `videoBitrate` uses the CPU. The report's `encoder` says which encoder made the video. For the same picture on every computer, use `gpu: false`.

`--help` lists every option, and [`src/index.d.ts`](src/index.d.ts) has their types.

## Building a video page

This is for designing a video in HTML yourself. With `createVideo` you can skip it.

Make a folder with your files and an `index.html`:

```html
<!doctype html>
<style>
  body  { margin: 0; }
  #clip { position: absolute; width: 1080px; height: 1920px; object-fit: cover; }
  h1    { position: absolute; left: 80px; bottom: 300px; margin: 0; font: 700 110px sans-serif; color: white; animation: rise 0.6s ease-out both; }
  @keyframes rise { from { transform: translateY(120px); opacity: 0; } }
</style>

<div data-composition-id="main" data-start="0" data-duration="5" data-width="1080" data-height="1920">
  <video id="clip" src="clip.mp4" data-start="0" data-duration="5" muted></video>
  <h1 data-start="1" data-duration="4">Hello, world</h1>
</div>
```

One outer element holds the video. Everything timed goes inside it.

| To do this | Write this |
| --- | --- |
| Set the size and length | `data-width`, `data-height` and `data-duration` on the outer element, with `data-composition-id="main"` |
| Show something at a certain time | `data-start` and `data-duration`, in seconds |
| Start partway into a clip | `data-media-start` |
| Speed a clip up or slow it down | `data-playback-rate` |
| Add music or a voice | `<audio src="music.mp3" data-start="0" data-duration="5">` |
| Set the volume and fades | `data-volume`, `data-fade-in`, `data-fade-out` |
| Keep a part in its own file | `data-composition-src="captions.html"` |

For GSAP, create a paused timeline and register it: `window.__timelines = { main: tl }`.

### Lottie, scripts, motion blur and sound effects

- **Lottie:** load it with [lottie-web](https://github.com/airbnb/lottie-web) as usual. Put a dotLottie player in `window.__hfLottie = [player]`. The SVG renderer is the fastest, because most of its shapes are drawn without screenshots.
- **Scripts on the clock:** `requestAnimationFrame`, timers, `Date`, transitions and canvas drawing follow the film's time, not the computer's. The scripts run once from the start of the film, so `--start` does not make them quicker. A canvas needs a screenshot for every frame it changes in. `Math.random` gives the same numbers in every render.
- **Motion blur:** put `data-motion-blur="on"` on the outer element. `data-motion-blur-shutter` is the shutter angle in degrees (default 240). `data-motion-blur="off"` on a layer keeps it sharp. It blurs layers that move, turn or grow, not shapes that change inside a layer.
- **Sound effects:** `data-fx-chain`, `data-automation` and `<hf-audio-group>` work on sound, on groups and on the outer element. They run HyperFrames' own effects code, so they sound the same.

### 3D, WebGPU, shader transitions, colour grading and variables

These follow HyperFrames' own rules, so a HyperFrames page renders here unchanged.

- **3D and WebGPU:** draw in an `hf-seek` listener, and pass any promise to `event.detail.waitUntil()`. A page that builds itself first can put a promise, or an object of promises, in `window.__hf.buildReady`. Three.js scenes can read `window.__hfThreeTime`. WebGPU runs on SwiftShader's Vulkan, so it needs no graphics card.
- **Shader transitions:** [HyperShader](https://www.npmjs.com/package/@hyperframes/shader-transitions) works as it does in HyperFrames. Each frame of a transition blends the two live scenes in the page, so text and footage stay sharp.
- **Colour grading:** `data-color-grading` on an image or a video. Its colours come from HyperFrames' own runtime once, as a 33×33×33 table, so HyperFrames must be installed. Images are graded once, and footage through FFmpeg's `lut3d` into a copy, so grading costs nothing per frame. Vignettes, grain and the other effects that look beyond one pixel still go to HyperFrames.
- **Variables:** `data-composition-variables`, `data-variable-values`, `var(--name)` and `window.__hyperframes.getVariables()`, with `--variables`, `--variables-file` and `--strict-variables`.
- **Scripts in shadow roots, in web workers and that scroll** are recorded like the rest of the page. A worker runs on the film's clock, and a canvas handed to it with `transferControlToOffscreen` shows what it draws.

## Limits

- It writes **MP4 (H.264)** only, with an even width and height.
- **Some HyperFrames features still go to HyperFrames:** colour grading with vignettes, grain or other effects, grading that scripts or CSS variables change, grading of groups or canvases, shared workers, and HyperFrames Studio's edits. The engine looks for them before it starts and tells you, so nothing is silently left out.
- **The self-check is a sample**, not every frame. The report says how many arrangements were not checked.
- **Intel and AMD processors** need AVX2, which most made since about 2015 have.
- **Windows is new.** It builds with MSYS2's compiler and FFmpeg, encodes on the CPU, and the test workflow runs every test on Windows. Text that changes in every frame is captured by Chrome there instead of being drawn from its outlines, because the self-check finds the outlines unlike Chrome's own drawing on Windows. The video is the same, but such text renders more slowly than on Linux or a Mac. Please [report what breaks](https://github.com/Yogesh-Dubey-Ayesavi/vilo-render/issues).

> [!WARNING]
> Render only pages you trust. A page's scripts run in a browser without its usual sandbox.

## Project structure

```text
bin/vilo-render.js   The command
src/render.js        Runs the steps in order. Start reading here
src/video.js         createVideo: turns layers into a page
src/subtitles.js     Reads .srt and .vtt files
src/options.js       Every option and its checks
src/page.js          Runs in Chrome: finds the layers and records their animation
src/outlines.js      Fonts and SVG paths as outlines, for layers that are drawn without Chrome
src/clock.js         Runs in Chrome: makes scripts follow the film's time
src/tape.js          Runs in Chrome: keeps what scripts did, so any frame can be shown again
src/sound.js         Mixes the audio
src/effects.js       Runs sound through effect chains
src/features.js      What the engine cannot do, and how it notices
src/grading.js       Colour grading, as tables made by HyperFrames' runtime
native/cpu.cpp       The CPU compositor and encoder
native/draw.hpp      Draws text and SVG shapes from their outlines
native/gpu.swift     The Mac GPU version (Metal)
native/vulkan.hpp    Experimental compositing on Linux graphics cards; vulkan.comp is its shader
test/                Test pages and the comparison with the browser
```

## Contributing

Contributions are welcome, and you do not have to write code. A page that renders wrongly is one of the most useful things you can send.

**Report a problem.** Open an [issue](https://github.com/Yogesh-Dubey-Ayesavi/vilo-render/issues) with the smallest page that shows it, what you expected, and the `warnings` from the report.

**Change the code.**

1. Fork the repository and make a branch: `git switch -c fix/short-name`.
2. Run `npm install`, then make your change.
3. If it changes the picture or the sound, add a case to `test/pages`.
4. Run `npm run format` to tidy the code. For `native/gpu.swift`, use `npm run format:swift` on a Mac.
5. Run `npm test`, and `TEST_GPU=1 npm test` if you have graphics hardware. It takes about a minute, makes its own footage, and compares every frame with the browser's.
6. Open a pull request that says what changed, why, and how you checked it.

**Good places to start:** testing on Windows, more output formats, faster shape animation, and anything under [Limits](#limits).

## License

[MIT](LICENSE) © Yogesh Dubey. You can use, change and share it, also in commercial work, as long as you keep the license notice.

The sound effects in `src/vendor` are from [HyperFrames](https://github.com/heygen-com/hyperframes), © HeyGen, Inc., under the [Apache License 2.0](src/vendor/LICENSE-hyperframes).

FFmpeg, x264 and Chrome are installed separately and have their own licenses.
