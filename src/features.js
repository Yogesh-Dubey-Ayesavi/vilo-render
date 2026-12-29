// What a page can ask for that this engine does not do. Found before rendering, so nothing goes missing without a word.
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";

const attribute = (names) => new RegExp(`<[a-z][^<>]*\\sdata-(?:${names})(?=[\\s=>/])`, "i");
const IN_PAGE = [
    [attribute("hidden"), "hidden elements (data-hidden)"],
    // grading of images and footage that stays the same is done in grading.js
    [attribute("color-group|vfx-[a-z-]+"), "colour grading of groups, or visual effects"],
    [/<canvas\b[^<>]*\sdata-color-grading/i, "colour grading of a canvas"],
    [/--hf-color-grading/, "colour grading set in CSS variables"],
    [attribute("hf-studio-[a-z-]+|hf-auto-start"), "edits made in HyperFrames Studio"],
    [
        /<[a-z][^<>]*\sdata-(?:start|end|duration|media-start|playback-start|playback-rate)=(?:"(?!\s*-?[\d.]+(?:e-?\d+)?\s*")[^"]+"|'(?!\s*-?[\d.]+(?:e-?\d+)?\s*')[^']+')/i,
        "times that refer to other clips, or changing speed",
    ],
    [/<(?:iframe|object|embed)\b/i, "embedded pages"],
    [/<img\b[^<>]*\ssrc=["'][^"']+\.(?:gif|apng)\b/i, "animated images"],
    [/<(?:video|audio|source)\b[^<>]*\ssrc=["']https?:/i, "video or sound from the internet"],
];
const NO_PLAYER = attribute("lottie-src");
const CLOCK =
    /\b(?:requestAnimationFrame|setInterval|setTimeout)\s*\(|\bperformance\s*\.\s*now\b|\bDate\s*\.\s*now\b|\bnew\s+Date\s*\(\s*\)/;
// What a script on the clock can do that tape.js does not see.
const UNSEEN = [[/\bnew\s+SharedWorker\s*\(/, "scripts that animate in a shared worker"]];
const IN_SCRIPTS = [
    [/--hf-color-grading|data-color-grading|colorGrading/, "colour grading that scripts change"],
    [
        // getVariables, window.__hf.buildReady, the 3D clocks and HyperShader's side of the seek are done here;
        // anything else of HyperFrames' is not
        /\b__hyperframes\b(?!\s*\.\s*getVariables\b)|\b__hf(?:(?!Lottie\b|ThreeTime\b|TypegpuTime\b|_page_composite_\w+\b)\w+|\s*\.\s*(?!buildReady\b|seek\b|shaderTransitions(?:Ready)?\b)\w+)/,
        "HyperFrames' own page functions",
    ],
    [/\bDotLottieWorker\b/, "Lottie animations that play in a web worker"],
];

/** Lanes may move the volume and the effects, not the speed. */
function goodLanes(text) {
    for (const [, double, single] of text.matchAll(/<[a-z][^<>]*\sdata-automation=(?:"([^"]*)"|'([^']*)')/gi)) {
        try {
            const { version, lanes } = JSON.parse(
                (double ?? single).replace(/&quot;|&#34;/g, '"').replace(/&amp;/g, "&"),
            );
            const good = (l) =>
                /^(volume|fx\..+)$/.test(l.target) &&
                l.points.every((p) => Number.isFinite(p.t) && Number.isFinite(p.v));
            if (version !== 1 || !lanes.every(good)) return false;
        } catch {
            return false;
        }
    }
    return true;
}

/** The page without its scripts, and the text of the scripts that are not libraries. */
function parts(source, project) {
    const scripts = [],
        seen = new Set();
    const read = (address, from) => {
        const file = resolve(from, address.replace(/[?#].*$/, ""));
        if (seen.has(file) || !file.startsWith(project + sep) || !existsSync(file)) return;
        seen.add(file);
        add(readFileSync(file, "utf8"), dirname(file));
    };
    const add = (code, from) => {
        scripts.push(code);
        for (const [, address] of code.matchAll(/\b(?:from|import)\s*\(?\s*["'](\.{0,2}\/[^"']+)["']/g))
            if (!LIBRARY.test(address)) read(address, address.startsWith("/") ? project : from);
    };
    const page = source
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (_, attributes, code) => {
            const src = /\ssrc=["']([^"']+)/i.exec(attributes)?.[1];
            if (!src) add(code, project);
            else if (!LIBRARY.test(src)) read(src, project);
            return "";
        });
    return { page, scripts };
}
const LIBRARY = /^[a-z]+:|\.min\.js|gsap|lottie/i;

/** Whether scripts follow the clock instead of the timeline. */
export const usesClock = (sources, project) =>
    sources.some((s) => parts(s, project).scripts.some((code) => CLOCK.test(code) || /\bnew\s+Worker\s*\(/.test(code)));

/** sources: the text of index.html and of every file it brings in. */
export function unsupported(sources, project) {
    const found = new Set();
    for (const source of sources) {
        const { page, scripts } = parts(source, project);
        for (const [pattern, name] of IN_PAGE) if (pattern.test(page)) found.add(name);
        if (NO_PLAYER.test(page) && !scripts.some((code) => /lottie|bodymovin/i.test(code)))
            found.add("data-lottie-src without a script that plays it");
        if (!goodLanes(page)) found.add("automation lanes that change speed or cannot be read");
        const patterns = scripts.some((code) => CLOCK.test(code)) ? [...IN_SCRIPTS, ...UNSEEN] : IN_SCRIPTS;
        for (const code of scripts) for (const [pattern, name] of patterns) if (pattern.test(code)) found.add(name);
    }
    return [...found];
}
