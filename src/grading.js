// HyperFrames' colour grading (data-color-grading on an image or a video), done once instead of on every frame.
//
// HyperFrames grades in WebGL, picture by picture. Its colour settings (exposure, contrast, temperature, presets,
// LUT files and so on) change each pixel by its own colour alone, so one 33×33×33 table of what they do to every
// colour holds all of it. The table is made by HyperFrames' own runtime: it grades a picture of all those colours in
// Chrome, and the result is read back. A second picture, with smooth gradients and noise, checks that the table
// gives what the runtime gives; vignettes, grain and the other effects that look at neighbouring pixels fail that
// check, and those pages still go to HyperFrames.
//
// Images are then graded once in the page; footage gets a graded copy from FFmpeg's lut3d filter, which the native
// program reads like any other footage.
import { existsSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { run } from "./run.js";

export const N = 33; // nodes on each side of the table, as in most .cube files
const SAMPLE = 256;
const MOST = 6; // largest difference, in levels of 255, between the table and the runtime on the sample picture

/** HyperFrames' runtime, which does the grading the tables are made from. dist: HyperFrames' program folder. */
export const findRuntime = (dist) => {
    const file = dist && join(dist, "hyperframe.runtime.iife.js");
    return file && existsSync(file) ? file : null;
};

/**
 * One table for each grading in `grades` (the attribute's text), from HyperFrames' runtime in a new tab of `browser`.
 * Returns {tables: Map(text -> number[] of N³ RGB triples, red fastest), spatial: texts the table cannot do}.
 */
export async function bake(browser, address, grades, runtime) {
    const page = await browser.newPage();
    try {
        // the page's own address, so a LUT file named in the grading loads as it would in the film
        await page.goto(new URL("__vilo-grading__", address).href, { waitUntil: "load" }).catch(() => {});
        await page.setContent("<!doctype html><html><head></head><body style='margin:0'></body></html>");
        await page.evaluate(
            ({ grades, n, size }) => {
                const picture = (w, h, fill) => {
                    const c = document.createElement("canvas");
                    c.width = w;
                    c.height = h;
                    const x = c.getContext("2d"),
                        d = x.createImageData(w, h);
                    for (let i = 0; i < w * h; i++) d.data.set([...fill(i % w, Math.floor(i / w)), 255], i * 4);
                    x.putImageData(d, 0, 0);
                    return c.toDataURL();
                };
                const level = (v) => Math.round((v * 255) / (n - 1));
                // red across, blue in blocks across, green down
                const lattice = picture(n * n, n, (x, y) => [level(x % n), level(y), level(Math.floor(x / n))]);
                let seed = 1;
                const noise = () => ((seed = (seed * 16807) % 2147483647) % 256) | 0;
                const sample = picture(size, size, (x, y) =>
                    x < size / 2 ? [x * 2, y, (x + y) >> 1] : [noise(), noise(), noise()],
                );
                const root = document.createElement("div");
                Object.assign(root.dataset, { compositionId: "grading", start: 0, duration: 1 });
                root.dataset.width = n * n;
                root.dataset.height = grades.length * (n + size);
                document.body.append(root);
                grades.forEach((g, i) => {
                    for (const [what, src, w, h] of [
                        ["lattice", lattice, n * n, n],
                        ["sample", sample, size, size],
                    ]) {
                        const img = new Image(w, h);
                        img.src = src;
                        img.id = `${what}-${i}`;
                        img.style.cssText = `display:block;width:${w}px;height:${h}px`;
                        img.setAttribute("data-color-grading", g);
                        root.append(img);
                    }
                });
            },
            { grades, n: N, size: SAMPLE },
        );
        await page.addScriptTag({ path: runtime });
        const got = await page.evaluate(
            async ({ count, n, size, most }) => {
                const read = (el) => {
                    const c = document.createElement("canvas");
                    c.width = el.naturalWidth || el.width;
                    c.height = el.naturalHeight || el.height;
                    const x = c.getContext("2d");
                    x.drawImage(el, 0, 0);
                    return x.getImageData(0, 0, c.width, c.height).data;
                };
                const graded = (id) => document.getElementById("__hf_color_grading_" + id);
                const drawn = (id) => graded(id) && read(graded(id)).some((v, i) => i % 4 !== 3 && v);
                // the runtime grades when the pictures have loaded, on its own animation frame
                for (let t = 0; t < 400; t++) {
                    const ids = [...Array(count).keys()].flatMap((i) => [`lattice-${i}`, `sample-${i}`]);
                    if (ids.every(drawn)) break;
                    await new Promise((r) => setTimeout(r, 25));
                }
                const out = [];
                for (let i = 0; i < count; i++) {
                    if (!graded(`lattice-${i}`) || !graded(`sample-${i}`)) {
                        out.push(null);
                        continue;
                    }
                    const lat = read(graded(`lattice-${i}`)),
                        W = n * n;
                    const table = [];
                    for (let b = 0; b < n; b++)
                        for (let g = 0; g < n; g++)
                            for (let r = 0; r < n; r++) {
                                const p = (g * W + b * n + r) * 4;
                                table.push(lat[p], lat[p + 1], lat[p + 2]);
                            }
                    const L = (r, g, b, k) => table[((b * n + g) * n + r) * 3 + k];
                    const src = read(document.getElementById(`sample-${i}`)),
                        want = read(graded(`sample-${i}`));
                    let worst = 0;
                    for (let p = 0; p < size * size * 4; p += 4) {
                        const f = [0, 1, 2].map((k) => (src[p + k] / 255) * (n - 1)),
                            j = f.map((v) => Math.min(n - 2, Math.floor(v))),
                            t = f.map((v, k) => v - j[k]);
                        for (let k = 0; k < 3; k++) {
                            let s = 0;
                            for (let c = 0; c < 8; c++) {
                                const d = [c & 1, (c >> 1) & 1, c >> 2];
                                s +=
                                    (d[0] ? t[0] : 1 - t[0]) *
                                    (d[1] ? t[1] : 1 - t[1]) *
                                    (d[2] ? t[2] : 1 - t[2]) *
                                    L(j[0] + d[0], j[1] + d[1], j[2] + d[2], k);
                            }
                            worst = Math.max(worst, Math.abs(s - want[p + k]));
                        }
                    }
                    out.push({ table, worst, spatial: worst > most });
                }
                return out;
            },
            { count: grades.length, n: N, size: SAMPLE, most: MOST },
        );
        const tables = new Map(),
            spatial = [];
        grades.forEach((g, i) => {
            // a grading the runtime does not draw leaves the picture as it was, there and here
            if (!got[i]) tables.set(g, null);
            else if (!got[i].spatial) tables.set(g, got[i].table);
            else spatial.push(g);
        });
        return { tables, spatial };
    } finally {
        await page.close().catch(() => {});
    }
}

/** Grades the page's images with their tables, and marks its footage for a graded copy. */
export const applyInPage = (page, tables) =>
    page.evaluate(
        async ({ tables, n }) => {
            const at = new Map(tables);
            const grade = (d, table) => {
                const L = (r, g, b, k) => table[((b * n + g) * n + r) * 3 + k];
                for (let p = 0; p < d.length; p += 4) {
                    const f = [0, 1, 2].map((k) => (d[p + k] / 255) * (n - 1)),
                        j = f.map((v) => Math.min(n - 2, Math.floor(v))),
                        t = f.map((v, k) => v - j[k]);
                    const o = [0, 0, 0];
                    for (let c = 0; c < 8; c++) {
                        const e = [c & 1, (c >> 1) & 1, c >> 2];
                        const w = (e[0] ? t[0] : 1 - t[0]) * (e[1] ? t[1] : 1 - t[1]) * (e[2] ? t[2] : 1 - t[2]);
                        for (let k = 0; k < 3; k++) o[k] += w * L(j[0] + e[0], j[1] + e[1], j[2] + e[2], k);
                    }
                    d[p] = o[0];
                    d[p + 1] = o[1];
                    d[p + 2] = o[2];
                }
            };
            for (const el of document.querySelectorAll("img[data-color-grading], video[data-color-grading]")) {
                const text = el.getAttribute("data-color-grading");
                if (!at.has(text)) continue;
                const table = at.get(text);
                el.removeAttribute("data-color-grading");
                if (!table) continue;
                if (el.localName === "video") {
                    el.dataset.viloGrade = text;
                    continue;
                }
                await el.decode().catch(() => {});
                const c = document.createElement("canvas");
                c.width = el.naturalWidth;
                c.height = el.naturalHeight;
                const x = c.getContext("2d");
                x.drawImage(el, 0, 0);
                const d = x.getImageData(0, 0, c.width, c.height);
                grade(d.data, table);
                x.putImageData(d, 0, 0);
                const blob = await new Promise((r) => c.toBlob(r, "image/png"));
                el.removeAttribute("srcset");
                el.src = URL.createObjectURL(blob);
                await el.decode().catch(() => {});
            }
        },
        { tables: [...tables], n: N },
    );

/** The table as a .cube file, which FFmpeg's lut3d filter reads. */
export function writeCube(table, file) {
    const lines = [`LUT_3D_SIZE ${N}`];
    for (let i = 0; i < table.length; i += 3)
        lines.push([0, 1, 2].map((k) => (table[i + k] / 255).toFixed(6)).join(" "));
    writeFileSync(file, lines.join("\n") + "\n");
}

/** A graded copy of the footage, in its own colours (meta: from footage.probe), for the native program to read. */
export async function gradeFootage(meta, cube, out, signal) {
    const matrix = meta.matrix === "601" ? "bt601" : "bt709";
    await run(
        "ffmpeg",
        [
            ...["-v", "error", "-y", "-i", meta.file, "-map", "0:v:0", "-an"],
            "-vf",
            // the table by its name alone, from its folder: a Windows path's colon and backslashes mean other things here
            `scale=in_color_matrix=${matrix}:flags=accurate_rnd,format=gbrp,lut3d=file=${basename(cube)}:interp=tetrahedral,` +
                `scale=out_color_matrix=${matrix}:flags=accurate_rnd,format=yuv420p`,
            ...["-c:v", "libx264", "-preset", "ultrafast", "-crf", "8", "-g", "1"],
            ...["-colorspace", matrix === "bt601" ? "smpte170m" : "bt709"],
            out,
        ],
        { signal, cwd: dirname(cube) },
    );
}
