<div align="center">

# V I L O &nbsp; R E N D E R

**A fast, CPU-first renderer that turns HTML, CSS and JavaScript into MP4 video.**

[Quick start](#quick-start) · [How it works](#how-it-works) · [Node.js API](#nodejs-api) · [Contributing](#contributing)

[![Tests](https://github.com/Yogesh-Dubey-Ayesavi/vilo-render/actions/workflows/test.yml/badge.svg?branch=main)](https://github.com/Yogesh-Dubey-Ayesavi/vilo-render/actions/workflows/test.yml)

![Status: alpha](https://img.shields.io/badge/Status-alpha-E63B2E)
![Node.js 22+](https://img.shields.io/badge/Node.js-22+-101014)
![C++](https://img.shields.io/badge/C++-compositor-101014)
![FFmpeg](https://img.shields.io/badge/FFmpeg-4.4+-101014)
![No GPU needed](https://img.shields.io/badge/GPU-not_needed-E63B2E)
![macOS and Linux](https://img.shields.io/badge/macOS_and_Linux-E63B2E)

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

Here the timeline is a web page. You place footage, text and audio with HTML, style them with CSS and animate them with CSS or GSAP. `vilo-render` composites that page and encodes it to an H.264 MP4.

It is made for programmatic video: captioned reels, templates filled from data, or batch rendering on a server.

## Features

- **CPU-first.** It runs on a laptop or a cloud server without a GPU. On a Mac, GPU rendering through Metal is optional.
- **Video, text, images and audio** in one render, with trimming, playback speed, volume and fades
- **CSS and [GSAP](https://gsap.com) animation:** movement, scale, rotation, opacity, blur, masks and blend modes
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

When a layer's pixels change, such as a counter or a highlighted word, it is rasterised again. When a frame cannot be built from layers, the engine falls back to a full Chrome screenshot for that frame. This is slower, but nothing goes missing.

## Speed

Total render time at 1080×1920, 30 fps, on an M1 Mac with 8 GB of RAM. `vilo-render` used the CPU only.

| Video | Chrome render | `vilo-render` |
| --- | --- | --- |
| 60 seconds, 18 shots, word-by-word captions | 421 s | **106 s** |
| 40 seconds, animated story, captions and four audio tracks | 200 s | **84–108 s** |

**Chrome render** means headless Chrome taking a screenshot of every frame, with one worker. The 60-second `vilo-render` time leaves out audio. These are one or two runs each, so expect yours to differ. Shape morphing and heavy blur gain much less.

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

## Node.js API

Install it in your project straight from GitHub:

```bash
npm install github:Yogesh-Dubey-Ayesavi/vilo-render
```

One function does the work. Give it a project folder and it returns a report.

```js
import { render } from "vilo-render";

const report = await render({ dir: "my-video", output: "out.mp4" });
console.log(`${report.frames} frames in ${report.total_s} s`, report.notes);
```

**Show progress and allow cancelling**

```js
const controller = new AbortController();
// call controller.abort() to stop the render

await render({
    dir: "my-video",
    output: "out.mp4",
    quality: "high",
    fps: 60,
    onProgress: ({ seconds, step }) => console.log(`${seconds.toFixed(1)} s  ${step}`),
    signal: controller.signal,
});
```

**Render several versions from data**

```js
import { cp, readFile, writeFile } from "node:fs/promises";
import { render } from "vilo-render";

for (const name of ["Asha", "Ravi", "Meera"]) {
    const dir = `builds/${name}`;
    await cp("my-video", dir, { recursive: true });
    const page = await readFile(`${dir}/index.html`, "utf8");
    await writeFile(`${dir}/index.html`, page.replace("Hello, world", `Hello, ${name}`));
    await render({ dir, output: `out/${name}.mp4` });
}
```

If a render fails, the promise rejects with an error that says why, and no half-finished video is left behind. To compile the native code ahead of time, for example in a server image, call `build()`.

**The report**

| Field | Meaning |
| --- | --- |
| `output` | Path of the finished video |
| `total_s` | Render time in seconds |
| `frames`, `duration_s` | Length of the video |
| `full_page_frames` | Frames that fell back to a full Chrome screenshot. Fewer is faster |
| `notes` | Warnings: missing files, page errors, slow parts |

## Command line

```bash
npx vilo-render render my-video -o out.mp4 --quality high --fps 30
```

Add `--json` to print the report as JSON, so other programs can read it.

## Options

The API and the command line take the same options. On the command line, use dashes: `videoBitrate` becomes `--video-bitrate`.

| Option | What it does | If left out |
| --- | --- | --- |
| `dir` | The folder with your `index.html`. On the command line, just write its path | The current folder |
| `output` | Where the video goes | `renders/` in your folder |
| `quality` | `draft`, `looks`, `standard`, `delivery` or `high` | `looks` |
| `fps` | Frames per second | 30, or the page's own setting |
| `start`, `end` | Render only this part, in seconds | The whole video |
| `crf` or `videoBitrate` | x264 CRF, or a target bitrate such as `10M` | Set by `quality` |
| `workers` | Number of CPU threads for compositing | Automatic |
| `gpu` | Composite and encode on the GPU (Mac only) | Off |
| `bestEffort` | `false` stops the render if a file is missing | Carries on and tells you |
| `onProgress` | A function called at each step (API only) | |
| `signal` | An `AbortSignal` that stops the render (API only) | |

`--help` lists every option, and [`src/index.d.ts`](src/index.d.ts) has their types.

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
- **Lottie, WebGPU, 3D scenes, motion blur, audio effect chains and scripts that run on the clock** are not supported. The engine looks for them before it starts and tells you, so they are not silently left out.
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
src/page.js          Runs in Chrome: finds the layers and records their animation
src/sound.js         Mixes the audio
src/features.js      What the engine cannot do, and how it notices
native/cpu.cpp       The CPU compositor and encoder
native/gpu.swift     The GPU version, for Mac (Metal)
test/                Test pages and the comparison with the browser
```

## Contributing

Contributions are welcome, and you do not have to write code. A page that renders wrongly is one of the most useful things you can send.

**Report a problem.** Open an [issue](https://github.com/Yogesh-Dubey-Ayesavi/vilo-render/issues) with the smallest page that shows it, what you expected, and the `notes` from the report.

**Change the code.**

1. Fork the repository and make a branch: `git switch -c fix/short-name`.
2. Run `npm install`, then make your change.
3. If it changes the picture or the sound, add a case to `test/pages`.
4. Run `npm run format` to tidy the code. For `native/gpu.swift`, use `npm run format:swift` on a Mac.
5. Run `npm test`. It takes about a minute, makes its own footage, and compares every frame with the browser's.
6. Open a pull request that says what changed, why, and how you checked it.

**Good places to start:** Windows support, more output formats, faster shape animation, and anything under [Limits](#limits).

## License

© Yogesh Dubey. No open-source license has been chosen yet.
