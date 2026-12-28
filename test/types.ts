// Checked by `npm run typecheck`; never run.
import { createVideo, render } from "../src/index.js";

const video = createVideo({ width: 1080, height: 1920, fps: 30 });
video.addVideo("a.mp4", { ss: 2, playbackRate: 1.5, xfade: { transition: "wipeleft", duration: 0.5 } });
video
    .addText("Hi", { start: 1, style: { left: 80, fontSize: "2em", WebkitTextStroke: "2px red" } })
    .animate([{ opacity: 0 }, { opacity: 1, offset: 0.5 }], { duration: 500, easing: "ease-out", iterations: 2 })
    .animate({ transform: ["none", "scale(2)"] }, 300);
video.addGroup({ style: { inset: 0 } }).addImage("a.png");
video.addSubtitles("a.srt", { style: { fontSize: 40 } });

const report = await video.render("a.mp4", {
    crf: 18,
    preset: "fast",
    onProgress: ({ progress }) => progress.toFixed(2),
});
if (report.renderer === "vilo-render") report.fullPageFrames.toFixed();
report.warnings.join();

// @ts-expect-error a wrong transition name
video.addVideo("a.mp4", { xfade: { transition: "spin", duration: 1 } });
// @ts-expect-error CSS goes in style
video.addText("Hi", { color: "red" });
// @ts-expect-error the project folder is made by createVideo
await video.render("a.mp4", { dir: "x" });
await render({ dir: "page", output: "a.mp4" });
