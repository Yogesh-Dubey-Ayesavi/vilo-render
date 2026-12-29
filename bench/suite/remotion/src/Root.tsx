import React from "react";
import { AbsoluteFill, Composition, continueRender, delayRender, Img, OffthreadVideo, Sequence, staticFile, useCurrentFrame } from "remotion";
import all from "./spec.json";

const spec = (all as any).videos as any[];
// the same font files as the HyperFrames pages, loaded before any frame is drawn
const fontsReady = delayRender("fonts");
Promise.all(
    ((all as any).fonts as [string, number, string][]).map(([file, weight, style]) =>
        new FontFace("BenchSans", `url(${staticFile(file)})`, { weight: String(weight), style }).load().then((f) => document.fonts.add(f)),
    ),
).then(() => continueRender(fontsReady));

type Anim = [string, number, number, number, number, string];
const FPS = 30;
// the same curves as GSAP's eases of these names
const EASE: Record<string, (p: number) => number> = {
    none: (p) => p,
    "power2.out": (p) => 1 - Math.pow(1 - p, 3),
    "power2.inOut": (p) => (p < 0.5 ? 4 * p * p * p : 1 - Math.pow(-2 * p + 2, 3) / 2),
    "back.out(1.7)": (p) => {
        const q = p - 1;
        return q * q * (2.7 * q + 1.7) + 1;
    },
};
const ease = (name: string, p: number) => (EASE[name] ?? EASE.none)(Math.min(1, Math.max(0, p)));
// a property's value at time t: its first value before it starts, then each animation in turn
function valueAt(anims: Anim[], prop: string, t: number, fallback: number) {
    const own = anims.filter((a) => a[0] === prop);
    if (!own.length) return fallback;
    let v = own[0][1];
    for (const [, from, to, start, dur, e] of own) {
        if (t < start) break;
        v = dur ? from + (to - from) * ease(e, (t - start) / dur) : to;
    }
    return v;
}
const base: React.CSSProperties = { position: "absolute", margin: 0, whiteSpace: "nowrap", boxSizing: "border-box" };
function animated(style: any, anims: Anim[], t: number): React.CSSProperties {
    const at = (p: string, d: number) => valueAt(anims, p, t, d);
    const sx = at("scale", 1) * at("scaleX", 1),
        sy = at("scale", 1) * at("scaleY", 1);
    const out: any = { ...base, ...style, opacity: at("opacity", 1) };
    out.transform = `translate(${at("x", 0)}px, ${at("y", 0)}px) rotate(${at("rotation", 0)}deg) scale(${sx}, ${sy})`;
    if (anims.some((a) => a[0] === "letterSpacing")) out.letterSpacing = at("letterSpacing", 0);
    if (anims.some((a) => a[0] === "blur")) out.filter = `blur(${at("blur", 0)}px)`;
    return out;
}

const Video: React.FC<{ v: any }> = ({ v }) => {
    const t = useCurrentFrame() / FPS;
    return (
        <AbsoluteFill style={{ background: v.bg ?? "#000", overflow: "hidden" }}>
            {(v.footage ?? []).map((f: any, i: number) => (
                <Sequence key={"f" + i} from={Math.round(f.start * FPS)} durationInFrames={Math.round(f.dur * FPS)} layout="none">
                    <OffthreadVideo muted={!f.sound} src={staticFile(f.src)} startFrom={Math.round((f.from ?? 0) * FPS)} style={animated({ objectFit: "cover", ...f.style }, f.anims ?? [], t)} />
                </Sequence>
            ))}
            {v.els.map((e: any) => {
                const style = animated(e.style, e.anims, t);
                if (e.kind === "text") return <div key={e.id} style={style}>{e.text}</div>;
                if (e.kind === "box") return <div key={e.id} style={style} />;
                if (e.kind === "img") return <Img key={e.id} src={staticFile(e.src)} style={style} />;
                if (e.kind === "counter") {
                    const n = t < e.start ? e.from : e.from + (e.to - e.from) * ease(e.ease, (t - e.start) / e.dur);
                    return <div key={e.id} style={style}>{Math.round(n).toLocaleString("en-US")}</div>;
                }
                if (e.kind === "path")
                    return (
                        <svg key={e.id} viewBox="0 0 280 280" style={{ ...base, ...e.style }}>
                            <path d={e.d} fill="#ffb347" fillOpacity={valueAt(e.anims, "fillOpacity", t, 0)} stroke="#ffb347" strokeWidth={6} strokeLinejoin="round" strokeDasharray={e.length} strokeDashoffset={valueAt(e.anims, "dash", t, e.length)} />
                        </svg>
                    );
                return null;
            })}
        </AbsoluteFill>
    );
};

export const Root: React.FC = () => (
    <>
        {spec.map((v) => (
            <Composition key={v.id} id={v.id} component={Video as any} defaultProps={{ v }} durationInFrames={Math.round(v.dur * FPS)} fps={FPS} width={v.w} height={v.h} />
        ))}
    </>
);
