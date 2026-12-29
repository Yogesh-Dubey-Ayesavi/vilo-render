// Turns text and SVG shapes that change in every frame into outlines, which the native programs draw themselves.
// Chrome still lays out the page. It says where each text is, how large it is, and which font file it used.
import { create } from "fontkit";

const r5 = (x) => +x.toFixed(5);

/** An SVG path as absolute M, L, Q, C and Z, or null when it cannot be read. */
export function parsePath(d) {
    const tokens = d.match(/[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) || [];
    let i = 0,
        command = "",
        x = 0,
        y = 0,
        sx = 0,
        sy = 0,
        px = 0, // the last control point, for S and T
        py = 0,
        last = "";
    const out = [];
    const number = () => {
        const v = Number(tokens[i++]);
        if (!Number.isFinite(v)) throw new Error("bad path");
        return v;
    };
    const flag = () => {
        // the two flags of an arc may be written without spaces, as in "a1 1 0 01.5 1"
        const t = tokens[i];
        if (!/^[01]/.test(t)) throw new Error("bad path");
        if (t.length > 1) tokens[i] = t.slice(1);
        else i++;
        return t[0] === "1";
    };
    const add = (k, ...p) => {
        out.push([k, ...p]);
        [x, y] = p.slice(-2);
    };
    try {
        while (i < tokens.length) {
            if (/[a-zA-Z]/.test(tokens[i])) command = tokens[i++];
            else if (command === "M") command = "L";
            else if (command === "m") command = "l";
            else if (!command || /z/i.test(command)) return null;
            const up = command.toUpperCase(),
                rel = up !== command,
                X = () => number() + (rel ? x : 0),
                Y = () => number() + (rel ? y : 0);
            if (!out.length && up !== "M") return null;
            if (up === "Z") {
                out.push(["Z"]);
                [x, y] = [sx, sy];
            } else if (up === "M") {
                add("M", X(), Y());
                [sx, sy] = [x, y];
            } else if (up === "L") add("L", X(), Y());
            else if (up === "H") add("L", X(), y);
            else if (up === "V") add("L", x, Y());
            else if (up === "C" || up === "S") {
                const [a, b] = up === "C" ? [X(), Y()] : /[CS]/.test(last) ? [2 * x - px, 2 * y - py] : [x, y];
                const c = X(),
                    e = Y();
                add("C", a, b, c, e, X(), Y());
                [px, py] = [c, e];
            } else if (up === "Q" || up === "T") {
                const [a, b] = up === "Q" ? [X(), Y()] : /[QT]/.test(last) ? [2 * x - px, 2 * y - py] : [x, y];
                add("Q", a, b, X(), Y());
                [px, py] = [a, b];
            } else if (up === "A") {
                const [rx, ry, turn, large, sweep] = [Math.abs(number()), Math.abs(number()), number(), flag(), flag()];
                const from = [x, y],
                    to = [X(), Y()];
                for (const c of arc(from, rx, ry, (turn * Math.PI) / 180, large, sweep, to)) add(...c);
            } else return null;
            last = up;
        }
    } catch {
        return null;
    }
    return out;
}

// An arc as cubic curves of at most a quarter turn. The steps are those of the SVG specification.
function arc([x0, y0], rx, ry, turn, large, sweep, [x1, y1]) {
    if (x0 === x1 && y0 === y1) return [];
    if (!rx || !ry) return [["L", x1, y1]];
    const cos = Math.cos(turn),
        sin = Math.sin(turn),
        dx = (x0 - x1) / 2,
        dy = (y0 - y1) / 2,
        u = cos * dx + sin * dy,
        v = cos * dy - sin * dx,
        grow = Math.sqrt(Math.max(1, (u / rx) ** 2 + (v / ry) ** 2));
    rx *= grow;
    ry *= grow;
    const q = (rx * v) ** 2 + (ry * u) ** 2,
        k = (large === sweep ? -1 : 1) * Math.sqrt(Math.max(0, ((rx * ry) ** 2 - q) / q)),
        cu = (k * rx * v) / ry,
        cv = (-k * ry * u) / rx,
        cx = cos * cu - sin * cv + (x0 + x1) / 2,
        cy = sin * cu + cos * cv + (y0 + y1) / 2;
    const from = Math.atan2((v - cv) / ry, (u - cu) / rx);
    let angle = Math.atan2((-v - cv) / ry, (-u - cu) / rx) - from;
    if (sweep && angle < 0) angle += 2 * Math.PI;
    if (!sweep && angle > 0) angle -= 2 * Math.PI;
    const n = Math.max(1, Math.ceil(Math.abs(angle) / (Math.PI / 2) - 1e-9)),
        step = angle / n,
        h = (4 / 3) * Math.tan(step / 4),
        out = [];
    const at = (c, s) => [cx + rx * c * cos - ry * s * sin, cy + rx * c * sin + ry * s * cos];
    for (let i = 0; i < n; i++) {
        const a = from + i * step,
            b = a + step,
            [ca, sa, cb, sb] = [Math.cos(a), Math.sin(a), Math.cos(b), Math.sin(b)];
        out.push(["C", ...at(ca - h * sa, sa + h * ca), ...at(cb + h * sb, sb - h * cb), ...at(cb, sb)]);
    }
    out.at(-1).splice(5, 2, x1, y1);
    return out;
}

const KIND = { moveTo: "M", lineTo: "L", quadraticCurveTo: "Q", bezierCurveTo: "C", closePath: "Z" };

/** The outlines of one font, at size 1 with y pointing down. */
class Face {
    constructor(font) {
        this.font = font;
        this.glyphs = new Map();
        this.lines = new Map();
    }
    /** Shapes a line of text: each glyph with its place at size 1, and how many letters come before it. */
    layout(text, spaced) {
        const key = (spaced ? "s" : "n") + text;
        if (!this.lines.has(key)) {
            // Chrome turns ligatures off when letters are spaced.
            const run = this.font.layout(text, spaced ? { liga: false, clig: false } : undefined),
                unit = 1 / this.font.unitsPerEm,
                glyphs = [];
            let x = 0,
                ok = true;
            run.glyphs.forEach((g, i) => {
                const p = run.positions[i];
                if (g.id === 0) ok = false; // the font has no such letter
                glyphs.push({ g, x: (x + p.xOffset) * unit, y: -p.yOffset * unit, i });
                x += p.xAdvance;
            });
            this.lines.set(key, ok ? { glyphs, width: x * unit } : null);
        }
        return this.lines.get(key);
    }
    outline(g) {
        if (!this.glyphs.has(g.id)) {
            const unit = 1 / this.font.unitsPerEm;
            this.glyphs.set(
                g.id,
                g.path.commands.map((c) => [KIND[c.command], ...c.args.map((v, i) => (i & 1 ? -v : v) * unit)]),
            );
        }
        return this.glyphs.get(g.id);
    }
}

/** Makes Chrome list the installed fonts, which it does beside its other work. Later questions are answered at once. */
export async function listFonts(page, cdp, origin) {
    await cdp.send("Browser.grantPermissions", { permissions: ["localFonts"], origin });
    await page.evaluate(() => void queryLocalFonts({ postscriptNames: ["-"] }).catch(() => {}));
}

// VILO_RENDER_DEBUG=outlines says why a font is not drawn from its outlines
const why = /\boutlines\b/.test(process.env.VILO_RENDER_DEBUG ?? "")
    ? (name, reason) => (process.stderr.write(`outlines: ${name}: ${reason}\n`), null)
    : () => null;

/** Finds the font files Chrome used. Returns one Face for each name, or null where the font cannot be used here. */
async function faces(names, page, cdp) {
    const web = [];
    cdp.on("CSS.fontsUpdated", ({ font }) => font && web.push(font));
    await cdp.send("DOM.enable");
    await cdp.send("CSS.enable");
    await cdp.send("DOM.getDocument", { depth: 0 });
    const files = new Map();
    const open = (key, name, read) => {
        if (!files.has(key))
            files.set(
                key,
                read().then((bytes) => {
                    const font = create(bytes);
                    return font.fonts ? font.getFont(name) : font; // one file may hold several fonts
                }),
            );
        return files.get(key);
    };
    const find = async (i) => {
        const [, weight, style] = names[i].split("|"),
            bold = Number(weight);
        const { result } = await cdp.send("Runtime.evaluate", { expression: `window.__layers.fontUsers[${i}]` });
        const { nodeId } = await cdp.send("DOM.requestNode", { objectId: result.objectId });
        const { fonts } = await cdp.send("CSS.getPlatformFontsForNode", { nodeId });
        if (fonts.length !== 1) return why(names[i], `${fonts.length} fonts`); // some letters come from another font
        const [{ postScriptName: name, familyName, isCustomFont }] = fonts;
        let font;
        if (isCustomFont) {
            const families = names[i]
                .split("|")[0]
                .split(",")
                .map((f) => f.trim().replace(/^["']|["']$/g, ""));
            const inside = (range) => {
                const [a, b = a] = String(range).split(" ").map(Number);
                return bold >= a && bold <= b;
            };
            const same = web.filter(
                (f) =>
                    families.includes(f.fontFamily) &&
                    f.platformFontFamily === familyName &&
                    (f.fontStyle === "normal") === (style === "normal") &&
                    inside(f.fontWeight),
            );
            const sources = [...new Set(same.map((f) => f.src))];
            if (sources.length !== 1) return why(names[i], `${sources.length} web font files`);
            font = await open(sources[0], undefined, async () => {
                const reply = await fetch(sources[0]);
                if (!reply.ok) throw new Error("the font could not be read");
                return Buffer.from(await reply.arrayBuffer());
            });
        } else
            font = await open(name, name, async () => {
                const text = await page.evaluate(async (name) => {
                    const [f] = await queryLocalFonts({ postscriptNames: [name] });
                    const bytes = new Uint8Array(await (await f.blob()).arrayBuffer());
                    let s = "";
                    for (let i = 0; i < bytes.length; i += 32768)
                        s += String.fromCharCode(...bytes.subarray(i, i + 32768));
                    return btoa(s);
                }, name);
                return Buffer.from(text, "base64");
            });
        const axes = font.variationAxes ?? {};
        if (axes.opsz || (style !== "normal" && !font.italicAngle)) return why(names[i], "optical sizes or slanted"); // Chrome changes the shapes itself
        if (axes.wght) font = font.getVariation({ wght: Math.min(axes.wght.max, Math.max(axes.wght.min, bold)) });
        else if (bold >= 600 && (font["OS/2"]?.usWeightClass ?? 400) < 600) return why(names[i], `${name} is not bold`); // Chrome thickens it
        return new Face(font);
    };
    const out = [];
    for (let i = 0; i < names.length; i++) out.push(await find(i).catch((e) => why(names[i], e.message)));
    await cdp.send("CSS.disable");
    await cdp.send("DOM.disable");
    return out;
}

/** drawings: what L.drawings() in page.js returned. Gives the scene file's lines, and the layers they replace. */
export async function outlines({ fonts, pictures }, page, cdp) {
    const found = new Map(fonts.length ? (await faces(fonts, page, cdp)).map((face, i) => [fonts[i], face]) : []),
        lines = [],
        pics = new Map(), // picture -> its line
        failed = new Set(),
        ids = new Map();
    const id = (key, commands) => {
        if (!ids.has(key)) {
            const c = commands();
            if (!c) return -1;
            const kinds = c.map((k) => k[0]).join("") || "-",
                numbers = c.flatMap((k) => k.slice(1).map(r5));
            lines.push(`path ${ids.size} ${kinds} ${numbers.join(" ")}`);
            ids.set(key, ids.size);
        }
        return ids.get(key);
    };
    const paint = (kind, [r, g, b, a], m, clip) =>
        `${kind} ${r5(r)} ${r5(g)} ${r5(b)} ${r5(a)} ${m.map((v) => +v.toPrecision(8)).join(" ")} ${clip.map(r5).join(" ")}`;

    for (const { id: picture, slice, R, at, w, h, items } of pictures) {
        if (failed.has(slice)) continue;
        const point = (x, y) => [R[0] * x + R[1] * y + R[2] - at[0], R[3] * x + R[4] * y + R[5] - at[1]],
            straight = !R[1] && !R[3],
            inks = [];
        for (const t of items) {
            if (t.d !== undefined) {
                const path = id("d" + t.d, () => parsePath(t.d)),
                    [a, b, c, d, e, f] = t.m;
                if (path < 0 || (!straight && t.clip[0] > -1e5)) {
                    failed.add(slice);
                    break;
                }
                const m = [R[0] * a + R[1] * c, R[0] * b + R[1] * d, R[3] * a + R[4] * c, R[3] * b + R[4] * d],
                    clip = straight ? [...point(t.clip[0], t.clip[1]), ...point(t.clip[2], t.clip[3])] : [0, 0, w, h],
                    pen = t.width
                        ? ` ${[t.width, t.cap, t.join, t.miter, t.offset, t.dash.length, ...t.dash].map(r5).join(" ")}`
                        : "";
                let grad = "";
                if (t.gradient) {
                    // its end points in the picture, then its stops
                    const [x1, y1, x2, y2] = t.gradient.p,
                        at = (x, y) => point(a * x + b * y + e, c * x + d * y + f);
                    grad = ` ${[...at(x1, y1), ...at(x2, y2), t.gradient.stops.length, ...t.gradient.stops.flat()].map(r5).join(" ")}`;
                }
                const kind = (t.width ? "s" : t.evenOdd ? "e" : "f") + (t.gradient ? "+" : "");
                inks.push(`${paint(kind, t.color, m, clip)}${grad}${pen} 1 ${path} ${point(e, f).map(r5).join(" ")}`);
                continue;
            }
            const face = found.get(t.font),
                line = face?.layout(t.text, t.spacing !== 0);
            // The sum of the letters must be what Chrome measured, with or without a space at the end.
            const width = line && line.width * t.size + line.glyphs.length * t.spacing;
            if (!line || Math.abs(width - t.width) > 0.1 + 0.002 * line.glyphs.length) {
                why(t.font, line ? `"${t.text}" is ${width} wide here and ${t.width} in Chrome` : "no font file");
                failed.add(slice);
                break;
            }
            const scale = Math.hypot(R[0], R[3]) * t.size,
                puts = [];
            for (const { g, x, y, i } of line.glyphs) {
                const shape = face.outline(g);
                if (!shape.length) continue;
                let [X, Y] = point(t.x + x * t.size + i * t.spacing, t.y + y * t.size);
                if (scale < 256) {
                    // Chrome places small letters on quarter pixels, and on whole rows
                    X = Math.floor(X * 4 + 0.5) / 4;
                    Y = straight ? Math.floor(Y + 0.5) : Math.floor(Y * 4 + 0.5) / 4;
                }
                puts.push(`${id(`${t.font} ${g.id}`, () => shape)} ${r5(X)} ${r5(Y)}`);
            }
            const m = [R[0], R[1], R[3], R[4]].map((v) => v * t.size),
                area = Math.sqrt(Math.abs(R[0] * R[4] - R[1] * R[3]));
            // text-shadow: the same glyphs, moved and blurred, under the text; the last shadow is the lowest
            for (const [dx, dy, sigma, color] of [...(t.shadows ?? [])].reverse()) {
                const ox = R[0] * dx + R[1] * dy,
                    oy = R[3] * dx + R[4] * dy,
                    moved = puts.map((q) => {
                        const [i, X, Y] = q.split(" ");
                        return `${i} ${r5(+X + ox)} ${r5(+Y + oy)}`;
                    });
                inks.push(
                    `${paint("b", color, m, [0, 0, w, h])} ${r5(sigma * area)} ${moved.length} ${moved.join(" ")}`,
                );
            }
            inks.push(`${paint("f", t.color, m, [0, 0, w, h])} ${puts.length} ${puts.join(" ")}`);
        }
        pics.set(picture, `drawn ${picture} ${w} ${h} ${inks.length} ${inks.join(" ")}`);
    }
    const slices = new Set(pictures.map((p) => p.slice));
    for (const s of failed) slices.delete(s);
    for (const p of pictures) if (failed.has(p.slice)) pics.delete(p.id);
    return { lines, pics, slices: [...slices] };
}
