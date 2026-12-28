import { run } from "./run.js";

/** Size as shown, rotation, colour matrix, and whether the backends can draw this file as footage. */
export async function probe(file) {
    const json = JSON.parse(
        await run("ffprobe", [
            "-v",
            "error",
            "-select_streams",
            "v:0",
            "-show_streams",
            "-show_format",
            "-of",
            "json",
            file,
        ]),
    );
    const s = json.streams[0];
    if (!s) return { unsupported: "no video stream" };
    let rot = 0;
    for (const d of s.side_data_list || [])
        if (d.rotation !== undefined) rot = ((-Math.round(d.rotation) % 360) + 360) % 360;
    if (s.tags?.rotate) rot = +s.tags.rotate;
    const o = {
        w: s.width,
        h: s.height,
        rot,
        codec: s.codec_name,
        duration: +(s.duration || json.format.duration || 0),
    };
    if (rot % 180) [o.w, o.h] = [o.h, o.w];
    const space = s.color_space,
        unknown = !space || space === "unknown";
    o.matrix =
        ["smpte170m", "bt470bg"].includes(space) || (unknown && (s.height < 720 || /^(vp9|av1)$/.test(s.codec_name)))
            ? "601"
            : "709";
    const sar = (s.sample_aspect_ratio || "1:1").split(":").map(Number);
    if (sar[0] > 0 && sar[1] > 0 && sar[0] !== sar[1]) o.unsupported = "non-square pixels";
    else if (/smpte2084|arib-std-b67/.test(s.color_transfer || "") || /bt2020/.test(space || "")) o.unsupported = "HDR";
    else if (/^(yuva|rgba|argb|gbrap|bgra|ya)/.test(s.pix_fmt) || s.tags?.alpha_mode === "1")
        o.unsupported = "transparent video";
    else if (rot % 90) o.unsupported = "rotation " + rot;
    return o;
}

const matrixName = (meta) => (meta.matrix === "601" ? "bt601" : "bt709");

/** One lossless picture of the footage, for the self-check. */
export const still = (meta, time, png) =>
    run("ffmpeg", [
        "-v",
        "error",
        "-y",
        "-ss",
        String(time),
        "-i",
        meta.file,
        "-frames:v",
        "1",
        "-vf",
        `scale=in_color_matrix=${matrixName(meta)}:flags=accurate_rnd,format=rgb24,setparams=color_primaries=bt709:color_trc=iec61966-2-1`,
        png,
    ]);

/** Consecutive pictures of the footage, for frames that Chrome draws whole. */
export const pictures = (meta, time, count, fps, pattern) =>
    run("ffmpeg", [
        "-v",
        "error",
        "-y",
        "-ss",
        String(time),
        "-i",
        meta.file,
        "-vf",
        // JPEG is always BT.601. That is said outright, because FFmpeg versions choose differently by themselves.
        `fps=${fps}:start_time=0,scale=in_color_matrix=${matrixName(meta)},format=rgb24,scale=out_color_matrix=bt601:out_range=pc,format=yuvj444p`,
        "-frames:v",
        String(count),
        "-q:v",
        "2",
        pattern,
    ]);
