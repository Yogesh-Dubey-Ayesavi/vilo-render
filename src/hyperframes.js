import { accessSync, constants, existsSync, readFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { toArguments } from "./options.js";
import { run } from "./run.js";

/** Folders whose node_modules may hold hyperframes, nearest first. */
function* places(options) {
    if (options.hyperframes) {
        yield resolve(options.hyperframes);
        return;
    }
    for (let from of [resolve(options.dir), dirname(fileURLToPath(import.meta.url))])
        for (let last = null; from !== last; last = from, from = dirname(from)) yield from;
}

/** The installed package, for its fonts. */
export function findPackage(options) {
    for (const place of places(options)) {
        const dist = join(place, "node_modules/hyperframes/dist");
        if (existsSync(join(dist, "fontLocalizeCli.js"))) return dist;
    }
    if (options.hyperframes) throw new Error(`hyperframes is not installed in ${options.hyperframes}`);
    return null;
}

/** [program, ...first arguments] that run HyperFrames, or null. */
function findCommand(options) {
    for (const place of places(options)) {
        // the package's own script, run by this Node: Windows cannot start npm's .cmd files without a shell
        const manifest = join(place, "node_modules/hyperframes/package.json");
        if (existsSync(manifest)) {
            const { bin } = JSON.parse(readFileSync(manifest, "utf8"));
            const script = typeof bin === "string" ? bin : bin?.hyperframes;
            if (script) return [process.execPath, join(dirname(manifest), script)];
        }
        const command = join(place, "node_modules/.bin/hyperframes");
        if (process.platform !== "win32" && existsSync(command)) return [command];
    }
    if (process.platform === "win32") return null; // on the PATH it is a .cmd file
    for (const folder of (process.env.PATH || "").split(delimiter)) {
        const command = join(folder, "hyperframes");
        try {
            accessSync(command, constants.X_OK);
            return [command];
        } catch {
            /* not here */
        }
    }
    return null;
}

/** Has HyperFrames do the whole render, because of `reasons`. */
export async function handOver(options, reasons, tell) {
    const why = reasons.join("; ");
    if (options.fallback === false) throw new Error(`this engine cannot do: ${why}`);
    const command = findCommand(options);
    if (!command) throw new Error(`this engine cannot do: ${why}. HyperFrames can, but it is not installed`);
    const began = Date.now();
    tell("rendering with HyperFrames: " + why);
    await run(command[0], [...command.slice(1), ...toArguments({ ...options, json: undefined })], {
        signal: options.signal,
        onLine: (line) => {
            const progress = /^@hf-progress .*"pct":([\d.]+)/.exec(line)?.[1];
            if (progress) tell("rendering", progress / 100);
            else tell(line);
        },
    });
    return {
        renderer: "hyperframes",
        output: options.output,
        totalTime: +((Date.now() - began) / 1000).toFixed(2),
        warnings: [`HyperFrames rendered this, because of: ${why}`],
    };
}
