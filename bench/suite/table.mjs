// Prints the benchmark's tables from results.jsonl: the faster of each tool's two runs, and the picture match.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { videos } from "./spec.mjs";

const lines = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "results.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
const best = {},
    picture = {};
for (const r of lines)
    if (r.ssim !== undefined) picture[r.video + "|" + r.tool] = r;
    else if (r.ok && !(best[r.video + "|" + r.tool]?.wall <= r.wall)) best[r.video + "|" + r.tool] = r;
const tools = ["hyperframes", "remotion", "vilo"],
    total = Object.fromEntries(tools.map((t) => [t, 0]));
console.log("| Video | HyperFrames | Remotion | vilo-render | SSIM: HyperFrames · Remotion · vilo-render |");
console.log("| --- | --- | --- | --- | --- |");
for (const v of videos) {
    const at = tools.map((t) => best[v.id + "|" + t]);
    if (at.some((r) => !r)) continue;
    tools.forEach((t, i) => (total[t] += at[i].wall));
    const ssim = tools.map((t) => picture[v.id + "|" + t]?.ssim?.toFixed(4) ?? "–").join(" · ");
    console.log(`| ${v.about} | ${at.map((r) => r.wall.toFixed(1) + " s").join(" | ")} | ${ssim} |`);
}
console.log(`| All | ${tools.map((t) => total[t].toFixed(1) + " s").join(" | ")} | |`);
