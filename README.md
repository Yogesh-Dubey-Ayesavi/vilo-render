<div align="center">

# V I L O &nbsp; R E N D E R

**Make videos in code. A fast, CPU-first renderer for Node.js that needs no GPU.**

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

Here you do that in code. Add clips, text, textures and audio as layers, and `vilo-render` composites them and encodes an H.264 MP4. You can also design the video as a web page, with HTML, CSS and [GSAP](https://gsap.com).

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

**2. Add `vilo-render`** to your project, and the browser it uses.

```bash
npm install github:Yogesh-Dubey-Ayesavi/vilo-render
npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.cache/puppeteer
```

**3. Make a video.** Save this as `video.mjs` next to a clip called `clip.mp4`:

```js
import { createVideo } from "vilo-render";

await createVideo({ width: 1080, height: 1920 })
    .clip("clip.mp4")
    .text("Hello, world", { start: 1, animate: "rise" })
    .render("hello.mp4");
```

**4. Run it.**

```bash
node video.mjs
```

The first render takes a little longer, because it also compiles the engine.

## Node.js API

Build the video in code. You need no project folder and no HTML, only the paths of your files.

```js
import { createVideo } from "vilo-render";

const report = await createVideo({ width: 1080, height: 1920 })
    .clip("intro.mp4", { duration: 5 })
    .clip("beach.mp4", { trim: 2, duration: 6, transition: 0.5 })
    .texture("grain")
    .text("Hello, world", { start: 1, duration: 3, animate: "rise", exit: "fade" })
    .image("logo.png", { position: "top-right", width: 180 })
    .audio("music.mp3", { volume: 0.4, fadeOut: 1 })
    .render("out.mp4");

console.log(report.total_s, report.notes);
```

Each call adds a layer on top of the ones before it. Clips play one after another. Everything else starts at 0 and lasts until the end, unless you give it a `start` and a `duration`, in seconds.

### Layers

| Method | Adds | Its own options |
| --- | --- | --- |
| `clip(file)` | Footage | `trim`, `speed`, `volume`, `muted`, `fadeIn`, `fadeOut`, `fit`, `transition` |
| `image(file)` | A picture | `fit` |
| `texture(name or file)` | `grain`, `paper`, `scanlines`, `vignette`, or your own image or footage | `fit`, `size` |
| `shape("rectangle" or "circle")` | A colour or gradient shape | `fill` |
| `text(words)` | A title | `font`, `size`, `weight`, `color`, `align`, `stroke`, `background`, `padding`, `by`, `stagger` |
| `captions(lines)` | Timed captions, which can light up each word | `highlight`, and the text options |
| `group(build)` | Several layers that move and fade as one | |
| `html(markup)` | Any HTML, for everything else | |
| `audio(file)` | Music, voice or effects | `trim`, `speed`, `volume`, `fadeIn`, `fadeOut`, `loop` |

All of them except `audio` also take:

| To change | Options |
| --- | --- |
| Time | `start`, `duration` |
| Place and size | `position` such as `"bottom-left"`, or `x` and `y`; `margin`, `width`, `height`, `rotate`, `scale` |
| Look | `opacity`, `blend`, `blur`, `brightness`, `contrast`, `saturation`, `grayscale`, `radius`, `border`, `shadow`, `mask`, `css` |
| Movement | `animate` and `exit`: `fade`, `rise`, `drop`, `left`, `right`, `zoom`, `pop` or `blur`; `keyframes` for your own |

### Examples

**Texture and light leak**

```js
video
    .texture("paper", { opacity: 0.4 })
    .texture("light-leak.mp4", { blend: "screen", opacity: 0.8 });
```

**Keyframes**

```js
video.image("photo.jpg", {
    keyframes: [
        { at: 0, scale: 1 },
        { at: 5, scale: 1.2, x: -40, ease: "out" },
    ],
});
```

**A group:** a card that slides in with its text

```js
video.group(
    (card) => {
        card.shape("rectangle", { fill: "#14213d", radius: 32 });
        card.text("New episode", { size: 64 });
    },
    { start: 2, duration: 4, width: 800, height: 240, position: "bottom", animate: "left", exit: "fade" },
);
```

**Captions that follow the voice**

```js
video.captions([
    {
        words: [
            { text: "Hello", start: 0.2, end: 0.6 },
            { text: "world", start: 0.6, end: 1.1 },
        ],
    },
]);
```

**Many versions from data**

```js
for (const name of ["Asha", "Ravi", "Meera"]) {
    await createVideo({ width: 1080, height: 1920 })
        .clip("intro.mp4")
        .text(`Hello, ${name}`, { animate: "pop" })
        .render(`out/${name}.mp4`);
}
```

**Show progress and allow cancelling**

```js
const controller = new AbortController();
await video.render("out.mp4", {
    quality: "high",
    onProgress: ({ seconds, step }) => console.log(seconds.toFixed(1), step),
    signal: controller.signal, // controller.abort() stops the render
});
```

`font(name, file)` adds a font file. A misspelt option or a missing file stops with an error that says what is wrong.

### The report

`render()` returns a report. If it fails, it throws an error that says why, and no half-finished video is left behind.

| Field | Meaning |
| --- | --- |
| `output` | Path of the finished video |
| `total_s` | Render time in seconds |
| `frames`, `duration_s` | Length of the video |
| `full_page_frames` | Frames that fell back to a full Chrome screenshot. Fewer is faster |
| `notes` | Warnings: missing files, page errors, slow parts |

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
npx vilo-render render my-video -o out.mp4 --quality high --fps 30
```

Add `--json` to print the report as JSON, so other programs can read it.

## Options

`render()` and the command line take the same options. On the command line, use dashes: `videoBitrate` becomes `--video-bitrate`.

| Option | What it does | If left out |
| --- | --- | --- |
| `dir` | The folder with your `index.html`. Not needed with `createVideo`. On the command line, just write its path | The current folder |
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
src/video.js         createVideo: turns layers into a page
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
