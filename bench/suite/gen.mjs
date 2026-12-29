// Writes each video in spec.mjs as a HyperFrames page (pages/<id>) and as Remotion's spec (remotion/src/spec.json).
// Run assets.sh first: the pages and Remotion read the footage, photos and fonts from assets/.
import { copyFileSync, existsSync, linkSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FONTS, videos } from "./spec.mjs";

const here = dirname(fileURLToPath(import.meta.url)),
    assets = join(here, "assets"),
    remotion = join(here, "remotion");
// GSAP comes from remotion/node_modules, the benchmark's one npm install
const gsap = join(dirname(createRequire(join(remotion, "package.json")).resolve("gsap/package.json")), "dist/gsap.min.js");
const link = (from, to) => {
    if (!existsSync(to)) linkSync(from, to);
};
const kebab = (k) => k.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
const px = new Set(["left", "top", "width", "height", "fontSize", "borderRadius", "letterSpacing"]);
const css = (style) =>
    Object.entries(style)
        .map(([k, v]) => `${kebab(k)}:${typeof v === "number" && px.has(k) ? v + "px" : v}`)
        .join(";");
const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;");

// GSAP's name for each property of the spec, and how its value is written
const gsapProp = (prop, v) =>
    ({
        rotation: { rotation: v },
        letterSpacing: { letterSpacing: v + "px" },
        blur: { filter: `blur(${v}px)` },
        dash: { strokeDashoffset: v },
        fillOpacity: { fillOpacity: v },
    })[prop] ?? { [prop]: v };

function tween(sel, [prop, , to, start, dur, ease]) {
    if (!dur) return `tl.set("${sel}", ${JSON.stringify(gsapProp(prop, to))}, ${start});`;
    return `tl.to("${sel}", ${JSON.stringify({ ...gsapProp(prop, to), duration: dur, ease })}, ${start});`;
}

function page(v) {
    const dir = join(here, "pages", v.id);
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    copyFileSync(gsap, join(dir, "gsap.min.js"));
    const used = new Set([...(v.footage ?? []).map((f) => f.src), ...v.els.filter((e) => e.src).map((e) => e.src)]);
    for (const f of used) link(join(assets, f), join(dir, f));
    for (const [f] of FONTS) link(join(assets, f), join(dir, f));
    const body = [],
        script = [];
    (v.footage ?? []).forEach((f, i) => {
        body.push(
            `<video id="f${i}" src="${f.src}" data-start="${f.start}" data-duration="${f.dur}" data-media-start="${f.from ?? 0}" data-track-index="${i}"${f.sound ? "" : " muted"} playsinline style="${css({ objectFit: "cover", ...f.style })}"></video>`,
        );
        for (const a of f.anims ?? []) script.push(tween(`#f${i}`, a));
    });
    for (const e of v.els) {
        const style = css(e.style);
        if (e.kind === "text") body.push(`<div id="${e.id}" style="${style}">${esc(e.text)}</div>`);
        else if (e.kind === "box") body.push(`<div id="${e.id}" style="${style}"></div>`);
        else if (e.kind === "img") body.push(`<img id="${e.id}" src="${e.src}" style="${style}">`);
        else if (e.kind === "path")
            body.push(
                `<svg id="${e.id}-svg" viewBox="0 0 280 280" style="${style}"><path id="${e.id}" d="${e.d}" fill="#ffb347" fill-opacity="0" stroke="#ffb347" stroke-width="6" stroke-linejoin="round" stroke-dasharray="${e.length}" stroke-dashoffset="${e.length}"/></svg>`,
            );
        else if (e.kind === "counter") {
            body.push(`<div id="${e.id}" style="${style}">0</div>`);
            script.push(
                `{ const o = { v: ${e.from} }, el = document.getElementById("${e.id}"); tl.to(o, { v: ${e.to}, duration: ${e.dur}, ease: "${e.ease}", onUpdate: () => (el.textContent = Math.round(o.v).toLocaleString("en-US")) }, ${e.start}); }`,
            );
        }
        const first = new Map();
        for (const a of e.anims) if (!first.has(a[0])) first.set(a[0], a);
        for (const [prop, a] of first) script.push(`tl.set("#${e.id}", ${JSON.stringify(gsapProp(prop, a[1]))}, 0);`);
        for (const a of e.anims) script.push(tween("#" + e.id, a));
    }
    const html = `<!doctype html>
<html><head><meta charset="utf-8"><style>
${FONTS.map(([f, w, st]) => `@font-face{font-family:BenchSans;src:url(${f});font-weight:${w};font-style:${st}}`).join("\n")}
html,body{margin:0;background:#000}
#root{position:relative;overflow:hidden;width:${v.w}px;height:${v.h}px;background:${v.bg ?? "#000"}}
#root>*{position:absolute;margin:0;white-space:nowrap;box-sizing:border-box}
</style></head><body>
<div id="root" data-composition-id="main" data-start="0" data-duration="${v.dur}" data-width="${v.w}" data-height="${v.h}" data-fps="30">
${body.join("\n")}
</div>
<script src="gsap.min.js"></script>
<script>
const tl = gsap.timeline({ paused: true });
${script.join("\n")}
tl.set({}, {}, ${v.dur});
window.__timelines = { main: tl };
</script>
</body></html>
`;
    writeFileSync(join(dir, "index.html"), html);
}

for (const v of videos) page(v);
mkdirSync(join(remotion, "public"), { recursive: true });
const files = new Set([
    ...FONTS.map(([f]) => f),
    ...videos.flatMap((v) => [...(v.footage ?? []).map((f) => f.src), ...v.els.filter((e) => e.src).map((e) => e.src)]),
]);
for (const f of files) link(join(assets, f), join(remotion, "public", f));
writeFileSync(join(remotion, "src/spec.json"), JSON.stringify({ fonts: FONTS, videos }, null, 1));
console.log(`wrote ${videos.length} pages and the Remotion spec`);
