<div align="center">

# V I L O &nbsp; R E N D E R

**Design your video as a web page. Get an MP4, fast, on any ordinary computer.**

[Quick start](#quick-start) · [How it works](#how-it-works) · [Interface](#interface) · [Contributing](#contributing)

[![Tests](https://github.com/Yogesh-Dubey-Ayesavi/vilo-render/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/Yogesh-Dubey-Ayesavi/vilo-render/actions/workflows/test.yml)

![Node.js 22+](https://img.shields.io/badge/Node.js-22+-101014)
![C++](https://img.shields.io/badge/C++-compositor-101014)
![FFmpeg](https://img.shields.io/badge/FFmpeg-4.4+-101014)
![No GPU needed](https://img.shields.io/badge/GPU-not_needed-E63B2E)
![macOS and Linux](https://img.shields.io/badge/macOS_and_Linux-E63B2E)

</div>

## Contents

- [What it is](#what-it-is)
- [Features](#features)
- [How it works](#how-it-works)
- [Speed](#speed)
- [Quick start](#quick-start)
- [Interface](#interface)
- [Building a video page](#building-a-video-page)
- [Limits](#limits)
- [Project structure](#project-structure)
- [Contributing](#contributing)
- [License](#license)

## What it is

If you edit videos, you already know the idea: footage at the bottom, then titles, captions and logos stacked on top, each with its own timing and movement.

Here the timeline is a web page. You place footage, text and sound with HTML, style them with CSS and animate them. `vilo-render` turns that page into a finished MP4.

It is made for videos produced by code: captioned reels, templates filled with new text, or hundreds of versions of one edit on a server.

## Features

- **No GPU needed.** It runs on a laptop or a plain cloud server. On a Mac it can use the GPU if you ask.
- **Footage, text, images and sound** in one pass, with trimming, speed changes, volume and fades
- **CSS and [GSAP](https://gsap.com) animation:** movement, scale, rotation, opacity, blur, masks and blend modes
- **It checks its own work** by comparing sample frames with what a browser shows
- **A report after every render**, listing anything you should know, such as a missing file
- **One command or one function**, so it fits a terminal, a script or a server

## How it works

The usual way to film a web page is to take a screenshot of all of it for every frame. One minute at 30 frames a second is 1,800 screenshots, and most of them show the same title in a slightly different place.

`vilo-render` works like an editor instead. It takes one picture of each layer, notes how that layer moves, and stacks the layers over the footage.

```mermaid
flowchart LR
    A["Your page"] --> B["Split into layers<br/>footage, titles, captions"]
    B --> C["One picture of each layer<br/>and a note of how it moves"]
    C --> D["Check sample frames<br/>against the browser"]
    D --> E["Stack the layers<br/>over the footage"]
    E --> F["MP4"]
    A --> G["Mix the sound"] --> F
```

When a layer's look changes, such as a counter or a highlighted word, it gets a new picture. When a frame cannot be built from layers, the browser draws that whole frame. This is slower, but nothing goes missing.

## Speed

Measured on an 8 GB M1 Mac without its GPU, at 1080×1920:

| Video | A screenshot for every frame | `vilo-render` |
| --- | --- | --- |
| 60 seconds, 18 shots, word-by-word captions | 421 s | **106 s** |
| 40 seconds, animated story, captions and four sounds | 200 s | **84–108 s** |

The 60-second figures are for the picture only. These are one or two runs each, so expect yours to differ. Videos full of changing shapes or heavy blur gain much less.

## Quick start

**1. Install what it needs.** Node.js 22 or newer, FFmpeg and a C++ compiler.

```bash
# Mac (for the compiler, run: xcode-select --install)
brew install ffmpeg pkg-config

# Ubuntu
sudo apt install ffmpeg g++ pkg-config libavcodec-dev libavformat-dev libswscale-dev
```

**2. Get `vilo-render`** and the browser it uses.

```bash
git clone https://github.com/Yogesh-Dubey-Ayesavi/vilo-render.git
cd vilo-render
npm install
npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.cache/puppeteer
```

**3. Make a video.** Create a folder called `my-video`, put a clip in it as `clip.mp4`, and save this as `index.html`:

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

**4. Render it.**

```bash
node bin/vilo-render.js render my-video -o hello.mp4
```

The first render takes a little longer, because it also compiles the engine.

## Interface

There is one thing to learn: give it a folder, get a video.

**From the terminal**

```bash
vilo-render render my-video -o out.mp4 --quality high --fps 30
```

**From code**

```js
import { render } from "vilo-render";

const report = await render({ dir: "my-video", output: "out.mp4", quality: "high", fps: 30 });
console.log(report.total_s, report.notes);
```

To use it in another project, run `npm pack` here, then `npm install` the file it makes there.

| Option | What it does | If left out |
| --- | --- | --- |
| `dir` | The folder with your `index.html` | The current folder |
| `output` | Where the video goes | `renders/` in your folder |
| `quality` | `draft`, `looks`, `standard`, `delivery` or `high` | `looks` |
| `fps` | Frames per second | 30, or the page's own setting |
| `start`, `end` | Render only this part, in seconds | The whole video |
| `crf` or `videoBitrate` | Exact quality, or a bitrate such as `10M` | Set by `quality` |
| `workers` | How many processor threads to use | Automatic |
| `gpu` | Use the Mac's GPU | Off |
| `bestEffort` | `false` stops the render if a file is missing | Carries on and tells you |
| `onProgress` | A function called at each step (code only) | |
| `signal` | An `AbortSignal` that stops the render (code only) | |

In the terminal, write names with dashes: `videoBitrate` becomes `--video-bitrate`. `--help` lists every option, and [`src/index.d.ts`](src/index.d.ts) has their types.

**The report** tells you how it went. The most useful parts:

| Field | Meaning |
| --- | --- |
| `output` | The finished video |
| `total_s` | How long the render took, in seconds |
| `frames`, `duration_s` | The length of the video |
| `full_page_frames` | Frames the browser had to draw whole. Fewer is faster |
| `notes` | Anything to look at: missing files, page errors, slow parts |

## Building a video page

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

## Limits

- It writes **MP4 (H.264)** only, with an even width and height.
- **Lottie, WebGPU, 3D scenes, motion blur, sound effect chains and scripts that run on the clock** are not supported. The engine looks for them before it starts and tells you, so they are not silently left out.
- **The self-check is a sample**, not every frame. The report says how many arrangements were not checked.
- **Intel and AMD processors** need AVX2, which most made since about 2015 have.
- Windows is not supported yet.

> [!WARNING]
> Render only pages you trust. A page's scripts run in a browser without its usual sandbox.

## Project structure

```text
bin/vilo-render.js   The command
src/render.js        Runs the steps in order. Start reading here
src/options.js       Every option and its checks
src/page.js          Runs in the browser: finds the layers and follows their movement
src/sound.js         Mixes the sound
src/features.js      What the engine cannot do, and how it notices
native/cpu.cpp       Stacks the layers and encodes the video
native/gpu.swift     The same, on a Mac's GPU
test/                Test pages and the comparison with the browser
```

## Contributing

Contributions are welcome, and you do not have to write code. A page that renders wrongly is one of the most useful things you can send.

**Report a problem.** Open an [issue](https://github.com/Yogesh-Dubey-Ayesavi/vilo-render/issues) with the smallest page that shows it, what you expected, and the `notes` from the report.

**Change the code.**

1. Fork the repository and make a branch: `git switch -c fix/short-name`.
2. Run `npm install`, then make your change.
3. If it changes the picture or the sound, add a case to `test/pages`.
4. Run `npm test`. It takes about a minute, makes its own footage, and compares every frame with the browser's.
5. Open a pull request that says what changed, why, and how you checked it.

**Good places to start:** Windows support, more output formats, faster shape animation, and anything under [Limits](#limits).

## License

© Yogesh Dubey. No open-source license has been chosen yet.
