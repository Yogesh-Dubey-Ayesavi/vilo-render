// Runs sound through effect chains. Chrome does the work, with the same code HyperFrames uses, so both sound the same.
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { statSync } from "node:fs";

const EFFECTS = fileURLToPath(new URL("./vendor/audio-fx.js", import.meta.url));

/**
 * Opens a page for effects. Returns apply(name, chain, automation, gain), which reads <name>.f32 in the folder `work`
 * (stereo, 48 kHz) and writes <name>-fx.f32. That one is longer when an effect rings on.
 */
export function effects(browser, server, work) {
    let page;
    const open = async () => {
        const page = await browser.newPage();
        await page.goto(server.address + "__empty"); // worklets need a page that came from a server
        await page.addScriptTag({ path: EFFECTS });
        return page;
    };
    return async (name, chain, automation, gain) => {
        page ??= open();
        const error = await (await page).evaluate(inPage, name, chain, automation, gain);
        if (error) throw new Error(`the sound effects of ${name} failed: ${error}`);
        const file = join(work, `${name}-fx.f32`);
        return { file, length: statSync(file).size / 8 / 48000 };
    };
}

/* Runs inside Chrome. */
async function inPage(name, chain, automation, gain) {
    try {
        const both = new Float32Array(await (await fetch(`/__tmp/${name}.f32`)).arrayBuffer()),
            n = both.length >> 1,
            planes = [new Float32Array(n), new Float32Array(n)];
        for (let i = 0; i < n; i++) {
            planes[0][i] = both[2 * i] * gain;
            planes[1][i] = both[2 * i + 1] * gain;
        }
        const [left, right] = await window.__HF_AUDIO_FX.render(planes, 48000, chain, automation || undefined),
            out = new Float32Array(2 * left.length);
        for (let i = 0; i < left.length; i++) {
            out[2 * i] = left[i];
            out[2 * i + 1] = right[i];
        }
        const reply = await fetch(`/__tmp/${name}-fx.f32`, { method: "PUT", body: out.buffer });
        return reply.ok ? "" : "the result could not be saved";
    } catch (e) {
        return String(e?.message || e);
    }
}
