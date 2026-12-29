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
        // Windows' file is chrome-headless-shell.exe, and patterns take / there too
        const name = process.platform === "win32" ? "chrome-headless-shell.exe" : "chrome-headless-shell";
        const pattern = join(homedir(), cache, "chrome-headless-shell/*/*", name).replaceAll("\\", "/");
        const found = globSync(pattern).sort(newest);
        if (found.length) return found[0];
    }
    throw new Error(
        "chrome-headless-shell was not found. Install it with: npx @puppeteer/browsers install chrome-headless-shell@stable --path ~/.cache/puppeteer",
    );
}
