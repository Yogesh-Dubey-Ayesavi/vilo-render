// What a page can ask for that this engine does not do. Found before rendering, so nothing goes missing without a word.
import { existsSync, readFileSync } from "node:fs";
import { resolve, sep } from "node:path";

const attribute = (names) => new RegExp(`<[a-z][^<>]*\\sdata-(?:${names})(?=[\\s=>/])`, "i");
const IN_PAGE = [
    [attribute("composition-variables|variable-values|var-[a-z]+"), "page variables"],
    [attribute("fx-chain|audio-group"), "sound effects or sound groups"],
    [attribute("hidden"), "hidden elements (data-hidden)"],
    [attribute("motion-blur[a-z-]*|hf-motion-blur[a-z-]*"), "motion blur"],
    [attribute("color-grading|color-group|vfx-[a-z-]+"), "colour grading or visual effects"],
    [attribute("lottie-src"), "Lottie animations"],
    [attribute("requires-webgpu|hf-3d"), "WebGPU or 3D scenes"],
    [attribute("hf-studio-[a-z-]+|hf-auto-start"), "edits made in HyperFrames Studio"],
    [
        /<[a-z][^<>]*\sdata-(?:start|end|duration|media-start|playback-start|playback-rate)=(?:"(?!\s*-?[\d.]+(?:e-?\d+)?\s*")[^"]+"|'(?!\s*-?[\d.]+(?:e-?\d+)?\s*')[^']+')/i,
        "times that refer to other clips, or changing speed",
    ],
    [/<(?:iframe|object|embed)\b/i, "embedded pages"],
    [/<img\b[^<>]*\ssrc=["'][^"']+\.(?:gif|apng)\b/i, "animated images"],
    [/<(?:video|audio|source)\b[^<>]*\ssrc=["']https?:/i, "video or sound from the internet"],
];
const IN_SCRIPTS = [
    [/\b__hyperframes\b|\b__hf\w*/, "HyperFrames' own page functions"],
    [
        /\b(?:requestAnimationFrame|setInterval|setTimeout)\s*\(|\bperformance\s*\.\s*now\b|\bDate\s*\.\s*now\b|\bnew\s+Date\s*\(\s*\)/,
        "scripts that run on the clock instead of the timeline",
    ],
    [/\blottie\s*\.|\bHyperShader\b/i, "Lottie or shader transitions"],
];

/** Straight volume lanes are done here; curved ones, and lanes that move anything else, are not. */
function plainLanes(text) {
    for (const [, double, single] of text.matchAll(/<[a-z][^<>]*\sdata-automation=(?:"([^"]*)"|'([^']*)')/gi)) {
        try {
            const { version, lanes } = JSON.parse(
                (double ?? single).replace(/&quot;|&#34;/g, '"').replace(/&amp;/g, "&"),
            );
            if (
                version !== 1 ||
                !lanes.every(
                    (l) =>
                        l.target === "volume" &&
                        l.points.every(
                            (p) => Number.isFinite(p.t) && Number.isFinite(p.v) && !p.curve && p.viaX === undefined,
                        ),
                )
            )
                return false;
        } catch {
            return false;
        }
    }
    return true;
}

/** sources: the text of index.html and of every file it brings in. */
export function unsupported(sources, project) {
    const found = new Set();
    for (const source of sources) {
        const text = source.replace(/<!--[\s\S]*?-->/g, ""),
            scripts = [];
        const page = text.replace(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi, (_, attributes, code) => {
            const src = /\ssrc=["']([^"']+)/i.exec(attributes)?.[1];
            if (!src) scripts.push(code);
            else if (!/^[a-z]+:|\.min\.js|gsap/i.test(src)) {
                const file = resolve(project, src.replace(/[?#].*$/, ""));
                if (file.startsWith(project + sep) && existsSync(file)) scripts.push(readFileSync(file, "utf8"));
            }
            return "";
        });
        for (const [pattern, name] of IN_PAGE) if (pattern.test(page)) found.add(name);
        if (!plainLanes(page)) found.add("curved or effect automation lanes");
        for (const code of scripts) for (const [pattern, name] of IN_SCRIPTS) if (pattern.test(code)) found.add(name);
    }
    return [...found];
}
