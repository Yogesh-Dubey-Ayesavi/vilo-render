import { existsSync, globSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const newest = (a, b) => b.localeCompare(a, undefined, { numeric: true });

/** The Chrome to use: VILO_RENDER_CHROME, or the newest chrome-headless-shell that HyperFrames or Puppeteer downloaded. */
export function findChrome() {
    const chosen = process.env.VILO_RENDER_CHROME;
    if (chosen) {
        if (!existsSync(chosen)) throw new Error(`VILO_RENDER_CHROME points to a missing file: ${chosen}`);
        return chosen;
    }
    for (const cache of [".cache/hyperframes/chrome", ".cache/puppeteer"]) {
        const found = globSync(join(homedir(), cache, "chrome-headless-shell/*/*/chrome-headless-shell")).sort(newest);
        if (found.length) return found[0];
    }
    throw new Error(
        "chrome-headless-shell was not found. Install it with: npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.cache/puppeteer",
    );
}
