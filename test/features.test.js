// Lottie, scripts on the clock, motion blur and sound effects. What each page should show is worked out here, because
// Chrome alone cannot say: its own screenshots have no motion blur, and a script does not wait for them.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { gpu, loudness, render, similarity, tool, workspace } from "./tools.js";

let work;
before(() => {
    work = workspace();
});
after(() => rmSync(work, { recursive: true, force: true }));

const W = 320,
    H = 240;
function page(name, body, { duration = 1, root = "" } = {}) {
    const dir = join(work, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
        join(dir, "index.html"),
        `<!doctype html><html><head><style>body{margin:0}#root{position:relative;overflow:hidden;width:${W}px;height:${H}px;background:#000}#root>*{position:absolute}</style></head><body>
    <div id="root" data-composition-id="main" data-start="0" data-duration="${duration}" data-width="${W}" data-height="${H}" ${root}>${body}</div></body></html>`,
    );
    return dir;
}
/** One frame in shades of grey, as at(x, y) from 0 to 255. */
function picture(file, frame) {
    const r = spawnSync("ffmpeg", [
        ...["-v", "error", "-i", file, "-vf", `select=eq(n\\,${frame}),scale=out_range=pc,format=gray`],
        ...["-frames:v", "1", "-f", "rawvideo", "-"],
    ]);
    assert.equal(r.stdout.length, W * H, String(r.stderr));
    return (x, y) => r.stdout[y * W + x];
}
/** Where the white part of a row begins, from the light in the 60 pixels around it. */
const edge = (at, y) => [...Array(W).keys()].findIndex((x) => at(x, y) > 127);
const near = (a, b, by, what) => assert.ok(Math.abs(a - b) <= by, `${what}: ${a} instead of ${b}`);
const quality = gpu ? "high" : "delivery";

test("Lottie players are shown at each frame's time, counted from their own part of the film", async () => {
    // A stand-in with the functions that lottie-web and dotLottie players have. It plays by itself until it is stopped.
    const player = (id, more) =>
        `{ wrapper: ${id}, totalFrames: 60, isLoaded: true, show(f) { ${id}.style.transform = "translateX(" + 4 * f + "px)" }, ${more} }`;
    const dir = page(
        "lottie",
        `<b id="a" style="top:20px;width:20px;height:20px;background:#fff"></b>
        <div data-composition-id="late" data-start="0.5" data-duration="0.5" style="top:100px"><b id="b" style="position:absolute;width:20px;height:20px;background:#fff"></b></div>
        <script>window.__hfLottie = [
            ${player("a", "frameRate: 60, goToAndStop(f) { this.show(f) }")},
            ${player("b", "duration: 1, pause() {}, setFrame(f) { this.show(f) }")}];</script>`,
    );
    const output = join(work, "lottie.mp4"),
        report = await render({ dir, output, quality });
    assert.equal(report.fullPageFrames, 0);
    near(edge(picture(output, 10), 30), 80, 1, "the first player at frame 10");
    near(edge(picture(output, 21), 110), 48, 1, "the second player, 6 frames after it began");
});

test("scripts on the clock do in every frame what they would do in a browser", async () => {
    const dir = page(
        "clock",
        `<b id="a" style="top:20px;width:20px;height:20px;background:#fff"></b>
        <b id="b" style="top:80px;width:20px;height:20px;background:#fff;transition:transform .4s linear"></b>
        <canvas id="c" width="320" height="20" style="top:140px"></canvas>
        <script>
            const began = performance.now(), g = c.getContext("2d");
            requestAnimationFrame(function step(now) {
                a.style.left = (now - began) / 1000 * 200 + "px";
                g.clearRect(0, 0, 320, 20);
                g.fillStyle = "#fff";
                g.fillRect((Date.now() - first) / 1000 * 150, 0, 20, 20);
                requestAnimationFrame(step);
            });
            const first = Date.now();
            setTimeout(() => (b.style.transform = "translateX(200px)"), 300);
        </script>`,
    );
    const output = join(work, "clock.mp4"),
        again = join(work, "clock2.mp4");
    await render({ dir, output, quality });
    const at = picture(output, 15); // half a second
    near(edge(at, 30), 100, 5, "moved by requestAnimationFrame");
    near(edge(at, 90), 100, 10, "in the middle of a transition that a timer started");
    near(edge(at, 150), 75, 5, "painted on a canvas");
    await render({ dir, output: again, quality });
    assert.equal(similarity(output, again).worst, 1, "two renders differ");
});

test("motion blur is the average over the time the shutter is open", async () => {
    const body = `<style>@keyframes go{from{transform:translateX(0)}to{transform:translateX(900px)}}@keyframes turn{to{transform:rotate(720deg)}}</style>
        <b style="left:-300px;top:20px;width:100px;height:20px;background:#fff;animation:go 1s linear both"></b>
        <b style="left:-300px;top:60px;width:100px;height:20px;font:20px/20px Arial;background:#fff;color:#fff;border-radius:1px;animation:go 1s linear both" data-motion-blur="off">x</b>
        <b style="left:200px;top:120px;width:100px;height:100px;border-radius:2px;background:linear-gradient(#fff,#fff);animation:turn 1s linear both"></b>
        <b style="left:20px;top:140px;width:40px;height:40px;background:#fff"></b>`;
    const dir = page("blur", body, { root: 'data-motion-blur="on" data-motion-blur-shutter="360"' }),
        output = join(work, "blur.mp4"),
        sharp = join(work, "sharp.mp4");
    const report = await render({ dir, output, quality });
    assert.equal(report.fullPageFrames, 0, report.warnings.join("; "));
    // 30 pixels a frame: at frame 15 the box begins at 150, and its edge is a ramp from 135 to 165.
    const at = picture(output, 15);
    for (const [x, light] of [
        [130, 0],
        [142, 64],
        [150, 132],
        [157, 191],
        [175, 255],
        [250, 124],
        [270, 0],
    ])
        near(at(x, 30), light, 9, `the smear at ${x}`);
    near(at(145, 70), 0, 6, "left of what has no blur");
    near(at(155, 70), 255, 6, "inside what has no blur");
    near(at(40, 160), 255, 3, "something that stands still");
    near(at(250, 170), 255, 3, "the middle of what turns");
    const corner = at(250 + 57, 170); // outside the square, but the corner passes there
    assert.ok(corner < 250, `the corner's path is ${corner}`);
    await render({ dir, output: sharp, quality, pageMotionBlur: "off" });
    near(picture(sharp, 15)(145, 30), 0, 6, "the smear with --page-motion-blur=off");
});

test("motion blur over glass and blend modes keeps what is behind", async () => {
    const dir = page(
        "blur-glass",
        `<style>@keyframes go{to{transform:translateX(200px)}}</style>
        <i style="inset:0;background:#808080"></i>
        <b style="left:20px;top:20px;width:80px;height:60px;backdrop-filter:blur(4px);background:#ffffff01;animation:go .5s linear both"></b>
        <b style="left:20px;top:120px;width:80px;height:60px;background:#808080;mix-blend-mode:multiply;animation:go .5s linear both"></b>`,
        { duration: 0.5, root: 'data-motion-blur="on"' },
    );
    const output = join(work, "glass.mp4");
    await render({ dir, output, quality });
    const at = picture(output, 7);
    near(at(150, 50), 128, 5, "seen through the glass");
    near(at(150, 150), 64, 5, "multiplied");
    near(at(300, 150), 128, 5, "the page");
});

test("effect chains and automation change the sound", async () => {
    const tone = (name, hz) =>
        tool("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `sine=${hz}:d=1`, join(work, "sound", name)]);
    const chain = (type, params, id = "f") =>
        `data-fx-chain='${JSON.stringify({ version: 1, nodes: [{ type, id, params }] })}'`;
    const make = async (body, root) => {
        const output = join(work, "sound.mp4"),
            dir = page("sound", body, { root });
        tone("high.wav", 6000);
        const report = await render({ dir, output, quality });
        assert.deepEqual(report.warnings, []);
        return loudness(output);
    };
    const audio = (more) => `<audio src="high.wav" data-start="0" data-duration="1" ${more}></audio>`;
    const plain = await make(audio("")),
        low = await make(audio(chain("lowpass", { frequency: 300 }))),
        grouped = await make(
            audio('data-audio-group="g"') +
                `<hf-audio-group id="g" data-volume="0.5" ${chain("lowpass", { frequency: 300 })}></hf-audio-group>`,
        ),
        all = await make(audio(""), chain("lowpass", { frequency: 300 }));
    const lane = {
        target: "volume",
        points: [
            { t: 0, v: 0, curve: 1 },
            { t: 1, v: 1 },
        ],
    }; // rises late
    const rising = await make(audio(`data-automation='${JSON.stringify({ version: 1, lanes: [lane] })}'`));
    assert.ok(low < plain - 25, `a low-pass filter leaves ${low} dB of ${plain} dB`);
    near(grouped, low - 6, 1.5, "a group at half volume with the same filter");
    near(all, low, 1.5, "the same filter on everything");
    near(rising, plain - 9.5, 1, "a curved volume lane"); // the mean of t^8 is 1/9
});

test("page variables come from their defaults, --variables and the scenes' hosts", async () => {
    const dir = page(
        "variables",
        `<b style="top:20px;left:0;height:20px;width:var(--wide);background:#fff"></b>
        <b id="script" style="top:60px;left:0;height:20px;background:#fff"></b>
        <b data-var-text="label" style="top:100px;left:0;font:20px/20px Arial;color:#fff">x</b>
        <div data-composition-id="part" data-composition-src="part.html" data-start="0" data-duration="1"
            data-variable-values='{"inner":"240px"}' style="top:140px;left:0;width:320px;height:40px"></div>
        <script>document.getElementById("script").style.width = window.__hyperframes.getVariables().size * 10 + "px";</script>`,
    );
    const html = join(dir, "index.html");
    writeFileSync(
        html,
        readFileSync(html, "utf8").replace(
            "<html>",
            `<html data-composition-variables='[{"id":"wide","type":"string","default":"100px"},{"id":"size","type":"number","default":5},{"id":"label","type":"string","default":"l"}]'>`,
        ),
    );
    writeFileSync(
        join(dir, "part.html"),
        `<html data-composition-variables='[{"id":"inner","type":"string","default":"40px"}]'><body><div data-composition-id="part" data-width="320" data-height="40">
        <b style="position:absolute;left:0;top:0;height:20px;width:var(--inner);background:#fff"></b></div></body></html>`,
    );
    const output = join(work, "variables.mp4"),
        report = await render({ dir, output, quality, variables: { wide: "200px", label: "a longer label" } });
    assert.equal(report.renderer, "vilo-render", report.warnings.join("; "));
    const at = picture(output, 0),
        end = (y) => [...Array(W).keys()].findLastIndex((x) => at(x, y) > 127); // where the white part of a row ends
    near(end(30), 199, 1, "--variables");
    near(end(70), 49, 1, "getVariables() and a default");
    near(end(150), 239, 1, "the host's value for its scene");
    assert.ok(end(110) > 60, "data-var-text");
    await assert.rejects(
        render({ dir, output, quality, variables: { nothing: 1 }, strictVariables: true }),
        /"nothing", which is not a declared variable/,
    );
});

test("3D and WebGPU pages draw each frame in their hf-seek listener", async () => {
    // The light of each canvas is the frame's time, so a frame drawn at the wrong time shows.
    const dir = page(
        "seek",
        `<canvas id="gl" width="320" height="100" style="top:0;left:0"></canvas>
        <canvas id="gpu" width="320" height="100" style="top:120px;left:0"></canvas>
        <script>
            const gl = document.getElementById("gl").getContext("webgl");
            let draw = null;
            window.__hf = window.__hf || {};
            window.__hf.buildReady = navigator.gpu.requestAdapter().then((a) => a.requestDevice()).then((device) => {
                const ctx = document.getElementById("gpu").getContext("webgpu");
                ctx.configure({ device, format: navigator.gpu.getPreferredCanvasFormat() });
                draw = (t) => {
                    const e = device.createCommandEncoder();
                    e.beginRenderPass({ colorAttachments: [{ view: ctx.getCurrentTexture().createView(), loadOp: "clear", storeOp: "store", clearValue: { r: t, g: t, b: t, a: 1 } }] }).end();
                    device.queue.submit([e.finish()]);
                    return device.queue.onSubmittedWorkDone();
                };
            });
            addEventListener("hf-seek", (e) => {
                const t = e.detail.time;
                gl.clearColor(t, t, t, 1);
                gl.clear(gl.COLOR_BUFFER_BIT);
                e.detail.waitUntil(draw(t));
            });
        </script>`,
    );
    const output = join(work, "seek.mp4"),
        report = await render({ dir, output, quality });
    assert.equal(report.renderer, "vilo-render", report.warnings.join("; "));
    for (const f of [6, 15, 27]) {
        const at = picture(output, f),
            light = Math.round((255 * f) / 30);
        near(at(160, 50), light, 6, `WebGL at frame ${f}`);
        near(at(160, 170), light, 6, `WebGPU at frame ${f}`);
    }
});

test("scripts that change shadow roots or scroll are recorded like the rest of the page", async () => {
    const dir = page(
        "shadow-scroll",
        `<x-a id="a" style="top:0;left:0;width:320px;height:40px"></x-a>
        <div id="list" style="top:60px;left:0;width:320px;height:40px;overflow:hidden">
            <b style="display:block;height:100px"></b><b style="display:block;width:20px;height:40px;background:#fff"></b><b style="display:block;height:400px"></b>
        </div>
        <script>
            // a closed shadow root, moved by the clock, and a box that the clock scrolls into view
            const root = document.getElementById("a").attachShadow({ mode: "closed" });
            root.innerHTML = '<i style="position:absolute;top:10px;width:20px;height:20px;background:#fff"></i>';
            const box = root.querySelector("i"), list = document.getElementById("list"), began = performance.now();
            requestAnimationFrame(function step(now) {
                const t = (now - began) / 1000;
                box.style.left = t * 200 + "px";
                list.scrollTop = Math.min(100, t * 200);
                requestAnimationFrame(step);
            });
        </script>`,
    );
    const output = join(work, "shadow-scroll.mp4"),
        report = await render({ dir, output, quality });
    assert.equal(report.renderer, "vilo-render", report.warnings.join("; "));
    const at = picture(output, 15);
    near(edge(at, 20), 100, 2, "moved inside a closed shadow root");
    near(at(10, 80), 255, 3, "scrolled into view");
    near(at(10, 62), 255, 3, "scrolled into view, at the top");
    near(picture(output, 3)(10, 80), 0, 3, "not yet scrolled into view");
});

test("web workers run on the same clock, and draw on canvases handed to them", async () => {
    const dir = page(
        "worker",
        `<canvas id="c" width="320" height="40" style="top:0;left:0"></canvas>
        <b id="b" style="top:60px;left:0;width:20px;height:20px;background:#fff"></b>
        <script>
            const off = document.getElementById("c").transferControlToOffscreen(), w = new Worker("draw.js");
            w.postMessage({ canvas: off }, [off]);
            new Worker("count.js").onmessage = (e) => (document.getElementById("b").style.left = e.data * 10 + "px");
        </script>`,
    );
    writeFileSync(
        join(dir, "draw.js"),
        `let g, began;
        onmessage = (e) => { g = e.data.canvas.getContext("2d"); began = performance.now(); requestAnimationFrame(step); };
        function step(now) { g.clearRect(0, 0, 320, 40); g.fillStyle = "#fff"; g.fillRect((now - began) / 1000 * 200, 10, 20, 20); requestAnimationFrame(step); }`,
    );
    writeFileSync(join(dir, "count.js"), "let n = 0; setInterval(() => postMessage(++n), 100);");
    const output = join(work, "worker.mp4"),
        again = join(work, "worker2.mp4"),
        report = await render({ dir, output, quality });
    assert.equal(report.renderer, "vilo-render", report.warnings.join("; "));
    const at = picture(output, 15);
    near(edge(at, 20), 100, 5, "drawn by a worker on an offscreen canvas");
    near(edge(at, 70), 50, 1, "moved by a worker's timer"); // five ticks of 100 ms by half a second
    await render({ dir, output: again, quality });
    assert.equal(similarity(output, again).worst, 1, "two renders differ");
});

test("shader transitions are drawn by the page each frame, as HyperFrames asks HyperShader to", async () => {
    // A stand-in for HyperShader that keeps its side of the bargain: it wraps window.__hf.seek, and draws the
    // transition's progress when asked to resolve. Real HyperShader needs its package, which tests cannot fetch.
    const dir = page(
        "shader",
        `<canvas id="c" width="320" height="240" style="top:0;left:0;display:none"></canvas>
        <script>
            const HyperShader = { ready: window.__HF_VIRTUAL_TIME__ && window.__HF_PAGE_SIDE_COMPOSITING__ };
            const c = document.getElementById("c"), g = c.getContext("2d");
            let at = 0;
            const wrap = setInterval(() => {
                const seek = window.__hf && window.__hf.seek;
                if (typeof seek !== "function") return;
                clearInterval(wrap);
                window.__hf.seek = (t) => { seek(t); at = t; c.style.display = "none"; window.__hf_page_composite_pending = t >= 0.2 && t < 0.8; };
            }, 50);
            window.__hf_page_composite_prepare = async () => true;
            window.__hf_page_composite_resolve = () => {
                const light = Math.round(((at - 0.2) / 0.6) * 255);
                g.fillStyle = HyperShader.ready ? "rgb(" + light + "," + light + "," + light + ")" : "red";
                g.fillRect(0, 0, 320, 240);
                c.style.display = "block";
            };
        </script>`,
    );
    const output = join(work, "shader.mp4"),
        report = await render({ dir, output, quality });
    assert.equal(report.renderer, "vilo-render", report.warnings.join("; "));
    near(picture(output, 3)(160, 120), 0, 4, "before the transition");
    for (const f of [9, 15, 21])
        near(picture(output, f)(160, 120), Math.round(((f / 30 - 0.2) / 0.6) * 255), 6, `frame ${f}`);
    near(picture(output, 27)(160, 120), 0, 4, "after the transition");
});

test("colour grading of images and footage comes from HyperFrames' runtime, made once into a table", async () => {
    // A stand-in for HyperFrames' runtime that grades as the real one does, into a canvas beside each picture:
    // "invert" changes each pixel by itself, "vignette" darkens by the distance from the middle.
    const hyperframes = join(work, "hf-grading"),
        dist = join(hyperframes, "node_modules/hyperframes/dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "fontLocalizeCli.js"), 'import { injectDeterministicFontFaces } from "./fonts.js";');
    writeFileSync(join(dist, "fonts.js"), "export const injectDeterministicFontFaces = (html) => html;");
    writeFileSync(
        join(dist, "hyperframe.runtime.iife.js"),
        `(async () => {
            for (const el of document.querySelectorAll("img[data-color-grading]")) {
                await el.decode();
                const kind = JSON.parse(el.getAttribute("data-color-grading")).preset;
                const c = document.createElement("canvas"), w = (c.width = el.naturalWidth), h = (c.height = el.naturalHeight);
                const g = c.getContext("2d");
                g.drawImage(el, 0, 0);
                const d = g.getImageData(0, 0, w, h);
                for (let p = 0; p < d.data.length; p += 4)
                    for (let k = 0; k < 3; k++) {
                        const i = p / 4, x = i % w, y = Math.floor(i / w), far = Math.hypot(x / w - 0.5, y / h - 0.5);
                        d.data[p + k] = kind === "invert" ? 255 - d.data[p + k] : d.data[p + k] * (1 - far);
                    }
                g.putImageData(d, 0, 0);
                c.id = "__hf_color_grading_" + el.id;
                el.after(c);
            }
        })();`,
    );
    const make = (name, kind) => {
        const dir = page(
            name,
            `<video src="grey.mp4" muted data-start="0" data-duration="1" style="top:0;left:0;width:160px;height:120px" data-color-grading='{"preset":"invert"}'></video>
            <img src="grey.png" style="top:120px;left:0;width:160px;height:120px" data-color-grading='{"preset":"${kind}"}'>
            <img src="grey.png" style="top:120px;left:160px;width:160px;height:120px">`,
        );
        tool("ffmpeg", [
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=0x404040:s=160x120:d=1:r=30",
            "-pix_fmt",
            "yuv420p",
            join(dir, "grey.mp4"),
        ]);
        tool("ffmpeg", [
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=0x404040:s=160x120",
            "-frames:v",
            "1",
            join(dir, "grey.png"),
        ]);
        return dir;
    };
    const output = join(work, "grading.mp4"),
        report = await render({ dir: make("grading", "invert"), output, quality, hyperframes });
    assert.equal(report.renderer, "vilo-render", report.warnings.join("; "));
    const at = picture(output, 15);
    near(at(80, 60), 255 - 64, 6, "graded footage");
    near(at(80, 180), 255 - 64, 6, "graded image");
    near(at(240, 180), 64, 6, "an image without grading");
    // a vignette looks at where a pixel is, which no table can say
    await assert.rejects(
        render({
            dir: make("vignette", "vignette"),
            output: join(work, "vignette.mp4"),
            quality,
            hyperframes,
            fallback: false,
        }),
        /vignettes/,
    );
});
