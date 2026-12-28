// Builds a video in code, with names that developers know already: CSS for looks, Element.animate() for movement,
// HTML media attributes for clips, and FFmpeg for transitions and encoding. It writes a page and renders it.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Assets, findFile, inspect } from "./media.js";
import { render } from "./render.js";
import { parseSubtitles } from "./subtitles.js";

// FFmpeg's xfade transitions: how the new clip comes in and, for slides, how the old one leaves.
const slide = (x, y) => ({
    enter: [{ transform: `translate(${x}%, ${y}%)` }, { transform: "none" }],
    leave: [{ transform: "none" }, { transform: `translate(${-x}%, ${-y}%)` }],
});
const wipe = (inset) => ({ enter: [{ clipPath: `inset(${inset})` }, { clipPath: "inset(0 0 0 0)" }] });
const XFADE = {
    fade: { enter: [{ opacity: 0 }, { opacity: 1 }] },
    wipeleft: wipe("0 0 0 100%"),
    wiperight: wipe("0 100% 0 0"),
    wipeup: wipe("100% 0 0 0"),
    wipedown: wipe("0 0 100% 0"),
    slideleft: slide(100, 0),
    slideright: slide(-100, 0),
    slideup: slide(0, 100),
    slidedown: slide(0, -100),
    circleopen: { enter: [{ clipPath: "circle(0%)" }, { clipPath: "circle(71%)" }] },
};

const TIMED = ["start", "duration"];
const SOUND = ["ss", "playbackRate", "volume", "fadeIn", "fadeOut"];
const KNOWN = {
    addVideo: [...TIMED, ...SOUND, "loop", "muted", "xfade", "style"],
    addAudio: [...TIMED, ...SOUND, "loop"],
    addImage: [...TIMED, "style"],
    addText: [...TIMED, "style"],
    addHTML: [...TIMED, "style"],
    addGroup: [...TIMED, "style"],
    addSubtitles: ["style"],
};
// CSS properties for which a plain number is not a length, as in React.
const UNITLESS =
    /^(?:--.*|animationIterationCount|aspectRatio|columnCount|columns|fillOpacity|flex|flexGrow|flexShrink|fontWeight|gridArea|gridColumn|gridRow|lineClamp|lineHeight|opacity|order|orphans|scale|strokeOpacity|widows|zIndex|zoom)$/;

const escape = (s) =>
    String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const round = (n) => String(+Number(n).toFixed(5));
const property = (name) =>
    name.startsWith("--") ? name : name.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()).replace(/^webkit-/, "-webkit-");

/** A style object to CSS text. Files in url() are added to the page. */
function css(style, assets) {
    return Object.entries(style)
        .filter(([, v]) => v !== undefined && v !== null && v !== false && v !== "")
        .map(([name, v]) => {
            const value = typeof v === "number" && v !== 0 && !UNITLESS.test(name) ? `${v}px` : String(v);
            const linked = value.replace(
                /url\(\s*(["']?)((?!data:|#|https?:)[^"')]+)\1\s*\)/g,
                (_, q, file) => `url("${assets.add(file)}")`,
            );
            return `${property(name)}:${linked}`;
        })
        .join(";");
}

function check(method, options) {
    if (options === null || typeof options !== "object") throw new TypeError(`${method}: options must be an object`);
    for (const name of Object.keys(options))
        if (!KNOWN[method].includes(name))
            throw new TypeError(
                `${method}: unknown option "${name}". It takes ${KNOWN[method].join(", ")}` +
                    (KNOWN[method].includes("style") ? ". CSS goes in style" : ""),
            );
    const number = (name, above) => {
        const v = options[name];
        if (v !== undefined && !(Number.isFinite(v) && (above ? v > 0 : v >= 0)))
            throw new RangeError(`${method}: ${name} must be a number ${above ? "above" : "of at least"} 0, not ${v}`);
    };
    for (const name of ["start", "ss", "volume", "fadeIn", "fadeOut"]) number(name);
    for (const name of ["duration", "playbackRate"]) number(name, true);
    const { style, xfade } = options;
    if (style !== undefined && (style === null || typeof style !== "object"))
        throw new TypeError(`${method}: style must be an object, such as { left: 40, color: "white" }`);
    if (xfade !== undefined) {
        if (!Object.hasOwn(XFADE, xfade?.transition ?? ""))
            throw new RangeError(`${method}: xfade.transition must be one of ${Object.keys(XFADE).join(", ")}`);
        if (!(xfade.duration > 0)) throw new RangeError(`${method}: xfade.duration must be above 0`);
    }
    return { ...options };
}

/** What every add method except addAudio and addSubtitles returns. */
class Layer {
    animations = [];

    constructor(kind, content, options) {
        Object.assign(this, { kind, options }, content);
    }

    /** The same as Element.animate(): times are in milliseconds, and count from the layer's start. */
    animate(keyframes, options) {
        if (keyframes === null || typeof keyframes !== "object") throw new TypeError("animate: keyframes are expected");
        const timing = typeof options === "number" ? { duration: options } : { ...options };
        if (!(timing.duration > 0)) throw new TypeError("animate: options.duration is needed, in milliseconds");
        this.animations.push([structuredClone(keyframes), timing]);
        return this;
    }
}

class Group extends Layer {
    layers = [];

    #add(layer) {
        this.layers.push(layer);
        return layer;
    }

    /** Videos that have no start play one after another. */
    addVideo(src, options = {}) {
        return this.#add(new Layer("video", { file: findFile(src) }, check("addVideo", options)));
    }

    addAudio(src, options = {}) {
        this.#add(new Layer("audio", { file: findFile(src) }, check("addAudio", options)));
    }

    addImage(src, options = {}) {
        return this.#add(new Layer("image", { file: findFile(src) }, check("addImage", options)));
    }

    addText(text, options = {}) {
        return this.#add(new Layer("text", { content: escape(text) }, check("addText", options)));
    }

    addHTML(html, options = {}) {
        return this.#add(new Layer("html", { content: String(html) }, check("addHTML", options)));
    }

    /** A box that holds other layers, like a <div>. Times inside count from its start. */
    addGroup(options = {}) {
        return this.#add(new Group("group", {}, check("addGroup", options)));
    }

    /** An .srt or .vtt file. */
    addSubtitles(src, options = {}) {
        const { style } = check("addSubtitles", options);
        const base = { left: "5%", right: "5%", bottom: "8%", textAlign: "center" };
        for (const { start, end, html } of parseSubtitles(readFileSync(findFile(src), "utf8"), src))
            this.#add(
                new Layer("text", { content: html }, { start, duration: end - start, style: { ...base, ...style } }),
            );
    }
}

/** Works out when each layer starts and ends. Returns the time the layers need, or 0 if they last as long as the video. */
async function schedule(layers) {
    let needed = 0,
        heard = 0,
        previous = null;
    for (const layer of layers) {
        const { kind, options: o } = layer;
        layer.start = o.start ?? 0;
        layer.duration = o.duration ?? null;
        layer.leave = null;
        if (kind === "group") {
            const inside = await schedule(layer.layers);
            layer.duration ??= inside || null;
        }
        if (kind === "video" || kind === "audio") {
            const info = await inspect(layer.file),
                left = (info.duration - (o.ss ?? 0)) / (o.playbackRate ?? 1);
            if (kind === "audio" ? !info.sound : !info.picture)
                throw new Error(`${layer.file} has no ${kind === "audio" ? "sound" : "picture"}`);
            if (!(left > 0)) throw new RangeError(`ss is past the end of ${layer.file}`);
            if (kind === "audio") {
                if (!o.loop) layer.duration = Math.min(layer.duration ?? left, left);
                heard = Math.max(heard, layer.start + (layer.duration ?? 0));
                continue;
            }
            if (!o.loop && layer.duration > left + 0.05)
                throw new RangeError(`${layer.file} has ${round(left)} s to play, not ${layer.duration} s`);
            layer.sound = info.sound && !o.muted && o.volume !== 0;
            if (!o.loop) layer.duration = Math.min(layer.duration ?? left, left);
            if (o.start === undefined) {
                if (o.xfade && !previous) throw new Error("addVideo: xfade needs a video before it");
                if (previous && !previous.duration)
                    throw new Error("addVideo: a looping video needs a duration when another follows it");
                if (previous) layer.start = Math.max(0, previous.start + previous.duration - (o.xfade?.duration ?? 0));
                if (o.xfade) previous.leave = o.xfade;
                previous = layer;
            } else if (o.xfade) throw new Error("addVideo: use either start or xfade, not both");
        }
        if (layer.duration) needed = Math.max(needed, layer.start + layer.duration);
    }
    return needed || heard;
}

class Page {
    assets = new Assets();
    sounds = [];
    animations = [];
    #count = 0;

    #animate(id, start, [keyframes, timing]) {
        // The renderer plays every animation from the start of the video, so the layer's start becomes a delay.
        this.animations.push([id, keyframes, { ...timing, delay: (timing.delay ?? 0) + start * 1000 }]);
    }

    #layer(layer, offset, room) {
        const { kind, options: o } = layer,
            start = offset + layer.start,
            duration = Math.min(layer.duration ?? Infinity, room - layer.start);
        if (!(duration > 0)) return ""; // after the end of the video or the group
        const id = `layer${++this.#count}`,
            data = { start, duration, "media-start": o.ss, "playback-rate": o.playbackRate };
        if (kind === "audio" || layer.sound)
            Object.assign(data, { volume: o.volume, "fade-in": o.fadeIn, "fade-out": o.fadeOut });
        const attributes = Object.entries(data)
            .filter(([, v]) => v !== undefined)
            .map(([k, v]) => ` data-${k}="${round(v)}"`)
            .join("");
        if (kind === "audio") {
            this.sounds.push(
                `<audio src="${this.assets.add(layer.file)}"${attributes}${o.loop ? " loop" : ""}></audio>`,
            );
            return "";
        }
        for (const animation of layer.animations) this.#animate(id, start, animation);
        if (o.xfade) {
            const ms = o.xfade.duration * 1000;
            this.#animate(id, start, [XFADE[o.xfade.transition].enter, { duration: ms, fill: "backwards" }]);
        }
        if (layer.leave && XFADE[layer.leave.transition].leave) {
            const ms = layer.leave.duration * 1000,
                timing = { duration: ms, delay: duration * 1000 - ms, fill: "forwards" };
            this.#animate(id, start, [XFADE[layer.leave.transition].leave, timing]);
        }
        const style = css(o.style ?? {}, this.assets),
            open = `id="${id}" class="layer ${kind}"${attributes}${style ? ` style="${escape(style)}"` : ""}`;
        if (kind === "video")
            return `<video ${open} src="${this.assets.add(layer.file)}"${layer.sound ? ' data-has-audio="true"' : " muted"}${o.loop ? " loop" : ""} playsinline></video>\n`;
        if (kind === "image") return `<img ${open} src="${this.assets.add(layer.file)}">\n`;
        return `<div ${open}>${kind === "group" ? this.#all(layer.layers, start, duration) : layer.content}</div>\n`;
    }

    #all(layers, offset, room) {
        return layers.map((l) => this.#layer(l, offset, room)).join("");
    }

    write(v, duration) {
        const body = this.#all(v.layers, 0, duration);
        const fonts = v.fonts.map(
            ([family, file, descriptors]) =>
                `@font-face{${css({ fontFamily: JSON.stringify(family), src: `url("${file}")`, ...descriptors }, this.assets)}}`,
        );
        const background = css({ background: v.background }, this.assets);
        const json = JSON.stringify(this.animations).replaceAll("<", "\\u003c");
        return `<!doctype html>
<html><head><meta charset="utf-8"><style>
*{box-sizing:border-box} body{margin:0}
#video{position:relative;width:${v.width}px;height:${v.height}px;overflow:hidden;${background};color:#fff;font:48px sans-serif}
.layer{position:absolute}
.video,.image{left:0;top:0;width:100%;height:100%;object-fit:cover}
.text{white-space:pre-wrap}
${[...fonts, ...v.styles].join("\n")}
</style></head><body>
<div id="video" data-composition-id="main" data-start="0" data-duration="${round(duration)}" data-width="${v.width}" data-height="${v.height}" data-fps="${v.fps}">
${body}${this.sounds.join("\n")}
</div>
<script>for (const [id, keyframes, timing] of ${json}) document.getElementById(id).animate(keyframes, timing).pause();</script>
</body></html>
`;
    }
}

class Video extends Group {
    fonts = [];
    styles = [];

    constructor({ width = 1920, height = 1080, fps = 30, duration, background = "black", ...rest } = {}) {
        super("root", {}, {});
        const extra = Object.keys(rest);
        if (extra.length) throw new TypeError(`createVideo: unknown option "${extra[0]}"`);
        for (const [name, v] of Object.entries({ width, height }))
            if (!Number.isInteger(v) || v < 2 || v % 2)
                throw new RangeError(`createVideo: ${name} must be an even whole number, not ${v}`);
        if (duration !== undefined && !(duration > 0)) throw new RangeError("createVideo: duration must be above 0");
        Object.assign(this, { width, height, fps, duration, background });
    }

    /** Like new FontFace(family, source, descriptors), with a font file as the source. */
    addFont(family, src, descriptors = {}) {
        this.fonts.push([family, findFile(src), descriptors]);
    }

    /** A style sheet for the whole video. */
    addStyle(sheet) {
        this.styles.push(String(sheet));
    }

    /** Writes the video as a page and its files. Returns the folder, for render({ dir }). */
    async save(dir) {
        if (!this.layers.length) throw new Error("the video is empty: add a layer first");
        const duration = (await schedule(this.layers).then((needed) => this.duration ?? needed)) || 0;
        if (!duration) throw new Error("the video has no length: give createVideo or a layer a duration");
        const page = new Page(),
            html = page.write(this, duration),
            folder = resolve(dir);
        mkdirSync(folder, { recursive: true });
        page.assets.placeIn(folder);
        writeFileSync(join(folder, "index.html"), html);
        return folder;
    }

    /** Takes the options of render(), except dir. */
    async render(output, options = {}) {
        if (typeof output !== "string" || !output)
            throw new TypeError('render: give the file to write, such as "out.mp4"');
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
