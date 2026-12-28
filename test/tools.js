import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { render as engine } from "../src/index.js";

export function tool(name, args) {
    const r = spawnSync(name, args, { encoding: "utf8", maxBuffer: 1 << 28 });
    assert.equal(r.status, 0, `${name}: ${r.stderr || r.error}`);
    return r;
}
const probe = (file, stream, what) =>
    tool("ffprobe", [
        "-v",
        "error",
        "-count_packets",
        "-select_streams",
        stream,
        "-show_entries",
        `stream=${what}`,
        "-of",
        "csv=p=0",
        file,
    ]).stdout.trim();
export const frames = (file) => Number(probe(file, "v", "nb_read_packets"));
/** Bits a second of the picture. */
export const bitrate = (file) => Number(probe(file, "v", "bit_rate"));
export const keyframes = (file) =>
    tool("ffprobe", ["-v", "error", "-select_streams", "v", "-show_entries", "packet=flags", "-of", "csv=p=0", file])
        .stdout.split("\n")
        .filter((l) => l.startsWith("K")).length;
/** Seconds the picture lasts. */
export const length = (file) => Number(probe(file, "v", "duration"));
export const hasSound = (file) => probe(file, "a", "codec_name") === "aac";

/** SSIM of every frame; 1 is identical. Frames are paired by number. */
export function similarity(a, b) {
    const paired = (i, n) => `[${i}:v]settb=1/30,setpts=N[${n}]`;
    const r = tool("ffmpeg", [
        "-v",
        "error",
        "-i",
        a,
        "-i",
        b,
        "-lavfi",
        `${paired(0, "a")};${paired(1, "b")};[a][b]ssim=stats_file=-`,
        "-f",
        "null",
        "-",
    ]);
    const all = [...r.stdout.matchAll(/All:([\d.]+)/g)].map((m) => Number(m[1]));
    return { count: all.length, mean: all.reduce((x, y) => x + y, 0) / all.length, worst: Math.min(...all) };
}
/** The largest brightness difference (0-255) of any 1/20-wide patch, in any frame. Finds small wrong areas, such as dim captions, that similarity() averages away. */
export function worstPatch(a, b) {
    const small = (i, n) => `[${i}:v]settb=1/30,setpts=N,format=gray,scale=20:-2:flags=area[${n}]`;
    const r = tool("ffmpeg", [
        "-v",
        "error",
        "-i",
        a,
        "-i",
        b,
        "-lavfi",
        `${small(0, "a")};${small(1, "b")};[a][b]blend=all_mode=difference,signalstats,metadata=mode=print:key=lavfi.signalstats.YMAX:file=-`,
        "-f",
        "null",
        "-",
    ]);
    const all = [...r.stdout.matchAll(/YMAX=([\d.]+)/g)].map((m) => Number(m[1])),
        worst = Math.max(...all);
    return { patch: worst, frame: all.indexOf(worst) };
}
/** Average loudness in dB; -91 is silence. With two files, the loudness of what differs between them. */
export function loudness(a, b) {
    const r = tool("ffmpeg", [
        "-v",
        "info",
        "-i",
        a,
        ...(b
            ? ["-i", b, "-filter_complex", "[1:a]volume=-1[n];[0:a][n]amix=inputs=2:normalize=0,volumedetect"]
            : ["-vn", "-af", "volumedetect"]),
        "-f",
        "null",
        "-",
    ]);
    return Number(/mean_volume: (-?[\d.]+) dB/.exec(r.stderr)[1]);
}

/** A copy of the test pages with made-up footage and sound. */
export function workspace() {
    const work = mkdtempSync(join(tmpdir(), "vilo-render-test-")),
        media = join(work, "footage");
    cpSync(fileURLToPath(new URL("./pages", import.meta.url)), work, { recursive: true });
    mkdirSync(media);
    const lavfi = (source) => ["-f", "lavfi", "-i", source],
        video = [
            "-t",
            "2.8",
            "-pix_fmt",
            "yuv420p",
            "-colorspace",
            "bt709",
            "-color_primaries",
            "bt709",
            "-color_trc",
            "bt709",
            "-c:v",
            "libx264",
            "-crf",
            "16",
            "-g",
            "30",
        ];
    const make = (name, ...args) => tool("ffmpeg", ["-v", "error", "-y", ...args, join(media, name)]);
    make(
        "one.mp4",
        ...lavfi("testsrc2=size=1080x1920:rate=30,scale=out_color_matrix=bt709"),
        ...lavfi("sine=frequency=330:sample_rate=44100"),
        ...video,
        "-c:a",
        "aac",
    );
    make(
        "two.mp4",
        ...lavfi("mandelbrot=size=540x960:rate=30:maxiter=300,scale=1080:1920:out_color_matrix=bt709"),
        ...video,
    );
    make("tone.wav", ...lavfi("aevalsrc='0.4*sin(2*PI*(200+100*t)*t)|0.4*sin(2*PI*(300+80*t)*t)':s=48000"), "-t", "5");
    make("beep.wav", ...lavfi("aevalsrc='0.5*sin(2*PI*880*t)*lt(mod(t,0.35),0.1)':s=44100"), "-t", "0.7");
    for (const page of ["layers", "effects", "odd", "nested"])
        cpSync(media, join(work, page, "footage"), { recursive: true });
    return work;
}

/** TEST_GPU=1 runs the picture tests on the graphics hardware. Otherwise they use the CPU, as a server would. */
export const gpu = process.env.TEST_GPU === "1";
/** TEST_VULKAN=1 combines the layers with Vulkan. Chrome's own frames for the comparison never use it. */
export const vulkan = process.env.TEST_VULKAN === "1";
export const render = (options) => engine({ gpu, vulkan: vulkan && !options.reference, ...options });
