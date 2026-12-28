#!/usr/bin/env node
import { build, render } from "../src/index.js";
import { fromArguments, usage } from "../src/options.js";

// HyperFrames logs with console.log; standard output is kept for the result.
console.log = console.info = console.error;
const print = (text) => process.stdout.write(text + "\n");

try {
    const { help, build: only, ...options } = fromArguments(process.argv.slice(2));
    if (help) print(usage());
    else if (only) print(JSON.stringify(await build()));
    else {
        if (options.quiet || options.json) console.error = console.log = console.info = () => {};
        else options.onProgress = (p) => process.stderr.write(`${p.seconds.toFixed(1).padStart(6)} s  ${p.step}\n`);
        const r = await render(options);
        if (options.json) print(JSON.stringify(r));
        else
            print(
                [r.output, `rendered by ${r.renderer} in ${r.total_s} s`, ...r.notes.map((n) => "note: " + n)].join(
                    "\n",
                ),
            );
    }
} catch (e) {
    if (process.argv.includes("--json")) print(JSON.stringify({ error: e.message }));
    process.stderr.write(`vilo-render: ${e.message}\n`);
    process.exitCode = 1;
}
