// Compares this engine with the real HyperFrames, when it is installed. Set VILO_RENDER_HYPERFRAMES to the folder that has it.
import assert from "node:assert/strict";
import { join } from "node:path";
import { rmSync } from "node:fs";
import { after, before, test } from "node:test";
import { findPackage } from "../src/hyperframes.js";
import { render } from "../src/index.js";
import { OPTIONS } from "../src/options.js";
import { frames, loudness, similarity, tool, workspace, worstPatch } from "./tools.js";

const hyperframes = process.env.VILO_RENDER_HYPERFRAMES,
    dist = findPackage({ dir: ".", hyperframes });
const command = dist && join(dist, "../../.bin/hyperframes"),
    skip = dist ? false : "HyperFrames is not installed";
let work;
before(() => {
    if (dist) work = workspace();
});
after(() => {
    if (work) rmSync(work, { recursive: true, force: true });
});

test("every option of hyperframes render is known", { skip }, () => {
    const help = tool(command, ["render", "--help"]).stdout.split("Examples:")[0];
    const theirs = [...help.matchAll(/^\s+(?:-\w, )?--([a-z0-9-]+)/gm)]
        .map((m) => m[1])
        .filter((n) => !n.startsWith("no-"));
    assert.ok(theirs.length > 40, "the help text could not be read");
    assert.deepEqual(
        theirs.filter((n) => !OPTIONS[n]),
        [],
    );
});

test("nested files, timing and sound match a HyperFrames render", { skip }, async () => {
    const dir = join(work, "nested"),
        ours = join(work, "ours.mp4"),
        theirs = join(work, "theirs.mp4");
    tool(command, ["render", dir, "--output", theirs, "--workers", "1", "--no-browser-gpu", "--quiet"]);
    const report = await render({ dir, output: ours, hyperframes });
    assert.equal(report.renderer, "vilo-render");
    assert.equal(frames(ours), frames(theirs));
    const like = { ...similarity(ours, theirs), ...worstPatch(ours, theirs) },
        sound = loudness(theirs),
        difference = loudness(ours, theirs);
    console.log("against HyperFrames", JSON.stringify({ ...like, sound, difference }));
    assert.ok(like.worst > 0.95, `worst frame ${like.worst}`);
    assert.ok(like.patch < 12, `a part of frame ${like.frame} differs by ${like.patch}`);
    assert.ok(difference < sound - 25, `the sound differs by ${difference} dB, and is itself ${sound} dB`);
});
