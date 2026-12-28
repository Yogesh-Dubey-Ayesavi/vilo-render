// HyperFrames puts web fonts into a page before it renders it. When HyperFrames is installed the same code is used,
// so text has the same shapes. Without it, the page's own @font-face rules and the system's fonts apply.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** dist: HyperFrames' program folder, or null. */
export async function withFonts(html, dist, note) {
    if (!dist) {
        note("HyperFrames is not installed, so only the page's own fonts and the system's fonts were used");
        return html;
    }
    const source = readFileSync(join(dist, "fontLocalizeCli.js"), "utf8");
    const file = source.match(/import\s*\{[^}]*\binjectDeterministicFontFaces\b[^}]*\}\s*from\s*"([^"]+)"/)?.[1];
    if (!file || !existsSync(join(dist, file)))
        throw new Error("This version of HyperFrames keeps its fonts somewhere else; the engine was made for 0.10.68");
    const load = (f) => import(pathToFileURL(join(dist, f)));
    const fonts = await load(file);
    let names = fonts;
    if (!names.normalizeSystemFontPrimaryFamilies) {
        const other = readdirSync(dist).find((f) => /^deterministicFonts-.*\.js$/.test(f));
        if (other) names = await load(other);
    }
    if (names.normalizeSystemFontPrimaryFamilies) html = names.normalizeSystemFontPrimaryFamilies(html);
    else note("system font names were not normalised");
    return fonts.injectDeterministicFontFaces(html, { failClosedFontFetch: false, allowSystemFontCapture: false });
}
