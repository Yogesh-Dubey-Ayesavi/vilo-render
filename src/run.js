import { spawn } from "node:child_process";

/** Runs a program and returns its stdout. Rejects with the end of its stderr when it fails. */
export function run(command, args, { timeout, signal, onLine, cwd } = {}) {
    return new Promise((done, fail) => {
        const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"], timeout, signal, cwd });
        const out = [];
        let err = "";
        const lines = (b) => {
            if (onLine) for (const l of String(b).split(/[\r\n]+/)) if (l.trim()) onLine(l.trim());
        };
        child.stdout.on("data", (b) => {
            out.push(b);
            lines(b);
        });
        child.stderr.on("data", (b) => {
            err = (err + b).slice(-4000);
            lines(b);
        });
        const name = command.split(/[\\/]/).pop();
        child.on("error", (e) =>
            fail(
                e.name === "AbortError"
                    ? e
                    : new Error(e.code === "ENOENT" ? `${name} is not installed` : `${name}: ${e.message}`),
            ),
        );
        child.on("close", (code, killed) => {
            const text = Buffer.concat(out).toString("utf8");
            if (code === 0) done(text);
            else fail(new Error(`${name} failed (${killed || code}): ${(err.trim() || text.trim()).slice(-800)}`));
        });
    });
}
