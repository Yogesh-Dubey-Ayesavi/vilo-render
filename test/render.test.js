// Renders pages with this engine and compares them with the same frames drawn whole by Chrome.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import { fromArguments, needsHyperframes, toArguments } from "../src/options.js";
import { unsupported } from "../src/features.js";
import {
    bitrate,
    frames,
    gpu,
    hasSound,
    keyframes,
    length,
    loudness,
    render,
    similarity,
    tool,
    vulkan,
    workspace,
    worstPatch,
} from "./tools.js";

let work;
before(() => {
    work = workspace();
});
after(() => rmSync(work, { recursive: true, force: true }));

function page(name, body, { duration = 0.2, files = {} } = {}) {
    const dir = join(work, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
        join(dir, "index.html"),
        `<!doctype html><html><head><style>body{margin:0}#root{position:relative;width:320px;height:240px;background:#123}</style></head><body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="${duration}" data-width="320" data-height="240">${body}</div></body></html>`,
    );
    for (const [file, text] of Object.entries(files)) writeFileSync(join(dir, file), text);
    return dir;
}

// The parts of each page with the most going on.
for (const [name, start, end, fps, count] of [
    ["layers", 1.8, 2.8, "30", 30],
    ["effects", 1.8, 2.8, "30", 30],
    ["odd", 1.2, 2.2, "30", 30],
    ["layers", 0.5, 1.5, "25", 25],
    ["nested", 1, 3, "30000/1001", 60],
]) {
    test(`${name} at ${fps} frames a second looks like Chrome's own frames`, async () => {
        const part = { dir: join(work, name), start, end, fps, quality: "standard" };
        const tag = `${name}-${fps.replace("/", "_")}`,
            ours = join(work, `${tag}.mp4`),
            chrome = join(work, `${tag}-chrome.mp4`);
        const report = await render({ ...part, output: ours });
        const reference = await render({ ...part, output: chrome, reference: true });
        assert.equal(report.renderer, "vilo-render");
        assert.equal(report.frames, count);
        assert.equal(frames(ours), count);
        assert.ok(Math.abs(length(ours) - (end - start)) < 0.05, `the video lasts ${length(ours)} s`);
        assert.equal(report.encoder === "libx264", !gpu);
        assert.equal(report.backend === "vulkan", vulkan);
        assert.equal(reference.fullPageFrames, count);
        const like = similarity(ours, chrome);
        console.log(tag, JSON.stringify({ ...like, captures: report.screenshots, whole: report.fullPageFrames }));
        assert.ok(like.worst > 0.95, `worst frame ${like.worst}`);
        if (name === "layers") assert.ok(report.fullPageFrames < count, "no frame was built from layers");
        if (name === "nested") {
            assert.equal(report.audioTracks, 4);
            assert.ok(hasSound(ours) && loudness(ours) > -40);
        }
    });
}

// Nothing else moves here, so every frame would be the first one if the animation were missed.
test("a CSS animation inside an SVG is drawn in every frame", async () => {
    const dir = page(
        "svg",
        `<style>@keyframes line { from { stroke-dashoffset: 260 } to { stroke-dashoffset: 0 } }
        path { fill: none; stroke: gold; stroke-width: 24; stroke-dasharray: 260; animation: line 1s linear both }</style>
        <svg width="320" height="240"><path d="M30 120H290"/></svg>`,
        { duration: 1 },
    );
    const [ours, chrome] = ["svg.mp4", "svg-chrome.mp4"].map((f) => join(work, f));
    const report = await render({ dir, output: ours });
    await render({ dir, output: chrome, reference: true });
    assert.equal(report.fullPageFrames, 0, report.warnings.join("; "));
    const { patch, frame } = worstPatch(ours, chrome);
    assert.ok(patch < 12, `a part of frame ${frame} differs by ${patch}`);
});

test("missing footage and sound are named, or stop the render when asked", async () => {
    const dir = page(
        "missing",
        '<video class="clip" src="none.mp4" data-start="0" data-duration="0.2" muted></video><audio src="gone.wav" data-start="0" data-duration="0.2"></audio>',
    );
    const output = join(work, "missing.mp4"),
        report = await render({ dir, output });
    assert.equal(report.frames, 6);
    for (const file of ["none.mp4", "gone.wav"])
        assert.ok(
            report.warnings.some((n) => n.includes(file)),
            report.warnings.join("; "),
        );
    rmSync(output);
    await assert.rejects(render({ dir, output, bestEffort: false }), /none\.mp4/);
    assert.ok(!existsSync(output));
});

test("a page part that is missing stops the render", async () => {
    const dir = page(
        "no-part",
        '<div data-composition-id="x" data-composition-src="parts/x.html" data-start="0" data-duration="0.2"></div>',
    );
    await assert.rejects(render({ dir, output: join(work, "no-part.mp4") }), /parts\/x\.html.*missing/);
});

test("what the engine cannot do goes to HyperFrames, with the same options, or is refused", async () => {
    const dir = page("animated-image", '<img src="a.gif">'),
        output = join(work, "handed.mp4"),
        bin = join(dir, "node_modules/hyperframes");
    await assert.rejects(render({ dir, output, fallback: false }), /animated images/);
    // a stand-in package whose command writes down the words it was given
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "package.json"), JSON.stringify({ name: "hyperframes", bin: { hyperframes: "cli.js" } }));
    writeFileSync(
        join(bin, "cli.js"),
        'require("fs").writeFileSync(require("path").join(__dirname, "words"), process.argv.slice(2).join("\\n"));',
    );
    const words = () => readFileSync(join(bin, "words"), "utf8").trim().split("\n");
    const byPage = await render({ dir, output, fps: 60, quality: "high" });
    assert.equal(byPage.renderer, "hyperframes");
    assert.match(byPage.warnings[0], /animated images/);
    assert.deepEqual(words().slice(0, 1), ["render"]);
    for (const w of ["--fps=60", "--quality=high", `--output=${output}`])
        assert.ok(words().includes(w), words().join(" "));
    const byOption = await render({
        dir: page("animated-image", ""),
        output: join(work, "x.gif"),
        format: "gif",
        gifLoop: 2,
    });
    assert.match(byOption.warnings[0], /--format/);
    assert.ok(words().includes("--gif-loop=2"));
});

test("every feature the engine lacks is noticed", () => {
    const seen = (html) => unsupported([html], work).length;
    for (const html of [
        "<audio data-automation='{}'>",
        "<div data-hidden>",
        '<div data-lottie-src="a.json">',
        '<div data-start="intro + 0.5">',
        '<div data-start="0" data-playback-rate="1:2">',
        '<img src="a.gif">',
        '<video src="https://example.com/a.mp4">',
        "<script>window.__hyperframes.seek(1)</script>",
        `<audio data-automation='{"version":1,"lanes":[{"target":"speed","points":[{"t":0,"v":1}]}]}'>`,
        "<script>new DotLottieWorker({})</script>",
        "<script>requestAnimationFrame(() => new SharedWorker('w.js'))</script>",
        '<canvas data-color-grading=\'{"preset":"food-pop"}\'>',
        "<div data-color-group='{}'>",
        "<style>img { --hf-color-grading-exposure: 0.2 }</style>",
        "<script>img.setAttribute('data-color-grading', grade)</script>",
    ])
        assert.ok(seen(html), html);
    for (const html of [
        '<div data-start="0" data-duration=" 1.5 " data-track-index="1">',
        "<!-- <div data-hidden> -->",
        '<audio data-automation="{&quot;version&quot;:1,&quot;lanes&quot;:[{&quot;target&quot;:&quot;volume&quot;,&quot;points&quot;:[{&quot;t&quot;:0,&quot;v&quot;:0.5}]}]}">',
        "<script>tl.to('#a', { x: 1 })</script>",
        '<div data-hidden-note="x">',
        '<div data-motion-blur="on">',
        `<audio data-automation='{"version":1,"lanes":[{"target":"fx.a.gain","points":[{"t":0,"v":1,"curve":0.5}]}]}'>`,
        "<script>requestAnimationFrame(draw)</script>",
        "<script>lottie.loadAnimation({})</script>",
        '<html data-composition-variables="[]">',
        "<script>window.__hyperframes.getVariables()</script>",
        '<div data-composition-id="main" data-requires-webgpu>',
        "<script>requestAnimationFrame(() => list.scrollTo(0, 9))</script>",
        "<script>requestAnimationFrame(() => el.attachShadow({ mode: 'open' }))</script>",
        "<script>window.__hf = window.__hf || {}; window.__hf.buildReady = p; addEventListener('hf-seek', draw)</script>",
        "<img src='a.png' data-color-grading='{\"preset\":\"food-pop\"}'>",
        "<video src='a.mp4' data-color-grading='{\"preset\":\"food-pop\"}'>",
        "<script>HyperShader.init({ scenes: ['a', 'b'], transitions: [{ time: 1, shader: 'domain-warp' }] })</script>",
    ])
        assert.equal(seen(html), 0, html);
});

test("command words and library options are the same thing", () => {
    const o = fromArguments(["render", "film", "-o", "a.mp4", "-f", "24", "--no-best-effort", "--video-bitrate=8M"]);
    assert.deepEqual(o, { dir: "film", output: "a.mp4", fps: "24", bestEffort: false, videoBitrate: "8M" });
    assert.deepEqual(toArguments(o), [
        "render",
        "film",
        "--output=a.mp4",
        "--fps=24",
        "--no-best-effort",
        "--video-bitrate=8M",
    ]);
    assert.deepEqual(needsHyperframes(o), []);
    assert.throws(() => fromArguments(["render", "--sparkle"]), /sparkle/);
    assert.throws(() => needsHyperframes({ sparkle: 1 }), /sparkle/);
});

test("wrong values are refused before anything starts", async () => {
    const good = { dir: join(work, "layers"), output: join(work, "never.mp4") };
    for (const [bad, message] of [
        [{ dir: work }, /no index\.html/],
        [{ fps: 29.97 }, /30000\/1001/],
        [{ start: "x" }, /--start/],
        [{ start: 3, end: 2 }, /--end/],
        [{ quality: "best" }, /--quality/],
        [{ crf: 18, videoBitrate: "8M" }, /together/],
        [{ workers: 0 }, /--workers/],
        ...(process.platform === "linux" ? [] : [[{ vulkan: true }, /only for Linux/]]),
    ])
        await assert.rejects(render({ ...good, ...bad }), message);
    assert.ok(!existsSync(good.output));
});

test("graphics hardware is used when it works, and asking for it is an error when it does not", async () => {
    const dir = page("auto", "<b>hello</b>");
    const report = await render({ dir, output: join(work, "auto.mp4"), gpu: undefined });
    assert.equal(frames(report.output), 6);
    if (!vulkan) assert.deepEqual(report.warnings, []);
    const required = render({ dir, output: join(work, "required.mp4"), gpu: true });
    if (report.encoder === "libx264") await assert.rejects(required, /--gpu cannot be used/);
    else assert.equal((await required).encoder, report.encoder);
    await assert.rejects(render({ dir, gpu: true, crf: 18 }), /leave out --gpu/);
    console.log("automatic:", report.encoder);
});

test("bitrates and keyframes are followed, on the graphics hardware too", async () => {
    const dir = page("busy", '<video src="two.mp4" data-start="0" data-duration="3" muted></video>', { duration: 3 });
    const noise = "testsrc2=s=320x240:r=30:d=3,noise=alls=30:allf=t"; // hard enough to need every bit it is given
    tool("ffmpeg", [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        noise,
        "-pix_fmt",
        "yuv420p",
        "-crf",
        "10",
        join(dir, "two.mp4"),
    ]);
    const sizes = [];
    for (const videoBitrate of ["1000k", "3000k"]) {
        const output = join(work, `rate-${videoBitrate}.mp4`);
        const report = await render({ dir, output, videoBitrate, keyframeInterval: 0.5 });
        assert.equal(report.encoder === "libx264", !gpu);
        assert.equal(frames(output), 90);
        sizes.push(bitrate(output));
        assert.ok(keyframes(output) >= 6, `${keyframes(output)} keyframes`);
    }
    console.log("bitrates", sizes);
    assert.ok(Math.abs(sizes[0] / 1e6 - 1) < 0.25, `1000k became ${sizes[0]}`);
    assert.ok(Math.abs(sizes[1] / 3e6 - 1) < 0.25, `3000k became ${sizes[1]}`);
    const output = join(work, "capped.mp4");
    await render({ dir, output, quality: "high", maxBitrate: "1000k", bufferSize: "1000k" });
    assert.ok(bitrate(output) < 1.25e6, `1000k at most became ${bitrate(output)}`);
});

test("the default file name and stopping", async () => {
    const dir = page("small", "<b>hello</b>", { duration: 2 });
    const { output } = await render({ dir });
    assert.match(output, /small[\\/]renders[\\/]small_\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d\.mp4$/);
    assert.equal(hasSound(output), false);
    const stop = new AbortController();
    await assert.rejects(
        render({ dir, output: join(work, "stopped.mp4"), signal: stop.signal, onProgress: () => stop.abort() }),
    );
    assert.deepEqual(
        readdirSync(work).filter((f) => f.startsWith("stopped")),
        [],
    );
});

test("the command ends as soon as its video is made", () => {
    // a timer left running keeps Node alive after the render, which the API's own timings do not show
    const dir = page("ends", '<div style="width:40px;height:40px;background:#fff"></div>'),
        output = join(work, "ends.mp4");
    const began = Date.now();
    const r = tool(process.execPath, [
        fileURLToPath(new URL("../bin/vilo-render.js", import.meta.url)),
        "render",
        dir,
        "-o",
        output,
        "--json",
        ...(gpu ? [] : ["--no-gpu"]),
    ]);
    const seconds = (Date.now() - began) / 1000,
        report = JSON.parse(r.stdout.trim().split("\n").pop());
    assert.ok(seconds < report.totalTime + 10, `the command took ${seconds} s for a ${report.totalTime} s render`);
});
