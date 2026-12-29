// Text and SVG shapes that change in every frame are drawn from their outlines. They must look like Chrome's own.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { parsePath } from "../src/outlines.js";
import { gpu, render, similarity, worstPatch } from "./tools.js";

let work;
before(() => (work = mkdtempSync(join(tmpdir(), "vilo-render-draw-"))));
after(() => rmSync(work, { recursive: true, force: true }));

const DURATION = 0.8;
async function compare(name, css, body, expected) {
    const dir = join(work, name),
        clip = `data-start="0" data-duration="${DURATION}"`;
    mkdirSync(dir);
    writeFileSync(
        join(dir, "index.html"),
        `<!doctype html><html><head><style>body{margin:0;background:#101820;color:#fff}
        #root>*{animation:${DURATION}s linear both}${css}</style></head><body>
        <div id="root" data-composition-id="main" data-start="0" data-duration="${DURATION}" data-width="640" data-height="480">${body.replaceAll("CLIP", clip)}</div></body></html>`,
    );
    const options = { dir, fps: "30", ...(gpu ? { quality: "high" } : { crf: 6, preset: "faster" }) },
        ours = join(dir, "ours.mp4"),
        chrome = join(dir, "chrome.mp4");
    const report = await render({ ...options, output: ours });
    await render({ ...options, output: chrome, reference: true });
    const like = { ...similarity(ours, chrome), ...worstPatch(ours, chrome) },
        modes = Object.fromEntries(report.layers.map((l) => [l.id, l.mode.split(" (")[0]]));
    console.log(name, JSON.stringify({ ...like, screenshots: report.screenshots }), report.warnings.join("; "));
    // On Windows the self-check finds text drawn from outlines unlike Chrome's own there, so those layers are captured
    // instead. The picture is still checked below.
    if (process.platform !== "win32")
        for (const id of expected.drawn ?? []) assert.equal(modes["#" + id], "drawn from outlines", id);
    for (const id of expected.chrome ?? []) assert.notEqual(modes["#" + id], "drawn from outlines", id);
    assert.deepEqual(
        report.warnings.filter((w) => !/Vulkan|--vulkan/.test(w)),
        [],
    );
    assert.ok(like.worst > 0.98, `worst frame ${like.worst}`);
    assert.ok(like.patch < 6, `a part of frame ${like.frame} differs by ${like.patch}`);
    return report;
}

test("text that changes in every frame", async () => {
    await compare(
        "text",
        `#root>*{position:absolute;left:20px;margin:0;white-space:nowrap;font:40px Arial,sans-serif}
        #size{top:10px;animation-name:size}@keyframes size{from{font-size:20px}to{font-size:60px}}
        #spacing{top:90px;font:italic 700 36px Georgia,serif;animation-name:spacing}@keyframes spacing{from{letter-spacing:-2px}to{letter-spacing:9px}}
        #color{top:150px;animation-name:color}@keyframes color{from{color:#fff}to{color:rgba(255,60,20,.6)}}
        #turned{top:230px;left:300px;animation-name:turned;font-weight:700}@keyframes turned{from{font-size:20px;transform:rotate(0)}to{font-size:44px;transform:rotate(20deg)}}
        #faded{top:210px;animation-name:faded}@keyframes faded{from{font-size:20px;opacity:0}to{font-size:50px;opacity:1}}
        #upper{top:290px;text-transform:uppercase;font:600 30px "Courier New",monospace;animation-name:size2}@keyframes size2{from{font-size:14px}to{font-size:31px}}
        #huge{top:300px;left:300px;font-weight:700;animation-name:huge}@keyframes huge{from{font-size:90px}to{font-size:300px}}`,
        `<p id="size" CLIP>AVATAR To. office</p><p id="spacing" CLIP>Spacing &amp; Wave</p><p id="color" CLIP>“Colour” – 100%</p>
        <p id="turned" CLIP>Turning</p><p id="faded" CLIP>Fading in</p><p id="upper" CLIP>Upper é ü</p><p id="huge" CLIP>Rg</p>`,
        { drawn: ["size", "spacing", "color", "turned", "faded", "huge"] },
    );
});

test("shapes that change in every frame", async () => {
    await compare(
        "shapes",
        `svg{position:absolute;left:0;top:0;animation:none!important}path,circle,rect,line,polyline,polygon,ellipse{fill:none;stroke-width:12;animation:draw ${DURATION}s linear both}
        #curve *{stroke-dasharray:900}@keyframes draw{from{stroke-dashoffset:900}to{stroke-dashoffset:0}}
        #dots *{stroke-dasharray:24 18 4;stroke-width:8}
        #thick *{animation-name:thick}@keyframes thick{from{stroke-width:1px}to{stroke-width:26px}}
        #filled *{animation-name:filled;stroke-width:3px;stroke:#fff}@keyframes filled{from{fill:#2266ff;fill-opacity:.2}to{fill:#ff2266;fill-opacity:1}}`,
        `<svg id="curve" CLIP width="640" height="120"><path stroke="#ff9a3c" d="M10 60 C 120 -60 200 180 320 60 S 500 0 620 90"/></svg>
        <svg id="dots" CLIP width="640" height="120" style="top:110px"><circle cx="60" cy="60" r="45" stroke="#6cf"/><rect x="130" y="15" width="120" height="90" rx="20" stroke="#fc6" stroke-linecap="round"/><path d="M290 100L340 20l50 80zm120-80h80v80" stroke="#c6f" stroke-linejoin="round"/><path pathLength="100" d="M520 100A60 40 20 1 1 610 60" stroke="#fff"/></svg>
        <svg id="thick" CLIP viewBox="0 0 320 60" width="640" height="120" style="top:230px"><polyline points="10,50 30,10 50,50 70,10" stroke="#6f6"/><polyline points="100,50 120,10 140,50" stroke="#f66" stroke-linejoin="round" stroke-linecap="round"/><polyline points="170,50 190,10 210,50" stroke="#66f" stroke-linejoin="bevel" stroke-linecap="square"/><g transform="rotate(12 270 30)"><polygon points="250,15 290,15 290,45 250,45" stroke="#ff6" stroke-opacity=".5"/></g></svg>
        <svg id="filled" CLIP width="640" height="120" style="top:350px"><path fill-rule="evenodd" d="M20 10H120V110H20ZM45 35H95V85H45Z"/><ellipse cx="210" cy="60" rx="60" ry="40"/><path d="M300 100Q350 -40 400 100T500 100"/></svg>`,
        { drawn: ["curve", "dots", "thick", "filled"] },
    );
});

test("text shadows are drawn from outlines, and what cannot be drawn is still captured by Chrome", async () => {
    await compare(
        "chrome",
        `#root>*{position:absolute;left:20px;margin:0;font:30px Arial,sans-serif;animation-name:size}@keyframes size{from{font-size:20px}to{font-size:40px}}
        #shadow{top:10px;text-shadow:2px 2px 4px #f00}#wrapped{top:70px;width:300px}#emoji{top:210px}#outline{top:270px;-webkit-text-stroke:1px #f0f}#under{top:330px;text-decoration:underline}#mixed{top:390px}`,
        `<p id="shadow" CLIP>Shadow</p><p id="wrapped" CLIP>These words need more than one line to fit</p><p id="emoji" CLIP>Party 🎉</p>
        <p id="outline" CLIP>Outline</p><p id="under" CLIP>Underline</p><p id="mixed" CLIP>One <b>bold</b> word</p>`,
        { drawn: ["shadow"], chrome: ["wrapped", "emoji", "outline", "under", "mixed"] },
    );
});

test("one screenshot of the whole page replaces many of its layers when that is cheaper", async () => {
    const report = await compare(
        "whole",
        `#root>*{position:absolute;left:10px;margin:0;font:700 60px Arial,sans-serif;text-decoration:underline #f60;animation-name:size}@keyframes size{from{font-size:50px}to{font-size:90px}}`,
        [...Array(9).keys()].map((i) => `<p id="p${i}" CLIP style="top:${i * 45}px">Overlapping ${i}</p>`).join(""),
        {},
    );
    assert.equal(report.fullPageFrames, report.frames);
    assert.ok(report.screenshots < report.frames + 10, `${report.screenshots} screenshots`);
});

test("counters written by a script", async () => {
    await compare(
        "counter",
        `#root>*{position:absolute;left:20px;top:40px;margin:0;font:700 90px Arial,sans-serif;animation:none}`,
        `<p id="count" CLIP>0</p><script>const tick = { t: 0 };
        window.__timelines = { main: { duration: () => ${DURATION}, pause() {}, seek(t) { document.getElementById("count").textContent = "$" + Math.round(t * 12345).toLocaleString("en-US"); }, totalTime(t) { this.seek(t); } } };</script>`,
        { drawn: ["count"] },
    );
});

test("SVG paths are read as browsers read them", () => {
    const flat = (d) =>
        parsePath(d)?.map((c) => c.map((v) => (typeof v === "number" ? Math.round(v * 100) / 100 : v)).join(" "));
    assert.deepEqual(flat("M1 2l3-4.5h2V9z"), ["M 1 2", "L 4 -2.5", "L 6 -2.5", "L 6 9", "Z"]);
    assert.deepEqual(flat("M1.5.5L-1-.5"), ["M 1.5 0.5", "L -1 -0.5"]);
    assert.deepEqual(flat("M0 0 10 0 10 10"), ["M 0 0", "L 10 0", "L 10 10"]);
    assert.deepEqual(flat("m5 5 1 1m2 2 1 1"), ["M 5 5", "L 6 6", "M 8 8", "L 9 9"]);
    assert.deepEqual(flat("M0 0Q5 5 10 0T20 0"), ["M 0 0", "Q 5 5 10 0", "Q 15 -5 20 0"]);
    assert.deepEqual(flat("M0 0C1 1 2 2 3 3S5 5 6 6"), ["M 0 0", "C 1 1 2 2 3 3", "C 4 4 5 5 6 6"]);
    assert.deepEqual(flat("M0 0a5 5 0 0110 0"), flat("M0 0A5 5 0 0 1 10 0"));
    assert.deepEqual(flat("M0 0a5 5 0 0 1 10 0").at(-1).split(" ").slice(-2), ["10", "0"]);
    assert.equal(parsePath("L1 2"), null);
    assert.equal(parsePath("M1"), null);
});

test("SVG shapes painted with linear gradients are drawn from outlines", async () => {
    await compare(
        "gradient",
        `#root>*{position:absolute;left:0;top:0}path{stroke-dasharray:900;animation:draw ${DURATION}s linear both}@keyframes draw{from{stroke-dashoffset:900}to{stroke-dashoffset:0}}`,
        `<svg id="lines" CLIP width="320" height="240"><defs><linearGradient id="a" gradientUnits="userSpaceOnUse" x2="320" y2="240"><stop stop-color="#f93"/><stop offset=".6" stop-color="#39f" stop-opacity=".7"/><stop offset="1" stop-color="#f39"/></linearGradient><linearGradient id="b"><stop stop-color="#0c6"/><stop offset="1" stop-color="#60c"/></linearGradient></defs><path d="M10 220 C 300 200 0 40 300 20" fill="none" stroke="url(#a)" stroke-width="12"/><path d="M40 40 h120 v120 h-120z" fill="url(#b)" stroke="none"/></svg>`,
        { drawn: ["lines"] },
    );
});
