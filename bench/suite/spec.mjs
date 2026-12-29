// The 14 test videos, described once. gen.mjs turns each into a HyperFrames page and a Remotion composition, so
// the two tools draw the same thing.
// An element: { id, kind: box|text|img|path|counter, style, text?, src?, d?, anims: [[prop, from, to, start, dur, ease]] }
// Animations of one property follow each other, each starting where the last ended. dur 0 sets the value at once.
// footage: [{ src, start, dur, from?, style }]
const V = (w, h) => ({ w, h });
const PORTRAIT = V(1080, 1920),
    WIDE = V(1920, 1080);
const font = "BenchSans";
const text = (id, t, style, anims) => ({ id, kind: "text", text: t, style: { fontFamily: font, ...style }, anims });

const words = (sentence, start, every, top) =>
    sentence.split(" ").map((w, i) =>
        text(
            "w" + i,
            w,
            { left: 0, width: 1080, top, textAlign: "center", fontSize: 96, fontWeight: 800, color: "#fff", textShadow: "0 6px 18px rgba(0,0,0,.6)" },
            [
                ["opacity", 0, 1, start + i * every, 0, "none"],
                ["scale", 0.6, 1, start + i * every, 0.15, "back.out(1.7)"],
                ["opacity", 1, 0, start + (i + 1) * every, 0, "none"],
            ],
        ),
    );

// One font, loaded from the same files by all three tools: Inter, under a name no tool replaces.
export const FONTS = [
    ["Inter-Regular.otf", 400, "normal"],
    ["Inter-Bold.otf", 700, "normal"],
    ["Inter-ExtraBold.otf", 800, "normal"],
    ["Inter-Black.otf", 900, "normal"],
    ["Inter-Italic.otf", 400, "italic"],
];
export const videos = [
    {
        id: "title-card",
        about: "5 s title card: gradient, title and subtitle slide and fade in",
        ...PORTRAIT,
        dur: 5,
        bg: "linear-gradient(160deg,#1b2a4a,#6a2c70)",
        els: [
            text("title", "Launch Day", { left: 0, width: 1080, top: 760, textAlign: "center", fontSize: 150, fontWeight: 800, color: "#fff" }, [
                ["opacity", 0, 1, 0.3, 0.8, "power2.out"],
                ["y", 80, 0, 0.3, 0.8, "power2.out"],
            ]),
            text("sub", "Everything you need, nothing you don't", { left: 0, width: 1080, top: 960, textAlign: "center", fontSize: 54, color: "#f3d9ff" }, [
                ["opacity", 0, 1, 1.0, 0.8, "power2.out"],
                ["y", 40, 0, 1.0, 0.8, "power2.out"],
            ]),
            { id: "line", kind: "box", style: { left: 340, width: 400, top: 920, height: 8, background: "#ffb347", borderRadius: 4 }, anims: [["scaleX", 0, 1, 0.8, 0.8, "power2.inOut"]] },
        ],
    },
    {
        id: "lower-third",
        about: "10 s footage with a name card that slides in and out",
        ...PORTRAIT,
        dur: 10,
        footage: [{ src: "clipA.mp4", start: 0, dur: 10, style: { left: 0, top: 0, width: 1080, height: 1920 } }],
        els: [
            { id: "bar", kind: "box", style: { left: 60, top: 1500, width: 760, height: 190, background: "rgba(15,20,40,.85)", borderRadius: 18 }, anims: [["x", -900, 0, 1, 0.7, "power2.out"], ["x", 0, -900, 8, 0.7, "power2.inOut"]] },
            text("name", "Ada Moreno", { left: 100, top: 1520, fontSize: 72, fontWeight: 700, color: "#fff" }, [["x", -900, 0, 1.1, 0.7, "power2.out"], ["x", 0, -900, 8, 0.7, "power2.inOut"]]),
            text("role", "Head of Product", { left: 100, top: 1610, fontSize: 44, color: "#9fd3ff" }, [["x", -900, 0, 1.2, 0.7, "power2.out"], ["x", 0, -900, 8, 0.7, "power2.inOut"]]),
        ],
    },
    {
        id: "captions",
        about: "15 s footage with word-by-word captions that pop in",
        ...PORTRAIT,
        dur: 15,
        footage: [{ src: "clipB.mp4", start: 0, dur: 15, style: { left: 0, top: 0, width: 1080, height: 1920 } }],
        els: words(
            "Here is how we turned a weekend idea into a product that thousands of people use every single day and what we learned along the way about speed",
            0.3,
            0.5,
            1350,
        ),
    },
    {
        id: "ken-burns",
        about: "12 s, three photos with slow zooms and crossfades",
        ...PORTRAIT,
        dur: 12,
        bg: "#000",
        els: [1, 2, 3].map((n, i) => ({
            id: "p" + n,
            kind: "img",
            src: `img${n}.jpg`,
            style: { left: -1166, top: 0, width: 3413, height: 1920 },
            anims: [
                ...(i ? [["opacity", 0, 1, i * 4 - 0.5, 0.5, "none"]] : []),
                ["scale", 1, 1.15, Math.max(0, i * 4 - 0.5), 4.5, "none"],
                ["x", 0, i % 2 ? 120 : -120, Math.max(0, i * 4 - 0.5), 4.5, "none"],
            ],
        })),
    },
    {
        id: "bar-chart",
        about: "8 s animated bar chart, 1920×1080",
        ...WIDE,
        dur: 8,
        bg: "#0f172a",
        els: [
            text("t", "Revenue by quarter", { left: 120, top: 70, fontSize: 64, fontWeight: 700, color: "#e2e8f0" }, [["opacity", 0, 1, 0.2, 0.6, "power2.out"]]),
            ...[42, 58, 51, 73, 66, 88, 79, 95].flatMap((v, i) => [
                { id: "b" + i, kind: "box", style: { left: 160 + i * 205, top: 960 - v * 7, width: 150, height: v * 7, background: `hsl(${200 + i * 12},80%,60%)`, borderRadius: 10, transformOrigin: "50% 100%" }, anims: [["scaleY", 0, 1, 0.6 + i * 0.25, 1, "power2.out"]] },
                text("l" + i, `Q${(i % 4) + 1} '${24 + Math.floor(i / 4)}`, { left: 160 + i * 205, width: 150, textAlign: "center", top: 985, fontSize: 30, color: "#94a3b8" }, [["opacity", 0, 1, 0.6 + i * 0.25, 0.5, "none"]]),
                text("v" + i, `$${v}M`, { left: 160 + i * 205, width: 150, textAlign: "center", top: 960 - v * 7 - 50, fontSize: 34, fontWeight: 700, color: "#fff" }, [["opacity", 0, 1, 1.3 + i * 0.25, 0.4, "none"], ["y", 30, 0, 1.3 + i * 0.25, 0.4, "power2.out"]]),
            ]),
        ],
    },
    {
        id: "counter",
        about: "5 s number counting up to 1,000,000",
        ...PORTRAIT,
        dur: 5,
        bg: "radial-gradient(circle at 50% 40%,#203a43,#0f2027)",
        els: [
            { id: "n", kind: "counter", from: 0, to: 1000000, start: 0.3, dur: 3.5, ease: "power2.out", style: { left: 0, width: 1080, top: 820, textAlign: "center", fontFamily: font, fontSize: 160, fontWeight: 800, color: "#7cffcb" }, anims: [] },
            text("cap", "people reached", { left: 0, width: 1080, top: 1030, textAlign: "center", fontSize: 60, color: "#cfe" }, [["opacity", 0, 1, 0.5, 0.6, "none"]]),
        ],
    },
    {
        id: "kinetic-type",
        about: "10 s kinetic typography: 20 words fly in and out",
        ...PORTRAIT,
        dur: 10,
        bg: "#111",
        els: "Make videos in code fast enough to render thousands every day on one small server without a graphics card at all".split(" ").map((w, i) =>
            text("k" + i, w, { left: 0, width: 1080, top: 860, textAlign: "center", fontSize: 140, fontWeight: 900, color: `hsl(${i * 37},90%,65%)` }, [
                ["opacity", 0, 1, i * 0.48, 0.12, "none"],
                ["rotation", i % 2 ? -25 : 25, 0, i * 0.48, 0.3, "back.out(1.7)"],
                ["scale", 2.2, 1, i * 0.48, 0.3, "power2.out"],
                ["opacity", 1, 0, i * 0.48 + 0.4, 0.1, "none"],
            ]),
        ),
    },
    {
        id: "logo-reveal",
        about: "5 s SVG logo drawn stroke by stroke, then filled",
        ...PORTRAIT,
        dur: 5,
        bg: "#0b0b12",
        els: [
            { id: "logo", kind: "path", d: "M140 40 L250 240 L30 240 Z M140 110 L195 210 L85 210 Z", length: 1300, style: { left: 300, top: 650, width: 480, height: 480 }, anims: [["dash", 1300, 0, 0.3, 2.2, "power2.inOut"], ["fillOpacity", 0, 1, 2.4, 0.8, "none"]] },
            text("brand", "TRIANGLE", { left: 0, width: 1080, top: 1200, textAlign: "center", fontSize: 96, letterSpacing: 18, fontWeight: 800, color: "#fff" }, [["opacity", 0, 1, 2.8, 0.8, "power2.out"], ["y", 30, 0, 2.8, 0.8, "power2.out"]]),
        ],
    },
    {
        id: "slideshow",
        about: "15 s, five photos crossfading with titles, 1920×1080",
        ...WIDE,
        dur: 15,
        bg: "#000",
        els: [1, 2, 3, 4, 5].flatMap((n, i) => [
            { id: "s" + n, kind: "img", src: `img${n}.jpg`, style: { left: 0, top: 0, width: 1920, height: 1080 }, anims: [["opacity", i ? 0 : 1, 1, i ? i * 3 - 0.5 : 0, i ? 0.5 : 0, "none"]] },
            text("c" + n, `Chapter ${n}`, { left: 100, top: 880, fontSize: 80, fontWeight: 700, color: "#fff", textShadow: "0 4px 14px rgba(0,0,0,.7)" }, [
                ["opacity", 0, 1, i * 3 + 0.2, 0.5, "none"],
                ["opacity", 1, 0, i * 3 + 2.4, 0.4, "none"],
            ]),
        ]),
    },
    {
        id: "picture-in-picture",
        about: "10 s, two clips: one full frame, one in a corner, 1920×1080",
        ...WIDE,
        dur: 10,
        footage: [
            { src: "wideA.mp4", start: 0, dur: 10, style: { left: 0, top: 0, width: 1920, height: 1080 } },
            { src: "wideB.mp4", start: 1, dur: 9, style: { left: 1280, top: 60, width: 576, height: 324, borderRadius: 16 }, anims: [["scale", 0.2, 1, 1, 0.6, "back.out(1.7)"]] },
        ],
        els: [text("tag", "LIVE", { left: 60, top: 50, fontSize: 48, fontWeight: 800, color: "#fff", background: "#e11d48", padding: "6px 20px", borderRadius: 8 }, [["opacity", 0, 1, 0.2, 0.3, "none"]])],
    },
    {
        id: "social-reel",
        about: "20 s reel: footage, captions, a progress bar and a sticker",
        ...PORTRAIT,
        dur: 20,
        footage: [
            { src: "clipC.mp4", start: 0, dur: 10, style: { left: 0, top: 0, width: 1080, height: 1920 } },
            { src: "clipA.mp4", start: 10, dur: 10, from: 5, style: { left: 0, top: 0, width: 1080, height: 1920 } },
        ],
        els: [
            { id: "prog", kind: "box", style: { left: 0, top: 0, width: 1080, height: 14, background: "#ffd400", transformOrigin: "0% 50%" }, anims: [["scaleX", 0, 1, 0, 20, "none"]] },
            text("sticker", "NEW", { left: 760, top: 160, fontSize: 64, fontWeight: 900, color: "#111", background: "#ffd400", padding: "14px 30px", borderRadius: 40 }, [["scale", 0, 1, 0.5, 0.5, "back.out(1.7)"], ["rotation", -20, 8, 0.5, 0.5, "power2.out"]]),
            ...words("Three things nobody tells you about shipping software quickly to real customers who pay for it every month", 1, 1, 1450),
        ],
    },
    {
        id: "particles",
        about: "10 s, 60 glowing dots drifting across the frame",
        ...PORTRAIT,
        dur: 10,
        bg: "#05060f",
        els: Array.from({ length: 60 }, (_, i) => {
            const r = (k) => ((Math.sin(i * 12.9898 + k * 78.233) * 43758.5453) % 1 + 1) % 1;
            const size = 10 + Math.round(r(1) * 40);
            return {
                id: "d" + i,
                kind: "box",
                style: { left: Math.round(r(2) * 1040), top: Math.round(r(3) * 1880), width: size, height: size, borderRadius: size, background: `hsl(${Math.round(r(4) * 360)},90%,65%)`, boxShadow: `0 0 ${size}px hsl(${Math.round(r(4) * 360)},90%,65%)` },
                anims: [
                    ["x", 0, Math.round((r(5) - 0.5) * 600), 0, 10, "none"],
                    ["y", 0, Math.round((r(6) - 0.5) * 900), 0, 10, "none"],
                    ["opacity", 0, 1, r(7) * 2, 1, "none"],
                ],
            };
        }),
    },
    {
        id: "long-edit",
        about: "60 s edit: three clips cut back to back, a title every 10 s",
        ...PORTRAIT,
        dur: 60,
        footage: [0, 1, 2, 3, 4, 5].map((k) => ({ src: ["clipA.mp4", "clipB.mp4", "clipC.mp4"][k % 3], start: k * 10, dur: 10, from: (k >> 1) * 5, style: { left: 0, top: 0, width: 1080, height: 1920 } })),
        els: [0, 1, 2, 3, 4, 5].map((k) =>
            text("t" + k, `Part ${k + 1}`, { left: 0, width: 1080, top: 300, textAlign: "center", fontSize: 120, fontWeight: 800, color: "#fff", textShadow: "0 6px 20px rgba(0,0,0,.7)" }, [
                ["opacity", 0, 1, k * 10 + 0.3, 0.5, "none"],
                ["y", -60, 0, k * 10 + 0.3, 0.5, "power2.out"],
                ["opacity", 1, 0, k * 10 + 3, 0.5, "none"],
            ]),
        ),
    },
    {
        id: "text-effects",
        about: "5 s text with shadows, spacing and blur animating",
        ...PORTRAIT,
        dur: 5,
        bg: "linear-gradient(#ff7e5f,#feb47b)",
        els: [
            text("a", "GLOW", { left: 0, width: 1080, top: 700, textAlign: "center", fontSize: 200, fontWeight: 900, color: "#fff", textShadow: "0 0 30px #fff, 0 0 60px #ff3d00" }, [["opacity", 0, 1, 0.2, 0.6, "none"], ["letterSpacing", 60, 10, 0.2, 2, "power2.out"]]),
            text("b", "soft focus", { left: 0, width: 1080, top: 1000, textAlign: "center", fontSize: 90, fontStyle: "italic", color: "#4a1500" }, [["blur", 20, 0, 1, 1.5, "power2.out"], ["opacity", 0, 1, 1, 1, "none"]]),
        ],
    },
];

