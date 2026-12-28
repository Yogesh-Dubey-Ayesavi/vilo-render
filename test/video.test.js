// Videos built in code: they must match what Chrome shows, and mistakes must be explained.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createVideo } from "../src/index.js";
import { parseSubtitles } from "../src/subtitles.js";
import { frames, gpu, hasSound, render, similarity, vulkan, workspace, worstPatch } from "./tools.js";

let work, media;
before(() => {
    work = workspace();
    media = (name) => join(work, "footage", name);
});
after(() => rmSync(work, { recursive: true, force: true }));

function example() {
    const video = createVideo({ width: 540, height: 960 });
    video.addVideo(media("one.mp4"), { duration: 1.5, volume: 0.5 });
    video.addVideo(media("two.mp4"), {
        ss: 0.3,
        xfade: { transition: "slideleft", duration: 0.5 },
        style: { filter: "saturate(0.5)" },
    });
    video.addVideo(media("two.mp4"), {
        start: 0.4,
        duration: 2,
        muted: true,
        style: { left: 30, top: 60, width: 200, height: 300, borderRadius: 30 },
    });
    video
        .addText("Made <in> code", {
            start: 0.2,
            style: { top: 400, width: "100%", textAlign: "center", fontWeight: 700 },
        })
        .animate(
            [
                { opacity: 0, transform: "translateY(80px)" },
                { opacity: 1, transform: "none" },
            ],
            {
                duration: 500,
                easing: "ease-out",
                fill: "backwards",
            },
        );
    const card = video.addGroup({
        start: 1,
        duration: 2,
        style: {
            left: 70,
            top: 500,
            width: 400,
            height: 120,
            background: "#123",
            borderRadius: 20,
            overflow: "hidden",
        },
    });
    card.addText("A group", { start: 0.3, style: { left: 40, top: 30 } });
    card.animate({ transform: ["translateX(-540px)", "none"] }, { duration: 600, fill: "both" });
    video.addAudio(media("tone.wav"), { volume: 0.3, fadeIn: 0.5, fadeOut: 0.5 });
    return video;
}

test("a video built in code looks like Chrome's own frames", async () => {
    const ours = join(work, "built.mp4"),
        dir = join(work, "saved");
    const report = await example().render(ours, { gpu, vulkan, fallback: false });
    assert.equal(await example().save(dir), dir);
    const chrome = join(work, "built-chrome.mp4");
    await render({ dir, output: chrome, reference: true, fallback: false });
    // 1.5 s, then 2.5 s of the second clip, which starts half a second early
    assert.equal(report.frames, 105);
    assert.equal(frames(ours), 105);
    assert.equal(report.audioTracks, 2);
    assert.ok(hasSound(ours));
    const like = { ...similarity(ours, chrome), ...worstPatch(ours, chrome), whole: report.fullPageFrames };
    console.log("built", JSON.stringify(like), report.warnings);
    assert.ok(like.worst > 0.93, `worst frame ${like.worst}`);
    assert.ok(like.patch < 12, `a part of frame ${like.frame} differs by ${like.patch}`);
    assert.ok(like.whole < 105, "no frame was built from layers");
});

test("masks, blend modes and tiled pictures are built from layers", async () => {
    const maskImage = "radial-gradient(#000 40%, transparent 70%)";
    writeFileSync(
        join(work, "dot.svg"),
        '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><circle cx="9" cy="9" r="6" fill="gold"/></svg>',
    );
    const video = createVideo({ width: 320, height: 240, duration: 0.3, background: "linear-gradient(navy, teal)" });
    video.addGroup({ style: { width: 200, height: 200, background: "gold", maskImage } }).addText("Hi");
    video.addImage(join(work, "dot.svg"), { style: { left: 200, width: 100, height: 100, maskImage } });
    video.addHTML("", { style: { inset: 0, background: `url("${join(work, "dot.svg")}")`, mixBlendMode: "overlay" } });
    const report = await video.render(join(work, "masks.mp4"), { gpu, vulkan, fallback: false });
    assert.equal(report.fullPageFrames, 0, report.warnings.join("; "));
    if (!vulkan) assert.deepEqual(report.warnings, []);
});

test("footage keeps its colours in frames that Chrome draws whole", async () => {
    const video = createVideo({ width: 540, height: 960 });
    video.addVideo(media("two.mp4"), { duration: 0.2, muted: true });
    const dir = await video.save(join(work, "colours"));
    const [layers, whole] = ["layers", "whole"].map((n) => join(work, `colours-${n}.mp4`));
    await render({ dir, output: layers, fallback: false });
    await render({ dir, output: whole, reference: true, fallback: false });
    assert.ok(worstPatch(layers, whole).patch < 8, JSON.stringify(worstPatch(layers, whole)));
});

test("videos follow each other, styles become CSS, and text is safe", async () => {
    const video = createVideo();
    video.addVideo(media("one.mp4"), { duration: 1 });
    video.addVideo(media("two.mp4"), { duration: 1.5 });
    video.addText("<b>&", { style: { fontSize: 40, lineHeight: 2, WebkitTextStroke: "2px red", "--gap": 3 } });
    const page = readFileSync(join(await video.save(join(work, "times")), "index.html"), "utf8");
    assert.match(page, /data-duration="2.5" data-width="1920"/);
    assert.match(page, /data-start="1" data-duration="1.5" src="assets\/1.mp4"/);
    assert.match(page, /&lt;b&gt;&amp;/);
    assert.match(page, /style="font-size:40px;line-height:2;-webkit-text-stroke:2px red;--gap:3"/);
    assert.ok(existsSync(join(work, "times/assets/0.mp4")));
});

test("subtitle files are read", () => {
    const srt =
        "1\r\n00:00:01,500 --> 00:00:02,000\r\nHello <i>you</i>\r\n<font color=red>& me</font>\r\n\r\n2\r\n01:00:00,000 --> 01:00:01,000\r\n1 < 2";
    assert.deepEqual(parseSubtitles(srt), [
        { start: 1.5, end: 2, html: "Hello <i>you</i>\n&amp; me" },
        { start: 3600, end: 3601, html: "1 &lt; 2" },
    ]);
    const vtt = "WEBVTT\n\nNOTE hello\n\nintro\n00:01.000 --> 00:02.000 line:0\n<v Asha><00:01.200>Hi";
    assert.deepEqual(parseSubtitles(vtt), [{ start: 1, end: 2, html: "Hi" }]);
    assert.throws(() => parseSubtitles("hello", "a.srt"), /a.srt has no subtitles/);
});

test("mistakes are explained", async () => {
    const video = createVideo({ width: 320, height: 240 });
    assert.throws(() => createVideo({ width: 321 }), /even whole number/);
    assert.throws(() => createVideo({ size: 3 }), /unknown option "size"/);
    assert.throws(() => video.addVideo("nothing.mp4"), /file not found/);
    assert.throws(() => video.addImage("https://example.com/a.png"), /download it first/);
    assert.throws(() => video.addText("x", { color: "red" }), /unknown option "color".*CSS goes in style/);
    assert.throws(() => video.addText("x", { start: -1 }), /start must be a number/);
    assert.throws(
        () => video.addVideo(media("one.mp4"), { xfade: { transition: "spin", duration: 1 } }),
        /must be one of fade/,
    );
    assert.throws(() => video.addText("x").animate([{ opacity: 0 }]), /duration is needed, in milliseconds/);
    await assert.rejects(createVideo().render("x.mp4"), /empty/);
    const rejects = async (add, message) => {
        const v = createVideo();
        add(v);
        await assert.rejects(v.render("x.mp4"), message);
    };
    await rejects((v) => v.addText("x"), /no length/);
    await rejects((v) => v.addVideo(media("one.mp4"), { loop: true }), /no length/);
    await rejects((v) => v.addVideo(media("one.mp4"), { duration: 60 }), /has .* s to play/);
    await rejects(
        (v) => v.addVideo(media("one.mp4"), { xfade: { transition: "fade", duration: 1 } }),
        /a video before it/,
    );
    await rejects((v) => v.addAudio(media("two.mp4")), /has no sound/);
});

test("a looping video repeats, and progress goes from 0 to 1", async () => {
    const video = createVideo({ width: 320, height: 240 }),
        seen = [];
    video.addVideo(media("two.mp4"), { loop: true, ss: 2.5, duration: 0.8, muted: true });
    const report = await video.render(join(work, "loop.mp4"), {
        gpu,
        vulkan,
        fallback: false,
        onProgress: ({ progress }) => seen.push(progress),
    });
    assert.equal(report.frames, 24);
    assert.equal(report.fullPageFrames, 0, report.warnings.join("; "));
    assert.ok(seen.length > 20 && seen.at(-1) === 1);
    assert.deepEqual(
        seen,
        [...seen].sort((a, b) => a - b),
    );
});
