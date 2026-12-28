// Reads SubRip (.srt) and WebVTT (.vtt) files.
const TIME = String.raw`(?:(\d+):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})`;
const CUE = new RegExp(`^\\s*${TIME}\\s+-->\\s+${TIME}`);
const seconds = ([h, m, s, f]) => Number(h ?? 0) * 3600 + Number(m) * 60 + Number(s) + Number(`0.${f}`);

/** Keeps the <b>, <i> and <u> that both formats share, and shows everything else as text. */
function toHTML(text) {
    return text
        .replace(/<(?!\/?[biu]>)\/?[a-z][^<>]*>|<[\d:.]+>/gi, "") // other tags, and the word times of WebVTT
        .replace(/&(?!(?:amp|lt|gt|nbsp|lrm|rlm);)/g, "&amp;")
        .replace(/<(?!\/?[biu]>)/gi, "&lt;");
}

export function parseSubtitles(text, name = "the subtitles") {
    const cues = [];
    for (const block of text
        .replace(/^\uFEFF/, "")
        .replace(/\r\n?/g, "\n")
        .split(/\n[ \t]*\n/)) {
        const lines = block.split("\n"),
            at = lines.findIndex((l) => CUE.test(l));
        if (at < 0) continue; // the WEBVTT line, notes, styles
        const [, ...t] = CUE.exec(lines[at]),
            start = seconds(t.slice(0, 4)),
            end = seconds(t.slice(4)),
            html = toHTML(
                lines
                    .slice(at + 1)
                    .join("\n")
                    .trim(),
            );
        if (end > start && html) cues.push({ start, end, html });
    }
    if (!cues.length) throw new Error(`${name} has no subtitles in it: an .srt or .vtt file is expected`);
    return cues;
}
