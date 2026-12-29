// Mixes the page's sound by the same rules as HyperFrames: trim, speed, volume, effects, volume lane, fades, place in
// time, then a plain sum. A group is summed first and gets its own effects and volume. So does the sum of everything.
import { existsSync } from "node:fs";
import { join as path } from "node:path";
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

/** How far a segment has come at x (both 0 to 1), as HyperFrames bends it: a power, or a conic through a point. */
export function bend(x, { curve, viaX, viaY }) {
    if (viaX === undefined || viaY === undefined) return curve ? x ** (2 ** (2 * curve)) : x;
    const inside = (v) => Math.min(0.999, Math.max(0.001, v)),
        [X, Y] = [inside(viaX), inside(viaY)];
    if (Math.abs(X - Y) < 1e-6) return x;
    // The smallest weight that keeps the control point inside the segment, so the curve never turns back.
    const need = (v) => Math.abs(v - 0.5) / Math.max(1e-6, 0.999 - Math.max(v, 1 - v)),
        w = Math.min(1e6, Math.max(1, need(X), need(Y))),
        [cx, cy] = [X + (X - 0.5) / w, Y + (Y - 0.5) / w];
    let low = 0,
        high = 1;
    const at = (t, c) => {
        const r = 1 - t,
            m = 2 * w * t * r;
        return (m * c + t * t) / (r * r + m + t * t);
    };
    for (let i = 0; i < 40; i++) {
        const t = (low + high) / 2;
        if (at(t, cx) < x) low = t;
        else high = t;
    }
    return at((low + high) / 2, cy);
}

/** The volume lane of data-automation as points with straight lines between them, or null. */
function volumeLane(automation, scale) {
    const lane = JSON.parse(automation || "null")?.lanes.find((l) => l.target === "volume" && l.points.length);
    if (!lane) return null;
    const points = [...lane.points].sort((a, b) => a.t - b.t),
        out = [];
    points.forEach((a, i) => {
        out.push({ t: a.t, v: a.v * scale });
        const b = points[i + 1];
        if (!b || !(a.curve || a.viaX !== undefined)) return;
        const steps = Math.min(4096, Math.max(2, Math.ceil((b.t - a.t) * 30)));
        for (let k = 1; k < steps; k++)
            out.push({ t: a.t + ((b.t - a.t) * k) / steps, v: (a.v + (b.v - a.v) * bend(k / steps, a)) * scale });
    });
    return out;
}
const effectLanes = (automation) => {
    const { version, lanes } = JSON.parse(automation || '{"lanes":[]}'),
        rest = lanes.filter((l) => l.target !== "volume");
    return rest.length ? JSON.stringify({ version, lanes: rest }) : "";
};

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
    // The volume moves once for each block of samples. FFmpeg's own blocks differ between versions and can be 40 ms long.
    return `asetnsamples=n=256:p=0,volume=${text.replaceAll(",", "\\,")}:eval=frame`;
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

const RAW = ["-f", "f32le", "-ar", "48000", "-ac", "2"];

/**
 * Writes `output` (AAC) for the part from `start` to `end`. Returns how many clips it holds; with none, nothing is written.
 * clips: { id, file, start, end, mediaStart, rate, loop, volume, points, fadeIn, fadeOut, video, effects, automation,
 * group }, times in seconds. `work` is a folder for sound between two steps, and `apply` is from effects.js.
 */
export async function mix({ clips, groups, effects }, { start, end, filmEnd }, output, problem, signal, work, apply) {
    const ffmpeg = (...args) => run("ffmpeg", ["-v", "error", "-y", ...args.map(String)], { signal });
    /** Sums tracks into one file. track: { input, filters }. */
    const sum = (tracks, last, ...format) => {
        const graph = tracks.map(({ filters }, i) => `[${i}:a:0]${filters.join(",")}[a${i}]`);
        graph.push(
            `${tracks.map((_, i) => `[a${i}]`).join("")}amix=inputs=${tracks.length}:duration=longest:dropout_transition=0:normalize=0,${last}[out]`,
        );
        return ffmpeg(
            ...tracks.flatMap((t) => t.input),
            ...["-filter_complex", graph.join(";"), "-map", "[out]"],
            ...format,
        );
    };

    const prepare = async (c, index) => {
        if (!c.file || !existsSync(c.file)) return void problem(`sound file not found: ${c.src}`);
        const about = await describe(c.file);
        if (!about) return void (c.video || problem(`there is no sound in ${c.src}`));
        const rest = Math.max(0, about.duration - c.mediaStart),
            looped = c.loop && rest > 0;
        const until = Math.min(filmEnd, c.end ?? (looped ? filmEnd : c.start + rest / c.rate)),
            length = until - c.start;
        if (!(length > 0) || c.start >= end || (until <= start && !c.effects)) return; // effects can ring on
        const scale = Math.min(1, length / (c.fadeIn + c.fadeOut || 1)),
            fadeIn = c.fadeIn * scale,
            fadeOut = c.fadeOut * scale;
        let input = ["-ss", n(c.mediaStart), ...(looped ? [] : ["-t", n(length * c.rate)]), "-i", c.file],
            filters = [
                ...(about.channels === 1 ? ["pan=stereo|FL=FL+FC|FR=FR+FC"] : []),
                "aresample=48000",
                "aformat=sample_fmts=fltp:channel_layouts=stereo",
                ...(looped ? [`aloop=loop=-1:size=${Math.round(rest * 48000)}`] : []),
                ...speed(c.rate),
                `atrim=0:${n(length)}`,
            ];
        // The clip's own volume comes before its effects, so a compressor hears it. The lane, or a script, comes after.
        const lane = volumeLane(c.automation, c.effects ? 1 : gain(c.volume)),
            level = { volume: c.effects && !c.points ? 1 : c.volume, points: lane ?? c.points };
        if (c.effects) {
            const name = `sound${index}`;
            await ffmpeg(...input, "-filter_complex", `[0:a:0]${filters.join(",")}`, ...RAW, path(work, `${name}.f32`));
            const { file } = await apply(
                name,
                c.effects,
                effectLanes(c.automation),
                c.points && !lane ? 1 : gain(c.volume),
            );
            input = [...RAW, "-i", file];
            filters = ["aformat=sample_fmts=fltp:channel_layouts=stereo"];
        }
        filters.push(
            volume(level),
            ...(fadeIn > 0 ? [`afade=t=in:st=0:d=${n(fadeIn)}`] : []),
            ...(fadeOut > 0 ? [`afade=t=out:st=${n(length - fadeOut)}:d=${n(fadeOut)}`] : []),
            `adelay=${Math.round(c.start * 1000)}|${Math.round(c.start * 1000)}`,
        );
        return { group: c.group, input, filters };
    };
    const all = (await Promise.all(clips.map(prepare))).filter(Boolean);
    if (!all.length) return 0;

    const whole = `apad,atrim=0:${n(filmEnd)}`,
        tracks = all.filter((t) => !t.group);
    for (const [i, id] of [...new Set(all.map((t) => t.group).filter(Boolean))].entries()) {
        const members = all.filter((t) => t.group === id),
            group = groups.find((g) => g.id === id);
        const lane = volumeLane(group?.automation, gain(group?.volume ?? 1));
        if (!group || (!group.effects && !lane && group.volume === 1)) {
            tracks.push(...members); // nothing is done to them together
            continue;
        }
        const name = `group${i}`;
        let file = path(work, `${name}.f32`);
        await sum(members, whole, ...RAW, file);
        if (group.effects) ({ file } = await apply(name, group.effects, effectLanes(group.automation), 1));
        tracks.push({
            input: [...RAW, "-i", file],
            filters: ["aformat=sample_fmts=fltp:channel_layouts=stereo", volume({ ...group, points: lane })],
        });
    }
    const part = `apad,atrim=${n(start)}:${n(end)},asetpts=PTS-STARTPTS`,
        aac = ["-c:a", "aac", "-b:a", "192k", "-ar", "48000", output];
    if (!effects) await sum(tracks, part, ...aac);
    else {
        await sum(tracks, whole, ...RAW, path(work, "film.f32"));
        const { file } = await apply("film", effects, "", 1);
        await ffmpeg(...RAW, "-i", file, "-af", part, ...aac);
    }
    return all.length;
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
