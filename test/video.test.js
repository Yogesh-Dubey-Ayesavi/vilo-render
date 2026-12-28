// Videos built in code: they must match what Chrome shows, and mistakes must be explained.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createVideo, render } from "../src/index.js";
import { frames, hasSound, similarity, workspace, worstPatch } from "./tools.js";

let work, media;
before(() => {
    work = workspace();
    media = (name) => join(work, "footage", name);
});
after(() => rmSync(work, { recursive: true, force: true }));

const example = () =>
    createVideo({ width: 540, height: 960 })
        .clip(media("one.mp4"), { duration: 1.5, volume: 0.5 })
        .clip(media("two.mp4"), { trim: 0.3, transition: 0.5, saturation: 0.5 })
        .texture("grain")
        .texture("vignette")
        .shape("circle", { width: 160, position: "top-right", fill: "linear-gradient(#f06, #60f)", animate: "pop" })
        .clip(media("two.mp4"), {
            start: 0.4,
            duration: 2,
            width: 200,
            x: 30,
            y: 60,
            radius: 30,
            muted: true,
            shadow: true,
        })
        .text("Made <in> code", { start: 0.2, by: "word", exit: "fade", shadow: true })
        .group(
            (g) => {
                g.shape("rectangle", { width: 400, height: 120, fill: "#123", radius: 20, position: "center" });
                g.text("A group", { size: 50, start: 0.3, animate: "rise" });
            },
            {
                start: 1,
                duration: 2,
                y: 500,
                height: 200,
                width: "100%",
                keyframes: [
                    { at: 0, x: -540 },
                    { at: 0.6, x: 0 },
                ],
            },
        )
        .captions(
            [
                {
                    words: [
                        { text: "One", start: 0.5, end: 1 },
                        { text: "two", start: 1, end: 1.5 },
                    ],
                },
            ],
            { size: 60 },
        )
        .audio(media("tone.wav"), { volume: 0.3, fadeIn: 0.5, fadeOut: 0.5 });

test("a video built in code looks like Chrome's own frames", async () => {
    const ours = join(work, "built.mp4"),
        dir = join(work, "saved");
    const report = await example().render(ours, { fallback: false });
    assert.equal(await example().save(dir), dir);
    const chrome = join(work, "built-chrome.mp4");
    await render({ dir, output: chrome, reference: true, fallback: false });
    // 1.5 s, then 2.5 s of the second clip, which starts half a second early
    assert.equal(report.frames, 105);
    assert.equal(frames(ours), 105);
    assert.equal(report.sound_clips, 2);
    assert.ok(hasSound(ours));
    const like = { ...similarity(ours, chrome), ...worstPatch(ours, chrome), whole: report.full_page_frames };
    console.log("built", JSON.stringify(like), report.notes);
    assert.ok(like.worst > 0.93, `worst frame ${like.worst}`);
    assert.ok(like.patch < 12, `a part of frame ${like.frame} differs by ${like.patch}`);
    assert.ok(like.whole < 105, "no frame was built from layers");
});

test("masks, tiles and letters are built from layers", async () => {
    const gradient = "radial-gradient(#000 40%, transparent 70%)";
    const report = await createVideo({ width: 320, height: 240, duration: 0.3, background: "#345" })
        .group((g) => g.shape("rectangle", { fill: "gold" }).text("Hi"), { mask: gradient, width: 200, height: 200 })
        .texture("paper", { mask: gradient })
        .text("Letters", { by: "letter", position: "bottom" })
        .render(join(work, "masks.mp4"), { fallback: false });
    assert.equal(report.full_page_frames, 0, report.notes.join("; "));
});

test("footage keeps its colours in frames that Chrome draws whole", async () => {
    const dir = await createVideo({ width: 540, height: 960 })
        .clip(media("two.mp4"), { duration: 0.2, muted: true })
        .save(join(work, "colours"));
    const [layers, whole] = ["layers", "whole"].map((n) => join(work, `colours-${n}.mp4`));
    await render({ dir, output: layers, fallback: false });
    await render({ dir, output: whole, reference: true, fallback: false });
    assert.ok(worstPatch(layers, whole).patch < 8, JSON.stringify(worstPatch(layers, whole)));
});

test("clips follow each other, and text is safe", async () => {
    const dir = join(work, "times");
    await createVideo()
        .clip(media("one.mp4"), { duration: 1 })
        .clip(media("two.mp4"), { duration: 1.5 })
        .text("<b>&")
        .save(dir);
    const page = readFileSync(join(dir, "index.html"), "utf8");
    assert.match(page, /data-duration="2.5" data-width="1920"/);
    assert.match(page, /<video src="assets\/1.mp4" data-start="1" data-duration="1.5"/);
    assert.match(page, /&lt;b&gt;&amp;/);
    assert.ok(existsSync(join(dir, "assets/0.mp4")));
});

test("mistakes are explained", async () => {
    const video = createVideo({ width: 320, height: 240 });
    assert.throws(() => createVideo({ width: 321 }), /even whole number/);
    assert.throws(() => createVideo({ size: 3 }), /unknown option "size"/);
    assert.throws(() => video.clip("nothing.mp4"), /file not found/);
    assert.throws(() => video.image("https://example.com/a.png"), /download it first/);
    assert.throws(() => video.text("x", { colour: "red" }), /unknown option "colour"/);
    assert.throws(() => video.text("x", { animate: "spin" }), /animate must be one of/);
    assert.throws(() => video.text("x", { start: -1 }), /start must be a number/);
    assert.throws(() => video.shape("rectangle", { blend: "glow" }), /blend must be one of/);
    assert.throws(() => video.captions([{ text: "x", start: 2, end: 1 }]), /later end/);
    await assert.rejects(video.render("x.mp4"), /empty/);
    await assert.rejects(createVideo().text("x").render("x.mp4"), /no length/);
    await assert.rejects(createVideo().clip(media("one.mp4"), { duration: 60 }).render("x.mp4"), /has .* s to play/);
    await assert.rejects(createVideo().audio(media("two.mp4")).render("x.mp4"), /has no sound/);
});
