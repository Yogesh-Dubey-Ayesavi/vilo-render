// Every option of `hyperframes render` 0.10.68, under the same names. The command, the library and the README read this table.
//   native      this engine does it
//   no effect   it only tunes how HyperFrames captures frames with Chrome, so there is nothing to change here
//   hyperframes the whole render is passed to HyperFrames, or refused when that is not possible
// A function decides from the value.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

const native = "native",
    none = "no effect",
    theirs = "hyperframes";
const on = (v) => (v === true ? theirs : none);

export const OPTIONS = {
    composition: ["string", theirs, "Render this file instead of index.html", "c"],
    output: ["string", native, "Where to write (default: renders/<project>_<date>_<time>.mp4)", "o"],
    fps: ["string", native, "24, 30, 60 … or 30000/1001 (default: the page's data-fps, else 30)", "f"],
    quality: ["string", native, "draft, looks, delivery, standard or high (default: looks)", "q"],
    format: [
        "string",
        (v) => (v === "mp4" ? native : theirs),
        "mp4, webm, mov, gif, png-sequence or hls (default: mp4)",
    ],
    workers: ["string", native, "Threads that put frames together, or auto", "w"],
    crf: ["string", native, "Exact x264 quality, instead of --quality"],
    start: ["string", native, "Render from this second"],
    end: ["string", native, "Render up to this second"],
    "video-bitrate": ["string", native, "Target bitrate such as 10M, instead of --crf"],
    "keyframe-interval": ["string", native, "A keyframe at least this often, in seconds"],
    "max-bitrate": ["string", native, "Highest bitrate, such as 8M"],
    "buffer-size": ["string", native, "Buffer for --max-bitrate (default: twice as large)"],
    "chroma-subsampling": ["string", (v) => (v === "420" ? native : theirs), "420 (default) or 444"],
    gpu: ["boolean", native, "Require the graphics hardware (default: use it if it works); --no-gpu uses only the CPU"],
    sdr: ["boolean", native, "SDR output, which is what this engine always writes"],
    "best-effort": ["boolean", native, "Render even if media is missing (default); --no-best-effort stops instead"],
    "browser-timeout": ["string", native, "Seconds to wait for the page to load (default: 60)"],
    "player-ready-timeout": ["string", native, "Milliseconds to wait for the page's timeline (default: 45000)"],
    quiet: ["boolean", native, "Print only the result"],
    json: ["boolean", native, "Print the report as JSON"],
    debug: ["boolean", native, "Keep the working files"],
    hdr: ["boolean", on, "HDR output"],
    docker: ["boolean", on, "Render inside Docker"],
    background: ["boolean", on, "Keep rendering after the command returns"],
    resolution: ["string", theirs, "Scale the output, such as 4k"],
    variables: ["string", native, "Values for the page's variables, as JSON"],
    "variables-file": ["string", native, "The same, from a file"],
    "strict-variables": ["boolean", native, "Stop on unknown variables"],
    batch: ["string", theirs, "Render once for each row of a file"],
    "batch-concurrency": ["string", theirs, "Rows to render at once"],
    "batch-fail-fast": ["boolean", on, "Stop the batch at the first failure"],
    "gif-loop": ["string", theirs, "GIF loop count"],
    "hls-segment-seconds": ["string", theirs, "HLS segment length"],
    "prores-profile": ["string", theirs, "MOV profile"],
    "vp9-cpu-used": ["string", theirs, "WebM encoder speed"],
    strict: ["boolean", on, "Stop on lint errors"],
    "strict-all": ["boolean", on, "Stop on lint errors and warnings"],
    "lint-verbose": ["boolean", none, "Show all lint findings"],
    "include-outside-files": ["boolean", on, "Use files from outside the project"],
    "refuse-outside-files": [
        "boolean",
        none,
        "Leave out files from outside the project, which this engine always does",
    ],
    "page-motion-blur": ["string", native, "off leaves out the motion blur that the page asks for"],
    "max-concurrent-renders": ["string", none, "Limit for the HyperFrames server"],
    "video-frame-format": ["string", none, "How footage is unpacked; this engine reads it directly"],
    "browser-gpu": ["boolean", none, "GPU for Chrome"],
    "low-memory-mode": ["boolean", none, "Use one Chrome worker"],
    "page-side-compositing": ["boolean", none, "Where shader transitions are drawn"],
    "protocol-timeout": ["string", none, "Chrome protocol timeout"],
    "experimental-fast-capture": ["boolean", none, "Another way for Chrome to capture"],
    "frames-cache-dir": ["string", none, "Folder for unpacked footage"],
    wait: ["boolean", none, "Wait for other HyperFrames renders"],
    resume: ["boolean", none, "Reuse captured segments"],
    "keep-segments": ["boolean", none, "Keep captured segments"],
    skill: ["string", none, "Name recorded in HyperFrames' usage statistics"],
};

/** Options HyperFrames does not have. */
export const OWN = {
    vulkan: ["boolean", "Experimental, Linux only: combine layers on the graphics card through Vulkan"],
    preset: ["string", "x264 speed, instead of the one --quality picks"],
    fallback: ["boolean", "Pass what this engine cannot do to HyperFrames (default); --no-fallback stops instead"],
    hyperframes: [
        "string",
        "Folder whose node_modules has hyperframes (default: found from the project and the engine)",
    ],
    chrome: ["string", "chrome-headless-shell to use"],
    check: ["boolean", "Compare layers with Chrome before rendering (default); --no-check skips it"],
    reference: ["boolean", "Let Chrome draw every frame, to judge this engine's picture"],
};

export const QUALITY = {
    draft: ["ultrafast", 28],
    // veryfast: encoding is most of the work, and it is about 30% quicker than faster for a picture that measures the same
    looks: ["veryfast", 16],
    standard: ["veryfast", 18],
    delivery: ["fast", 15],
    high: ["fast", 15],
};

const camel = (name) => name.replace(/-(.)/g, (_, c) => c.toUpperCase());
const NAMES = new Map([...Object.keys(OPTIONS), ...Object.keys(OWN)].map((n) => [camel(n), n]));
const LIBRARY_ONLY = new Set(["dir", "onProgress", "signal"]);

/** Command-line words to the library's options. */
export function fromArguments(words) {
    const options = {
        help: { type: "boolean", short: "h" },
        build: { type: "boolean" },
        version: { type: "boolean", short: "v" },
    };
    for (const [name, [type, , , short]] of Object.entries(OPTIONS)) options[name] = short ? { type, short } : { type };
    for (const [name, [type]] of Object.entries(OWN)) options[name] = { type };
    const { values, positionals } = parseArgs({ args: words, options, allowPositionals: true, allowNegative: true });
    if (positionals[0] === "render") positionals.shift();
    if (positionals.length > 1)
        throw new Error(`one project folder is expected, not ${positionals.length}: use --output for the video`);
    return { ...Object.fromEntries(Object.entries(values).map(([k, v]) => [camel(k), v])), dir: positionals[0] };
}

/** The library's options back to words, for HyperFrames. */
export function toArguments(options) {
    const words = ["render", options.dir];
    for (const [key, value] of Object.entries(options)) {
        const name = NAMES.get(key);
        if (value === undefined || !name || !OPTIONS[name]) continue;
        if (typeof value === "boolean") words.push(value ? `--${name}` : `--no-${name}`);
        else words.push(`--${name}=${typeof value === "object" ? JSON.stringify(value) : value}`);
    }
    return words;
}

/** Why these options need HyperFrames; empty when this engine can do them all. Unknown names are errors. */
export function needsHyperframes(options) {
    const reasons = [];
    for (const [key, value] of Object.entries(options)) {
        if (value === undefined || LIBRARY_ONLY.has(key)) continue;
        const name = NAMES.get(key);
        if (!name) throw new Error(`unknown option "${key}"`);
        const how = OPTIONS[name]?.[1];
        if ((typeof how === "function" ? how(value) : how) === theirs) reasons.push(`the option --${name}`);
    }
    return reasons;
}

const number = (name, value, { min = 0, whole = false, above = false } = {}) => {
    if (value === undefined) return undefined;
    const n = typeof value === "string" && !value.trim() ? NaN : Number(value);
    if (!Number.isFinite(n) || (above ? n <= min : n < min) || (whole && !Number.isInteger(n)))
        throw new Error(
            `--${name} must be a ${whole ? "whole " : ""}number ${above ? "above" : "of at least"} ${min}, not "${value}"`,
        );
    return n;
};
export function frameRate(value) {
    const m = /^(\d+)(?:\/(\d+))?$/.exec(String(value).trim()),
        fps = m ? m[1] / (m[2] || 1) : NaN;
    if (!(fps >= 1 && fps <= 240))
        throw new Error(`--fps must be from 1 to 240, such as 30 or 30000/1001, not "${value}"`);
    return { fps, fpsText: m[2] ? `${m[1]}/${m[2]}` : m[1] };
}
const bitrate = (name, value) => {
    if (value === undefined) return undefined;
    const m = /^(\d+(?:\.\d+)?)([kKmM]?)$/.exec(String(value)),
        n = m ? m[1] * { "": 1, k: 1e3, m: 1e6 }[m[2].toLowerCase()] : 0;
    if (!(n > 0)) throw new Error(`--${name} must be a bitrate such as 8M, not "${value}"`);
    return Math.round(n);
};

/** Checks the values this engine uses and fills in the defaults. */
/** The values given for the page's variables, as an object; null when none were given. */
function variables(o) {
    if (o.variables !== undefined && o.variablesFile !== undefined)
        throw new Error("--variables and --variables-file cannot be used together");
    let given = o.variables;
    if (o.variablesFile !== undefined) given = readFileSync(o.variablesFile, "utf8");
    if (given === undefined) return null;
    if (typeof given === "string")
        try {
            given = JSON.parse(given);
        } catch {
            throw new Error(`--variables${o.variablesFile ? "-file" : ""} is not valid JSON`);
        }
    if (!given || typeof given !== "object" || Array.isArray(given))
        throw new Error('--variables must be a JSON object, such as {"headline": "Hello"}');
    return given;
}

export function settings(o) {
    if (o.crf !== undefined && o.videoBitrate !== undefined)
        throw new Error("--crf and --video-bitrate cannot be used together");
    if (o.bufferSize !== undefined && o.maxBitrate === undefined) throw new Error("--buffer-size needs --max-bitrate");
    const quality = QUALITY[o.quality ?? "looks"];
    if (!quality) throw new Error(`--quality must be one of ${Object.keys(QUALITY).join(", ")}, not "${o.quality}"`);
    const maxBitrate = bitrate("max-bitrate", o.maxBitrate);
    const software = ["crf", "preset"].filter((k) => o[k] !== undefined);
    const s = {
        ...(o.fps === undefined ? {} : frameRate(o.fps)),
        start: number("start", o.start) ?? 0,
        end: number("end", o.end, { above: true }),
        preset: o.preset ?? quality[0],
        crf: number("crf", o.crf) ?? quality[1],
        videoBitrate: bitrate("video-bitrate", o.videoBitrate),
        keyframeInterval: number("keyframe-interval", o.keyframeInterval, { above: true }),
        maxBitrate,
        bufferSize: bitrate("buffer-size", o.bufferSize) ?? (maxBitrate && 2 * maxBitrate),
        workers: o.workers === "auto" ? undefined : number("workers", o.workers, { min: 1, whole: true }),
        pageTimeout: (number("browser-timeout", o.browserTimeout, { above: true }) ?? 60) * 1000,
        timelineTimeout: number("player-ready-timeout", o.playerReadyTimeout, { above: true }) ?? 45000,
        bestEffort: o.bestEffort ?? true,
        check: o.check ?? true,
        reference: !!o.reference,
        keep: !!o.debug,
        vulkan: !!o.vulkan,
        motionBlur: o.pageMotionBlur === undefined,
        gpu: o.gpu ?? (software.length ? false : undefined), // these are x264's own, so they choose the CPU
        chrome: o.chrome,
        hyperframes: o.hyperframes,
        variables: variables(o),
        strictVariables: !!o.strictVariables,
    };
    if (!s.motionBlur && o.pageMotionBlur !== "off")
        throw new Error(`--page-motion-blur can only be off, not "${o.pageMotionBlur}"`);
    if (s.crf > 51) throw new Error("--crf must be at most 51");
    if (s.end !== undefined && s.end <= s.start) throw new Error("--end must be after --start");
    if (!/^[a-z]+$/.test(s.preset)) throw new Error(`--preset "${s.preset}" is not an x264 preset`);
    if (s.gpu && software.length)
        throw new Error(
            "--crf and --preset are for the CPU; use --quality or --video-bitrate with --gpu, or leave out --gpu",
        );
    return s;
}

const line = (name, type, text, short) =>
    `  ${short ? `-${short}, ` : "    "}--${(name + (type === "string" ? "=…" : "")).padEnd(28)}${text}`;
export function usage() {
    const rows = (how) =>
        Object.entries(OPTIONS)
            .filter(([, [, h]]) => (typeof h === "function" ? theirs : h) === how)
            .map(([n, [t, , text, short]]) => line(n, t, text, short))
            .join("\n");
    return `Usage: vilo-render render [folder] [options]

Takes the same options as "hyperframes render".

Done by this engine:
${rows(native)}

Passed to HyperFrames when used:
${rows(theirs)}

Accepted, with nothing to change here:
${rows(none)}

Only in this engine:
${Object.entries(OWN)
    .map(([n, [t, text]]) => line(n, t, text))
    .join("\n")}
      --build                       Only compile the native programs
  -v, --version                     Print the version`;
}
