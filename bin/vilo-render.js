#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { build, render } from "../src/index.js";
import { fromArguments, usage } from "../src/options.js";

// HyperFrames logs with console.log; standard output is kept for the result.
console.log = console.info = console.error;
const print = (text) => process.stdout.write(text + "\n");

try {
    const { help, version, build: only, ...options } = fromArguments(process.argv.slice(2));
    if (help) print(usage());
    else if (version) print(JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).version);
    else if (only) print(JSON.stringify(await build()));
    else {
        if (options.quiet || options.json) console.error = console.log = console.info = () => {};
        else options.onProgress = (p) => process.stderr.write(`${p.seconds.toFixed(1).padStart(6)} s  ${p.step}\n`);
        const r = await render(options);
        if (options.json) print(JSON.stringify(r));
        else
            print(
                [
                    r.output,
                    `rendered by ${r.renderer} in ${r.totalTime} s`,
                    ...r.warnings.map((w) => "warning: " + w),
                ].join("\n"),
            );
    }
} catch (e) {
    if (process.argv.includes("--json")) print(JSON.stringify({ error: e.message }));
    process.stderr.write(`vilo-render: ${e.message}\n`);
    process.exitCode = 1;
}
