// 1. Chrome opens the page once. page.js splits it into layers and records how each moves in every frame.
// 2. Chrome takes one picture of each layer (more when its pixels change).
// 3. Sample frames built from the layers are compared with real screenshots. Arrangements that differ go to step 4.
// 4. Frames the layers cannot express are drawn whole by Chrome.
// 5. Chrome closes, and the native program puts the layers over the footage and encodes the picture.
// 6. FFmpeg mixes the page's sound meanwhile, and joins both into the MP4.
// What the engine cannot do is found in steps 0 and 1, and the whole render goes to HyperFrames instead.
import { createHash } from "node:crypto";
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import puppeteer from "puppeteer-core";
import { assemble } from "./assemble.js";
import { findChrome } from "./chrome.js";
import { clock } from "./clock.js";
import { effects } from "./effects.js";
import { unsupported, usesClock } from "./features.js";
import { withFonts } from "./fonts.js";
import * as footage from "./footage.js";
import { findPackage, handOver } from "./hyperframes.js";
import * as grading from "./grading.js";
import { build, buildVulkan } from "./native.js";
import { frameRate, needsHyperframes, settings } from "./options.js";
import { listFonts, outlines } from "./outlines.js";
import { run } from "./run.js";
import { serve } from "./server.js";
import { join as joinFiles, mix } from "./sound.js";

const PAGE_SCRIPT = fileURLToPath(new URL("./page.js", import.meta.url)),
    TAPE_SCRIPT = fileURLToPath(new URL("./tape.js", import.meta.url));
const MANY = 30; // from this many screenshots it is worth asking whether whole frames are cheaper
const WHOLE = "one screenshot of the whole page is cheaper";
const CHECKS = 24; // most arrangements compared with Chrome in one pass
const encode = (s) => s.replace(/[%\s]/g, (c) => "%" + c.charCodeAt(0).toString(16).padStart(2, "0"));
const seconds = (ms) => +(ms / 1000).toFixed(2);

class NeedsHyperframes extends Error {
    constructor(reasons) {
        super(reasons.join("; "));
        this.reasons = reasons;
    }
}

const EXTENSION = { mp4: ".mp4", webm: ".webm", mov: ".mov", gif: ".gif", "png-sequence": "", hls: "" };

/** The same default place as HyperFrames: renders/<project>_<date>_<time>.mp4 in the project folder. */
function defaultOutput(dir, format = "mp4") {
    if (!(format in EXTENSION))
        throw new Error(`--format must be one of ${Object.keys(EXTENSION).join(", ")}, not "${format}"`);
    const now = new Date(),
        two = (x) => String(x).padStart(2, "0");
    const stamp = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}_${two(now.getHours())}-${two(now.getMinutes())}-${two(now.getSeconds())}`;
    return join(dir, "renders", `${basename(dir)}_${stamp}${EXTENSION[format]}`);
}

// FFmpeg's encoders for NVIDIA, Intel and AMD graphics.
const ENCODERS = {
    linux: ["h264_nvenc", "h264_qsv", "h264_vaapi", "h264_amf"],
    win32: ["h264_nvenc", "h264_qsv", "h264_amf"],
};

/** Tries the graphics hardware and returns what works: "metal", the name of an encoder, or null for the CPU alone. */
async function findGpu(programs, folder, opt) {
    const problems = [];
    const works = (program, args) =>
        run(program, args, { timeout: 20000 }).then(
            () => true,
            (e) => void problems.push(e.message),
        );
    if (programs.gpu && (await works(programs.gpu, ["--probe"]))) return { gpu: "metal" };
    if (programs.gpuError) problems.push(programs.gpuError);
    // Only NVIDIA's encoder can keep a quality and a highest bitrate at once.
    const capped = opt.maxBitrate && !opt.videoBitrate;
    if (capped) problems.push("--max-bitrate needs --video-bitrate on most graphics cards");
    for (const name of (ENCODERS[process.platform] ?? []).filter((n) => !capped || n === "h264_nvenc"))
        if (await works(programs.cpu, ["--probe", name, join(folder, "probe.mp4")])) return { gpu: name };
    return { gpu: null, problem: problems.join("; ") || "none was found" };
}

// Software drawing always: it is what a server has, and it gives the same picture everywhere. A page that draws with
// WebGPU gets SwiftShader's Vulkan, and Chrome's compositor on SwiftShader too, which is the only way WebGPU's
// pictures reach a screenshot.
const launch = (executablePath, viewport, { webgpu = false, drawElement = false } = {}) =>
    puppeteer.launch({
        executablePath,
        headless: "shell",
        protocolTimeout: 0,
        defaultViewport: viewport,
        args: [
            "--no-sandbox",
            "--disable-dev-shm-usage",
            "--use-gl=angle",
            "--use-angle=swiftshader",
            "--enable-unsafe-swiftshader",
            ...(webgpu ? ["--enable-unsafe-webgpu", "--use-vulkan=swiftshader"] : ["--disable-gpu-compositing"]),
            // HyperShader draws its two scenes into a canvas with drawElementImage, as it does in HyperFrames
            ...(webgpu || drawElement
                ? [`--enable-features=${[webgpu && "Vulkan", drawElement && "CanvasDrawElement"].filter(Boolean)}`]
                : []),
            "--disable-frame-rate-limit", // a screenshot does not wait for the next tick of a 60 fps clock
            "--disable-gpu-vsync",
            "--font-render-hinting=none",
            "--disable-lcd-text",
            "--force-color-profile=srgb",
            "--force-device-scale-factor=1",
            "--hide-scrollbars",
            "--mute-audio",
            "--disable-extensions",
            "--disable-background-timer-throttling",
            "--disable-renderer-backgrounding",
            "--disable-features=IsolateOrigins,site-per-process,Translate,BackForwardCache",
            "--disable-partial-raster",
            `--window-size=${viewport.width},${viewport.height}`,
        ],
    });

/** Takes the options of `hyperframes render`, in camelCase. See index.d.ts. */
export async function render(options = {}) {
    const given = { ...Object.fromEntries(Object.entries(options).filter(([, v]) => v !== undefined)) };
    given.dir = resolve(given.dir ?? ".");
    if (!existsSync(join(given.dir, given.composition ?? "index.html")))
        throw new Error(`there is no ${given.composition ?? "index.html"} in ${given.dir}`);
    given.dir = realpathSync(given.dir);
    if (given.output !== undefined) given.output = resolve(given.output);
    else if (given.batch === undefined) given.output = defaultOutput(given.dir, given.format);
    const opt = { ...settings(given), dir: given.dir, output: given.output },
        reasons = needsHyperframes(given);
    const began = Date.now(),
        tell = (step, progress) => {
            if (progress > reached) reached = Math.min(1, progress);
            given.onProgress?.({ progress: reached, seconds: (Date.now() - began) / 1000, step });
        };
    let reached = 0;
    if (reasons.length) return handOver(given, reasons, tell);

    const notes = new Set(),
        cleanup = [];
    try {
        return await work(
            { ...opt, signal: given.signal, dist: findPackage(given) },
            tell,
            (text) => notes.add(text),
            notes,
            cleanup,
        );
    } catch (e) {
        given.signal?.throwIfAborted();
        if (!(e instanceof NeedsHyperframes)) throw e;
        return await handOver(given, e.reasons, tell);
    } finally {
        for (const undo of cleanup.reverse())
            try {
                await undo();
            } catch {
                /* the render's own result matters more */
            }
    }
}

async function work(opt, mark, note, notes, cleanup) {
    const began = Date.now(),
        { dir: project, output, signal } = opt;
    const missing = (text) => {
        if (!opt.bestEffort) throw new Error(text);
        note(text);
    };
    const programs = await build();
    const compositor = opt.vulkan ? await buildVulkan() : programs.cpu;
    if (opt.vulkan) {
        const [kind, card] = (await run(compositor, ["--card"], { timeout: 20000 })).trim().split("\n");
        note(`--vulkan is experimental. It uses ${card}`);
        if (kind === "software")
            note("this is Vulkan in software, not a graphics card, so it is slower than the CPU alone");
    }

    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "vilo-render-")));
    if (opt.keep) note("kept " + tmp);
    else cleanup.push(() => rmSync(tmp, { recursive: true, force: true }));
    let { gpu, problem } = opt.gpu === false ? { gpu: null } : await findGpu(programs, tmp, opt);
    if (opt.gpu && !gpu) throw new Error("--gpu cannot be used: " + problem);

    /* ---------- the page ---------- */
    let html = readFileSync(join(project, "index.html"), "utf8");
    const server = await serve(project, tmp, note);
    cleanup.push(server.close);
    const viewport = {
        width: +(/data-width="(\d+)"/.exec(html)?.[1] || 1080),
        height: +(/data-height="(\d+)"/.exec(html)?.[1] || 1920),
        deviceScaleFactor: 1,
    };
    const browsers = [];
    const want = { webgpu: false, drawElement: false };
    const openChrome = async () => {
        const browser = await launch(opt.chrome || findChrome(), viewport, want);
        browsers.push(browser);
        return browser;
    };
    const closeChrome = async () => {
        for (const browser of browsers.splice(0)) {
            await browser.close().catch(() => {});
            try {
                browser.process()?.kill("SIGKILL");
            } catch {
                /* already gone */
            }
        }
    };
    cleanup.push(closeChrome);
    signal?.addEventListener("abort", closeChrome, { once: true });
    let browser = await openChrome();
    signal?.throwIfAborted();
    const whole = await assemble(html, project, browser, server.address, {
            given: opt.variables,
            strict: opt.strictVariables,
        }),
        unable = unsupported(whole.sources, project);
    if (unable.length) throw new NeedsHyperframes(unable);
    const uses = (re) => whole.sources.some((text) => re.test(text));
    const shader = uses(/\bHyperShader\b/);
    want.webgpu = uses(/\bnavigator\s*\.\s*gpu\b|getContext\(\s*["']webgpu|data-requires-webgpu/);
    want.drawElement = shader;
    if (want.webgpu || want.drawElement) {
        await closeChrome();
        browser = await openChrome();
    }
    html = await withFonts(whole.html, opt.dist, note);
    // HyperFrames adds the same rule. Without a <head> the browser makes one for the first <style> it meets.
    const top = /<head[^>]*>/i.test(html) ? /<head[^>]*>/i : /^\s*(<!doctype[^>]*>)?\s*(<html[^>]*>)?/i;
    html = html.replace(top, (tag) => tag + "<style>html,body,*{text-rendering:geometricPrecision}</style>");
    server.show(html);
    let clocked = usesClock(whole.sources, project);
    // the page's own files, not what assemble.js adds to join its parts
    const hasTimeline = whole.sources.some((text) => text.includes("__timelines"));
    let graded = null; // HyperFrames' colour gradings, as tables
    const openPage = async (browser) => {
        const page = await browser.newPage();
        await page.evaluateOnNewDocument(clock, { run: clocked, now: began, shader });
        page.on("pageerror", (e) => note("page error: " + String(e.message || e).slice(0, 200)));
        await page.goto(server.address, { waitUntil: "load", timeout: opt.pageTimeout });
        if (clocked || /lottie/i.test(html))
            await page.waitForNetworkIdle({ idleTime: 100, timeout: 10000 }).catch(() => {});
        if (clocked && hasTimeline)
            // the page may build its timeline in a timer, and only we move those
            await page.evaluate(async (limit) => {
                const empty = () => !Object.keys(window.__timelines ?? {}).length;
                for (let i = 0; empty() && i < limit / 16; i++) {
                    await window.__clock.setup();
                    await new Promise((r) => window.__clock.frame(r));
                }
            }, opt.timelineTimeout);
        if (hasTimeline)
            await page
                .waitForFunction("window.__timelines && Object.keys(window.__timelines).length > 0", {
                    timeout: opt.timelineTimeout,
                })
                .catch(() => {
                    throw new Error(
                        "the page's timeline did not appear. Check its scripts" +
                            [...notes]
                                .filter((t) => t.startsWith("page error"))
                                .map((t) => "; " + t)
                                .join(""),
                    );
                });
        // a 3D or generative page may build itself first (HyperFrames' window.__hf.buildReady)
        const built = page.evaluate(async () => {
            // a promise, or an object of promises by name; and HyperShader's captures of its scenes
            const ready = window.__hf?.buildReady;
            await Promise.all(ready && typeof ready.then !== "function" ? Object.values(ready) : [ready]);
            await window.__hf?.shaderTransitionsReady;
            // HyperShader looks for window.__hf.seek in a timer, which moves on the page's clock
            for (let i = 0; window.__HF_PAGE_SIDE_COMPOSITING__ && window.__hf.seek?.vilo && i < 600; i++) {
                await window.__clock.setup?.();
                await new Promise((r) => window.__clock.frame(r));
            }
            return true;
        });
        let timer;
        const late = new Promise((r) => (timer = setTimeout(r, opt.timelineTimeout, false)));
        const done = await Promise.race([built, late]);
        clearTimeout(timer); // or the process waits for it before it ends
        if (!done) throw new Error("the page's window.__hf.buildReady did not finish");
        await page.evaluate(async () => {
            for (const i of document.images) i.loading = "eager";
            await document.fonts.ready;
            await Promise.all([...document.images].map((i) => i.decode().catch(() => {})));
        });
        const grades = await page.evaluate(() => [
            ...new Set(
                [...document.querySelectorAll("img[data-color-grading], video[data-color-grading]")].map((e) =>
                    e.getAttribute("data-color-grading"),
                ),
            ),
        ]);
        if (grades.length) {
            if (!graded) {
                const runtime = grading.findRuntime(opt.dist);
                if (!runtime) throw new NeedsHyperframes(["colour grading, whose colours come from HyperFrames"]);
                const at = Date.now();
                graded = await grading.bake(browser, server.address, grades, runtime);
                if (graded.spatial.length)
                    throw new NeedsHyperframes(["colour grading with vignettes, grain or other effects"]);
                mark(`made ${grades.length} colour grading table(s) in ${seconds(Date.now() - at)} s`, 0.03);
            }
            await grading.applyInPage(page, graded.tables);
        }
        await page.addScriptTag({ path: PAGE_SCRIPT });
        if (clocked) await page.addScriptTag({ path: TAPE_SCRIPT });
        const ready = await page.evaluate(async () => {
            for (let i = 0; i < 600; i++) {
                if (window.__layers.lottieReady()) return true;
                await window.__clock.setup?.();
                await new Promise((r) => window.__clock.frame(r));
            }
        });
        if (!ready) missing("a Lottie animation did not load");
        return page;
    };
    let page = await openPage(browser),
        info = await page.evaluate(() => window.__layers.begin());
    if (info.playing && !clocked) {
        // A library animates by itself, which only shows once it runs. Open the page again, on our clock.
        clocked = true;
        await page.close();
        page = await openPage(browser);
        info = await page.evaluate(() => window.__layers.begin());
    }
    const { w, h } = info;
    if (w !== viewport.width || h !== viewport.height)
        await page.setViewport({ width: w, height: h, deviceScaleFactor: 1 });
    if (w % 2 || h % 2) throw new Error(`the frame is ${w}x${h}; H.264 needs even sizes`);
    const { fps, fpsText } = opt.fps ? opt : frameRate(info.fps || 30);
    const start = opt.start,
        end = Math.min(info.D, opt.end ?? info.D),
        N = Math.round((end - start) * fps);
    if (!(N >= 1)) throw new Error("nothing to render: check start and end");

    const shortName = (src) =>
        decodeURIComponent(src.startsWith(server.address) ? src.slice(server.address.length) : src);
    const onDisk = (src) => {
        const f = src.startsWith(server.address) ? resolve(project, shortName(src).replace(/[?#].*$/, "")) : null;
        return f?.startsWith(project + sep) && existsSync(f) ? f : null;
    };
    const tracks = await page.evaluate((f) => window.__layers.sound(f), fps);
    tracks.clips = tracks.clips.map((c) => ({ ...c, file: onDisk(c.src), src: shortName(c.src) }));
    const sound = join(tmp, "sound.m4a");
    const mixSound = () =>
        mix(
            tracks,
            { start, end: start + N / fps, filmEnd: info.D },
            sound,
            missing,
            signal,
            tmp,
            effects(browser, server, tmp),
        );
    // Effects need Chrome, so they run beside the captures. Everything else can wait until Chrome is closed.
    const early = [tracks, ...tracks.clips, ...tracks.groups].some((t) => t.effects) ? mixSound() : null;
    early?.catch(() => {}); // reported where it is awaited
    const meta = await Promise.all(
        info.vids.map(async (v) => {
            try {
                const file = onDisk(v.src);
                if (!file) return { unsupported: "file not found: " + shortName(v.src) };
                const meta = { ...(await footage.probe(file)), file };
                if (!v.grade || meta.unsupported) return meta;
                // a graded copy, made once, read like any other footage
                const name = `graded-${v.i}`,
                    cube = join(tmp, name + ".cube"),
                    copy = join(tmp, name + ".mp4");
                grading.writeCube(graded.tables.get(v.grade), cube);
                await grading.gradeFootage(meta, cube, copy, signal);
                return { ...(await footage.probe(copy)), file: copy };
            } catch (e) {
                return { unsupported: String(e.message).slice(0, 100) };
            }
        }),
    );
    for (const m of meta) if (!m.file) missing(m.unsupported);
    const cdp = await page.createCDPSession();
    if (clocked) {
        const kept = await page.evaluate((o) => window.__layers.play(o), { fps, start, frames: N });
        mark(`scripts ran, ${kept.tracks} things change`, 0.05);
    }
    const { texts } = await page.evaluate((o) => window.__layers.analyse(o), {
        ...{ fps, start, frames: N, w, h },
        sharp: !opt.motionBlur,
    });
    if (texts && !opt.reference) await listFonts(page, cdp, new URL(server.address).origin).catch(() => {});
    await page.evaluate((on) => window.__layers.rich(on), gpu !== "metal" && !opt.vulkan);
    await page.evaluate((m) => window.__layers.record(m), meta);
    mark("page analysed", 0.1);

    /* ---------- one picture of each layer ---------- */
    const sheets = [],
        picLines = [];
    let captures = 0;
    const frame = { x: 0, y: 0, width: w, height: h };
    const shot = async (clip, from = cdp) => {
        captures++;
        const r = await from.send("Page.captureScreenshot", {
            format: "png",
            optimizeForSpeed: true,
            clip: { ...clip, scale: 1 },
            captureBeyondViewport: false,
        });
        return Buffer.from(r.data, "base64");
    };
    const save = (png) => {
        const file = join(tmp, `s${sheets.length}.png`);
        writeFileSync(file, png);
        sheets.push(file);
        return sheets.length - 1;
    };
    let outlineLines = [],
        drawn = []; // the layers the native programs draw from outlines
    if (!opt.reference) {
        const drawings = await page.evaluate(() => window.__layers.drawings());
        if (/\boutlines\b/.test(process.env.VILO_RENDER_DEBUG ?? ""))
            process.stderr.write(
                `outlines: refused ${JSON.stringify(await page.evaluate(() => window.__layers.whyNot))}\n`,
            );
        if (drawings.pictures.length) {
            const made = await outlines(drawings, page, cdp);
            outlineLines = made.lines;
            for (const [id, line] of made.pics) picLines[id] = line;
            drawn = made.slices;
            await page.evaluate((s) => window.__layers.draw(s), drawn);
            mark(`${made.pics.size} pictures as outlines`);
        }
    }
    const sc = await page.evaluate(() => window.__layers.scene());
    sc.notes.forEach(note);
    const reasons = opt.reference ? Array(N).fill("reference render") : sc.bad.slice(); // frame -> why Chrome must draw it whole
    if (!opt.reference) await capture();

    /**
     * When most of a frame changes, one screenshot of the whole page is cheaper than one of each layer. A screenshot
     * takes a fixed time and a time for each pixel. Both are fixed numbers, measured with chrome-headless-shell on
     * Linux (about 1.7 ms, and 30 ms for 1080x1920), and not measured again here: timings change with what else the
     * computer is doing, and the choice changes the picture slightly, so two renders of a page would differ. A layer's
     * picture costs each frame that uses it an equal share; a canvas whose PNG the page already made costs the fixed
     * time only.
     */
    async function preferWholeFrames(batches) {
        const least = 1.7,
            most = least + 1.36e-5 * w * h,
            cost = (b) =>
                b.canvas
                    ? least
                    : least * (b.tiles?.length ?? 1) +
                      ((most - least) * (b.box[2] - b.box[0]) * (b.box[3] - b.box[1])) / (w * h);
        const share = Array(N).fill(0);
        for (const b of batches) for (const f of b.users ?? []) share[f] += cost(b) / b.users.length;
        const footage = sc.lines.map((l) => /^V /m.test(l)); // needs a picture of the footage too, so it is never cheaper
        const chosen = new Set(
            share.flatMap((s, f) => (s > most * 1.1 && !footage[f] && !sc.blurred[f] && !reasons[f] ? [f] : [])),
        );
        const saved = batches
            .filter((b) => b.users?.length && b.users.every((f) => chosen.has(f) || reasons[f]))
            .reduce((sum, b) => sum + cost(b), 0);
        if (saved > chosen.size * most) for (const f of chosen) reasons[f] = WHOLE;
    }

    /** Takes the pictures that nobody has taken or drawn yet. */
    async function capture() {
        let batches = await page.evaluate(() => window.__layers.batches());
        if (batches.length >= MANY) await preferWholeFrames(batches);
        batches = batches.filter((b) => !b.users?.length || b.users.some((f) => !reasons[f]));
        await cdp.send("Emulation.setDefaultBackgroundColorOverride", { color: { r: 0, g: 0, b: 0, a: 0 } });
        for (const b of batches.sort((p, q) => p.f - q.f)) {
            if (b.tiles) {
                // a layer larger than the frame
                const parts = [];
                for (const t of b.tiles) {
                    await page.evaluate((i, t) => window.__layers.show(i, t), b.i, t);
                    parts.push([save(await shot({ x: 0, y: 0, width: t[2], height: t[3] })), 0, 0, ...t].join(" "));
                }
                const p = b.pics[0];
                picLines[p.id] = `pic ${p.id} ${p.w} ${p.h} ${parts.length} ${parts.join(" ")}`;
                continue;
            }
            const painted = b.canvas && (await page.evaluate((i) => window.__layers.canvasBatch(i), b.i));
            if (!painted) await page.evaluate((i) => window.__layers.show(i), b.i);
            const id = save(
                painted
                    ? Buffer.from(painted, "base64")
                    : await shot({ x: b.box[0], y: b.box[1], width: b.box[2] - b.box[0], height: b.box[3] - b.box[1] }),
            );
            for (const p of b.pics)
                picLines[p.id] = `pic ${p.id} ${p.w} ${p.h} 1 ${id} ${p.x} ${p.y} 0 0 ${p.w} ${p.h}`;
        }
        await page.evaluate(() => window.__layers.clear());
        await cdp.send("Emulation.setDefaultBackgroundColorOverride");
        mark(`${batches.length} capture batches`, 0.2);
    }

    /* ---------- the scene file, which the native programs read ---------- */
    const full = new Map(); // frame -> picture of the whole page
    const fullFrames = []; // every frame Chrome drew whole
    const writeScene = (sharp, name = "scene.txt") => {
        const lines = [`scene1 ${w} ${h} ${fps} ${N} ${sc.bg}`];
        sheets.forEach((file, i) => lines.push(`sheet ${i} ${encode(file)}`));
        lines.push(...outlineLines);
        for (const line of picLines) if (line) lines.push(line);
        meta.forEach((m, i) =>
            lines.push(
                `video ${i} ${encode(m.file || "-")} ${m.w || 2} ${m.h || 2} ${m.rot || 0} ${m.matrix || "709"}`,
            ),
        );
        let last = null;
        for (let f = 0; f < N; f++) {
            // during the self-check, a frame that Chrome will draw whole has no picture yet and stays empty
            const line = full.has(f)
                ? `F ${full.get(f)}`
                : reasons[f]
                  ? "F"
                  : "F\n" + ((!sharp && sc.blurred[f]) || sc.lines[f]);
            lines.push(line === last ? "=" : line);
            last = line;
        }
        const file = join(tmp, name);
        writeFileSync(file, lines.join("\n") + "\n");
        return file;
    };

    /* ---------- how the video is composited and encoded ---------- */
    const picture = join(tmp, "picture.mp4");
    const limits = opt.videoBitrate ? ["--bitrate", opt.videoBitrate] : [];
    if (opt.maxBitrate) limits.push("--max-bitrate", opt.maxBitrate, "--buffer", opt.bufferSize);
    if (opt.keyframeInterval) limits.push("--keyframes", Math.max(1, Math.round(opt.keyframeInterval * fps)));
    const software = ["--preset", opt.preset, "--crf", opt.crf];
    if (opt.workers) software.push("--workers", opt.workers);
    const encoding = (line) => {
        const frame = /^frame (\d+)$/.exec(line)?.[1];
        if (frame) mark("encoding", 0.3 + (0.69 * frame) / N);
    };
    const compose = async (scene, stop) => {
        const onCpu = (...encoder) =>
            run(compositor, [scene, picture, ...[...software, ...limits].map(String), ...encoder], {
                signal: stop,
                onLine: encoding,
            });
        if (!gpu) return onCpu();
        try {
            if (gpu !== "metal") return await onCpu("--encoder", gpu);
            const level = Math.max(0.01, 1 - 0.016 * opt.crf); // Apple's scale from 0 to 1; crf 16 is about 0.75
            return await run(programs.gpu, [scene, picture, ...["--quality", level, ...limits].map(String)], {
                signal: stop,
                onLine: encoding,
            });
        } catch (e) {
            if (opt.gpu || stop?.aborted) throw e;
            note(`the graphics hardware failed, so the CPU made the video: ${e.message}`);
            gpu = null;
            return onCpu();
        }
    };

    /* ---------- self-check: compare arrangements of layers with real screenshots ---------- */
    // The check usually finds nothing, so the video is encoded while it runs. If it changes any frame, that encoding
    // is stopped and the video is encoded again afterwards.
    let encodedEarly = null; // resolves to true when the video encoded during the check can be kept
    if (opt.check && !opt.reference) {
        await drawWhole();
        const before = reasons.join("\n"),
            stop = new AbortController(),
            attempt = compose(
                writeScene(false, "early.txt"),
                signal ? AbortSignal.any([signal, stop.signal]) : stop.signal,
            ).then(
                () => true,
                () => false,
            );
        let same = await selfCheck();
        if (!same) await selfCheck();
        same &&= reasons.join("\n") === before;
        if (same) encodedEarly = attempt;
        else {
            stop.abort();
            await attempt;
        }
    }

    /** Returns false when drawn layers looked wrong. Chrome has taken their pictures then, and the check must run again. */
    async function selfCheck() {
        const arrangements = new Map(); // signature -> its frames
        sc.sigs.forEach((s, f) => {
            if (reasons[f]) return;
            if (!arrangements.has(s)) arrangements.set(s, []);
            arrangements.get(s).push(f);
        });
        if (!arrangements.size) return true;
        const simple = (s) => !/[GDc3k]/.test(s),
            parts = (s) => s.split(/[(),]+/).filter(Boolean),
            isDrawn = (s) => drawn.some((i) => parts(s).some((n) => n.endsWith("p" + i) || n.endsWith(`p${i}3`)));
        const list = [...arrangements].sort(
            (a, b) => parts(b[0]).length - parts(a[0]).length || b[1].length - a[1].length,
        );
        const seen = new Set(),
            first = [],
            rest = []; // first: every layer and every effect at least once
        for (const entry of list) {
            const names = parts(entry[0]);
            if (names.some((n) => !seen.has(n))) {
                first.push(entry);
                names.forEach((n) => seen.add(n));
            } else rest.push(entry);
        }
        const stills = {},
            stillArgs = [],
            failed = new Map();
        let count = 0;
        const check = async (entries) => {
            let todo = [];
            for (const [s, frames] of entries) {
                todo.push([s, frames[frames.length >> 1]]);
                if (!simple(s) && frames.length > 20) todo.push([s, frames[frames.length >> 2]]);
                if (isDrawn(s)) for (const f of new Set([frames[0], frames.at(-1)])) todo.push([s, f]); // it differs in every frame
            }
            if (!todo.length) return;
            todo = todo.filter((t, i) => todo.findIndex((q) => q[1] === t[1]) === i).sort((p, q) => p[1] - q[1]);
            const frameArgs = [];
            for (const [, f] of todo) {
                for (const q of await page.evaluate((f) => window.__layers.videosAt(f), f)) {
                    if (q.i in stills || !meta[q.i].file || meta[q.i].unsupported) continue;
                    const png = join(tmp, `still${q.i}.png`);
                    await footage.still(meta[q.i], q.t, png);
                    if (existsSync(png)) {
                        stills[q.i] = `/__tmp/still${q.i}.png`;
                        stillArgs.push("--still", String(q.i), png);
                    }
                }
                await page.evaluate((f, s) => window.__layers.whole(f, s), f, stills);
                const png = join(tmp, `check${f}.png`);
                writeFileSync(png, await shot(frame));
                frameArgs.push("--frame", String(f), png);
            }
            const out = await run(compositor, [
                writeScene(true), // Chrome's screenshots have no motion blur
                "--check",
                ...stillArgs,
                ...frameArgs,
                ...(opt.keep ? ["--dump", join(tmp, "dump")] : []),
            ]);
            count += todo.length;
            for (const line of out.trim().split("\n")) {
                const [f, bad, total, worst, mean] = line.split(" ").map(Number),
                    s = todo.find((t) => t[1] === f)[0];
                mark(`check frame ${f}: ${bad}/${total} blocks differ, worst ${worst}, mean ${mean}  ${s}`);
                if (bad > 0) failed.set(s, Math.max(failed.get(s) || 0, worst));
            }
        };
        const pass = first.slice(0, CHECKS);
        await check(pass);
        let unchecked = first.length - pass.length;
        if (failed.size) {
            // something is wrong: look at more arrangements
            const more = rest.slice(0, CHECKS);
            unchecked += rest.length - more.length;
            await check(more);
        }
        const wrong = drawn.filter((i) => [...failed.keys()].some((s) => parts(s).some((n) => n.endsWith("p" + i))));
        await page.evaluate(() => window.__layers.unwhole());
        if (wrong.length) {
            drawn = drawn.filter((i) => !wrong.includes(i));
            await page.evaluate((s) => window.__layers.draw(s), drawn);
            await capture();
            sc.layers = (await page.evaluate(() => window.__layers.scene())).layers;
            return false;
        }
        if (unchecked) note(`${unchecked} of ${arrangements.size} layer arrangements were not self-checked`);
        for (const [s, worst] of failed)
            for (const f of arrangements.get(s))
                reasons[f] = `self-check: the layers did not add up to the page (difference ${worst})`;
        mark(`self-check of ${count} frames`, 0.25);
        return true;
    }

    /* ---------- frames Chrome draws whole ---------- */
    async function drawWhole() {
        const todo = [];
        reasons.forEach((r, f) => {
            if (r && !full.has(f)) todo.push(f);
        });
        fullFrames.push(...todo);
        if (todo.length) await wholeFrames(todo);
    }
    async function wholeFrames(fullFrames) {
        const why = {};
        for (const f of fullFrames) (why[reasons[f]] ||= []).push(f);
        for (const [r, l] of Object.entries(why))
            if (r !== WHOLE) note(`full-page Chrome frames ${l[0]}-${l[l.length - 1]} (${l.length} frames): ${r}`);
        const views = [{ page, cdp }, ...(await helpers(fullFrames.length))];
        let last = "";
        for (let c = 0; c < fullFrames.length; c += 60) {
            // in groups, so few footage pictures exist at a time
            const group = fullFrames.slice(c, c + 60),
                need = {};
            for (const f of group)
                for (const q of await page.evaluate((f) => window.__layers.videosAt(f), f))
                    (need[q.i] ||= new Map()).set(f, q.t);
            const have = {}; // video -> time -> picture
            for (const v in need) if (meta[v].file) have[v] = await pictures(v, need[v], c);
            const taken = new Map(); // frame -> its file and what is in it
            await Promise.all(
                views.map(async (view, i) => {
                    const size = Math.ceil(group.length / views.length);
                    for (const f of group.slice(i * size, (i + 1) * size)) {
                        const src = {};
                        for (const v in need) {
                            const file = have[v]?.get(need[v].get(f));
                            if (file) src[v] = "/__tmp/" + file;
                        }
                        await view.page.evaluate((f, s) => window.__layers.whole(f, s), f, src);
                        const png = await shot(frame, view.cdp),
                            file = join(tmp, `f${f}.png`);
                        writeFileSync(file, png);
                        taken.set(f, { file, content: createHash("sha1").update(png).digest("hex") });
                    }
                }),
            );
            for (const f of group) {
                const { file, content } = taken.get(f);
                // Only the screenshots can say that nothing moved: these frames are here because the layers are not trusted.
                if (content === last) rmSync(file);
                else {
                    const p = picLines.length;
                    sheets.push(file);
                    picLines[p] = `pic ${p} ${w} ${h} 1 ${sheets.length - 1} 0 0 0 0 ${w} ${h}`;
                    last = content;
                }
                full.set(f, picLines.length - 1);
            }
            for (const v in have) for (const file of have[v].values()) rmSync(join(tmp, file), { force: true });
        }
        mark(`${fullFrames.length} full-page frames`);
    }
    await drawWhole();

    /** More browsers that show the same page, when there are enough frames to share. One browser draws on about two cores. */
    async function helpers(frames) {
        const count = frames < 60 ? 0 : Math.min(3, Math.floor(availableParallelism() / 2)) - 1;
        const open = async () => {
            const page = await openPage(await openChrome());
            if (w !== viewport.width || h !== viewport.height)
                await page.setViewport({ width: w, height: h, deviceScaleFactor: 1 });
            await page.evaluate((o) => window.__layers.follow(o), { fps, start, frames: N, w, h });
            return { page, cdp: await page.createCDPSession() };
        };
        const all = await Promise.allSettled(Array.from({ length: Math.max(0, count) }, open));
        return all.flatMap((r) => (r.status === "fulfilled" ? [r.value] : [])); // without them it only takes longer
    }

    async function pictures(v, wanted, group) {
        const times = [...new Set(wanted.values())].sort((a, b) => a - b),
            found = new Map(),
            duration = meta[v].duration || 1e9;
        for (let from = 0; from < times.length;) {
            let to = from;
            while (to + 1 < times.length && times[to + 1] - times[from] < 4) to++; // one FFmpeg run for each four seconds
            const index = (k) => Math.round((times[k] - times[from]) * fps) + 1;
            const name = (n) => `v${v}_${group}_${from}_${String(n).padStart(4, "0")}.jpg`;
            await footage.pictures(
                meta[v],
                Math.min(times[from], Math.max(0, duration - 0.05)),
                index(to),
                fpsText,
                join(tmp, `v${v}_${group}_${from}_%04d.jpg`),
            );
            let got = 0;
            while (existsSync(join(tmp, name(got + 1)))) got++;
            if (got) for (let k = from; k <= to; k++) found.set(times[k], name(Math.min(got, index(k))));
            from = to + 1;
        }
        return found;
    }

    const unblurred = opt.reference ? [] : fullFrames.filter((f) => sc.blurred[f]);
    if (unblurred.length)
        note(
            `${unblurred.length} frames have no motion blur, because Chrome drew them whole: ${unblurred[0]}-${unblurred.at(-1)}`,
        );
    const scene = writeScene();
    await early;
    await closeChrome();
    const prepared = Date.now();
    mark("chrome closed", 0.3);

    mkdirSync(dirname(output), { recursive: true });
    const [soundClips] = await Promise.all([
        early ?? mixSound(),
        (async () => {
            if (!(await encodedEarly)) await compose(scene, signal);
        })(),
    ]);
    const partial = `${output}.${process.pid}.part`; // a failed render never leaves half a video under the real name
    cleanup.push(() => rmSync(partial, { force: true }));
    await joinFiles(picture, soundClips ? sound : null, partial, signal);
    renameSync(partial, output);
    const done = Date.now();
    mark("encoded", 1);

    const how = (l) =>
        l.kind === "footage"
            ? "footage"
            : l.kind === "box"
              ? "plain box, no capture"
              : l.drawn
                ? `drawn from outlines (${l.keys} states)`
                : !l.captures
                  ? "never visible"
                  : l.keys > 1
                    ? `recaptured when its pixels change (${l.keys} states)`
                    : "one picture, moved";
    const layers = sc.layers.map((l) => ({ id: l.id, mode: how(l), screenshots: l.captures }));
    for (const m of new Set(sc.mattes))
        layers.push({
            id: m + " (mask)",
            mode: "mask picture",
            screenshots: sc.mattes.filter((x) => x === m).length,
        });
    return {
        renderer: "vilo-render",
        output,
        width: w,
        height: h,
        fps,
        duration: +(N / fps).toFixed(5),
        frames: N,
        audioTracks: soundClips,
        prepareTime: seconds(prepared - began),
        encodeTime: seconds(done - prepared),
        totalTime: seconds(done - began),
        backend: gpu === "metal" ? "gpu" : opt.vulkan ? "vulkan" : "cpu",
        encoder: !gpu ? "libx264" : gpu === "metal" ? "h264_videotoolbox" : gpu,
        layers,
        screenshots: captures,
        fullPageFrames: fullFrames.length,
        warnings: [...notes],
    };
}
