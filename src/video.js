// Builds a video in code. Every call adds a layer; render() writes them as a page and hands it to the renderer.
//
// A layer becomes nested elements, so that its parts never fight over the same CSS property:
//   .layer  its time on screen and its blend mode
//   .move   its place, and the keyframes
//   .enter  the entrance and exit
//   .look   size, effects and content
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Assets, findFile, inspect } from "./media.js";
import { render } from "./render.js";

const EASINGS = {
    linear: "linear",
    in: "cubic-bezier(.55,0,1,.45)",
    out: "cubic-bezier(.16,1,.3,1)",
    "in-out": "cubic-bezier(.65,0,.35,1)",
    back: "cubic-bezier(.34,1.56,.64,1)",
};
const MOVES = {
    fade: { opacity: 0 },
    rise: { opacity: 0, y: 80 },
    drop: { opacity: 0, y: -80 },
    left: { opacity: 0, x: -160 },
    right: { opacity: 0, x: 160 },
    zoom: { opacity: 0, scale: 0.8 },
    pop: { opacity: 0, scale: 0.4, ease: "back" },
    blur: { opacity: 0, blur: 20 },
};
const noise = (frequency, filter) =>
    `url("data:image/svg+xml,${encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><filter id="n"><feTurbulence type="fractalNoise" baseFrequency="${frequency}" numOctaves="3" stitchTiles="stitch"/>${filter}</filter><rect width="400" height="400" filter="url(#n)"/></svg>`,
    )}")`;
const TEXTURES = {
    grain: { image: noise(0.8, '<feColorMatrix type="saturate" values="0"/>'), blend: "overlay", opacity: 0.35 },
    paper: {
        image: noise(0.04, '<feColorMatrix values="0 0 0 0 .9  0 0 0 0 .86  0 0 0 0 .78  .6 0 0 0 .4"/>'),
        blend: "multiply",
        opacity: 0.6,
    },
    scanlines: { image: "repeating-linear-gradient(rgba(0,0,0,.5) 0 2px,transparent 2px 5px)", opacity: 0.5 },
    vignette: { image: "radial-gradient(ellipse at center,transparent 45%,rgba(0,0,0,.8))" },
};
const BLENDS =
    "normal multiply screen overlay darken lighten color-dodge color-burn hard-light soft-light difference exclusion plus-lighter".split(
        " ",
    );
const STILL = /\.(png|jpe?g|webp|svg|gif|avif)$/i;
const POSITIONS = /^(?:(top|bottom)(?:-(left|right))?|(left|right)|center)$/;

const LAYER =
    "start duration position margin x y width height rotate scale opacity blend blur brightness contrast saturation grayscale radius border shadow mask animate exit keyframes css".split(
        " ",
    );
const KNOWN = {
    clip: [...LAYER, "trim", "speed", "volume", "muted", "fadeIn", "fadeOut", "fit", "transition"],
    image: [...LAYER, "fit"],
    texture: [...LAYER, "fit", "size", "trim", "speed"],
    shape: [...LAYER, "fill"],
    text: [
        ...LAYER,
        ..."font size weight color align lineHeight letterSpacing stroke background padding by stagger".split(" "),
    ],
    html: LAYER,
    group: LAYER,
    audio: "start duration trim speed volume fadeIn fadeOut loop".split(" "),
};
KNOWN.captions = [...KNOWN.text.filter((o) => o !== "start" && o !== "duration"), "highlight"];

const escape = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const round = (n) => String(+Number(n).toFixed(5));
const length = (v) => (typeof v === "number" ? round(v) + "px" : String(v));
const kebab = (s) => s.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
const declarations = (o) =>
    Object.entries(o)
        .filter(([, v]) => v !== undefined && v !== null && v !== "")
        .map(([k, v]) => `${k.startsWith("--") ? k : kebab(k)}:${v}`)
        .join(";");

function check(kind, options) {
    if (options === null || typeof options !== "object") throw new Error(`${kind}: options must be an object`);
    for (const name of Object.keys(options))
        if (!KNOWN[kind].includes(name))
            throw new Error(`${kind}: unknown option "${name}". It takes ${KNOWN[kind].join(", ")}`);
    const number = (name, least, above = false) => {
        const v = options[name];
        if (v !== undefined && !(Number.isFinite(v) && (above ? v > least : v >= least)))
            throw new Error(`${kind}: ${name} must be a number ${above ? "above" : "of at least"} ${least}, not ${v}`);
    };
    for (const name of ["start", "trim", "volume", "fadeIn", "fadeOut", "opacity", "blur", "stagger"]) number(name, 0);
    for (const name of ["duration", "speed"]) number(name, 0, true);
    if (options.blend !== undefined && !BLENDS.includes(options.blend))
        throw new Error(`${kind}: blend must be one of ${BLENDS.join(", ")}, not "${options.blend}"`);
    if (options.position !== undefined && !POSITIONS.test(options.position))
        throw new Error(`${kind}: position must be center, top, bottom, left, right or a corner such as "top-left"`);
    for (const name of ["animate", "exit"]) {
        const move = options[name],
            type = move?.type ?? move;
        if (move !== undefined && !Object.hasOwn(MOVES, type))
            throw new Error(`${kind}: ${name} must be one of ${Object.keys(MOVES).join(", ")}, not "${type}"`);
    }
    if (options.keyframes !== undefined) {
        const ok =
            Array.isArray(options.keyframes) && options.keyframes.length && options.keyframes.every((k) => k?.at >= 0);
        if (!ok) throw new Error(`${kind}: keyframes must be a list such as [{ at: 0, x: 0 }, { at: 1, x: 200 }]`);
    }
    return { ...options };
}

const ease = (name) => EASINGS[name] ?? name;
const transform = (k) =>
    `translate(${length(k.x ?? 0)},${length(k.y ?? 0)}) rotate(${round(k.rotate ?? 0)}deg) scale(${round(k.scale ?? 1)})`;

/** Methods that add layers. Videos and groups both have them. */
class Stack {
    layers = [];

    #add(kind, content, options) {
        this.layers.push({ kind, ...content, options: check(kind, options) });
        return this;
    }

    /** Footage. Clips that fill the frame play one after another unless they have a start. */
    clip(file, options = {}) {
        return this.#add("clip", { file: findFile(file) }, options);
    }

    image(file, options = {}) {
        return this.#add("image", { file: findFile(file) }, options);
    }

    /** grain, paper, scanlines, vignette, or an image or footage file, laid over what is below. */
    texture(source, options = {}) {
        const ready = Object.hasOwn(TEXTURES, source) ? TEXTURES[source] : null;
        const base = ready ? { blend: ready.blend, opacity: ready.opacity } : {};
        for (const k in base) if (base[k] === undefined) delete base[k];
        return this.#add("texture", ready ? { ready: ready.image } : { file: findFile(source) }, {
            ...base,
            ...options,
        });
    }

    /** "rectangle" or "circle". Without a size it fills the frame. */
    shape(form, options = {}) {
        if (form !== "rectangle" && form !== "circle") throw new Error('shape: use "rectangle" or "circle"');
        return this.#add("shape", { form }, options);
    }

    text(words, options = {}) {
        return this.#add("text", { words: String(words) }, options);
    }

    /** lines: [{ text, start, end }], or with words: [{ text, start, end }] to light up each word as it is said. */
    captions(lines, options = {}) {
        check("captions", options);
        const { highlight = "#ffd84d", ...look } = options;
        for (const line of lines) {
            const start = line.start ?? line.words?.[0]?.start,
                end = line.end ?? line.words?.at(-1)?.end;
            if (!(end > start)) throw new Error("captions: every line needs a start and a later end, in seconds");
            const words = line.text ?? line.words.map((w) => w.text).join(" ");
            const content = { words: String(words), spoken: line.words, highlight };
            const style = { position: "bottom", weight: 800, stroke: "6px #000", ...look };
            this.#add("text", content, { ...style, start, duration: end - start });
        }
        return this;
    }

    /** Any HTML, for what the other methods do not cover. */
    html(markup, options = {}) {
        return this.#add("html", { markup: String(markup) }, options);
    }

    /** Several layers that move, fade and blend as one. Times inside count from the group's start. */
    group(build, options = {}) {
        const inside = new Stack();
        build(inside);
        return this.#add("group", { layers: inside.layers }, options);
    }

    audio(file, options = {}) {
        return this.#add("audio", { file: findFile(file) }, options);
    }
}

const fillsFrame = ({ options: o }) => ["position", "x", "y", "width", "height"].every((k) => o[k] === undefined);

/** Works out when each layer starts and ends. Returns the time the layers need, or 0 if they follow the video's length. */
async function schedule(layers) {
    let cursor = 0,
        needed = 0,
        heard = 0;
    for (const layer of layers) {
        const o = layer.options;
        layer.start = o.start ?? 0;
        layer.duration = o.duration ?? null;
        if (layer.kind === "group") {
            const inside = await schedule(layer.layers);
            layer.duration ??= inside || null;
        }
        if (layer.file && !STILL.test(layer.file)) {
            const info = await inspect(layer.file),
                left = (info.duration - (o.trim ?? 0)) / (o.speed ?? 1);
            layer.info = info;
            if (layer.kind === "audio" && !info.sound) throw new Error(`audio: ${layer.file} has no sound`);
            if (layer.kind === "clip" && !info.shape) throw new Error(`clip: ${layer.file} has no picture`);
            if (!(left > 0)) throw new Error(`${layer.kind}: trim is past the end of ${layer.file}`);
            if (layer.kind === "audio") {
                if (!o.loop) layer.duration = Math.min(layer.duration ?? left, left);
                heard = Math.max(heard, layer.start + (layer.duration ?? 0));
                continue;
            }
            if (layer.kind === "clip") {
                if (layer.duration > left + 0.05)
                    throw new Error(`clip: ${layer.file} has ${round(left)} s to play, not ${layer.duration} s`);
                layer.duration = Math.min(layer.duration ?? left, left);
                if (fillsFrame(layer)) {
                    if (o.start === undefined) layer.start = Math.max(0, cursor - (o.transition ?? 0));
                    cursor = layer.start + layer.duration;
                }
            }
        }
        if (layer.duration) needed = Math.max(needed, layer.start + layer.duration);
    }
    return needed || heard;
}

class Page {
    css = [];
    sounds = [];
    assets = new Assets();
    #count = 0;

    constructor(video) {
        this.video = video;
    }

    /** Writes one CSS animation and returns the value for `animation`. */
    #animation(frames, seconds, delay, easing, fill) {
        const name = `k${++this.#count}`;
        this.css.push(`@keyframes ${name}{${frames}}`);
        return `${name} ${round(seconds)}s ${easing} ${round(delay)}s ${fill}`;
    }

    #entrance(o, duration, delay = 0) {
        const all = [];
        for (const [name, at, fill] of [
            ["animate", "from", "backwards"],
            ["exit", "to", "forwards"],
        ]) {
            const given = o[name];
            if (given === undefined) continue;
            const { type = given, duration: seconds = 0.5, ease: own } = typeof given === "object" ? given : {};
            const move = MOVES[type],
                time = Math.min(seconds, duration);
            const frame = { opacity: move.opacity };
            if (move.x || move.y || move.scale !== undefined) frame.transform = transform(move);
            if (move.blur) frame.filter = `blur(${move.blur}px)`;
            const easing = ease(own ?? (name === "exit" ? "in" : (move.ease ?? "out")));
            const wait = name === "exit" ? duration - time : delay;
            all.push(this.#animation(`${at}{${declarations(frame)}}`, time, wait, easing, fill));
        }
        return all.join(",");
    }

    #keyframes(list, duration) {
        const sorted = [...list].sort((a, b) => a.at - b.at),
            used = (k) => sorted.some((f) => f[k] !== undefined);
        let now = { x: 0, y: 0, scale: 1, rotate: 0, opacity: 1, blur: 0, ...sorted[0] };
        const css = (k) =>
            declarations({
                transform: transform(k),
                opacity: used("opacity") ? round(k.opacity) : undefined,
                filter: used("blur") ? `blur(${round(k.blur)}px)` : undefined,
                animationTimingFunction: ease(k.ease ?? "in-out"),
            });
        const total = Math.max(duration, sorted.at(-1).at) || 1,
            frames = [`0%{${css(now)}}`];
        for (const frame of sorted) {
            now = { ...now, ease: undefined, ...frame };
            frames.push(`${round((100 * frame.at) / total)}%{${css(now)}}`);
        }
        frames.push(`100%{${css(now)}}`);
        return this.#animation(frames.join(""), total, 0, "linear", "both");
    }

    #place(layer) {
        const o = layer.options,
            { kind } = layer;
        const box = {},
            size = {
                width: o.width === undefined ? undefined : length(o.width),
                height: o.height === undefined ? undefined : length(o.height),
            };
        // With one side given, footage keeps its own shape, and a drawn shape becomes a square.
        if (kind === "shape") size.aspectRatio = "1";
        else if (layer.info?.shape) size.aspectRatio = layer.info.shape;
        if (size.width && size.height) delete size.aspectRatio;
        if (o.x !== undefined || o.y !== undefined)
            return {
                layer: "",
                move: { position: "absolute", left: length(o.x ?? 0), top: length(o.y ?? 0), ...size },
            };
        const free = kind === "text" || kind === "html";
        if (!free && fillsFrame({ options: o })) return { layer: "", move: { position: "absolute", inset: "0" } };
        const [, vertical, side, only] = POSITIONS.exec(o.position ?? "center"),
            across = side ?? only;
        box.display = "flex";
        box.justifyContent = across === "left" ? "flex-start" : across === "right" ? "flex-end" : "center";
        box.alignItems = vertical === "top" ? "flex-start" : vertical === "bottom" ? "flex-end" : "center";
        box.padding = length(o.margin ?? Math.round(this.video.width * 0.07));
        return {
            layer: declarations(box),
            move: { position: "relative", flex: "none", maxWidth: "100%", ...size },
            across,
        };
    }

    #look(layer) {
        const o = layer.options,
            text = layer.kind === "text",
            filters = [];
        for (const [name, css, unit] of [
            ["blur", "blur", "px"],
            ["brightness", "brightness", ""],
            ["contrast", "contrast", ""],
            ["saturation", "saturate", ""],
            ["grayscale", "grayscale", ""],
        ])
            if (o[name] !== undefined) filters.push(`${css}(${round(o[name])}${unit})`);
        const shadow =
            o.shadow === true
                ? text
                    ? "0 4px 16px rgba(0,0,0,.6)"
                    : "0 20px 60px rgba(0,0,0,.5)"
                : o.shadow || undefined;
        const mask = o.mask && (/gradient\(/.test(o.mask) ? o.mask : `url("${this.assets.add(o.mask)}")`);
        return {
            opacity: o.opacity,
            filter: filters.join(" "),
            borderRadius: layer.form === "circle" ? "50%" : o.radius === undefined ? undefined : length(o.radius),
            overflow: o.radius === undefined || text ? undefined : "hidden",
            border: o.border,
            [text ? "textShadow" : "boxShadow"]: shadow,
            maskImage: mask,
            maskSize: mask ? "100% 100%" : undefined,
        };
    }

    #text(layer, across, duration) {
        const o = layer.options,
            video = this.video;
        const style = {
            fontFamily: o.font === undefined ? undefined : `${JSON.stringify(o.font).replaceAll('"', "'")},sans-serif`,
            fontSize: length(o.size ?? Math.round(Math.min(video.width, video.height) * 0.08)),
            fontWeight: o.weight ?? 700,
            color: o.color ?? "#fff",
            textAlign: o.align ?? across ?? "center",
            lineHeight: o.lineHeight ?? 1.15,
            letterSpacing: o.letterSpacing === undefined ? undefined : length(o.letterSpacing),
            WebkitTextStroke: o.stroke,
            paintOrder: o.stroke ? "stroke fill" : undefined,
            background: o.background,
            padding: o.padding === undefined ? (o.background ? ".25em .5em" : undefined) : length(o.padding),
            whiteSpace: "pre-wrap",
        };
        if (layer.spoken) {
            const from = layer.options.start;
            const lit = (w) =>
                this.#animation(`from,to{color:${layer.highlight}}`, w.end - w.start, w.start - from, "linear", "none");
            const words = layer.spoken.map(
                (w) => `<span style="${escape(declarations({ animation: lit(w) }))}">${escape(w.text)}</span>`,
            );
            return { style, content: words.join(" "), whole: true };
        }
        if (o.by === undefined) return { style, content: escape(layer.words), whole: true };
        if (o.by !== "word" && o.by !== "letter") throw new Error('text: by must be "word" or "letter"');
        let n = 0;
        const piece = (s) => {
            const animation = this.#entrance(
                { animate: o.animate ?? "rise" },
                duration,
                n++ * (o.stagger ?? (o.by === "word" ? 0.08 : 0.03)),
            );
            return `<span style="${escape(declarations({ display: "inline-block", animation }))}">${escape(s)}</span>`;
        };
        // Letters stay together as words, so lines still break between words only.
        const word = (w) =>
            o.by === "word" ? piece(w) : `<span style="white-space:nowrap">${[...w].map(piece).join("")}</span>`;
        const content = layer.words.split(/(\s+)/).map((w) => (w.trim() ? word(w) : w));
        return { style, content: content.join(""), whole: false };
    }

    #media(layer, start, duration) {
        const o = layer.options,
            fit = `width:100%;height:100%;display:block;object-fit:${o.fit ?? "cover"}`,
            src = this.assets.add(layer.file);
        if (!layer.info)
            return `<img src="${src}" style="${o.height === undefined && o.width !== undefined ? "width:100%;display:block" : fit}">`;
        const data = { start, duration, "media-start": o.trim, "playback-rate": o.speed };
        const silent = layer.kind === "texture" || o.muted || o.volume === 0 || !layer.info.sound;
        if (!silent) Object.assign(data, { volume: o.volume, "fade-in": o.fadeIn, "fade-out": o.fadeOut });
        const attributes = Object.entries(data)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => ` data-${k}="${round(v)}"`);
        return `<video src="${src}"${attributes.join("")}${silent ? " muted" : ' data-has-audio="true"'} playsinline style="${fit}"></video>`;
    }

    #layer(layer, offset, room) {
        const o = layer.options,
            start = offset + layer.start,
            duration = Math.min(layer.duration ?? Infinity, room - layer.start);
        if (!(duration > 0)) return ""; // after the end of the video or the group
        if (layer.kind === "audio") {
            const data = {
                start,
                duration,
                "media-start": o.trim,
                "playback-rate": o.speed,
                volume: o.volume,
                "fade-in": o.fadeIn,
                "fade-out": o.fadeOut,
            };
            const attributes = Object.entries(data)
                .filter(([, v]) => v !== undefined)
                .map(([k, v]) => ` data-${k}="${round(v)}"`);
            this.sounds.push(
                `<audio src="${this.assets.add(layer.file)}"${attributes.join("")}${o.loop ? " loop" : ""}></audio>`,
            );
            return "";
        }
        const place = this.#place(layer),
            look = this.#look(layer),
            sized = o.width !== undefined || o.height !== undefined || place.move.inset;
        let content = "",
            whole = true;
        if (layer.kind === "text") {
            const text = this.#text(layer, place.across, duration);
            Object.assign(look, text.style);
            ({ content, whole } = text);
        } else if (layer.kind === "group") content = this.#all(layer.layers, start, duration);
        else if (layer.kind === "html") content = layer.markup;
        else if (layer.kind === "shape") look.background = o.fill ?? "#fff";
        else if (layer.kind === "texture" && (layer.ready || o.fit === "tile")) {
            look.backgroundImage = layer.ready ?? `url("${this.assets.add(layer.file)}")`;
            if (o.size !== undefined) look.backgroundSize = length(o.size);
        } else content = this.#media(layer, start, duration);
        if (sized && (o.height !== undefined || place.move.inset || place.move.aspectRatio)) look.height = "100%";
        const own = typeof o.css === "object" ? declarations(o.css) : (o.css ?? "");
        const enter = { ...o };
        if (layer.kind === "clip" && o.transition)
            enter.animate ??= { type: "fade", duration: o.transition, ease: "linear" };
        if (!whole) delete enter.animate;
        const styles = {
            layer: [place.layer, declarations({ mixBlendMode: o.blend })].filter(Boolean).join(";"),
            move: declarations({
                ...place.move,
                rotate: o.rotate === undefined ? undefined : `${round(o.rotate)}deg`,
                scale: o.scale === undefined ? undefined : round(o.scale),
                animation: o.keyframes && this.#keyframes(o.keyframes, duration),
            }),
            enter: declarations({ height: look.height, animation: this.#entrance(enter, duration) }),
            look: [declarations(look), own].filter(Boolean).join(";"),
        };
        const open = (name, more = "") =>
            `<div class="${name}"${more}${styles[name] ? ` style="${escape(styles[name])}"` : ""}>`;
        const time = ` data-start="${round(start)}" data-duration="${round(duration)}"`;
        return `${open("layer", time)}${open("move")}${open("enter")}${open("look")}${content}</div></div></div></div>\n`;
    }

    #all(layers, offset, room) {
        return layers.map((l) => this.#layer(l, offset, room)).join("");
    }

    write(duration) {
        const v = this.video,
            body = this.#all(v.layers, 0, duration);
        const fonts = v.fonts.map(
            ({ name, file, weight }) =>
                `@font-face{font-family:${JSON.stringify(name)};src:url("${this.assets.add(file)}");font-weight:${weight}}`,
        );
        return `<!doctype html>
<html><head><meta charset="utf-8"><style>
*{box-sizing:border-box} body{margin:0}
#video{position:relative;width:${v.width}px;height:${v.height}px;overflow:hidden;background:${v.background};font-family:sans-serif}
.layer{position:absolute;inset:0}
.look{position:relative} /* so that it also clips footage, which the renderer places with position:absolute */
${[...fonts, ...this.css, ...v.styles].join("\n")}
</style></head><body>
<div id="video" data-composition-id="main" data-start="0" data-duration="${round(duration)}" data-width="${v.width}" data-height="${v.height}" data-fps="${v.fps}">
${body}${this.sounds.join("\n")}
</div></body></html>
`;
    }
}

class Video extends Stack {
    fonts = [];
    styles = [];

    constructor({ width = 1920, height = 1080, fps = 30, duration, background = "#000", ...rest } = {}) {
        super();
        const extra = Object.keys(rest);
        if (extra.length) throw new Error(`createVideo: unknown option "${extra[0]}"`);
        for (const [name, v] of Object.entries({ width, height }))
            if (!Number.isInteger(v) || v < 2 || v % 2)
                throw new Error(`createVideo: ${name} must be an even whole number, not ${v}`);
        if (duration !== undefined && !(duration > 0)) throw new Error("createVideo: duration must be above 0");
        Object.assign(this, { width, height, fps, duration, background });
    }

    /** Makes a font file available to text under this name. */
    font(name, file, { weight = "100 900" } = {}) {
        this.fonts.push({ name, file: findFile(file), weight });
        return this;
    }

    /** CSS for the whole video, for use with html(). */
    style(css) {
        this.styles.push(String(css));
        return this;
    }

    /** Writes the video as a page and its files, to look at or to render later with render({ dir }). */
    async save(dir) {
        if (!this.layers.length) throw new Error("the video is empty: add a clip, text or another layer first");
        const needed = await schedule(this.layers),
            duration = this.duration ?? needed;
        if (!duration) throw new Error("the video has no length: give createVideo a duration, or a layer one");
        const page = new Page(this),
            html = page.write(duration),
            folder = resolve(dir);
        mkdirSync(folder, { recursive: true });
        page.assets.placeIn(folder);
        writeFileSync(join(folder, "index.html"), html);
        return folder;
    }

    /** Takes the options of render(), except dir. */
    async render(output, options = {}) {
        if (typeof output !== "string" || !output) throw new Error('render: give the file to write, such as "out.mp4"');
        const folder = mkdtempSync(join(tmpdir(), "vilo-video-"));
        try {
            await this.save(folder);
            return await render({ ...options, dir: folder, output });
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    }
}

export const createVideo = (options) => new Video(options);
