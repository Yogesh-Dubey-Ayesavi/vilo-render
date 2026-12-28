// Mixes the page's sound by the same rules as HyperFrames: trim, speed, volume, fades, place in time, then a plain sum.
import { existsSync } from "node:fs";
import { run } from "./run.js";

const LOUDEST = 10 ** (12 / 20); // +12 dB, the highest data-volume
const MOST_POINTS = 32; // FFmpeg refuses much longer volume expressions
const n = (value) => String(Number(value.toFixed(6)));
const gain = (value) => (Number.isFinite(value) ? Math.max(0, Math.min(LOUDEST, value)) : 1);

/** Keeps the points a straight line between neighbours would miss by more than 0.005. */
function simplify(points) {
    if (points.length < 3) return points;
    const keep = new Set([0, points.length - 1]),
        todo = [[0, points.length - 1]];
    while (todo.length) {
        const [a, b] = todo.pop(),
            p = points[a],
            q = points[b];
        let worst = 0.005,
            at = -1;
        for (let i = a + 1; i < b; i++) {
            const d = Math.abs(points[i].v - (p.v + ((q.v - p.v) * (points[i].t - p.t)) / (q.t - p.t || 1)));
            if (d > worst) {
                worst = d;
                at = i;
            }
        }
        if (at > 0) {
            keep.add(at);
            todo.push([a, at], [at, b]);
        }
    }
    const kept = points.filter((_, i) => keep.has(i));
    if (kept.length <= MOST_POINTS) return kept;
    return Array.from({ length: MOST_POINTS }, (_, i) => kept[Math.round((i * (kept.length - 1)) / (MOST_POINTS - 1))]);
}

function volume(clip) {
    if (!clip.points?.length) return `volume=${n(gain(clip.volume))}`;
    const all = clip.points.map((p) => ({ t: Math.max(0, p.t), v: gain(p.v) }));
    if (all[0].t > 0) all.unshift({ t: 0, v: all[0].v });
    const points = simplify(all);
    let text = n(points.at(-1).v);
    for (let i = points.length - 2; i >= 0; i--) {
        const a = points[i],
            b = points[i + 1];
        text = `if(lt(t,${n(b.t)}),${n(a.v)}+(${n((b.v - a.v) / Math.max(1e-6, b.t - a.t))})*(t-${n(a.t)}),${text})`;
    }
    return `volume=${text.replaceAll(",", "\\,")}:eval=frame`;
}

function speed(rate) {
    const steps = [];
    for (; rate < 0.5 - 1e-9; rate /= 0.5) steps.push(0.5);
    for (; rate > 2 + 1e-9; rate /= 2) steps.push(2);
    if (Math.abs(rate - 1) > 1e-9) steps.push(rate);
    return steps.map((s) => `atempo=${n(s)}`);
}

async function describe(file) {
    const j = JSON.parse(await run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", file]));
    const s = j.streams.find((x) => x.codec_type === "audio");
    return s && { channels: s.channels, duration: +(s.duration || j.format.duration || 0) };
}

/**
 * Writes `output` (AAC) for the part from `start` to `end`. Returns how many clips it holds; with none, nothing is written.
 * clips: { id, file, start, end, mediaStart, rate, loop, volume, points, fadeIn, fadeOut, video }, times in seconds.
 */
export async function mix(clips, { start, end, filmEnd }, output, problem, signal) {
    const inputs = [],
        graph = [];
    for (const c of clips) {
        if (!c.file || !existsSync(c.file)) {
            problem(`sound file not found: ${c.src}`);
            continue;
        }
        const about = await describe(c.file);
        if (!about) {
            if (!c.video) problem(`there is no sound in ${c.src}`);
            continue;
        }
        const rest = Math.max(0, about.duration - c.mediaStart),
            looped = c.loop && rest > 0;
        const until = Math.min(filmEnd, c.end ?? (looped ? filmEnd : c.start + rest / c.rate)),
            length = until - c.start;
        if (!(length > 0) || until <= start || c.start >= end) continue;
        const i = graph.length,
            scale = Math.min(1, length / (c.fadeIn + c.fadeOut || 1)),
            fadeIn = c.fadeIn * scale,
            fadeOut = c.fadeOut * scale;
        inputs.push("-ss", n(c.mediaStart), ...(looped ? [] : ["-t", n(length * c.rate)]), "-i", c.file);
        graph.push(
            `[${i}:a:0]${[
                ...(about.channels === 1 ? ["pan=stereo|FL=FL+FC|FR=FR+FC"] : []),
                "aresample=48000",
                "aformat=sample_fmts=fltp:channel_layouts=stereo",
                ...(looped ? [`aloop=loop=-1:size=${Math.round(rest * 48000)}`] : []),
                ...speed(c.rate),
                `atrim=0:${n(length)}`,
                volume(c),
                ...(fadeIn > 0 ? [`afade=t=in:st=0:d=${n(fadeIn)}`] : []),
                ...(fadeOut > 0 ? [`afade=t=out:st=${n(length - fadeOut)}:d=${n(fadeOut)}`] : []),
                `adelay=${Math.round(c.start * 1000)}|${Math.round(c.start * 1000)}`,
            ].join(",")}[a${i}]`,
        );
    }
    if (!graph.length) return 0;
    graph.push(
        `${graph.map((_, i) => `[a${i}]`).join("")}amix=inputs=${graph.length}:duration=longest:dropout_transition=0:normalize=0,apad,atrim=${n(start)}:${n(end)},asetpts=PTS-STARTPTS[out]`,
    );
    await run(
        "ffmpeg",
        [
            "-v",
            "error",
            "-y",
            ...inputs,
            "-filter_complex",
            graph.join(";"),
            "-map",
            "[out]",
            "-c:a",
            "aac",
            "-b:a",
            "192k",
            "-ar",
            "48000",
            output,
        ],
        { signal },
    );
    return graph.length - 1;
}

/** Puts picture and sound in one file. The picture is copied, not encoded again. */
export const join = (picture, sound, output, signal) =>
    run(
        "ffmpeg",
        [
            "-v",
            "error",
            "-y",
            "-i",
            picture,
            ...(sound ? ["-i", sound] : []),
            "-map",
            "0:v",
            ...(sound ? ["-map", "1:a"] : []),
            "-c",
            "copy",
            "-movflags",
            "+faststart",
            "-f",
            "mp4",
            output,
        ],
        { signal },
    );
