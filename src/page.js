// Runs inside Chrome. Splits the page into layers, reads their movement for every frame, and prepares captures.
// Everything is expressed in "neutral page space": the page as laid out with the transforms/effects of moving
// elements ("nodes") removed. A layer's place in a frame is then one 3x3 matrix from neutral space to the screen.
(() => {
    const L = (window.__layers = {});
    const clear = (c) => c === "transparent" || /^rgba\(.*, 0\)$|\/ 0\)$/.test(c);
    const css = (el, pseudo) => getComputedStyle(el, pseudo);
    const COMP = new Set([
        "transform",
        "translate",
        "rotate",
        "scale",
        "opacity",
        "filter",
        "clip-path",
        "visibility",
        "transform-origin",
        "perspective",
        "perspective-origin",
        "backdrop-filter",
        "-webkit-backdrop-filter",
        "mix-blend-mode",
        "z-index",
        "will-change",
        "transform-style",
        "backface-visibility",
        "pointer-events",
        "user-select",
        "cursor",
        "transition",
        "isolation",
    ]);
    const isComp = (p) => COMP.has(p) || p.startsWith("mask") || p.startsWith("-webkit-mask");
    const LAYOUT = /^(left|top|right|bottom|inset.*|margin.*|width|height|(min|max)-(width|height)|gap|flex.*)$/;
    const READ = [
        "transform",
        "translate",
        "rotate",
        "scale",
        "opacity",
        "filter",
        "clipPath",
        "visibility",
        "transformOrigin",
        "perspective",
        "perspectiveOrigin",
        "backdropFilter",
        "mixBlendMode",
        "zIndex",
        "transformStyle",
        "backfaceVisibility",
        "maskImage",
        "mask",
        "display",
        "backgroundColor",
        "borderTopLeftRadius",
        "borderTopRightRadius",
        "borderBottomRightRadius",
        "borderBottomLeftRadius",
        "offsetPath",
    ];
    let fps,
        t0,
        N,
        W,
        H,
        D,
        root,
        nodesList = [],
        notes = new Set();
    const snap = (t) => {
        const f = t * fps,
            n = Math.round(f);
        return Math.abs(f - n) <= 1e-3 ? n / fps : t;
    };
    const num = (el, a, d) => {
        const v = el.getAttribute(a);
        if (v == null || v === "") return d;
        const n = Number(v);
        if (!isFinite(n)) {
            notes.add(`unsupported ${a}="${v}"`);
            return d;
        }
        return n;
    };

    /* ---------- time ---------- */
    let timed = [],
        anims = new Set();
    // Times inside a nested composition count from its own start. They are rewritten once to count from the page's start.
    const composition = (el) =>
        (el.hasAttribute("data-composition-id") ? el.parentElement : el)?.closest("[data-composition-id]");
    const absoluteTimes = () => {
        const starts = new Map();
        const startOf = (el) => {
            if (!el || el === root) return 0;
            if (!starts.has(el)) {
                const global =
                    el.getAttribute("data-hf-media-start-basis") === "global" && el.hasAttribute("data-start");
                starts.set(el, (global ? 0 : startOf(composition(el))) + num(el, "data-start", 0));
            }
            return starts.get(el);
        };
        const moved = [...document.querySelectorAll("[data-start], [data-composition-id], video")].map((el) => [
            el,
            startOf(el),
            startOf(composition(el)),
        ]);
        for (const [el, start, host] of moved) {
            if (el === root || !host) continue;
            el.setAttribute("data-start", start);
            if (el.hasAttribute("data-end")) el.setAttribute("data-end", num(el, "data-end", 0) + host);
        }
    };
    const timelines = () => {
        const found = new Map((window.__partTimelines || []).map(([host, tl]) => [tl, num(host, "data-start", 0)]));
        for (const [id, tl] of Object.entries(window.__timelines || {})) {
            if (!tl || found.has(tl)) continue;
            const host = document.querySelector(`[data-composition-id="${CSS.escape(id)}"]`);
            found.set(tl, host && host !== root ? num(host, "data-start", 0) : 0);
        }
        return found;
    };
    // Lottie players: those of lottie-web, and any that the page puts in window.__hfLottie, as HyperFrames asks.
    const lotties = () => {
        const player = window.lottie ?? window.bodymovin;
        return new Set([...(window.__hfLottie ?? []), ...(player?.getRegisteredAnimations?.() ?? [])]);
    };
    L.lottieReady = () => [...lotties()].every((a) => a.isLoaded !== false);
    /** Shows each Lottie animation at the page's time, counted from the start of the composition it is in. */
    const seekLotties = (t) => {
        for (const a of lotties()) {
            const el = a.wrapper ?? a.canvas,
                host = el?.closest?.("[data-composition-id]"),
                at = Math.max(0, t - (host && host !== root ? num(host, "data-start", 0) : 0)),
                total = a.totalFrames;
            if (!(total > 0)) continue;
            const rate = a.goToAndStop ? a.frameRate : total / a.duration; // DotLottie has no frame rate
            let frame = at * rate;
            if (a.loop === true) {
                frame %= total;
                if (total - frame < 1e-6) frame = 0;
            } else if (frame >= total) frame = total - 1;
            if (a.goToAndStop) a.goToAndStop(frame, true);
            else {
                a.pause?.();
                a.setFrame?.(Math.min(frame, total - 1));
            }
        }
    };
    // HyperFrames' seek protocol for 3D, WebGPU and generative pages: the page draws in an "hf-seek" listener, from
    // e.detail.time, and hands any work that finishes later to e.detail.waitUntil(). It is sent only before a picture
    // is taken, since reading styles does not need the drawing.
    let drawAt = null,
        drawn = null;
    const drawSeek = async () => {
        if (drawAt === null || drawAt === drawn || !window.__clock?.hfSeek) return;
        drawn = drawAt;
        const waiting = [];
        let open = true;
        window.__hfThreeTime = window.__hfTypegpuTime = drawAt;
        window.dispatchEvent(
            new CustomEvent("hf-seek", {
                detail: {
                    time: drawAt,
                    waitUntil: (p) => {
                        if (!open)
                            throw new Error("hf-seek waitUntil() must be called synchronously from the event listener");
                        waiting.push(p);
                    },
                },
            }),
        );
        open = false;
        await Promise.all(waiting);
        if (window.__hf?.seek && !window.__hf.seek.vilo) {
            window.__hf.seek(drawAt);
            if (window.__hf_page_composite_pending && (await window.__hf_page_composite_prepare?.())) {
                // the copies of both scenes are painted before they are drawn into the canvas
                for (let i = 0; i < 2; i++)
                    await new Promise((r) => (window.__clock?.frame ?? requestAnimationFrame)(r));
                window.__hf_page_composite_resolve?.();
            }
        }
        await new Promise((r) => (window.__clock?.frame ?? requestAnimationFrame)(r)); // what WebGL and WebGPU drew reaches the screen
    };
    L.drawSeek = drawSeek;
    L.seek = (t) => {
        drawAt = t;
        window.__hfThreeTime = window.__hfTypegpuTime = t;
        seekLotties(t);
        for (const [tl, from] of timelines()) {
            const at = Math.max(0, t - from);
            tl.pause && tl.pause();
            tl.totalTime ? tl.totalTime(at, false) : tl.seek(at);
        }
        // While a page's clock runs, tape.js looks after the animations that its scripts start.
        if (!window.__clock?.run || !anims.size) for (const a of document.getAnimations()) anims.add(a);
        for (const a of anims) {
            const el = a.effect && a.effect.target;
            let s = 0;
            if (window.CSSAnimation && a instanceof CSSAnimation && el) {
                const h = el.closest("[data-start]");
                s = h ? num(h, "data-start", 0) : 0;
            }
            try {
                a.pause();
                a.currentTime = Math.max(0, t - s) * 1000;
            } catch {}
        }
        L.tape?.(t);
    };
    L.note = (text) => notes.add(text);
    const inWin = (c, t) => t >= c.start - 1e-6 && (t < c.end - 1e-6 || (!c.video && c.end >= D - 1e-6));
    const shown = (c, t) => {
        for (let k = c; k; k = k.parent) if (!inWin(k, t)) return false;
        return true;
    };
    const applyVisibility = (t) => {
        for (const c of timed)
            c.el.style.setProperty(
                "visibility",
                shown(c, t) && !c.video ? "visible" : "hidden",
                c.video ? "important" : "",
            );
    };
    // Frames from N on are not in the film: they are moments while the shutter is open, for motion blur.
    let moments = [];
    const frameTime = (f) => (Math.round(t0 * fps) + (f < N ? f : moments[f - N])) / fps;

    // Sound clips, with the volume their scripts give them. Runs after begin(), so every time counts from the page's start.
    L.sound = (fps) => {
        const clips = [];
        for (const el of document.querySelectorAll("audio, video")) {
            const video = el.tagName === "VIDEO";
            if (video && (el.hasAttribute("muted") || (el.getAttribute("data-has-audio") ?? "true") !== "true"))
                continue;
            const address = el.currentSrc || el.src || el.querySelector("source")?.src;
            if (!address) continue;
            const start = num(el, "data-start", 0),
                length = num(el, "data-duration", null),
                end = num(el, "data-end", null);
            clips.push({
                el,
                id: el.id,
                src: address,
                video,
                start,
                end: end ?? (length > 0 ? start + length : null),
                mediaStart: num(el, "data-playback-start", num(el, "data-media-start", 0)),
                rate: num(el, "data-playback-rate", 1),
                loop: el.hasAttribute("loop"),
                volume: num(el, "data-volume", 1),
                fadeIn: Math.max(0, num(el, "data-fade-in", 0)),
                fadeOut: Math.max(0, num(el, "data-fade-out", 0)),
                effects: el.getAttribute("data-fx-chain"),
                automation: el.getAttribute("data-automation"),
                group: el.getAttribute("data-audio-group"),
            });
        }
        // A timeline may change el.volume. The browser stops at 1, so the value is kept beside it.
        if ([...document.scripts].some((s) => !s.src && /\bvolume\b/.test(s.textContent))) {
            for (const c of clips) {
                c.now = c.volume;
                Object.defineProperty(c.el, "volume", {
                    configurable: true,
                    get: () => c.now,
                    set: (v) => (c.now = Number(v)),
                });
            }
            const step = 1 / Math.min(60, fps);
            for (let i = 0; i * step <= D + 1e-9; i++) {
                const t = i * step;
                L.seek(t);
                for (const c of clips)
                    if (t >= c.start - 1e-6 && t <= (c.end ?? D) + 1e-6)
                        (c.points ||= []).push({ t: t - c.start, v: c.now });
            }
            for (const c of clips) {
                delete c.el.volume;
                if (c.points?.every((p) => Math.abs(p.v - c.volume) < 1e-4)) delete c.points;
            }
            L.seek(0);
        }
        const groups = [...document.querySelectorAll("hf-audio-group")].map((el) => ({
            id: el.id,
            volume: num(el, "data-volume", 1),
            effects: el.getAttribute("data-fx-chain"),
            automation: el.getAttribute("data-automation"),
        }));
        return {
            clips: clips.map(({ el, now, ...c }) => c),
            groups,
            effects: root.getAttribute("data-fx-chain"), // of everything together
        };
    };

    // HyperFrames lays out the page before it renders: the root clips, and every timed element directly inside it is
    // positioned (so its z-index counts) and gets a size if it has none. Pages rely on this without knowing it.
    const layOut = () => {
        const px = (el, name) => (num(el, name, 0) > 0 ? num(el, name, 0) + "px" : null),
            w = px(root, "data-width"),
            h = px(root, "data-height");
        root.style.position ||= "relative";
        root.style.overflow = "hidden";
        for (const el of [root, document.documentElement, document.body]) {
            if (w) el.style.width = w;
            if (h) el.style.height = h;
        }
        if (w) root.style.setProperty("--comp-width", w);
        if (h) root.style.setProperty("--comp-height", h);
        const timed = [...root.children].filter(
            (el) => el.hasAttribute("data-start") && !/^(script|style|link|meta)$/i.test(el.tagName),
        );
        const hidden = timed
            .filter((el) => el.style.display === "none")
            .map((el) => [el, el.style.getPropertyPriority("display")]);
        for (const [el] of hidden) el.style.removeProperty("display"); // a hidden element has no size to read
        for (const el of timed) {
            const now = css(el);
            if (now.position !== "absolute" && now.position !== "fixed") el.style.position = "absolute";
            if (el.tagName === "AUDIO") continue;
            const picture = /^(img|video)$/i.test(el.tagName);
            for (const side of ["width", "height"]) {
                if (el.style[side]) continue;
                const given = px(el, "data-" + side);
                if (given ? now[side] === "0px" || now[side] === "auto" : !picture && now[side] === "0px")
                    el.style[side] = given || "100%";
            }
        }
        for (const [el, priority] of hidden) el.style.setProperty("display", "none", priority);
    };

    L.begin = () => {
        root = document.querySelector("[data-composition-id]");
        layOut();
        absoluteTimes();
        D = num(root, "data-duration", 0);
        if (!D) {
            const tl = Object.values(window.__timelines || {})[0];
            D = tl ? tl.duration() : 0;
        }
        const vids = [...document.querySelectorAll("video")].map((v, i) => ({
            i,
            src: v.currentSrc || v.src || v.querySelector("source")?.src || "",
            start: num(v, "data-start", 0),
            grade: v.dataset.viloGrade, // HyperFrames' colour grading, for a graded copy (grading.js)
        }));
        // GSAP animations that are not in a timeline of ours play by themselves, so they need the clock.
        const ours = new Set(timelines().keys()),
            all = window.gsap?.globalTimeline;
        const playing = all
            ?.getChildren(false)
            .some((a) => !ours.has(a) && !a.paused() && (a.totalDuration() > 0.01 || a.getChildren));
        return {
            playing: !!playing || !!window.__clock?.wanted,
            w: num(root, "data-width", 1080),
            h: num(root, "data-height", 1920),
            D,
            vids,
            hasTimeline: !!Object.keys(window.__timelines || {}).length,
            fps: root.getAttribute("data-fps"),
        };
    };

    /* ---------- matrices (3x3 row-major homographies, and DOMMatrix for 4x4) ---------- */
    const mul = (a, b) => {
        const r = new Array(9);
        for (let i = 0; i < 3; i++)
            for (let j = 0; j < 3; j++)
                r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
        return r;
    };
    const I3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const flat = (m) => [m.m11, m.m21, m.m41, m.m12, m.m22, m.m42, m.m14, m.m24, m.m44];
    const inv = (m) => {
        const [a, b, c, d, e, f, g, h, i] = m,
            A = e * i - f * h,
            B = f * g - d * i,
            C = d * h - e * g,
            t = 1 / (a * A + b * B + c * C);
        return [
            A * t,
            (c * h - b * i) * t,
            (b * f - c * e) * t,
            B * t,
            (a * i - c * g) * t,
            (c * d - a * f) * t,
            C * t,
            (b * g - a * h) * t,
            (a * e - b * d) * t,
        ];
    };
    const pt = (m, x, y) => {
        const w = m[6] * x + m[7] * y + m[8];
        return [(m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w, w];
    };
    const affine = (m) => Math.abs(m[6]) < 1e-9 && Math.abs(m[7]) < 1e-9;
    const scaleAt = (m, x, y) => {
        const p = pt(m, x, y),
            q = pt(m, x + 0.5, y),
            r = pt(m, x, y + 0.5);
        return Math.sqrt(Math.abs((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]))) * 2;
    };
    const axisScale = (m, x, y) => {
        const p = pt(m, x, y),
            q = pt(m, x + 0.5, y),
            r = pt(m, x, y + 0.5);
        return 2 * Math.max(Math.hypot(q[0] - p[0], q[1] - p[1]), Math.hypot(r[0] - p[0], r[1] - p[1]));
    };
    const len = (s, size) => (s.endsWith("%") ? (parseFloat(s) / 100) * size : parseFloat(s));
    const lenOK = (s) => /^-?[\d.e+-]+(px|%)?$/.test(s);

    /* ---------- motion blur ---------- */
    let shutter = null; // { from, to: when it opens and closes, in frames; samples; points: moments to look at }
    const readShutter = () => {
        if (root.getAttribute("data-motion-blur") !== "on") return null;
        const read = (name, low, high) => {
            const v = parseFloat(root.getAttribute("data-motion-blur-" + name));
            return isFinite(v) ? Math.min(high, Math.max(low, v)) : null;
        };
        const angle = read("shutter", 0, 720) ?? 240,
            from = (read("phase", -360, 360) ?? -angle / 2) / 360,
            to = from + angle / 360;
        if (!angle) return null;
        // What scripts move is known for whole frames only, so there the neighbouring frames are used.
        const points = L.tape
            ? Array.from({ length: Math.ceil(to) - Math.floor(from) + 1 }, (_, i) => Math.floor(from) + i)
            : angle > 360
              ? [0, 1, 2, 3, 4].map((i) => from + ((to - from) * i) / 4)
              : [from, (from + to) / 2, to];
        const samples = read("samples", 2, 64);
        return { from, to, samples: samples && Math.round(samples), points: points.map((p) => +p.toFixed(9)) };
    };
    // poses[f]: the frame numbers (some of them moments) to look at for frame f, one for each of shutter.points
    let poses = [];

    /* ---------- analysis ---------- */
    const atomicTag = (el) => el instanceof SVGSVGElement || el.tagName === "CANVAS" || el.tagName === "IFRAME";
    const SKIP = new Set([
        "SCRIPT",
        "STYLE",
        "AUDIO",
        "TEMPLATE",
        "LINK",
        "META",
        "SOURCE",
        "TRACK",
        "BR",
        "NOSCRIPT",
        "HF-AUDIO-GROUP",
    ]);
    let els = [],
        info = new Map(),
        touched = new Map();
    const nameOf = (el) =>
        el.id
            ? "#" + el.id
            : el.tagName.toLowerCase() +
              (typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\s+/)[0] : "") +
              (el.closest("[id]") && el.closest("[id]") !== el ? " in #" + el.closest("[id]").id : "");

    // Shadow roots: those that clock.js saw made, and open ones made before it ran.
    const shadowRoots = () => {
        const all = new Set(window.__clock?.shadows?.values() ?? []);
        for (const el of document.querySelectorAll("*")) if (el.shadowRoot) all.add(el.shadowRoot);
        for (const r of [...all]) for (const el of r.querySelectorAll("*")) if (el.shadowRoot) all.add(el.shadowRoot);
        return [...all];
    };
    const shadowOf = (el) => window.__clock?.shadows?.get(el) ?? el.shadowRoot;
    /** What a shadow root shows now: its markup, inline styles, and where its animations are. */
    const shadowState = (r) => {
        let s = r.innerHTML;
        for (const a of r.getAnimations?.() ?? []) s += "@" + a.effect?.getComputedTiming().progress;
        for (const el of r.querySelectorAll("*")) {
            const inner = shadowOf(el);
            if (inner) s += "[" + shadowState(inner) + "]";
        }
        return s;
    };

    // The clock and the styles that showing a frame needs. L.analyse builds on it.
    const prepare = (o) => {
        ({ fps, start: t0, frames: N, w: W, h: H } = o);
        const st = document.createElement("style");
        st.textContent = `hf-audio-group{display:none!important}*,*::before,*::after{transition:none!important}
  html.lyr--neu [lyr-t]{transform:matrix(1,0,0,1,0,0)!important;translate:none!important;rotate:none!important;scale:none!important;will-change:auto!important}
  html.lyr--neu [lyr-g]{opacity:1!important;isolation:isolate!important;filter:none!important;clip-path:none!important;mask:none!important;-webkit-mask:none!important;backdrop-filter:none!important;-webkit-backdrop-filter:none!important;mix-blend-mode:normal!important;will-change:auto!important}
  html.lyr--neu [lyr-c]{overflow:clip!important;overflow-clip-margin:20000px!important;contain:none!important}
  html.lyr--neu [lyr-cf]{min-width:0;min-height:0}
  html.lyr--neu [lyr-cb]{display:flow-root!important}
  html.lyr--cap body *{visibility:hidden!important}
  html.lyr--cap [lyr-on]{visibility:visible!important}
  html.lyr--cap [lyr-on=atom] *{visibility:inherit!important}
  html.lyr--cap:not(.lyr--bg),html.lyr--cap:not(.lyr--bg) body{background:transparent!important}
  html.lyr--cap [lyr-matte]{visibility:visible!important;background:#000!important;color:transparent!important;border-color:#000!important;border-image:none!important;box-shadow:none!important;outline:none!important;text-shadow:none!important;opacity:1!important;filter:none!important}`;
        document.head.append(st);
        // timed elements
        const tm = new Map();
        for (const el of document.querySelectorAll("[data-start]")) {
            if (el === root || el.tagName === "AUDIO" || SKIP.has(el.tagName)) continue;
            const s = num(el, "data-start", 0),
                video = el.tagName === "VIDEO",
                d = num(el, "data-duration", null),
                e = num(el, "data-end", null);
            tm.set(el, { el, video, start: snap(s), end: snap(e ?? (d != null ? s + d : D)) });
        }
        for (const v of document.querySelectorAll("video"))
            if (!tm.has(v)) tm.set(v, { el: v, video: true, start: 0, end: D });
        for (const c of tm.values())
            for (let p = c.el.parentElement; p; p = p.parentElement)
                if (tm.has(p)) {
                    c.parent = tm.get(p);
                    break;
                }
        timed = [...tm.values()];
        return tm;
    };
    // For a second browser that only takes screenshots of whole frames.
    L.follow = async (o) => {
        L.begin();
        await L.play?.(o);
        prepare(o);
        L.seek(0.001);
        L.seek(0);
    };

    L.analyse = (o) => {
        const tm = prepare(o);
        // pass 1: which elements does the timeline change at all?
        const mo = new MutationObserver(() => {});
        const touch = (el, k) => {
            if (el && el.nodeType !== 1 && el.host) el = el.host; // a shadow root
            if (el && el.getRootNode() !== document && el.getRootNode().host) {
                // inside a shadow root: its host shows the change, as a picture of its own
                el = el.getRootNode().host;
                while (el.getRootNode() !== document && el.getRootNode().host) el = el.getRootNode().host;
                k = "kids";
            }
            if (!el || el.nodeType !== 1) return;
            let t = touched.get(el);
            if (!t) touched.set(el, (t = {}));
            t[k] = 1;
        };
        const take = () => {
            for (const r of mo.takeRecords()) {
                if (r.type === "attributes") {
                    touch(r.target, "attr");
                    if (
                        r.attributeName === "class" ||
                        (r.attributeName === "style" && /--/.test((r.oldValue || "") + r.target.getAttribute("style")))
                    )
                        touch(r.target, "deep");
                } else if (r.type === "characterData") touch(r.target.parentElement, "kids");
                else touch(r.target, "kids");
            }
        };
        L.seek(0.001);
        L.seek(0);
        const watch = {
            attributes: true,
            childList: true,
            characterData: true,
            subtree: true,
            attributeOldValue: true,
        };
        mo.observe(document.documentElement, watch);
        for (const r of shadowRoots()) mo.observe(r, watch);
        L.seek(frameTime(0));
        for (let f = 0; f < N; f++) {
            L.seek(frameTime(f));
            take();
        }
        L.seek(frameTime(0));
        take();
        applyVisibility(frameTime(0));
        mo.takeRecords();
        const animOf = new Map();
        for (const a of anims) {
            const e = a.effect && a.effect.target;
            if (!e) continue;
            touch(e, "attr");
            if (!animOf.has(e)) animOf.set(e, []);
            const props = new Set();
            for (const k of a.effect.getKeyframes())
                for (const p in k)
                    if (!["offset", "computedOffset", "easing", "composite"].includes(p))
                        props.add(p.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()));
            animOf.get(e).push({ a, content: !!a.effect.pseudoElement || [...props].some((p) => !isComp(p)) });
        }

        // element list; svg, canvas and elements whose children are rewritten count as one element
        const scrolled = window.__clock?.scrolled ?? new Set();
        const isAtom = (el) =>
            atomicTag(el) ||
            !!shadowOf(el) ||
            scrolled.has(el) ||
            (touched.get(el)?.kids && !el.querySelector("video") && el !== root && el !== document.body);
        const walk = (el, parent) => {
            if (SKIP.has(el.tagName)) return;
            const inf = { el, parent, atom: isAtom(el), kids: [], idx: els.length };
            info.set(el, inf);
            els.push(inf);
            parent && parent.kids.push(inf);
            if (!inf.atom) for (const c of el.children) walk(c, inf);
        };
        walk(document.body, null);
        const owner = (el) => {
            while (el && !info.has(el)) el = el.parentElement;
            return el;
        };
        const inner = new Map(); // atom -> touched things inside it
        const cand = new Set();
        // a CSS animation on something inside an svg changes the svg's picture
        for (const [el, list] of [...animOf]) {
            const o = owner(el);
            if (!o || o === el) continue;
            cand.add(o);
            animOf.set(o, [...(animOf.get(o) || []), ...list.map((a) => ({ ...a, content: true }))]);
        }
        // the whole page scrolled: every frame is drawn by Chrome
        if (scrolled.has(document.documentElement) || scrolled.has(document.body))
            touch(document.documentElement, "attr");
        const htmlTouched = touched.has(document.documentElement);
        for (const [el, k] of touched) {
            if (el === document.documentElement) {
                for (const e of els) cand.add(e.el);
                continue;
            }
            if (!el.isConnected) continue;
            const o = owner(el);
            if (!o) continue;
            cand.add(o);
            if (o !== el || k.kids) {
                if (!inner.has(o)) inner.set(o, new Set());
                inner.get(o).add(el);
            }
            if (k.deep) for (const e of els) if (el !== e.el && el.contains(e.el)) cand.add(e.el);
        }
        for (const c of timed) if (info.has(c.el)) cand.add(c.el);
        for (const e of els)
            if (e.el.tagName === "CANVAS" || e.el.tagName === "IFRAME" || shadowOf(e.el) || scrolled.has(e.el))
                cand.add(e.el);
        for (const e of els) e.static = {};

        // pass 2: read changing values
        const splitCss = (el) => {
            let c = "",
                l = "";
            for (const d of el.style.cssText.split(";")) {
                const i = d.indexOf(":");
                if (i < 0) continue;
                const p = d.slice(0, i).trim();
                if (isComp(p)) continue;
                if (LAYOUT.test(p)) l += d + ";";
                else c += d + ";";
            }
            return [c, l];
        };
        const attrs = (el) => {
            let s = "";
            for (const a of el.attributes)
                if (a.name !== "style" && !a.name.startsWith("lyr-")) s += a.name + "=" + a.value + " ";
            return s;
        };
        const read = (el) => {
            const c = css(el),
                r = new Array(READ.length);
            for (let i = 0; i < READ.length; i++) r[i] = c[READ[i]] || "";
            return r;
        };
        const candList = [...cand];
        for (const el of candList) info.get(el).fr = [];
        const layoutKey = [];
        const readFrame = (f) => {
            const t = frameTime(f);
            L.seek(t);
            applyVisibility(t);
            let lk = htmlTouched ? splitCss(document.documentElement).join() : "";
            for (const el of candList) {
                const e = info.get(el),
                    was = touched.has(el) || inner.has(el);
                let content = "",
                    layout = "";
                if (was) {
                    [content, layout] = splitCss(el);
                    content += attrs(el);
                }
                const inn = inner.get(el);
                if (inn) {
                    if (touched.get(el)?.kids) content += el.innerHTML;
                    else
                        for (const x of inn)
                            content +=
                                attrs(x) + (x.getAttribute("style") || "") + (touched.get(x).kids ? x.innerHTML : "");
                }
                const shadow = shadowOf(el);
                if (shadow) content += "%" + shadowState(shadow);
                if (scrolled.has(el)) content += "^" + el.scrollLeft + "," + el.scrollTop;
                // a page that draws on "hf-seek" draws its canvases anew for every frame
                if (el.tagName === "CANVAS" || el.tagName === "IFRAME")
                    content += "#" + (window.__clock?.hfSeek ? f : (L.canvasVersion?.(el) ?? f));
                for (const a of animOf.get(el) || [])
                    if (a.content) content += "@" + a.a.effect.getComputedTiming().progress;
                const v = read(el),
                    prev = e.fr[f - 1];
                if (prev && prev.content === content) content = prev.content; // share strings
                e.fr.push({ v: prev && prev.v.every((x, i) => x === v[i]) ? prev.v : v, content, layout });
                lk += e.idx + ":" + content + layout + v[18] + "|";
            }
            layoutKey.push(lk === layoutKey[f - 1] ? layoutKey[f - 1] : lk);
        };
        for (let f = 0; f < N; f++) readFrame(f);
        shutter = o.sharp ? null : readShutter();
        if (shutter) {
            const still = (f) =>
                [f - 1, f + 1].every(
                    (g) =>
                        g < 0 ||
                        g >= N ||
                        (layoutKey[g] === layoutKey[f] &&
                            candList.every((el) => info.get(el).fr[g].v === info.get(el).fr[f].v)),
                );
            const at = new Map();
            for (let f = 0; f < N; f++) {
                if (still(f)) continue;
                poses[f] = shutter.points.map((p) => {
                    const time = Math.max(0, f + p);
                    if (Number.isInteger(time) || L.tape) return Math.min(N - 1, Math.round(time));
                    if (!at.has(time)) {
                        at.set(time, N + moments.length);
                        moments.push(time);
                    }
                    return at.get(time);
                });
            }
            for (let i = 0; i < moments.length; i++) readFrame(N + i);
        }
        const htmlKey = htmlTouched ? layoutKey : null;
        // elements whose values really vary become nodes
        const nodes = new Set();
        for (const el of candList) {
            const e = info.get(el),
                a = e.fr[0];
            e.vary = e.fr.some((b) => b.v !== a.v || b.content !== a.content || b.layout !== a.layout);
            e.contentVaries = e.fr.some((b) => b.content !== a.content);
            if (e.vary) nodes.add(el);
        }
        for (const c of timed) if (info.has(c.el)) nodes.add(c.el);
        L.seek(frameTime(0));
        for (const c of timed) c.el.style.setProperty("visibility", "visible", "important"); // look past the clip windows
        for (const e of els) {
            e.cs = {};
            const c = css(e.el);
            for (const p of [
                "position",
                "display",
                "overflowX",
                "overflowY",
                "float",
                "contain",
                "isolation",
                "willChange",
                "visibility",
            ])
                e.cs[p] = c[p];
            e.base = e.fr ? null : read(e.el);
        }
        for (const c of timed) c.el.style.removeProperty("visibility");
        applyVisibility(frameTime(0));
        const val = (e, f) => (e.fr ? e.fr[f].v : e.base);
        const nonDefault = (v) =>
            v[0] !== "none" ||
            v[1] !== "none" ||
            v[2] !== "none" ||
            v[3] !== "none" ||
            v[4] !== "1" ||
            v[5] !== "none" ||
            v[6] !== "none" ||
            v[9] !== "none" ||
            v[11] !== "none" ||
            v[12] !== "normal" ||
            v[16] !== "none" ||
            v[14] === "preserve-3d" ||
            (v[24] && v[24] !== "none");
        for (const e of els) {
            const v = val(e, 0);
            if (v[12] !== "normal" || v[11] !== "none") {
                nodes.add(e.el);
                if (v[12] !== "normal")
                    for (let p = e.parent; p; p = p.parent) {
                        const pv = val(p, 0);
                        if (
                            nonDefault(pv) ||
                            pv[13] !== "auto" ||
                            p.cs.isolation === "isolate" ||
                            p.cs.position === "fixed"
                        ) {
                            if (p.el !== document.body) {
                                p.iso = true;
                                nodes.add(p.el);
                            }
                            break;
                        }
                    }
            }
        }
        for (const e of els)
            if (val(e, 0)[15] === "hidden")
                for (let p = e.parent; p; p = p.parent)
                    if (val(p, 0)[14] === "preserve-3d") {
                        nodes.add(e.el);
                        break;
                    }
        // Chrome does not apply the mask of a hidden element, and in a capture everything around the layer is hidden.
        for (const e of els) if (e.el.children.length && val(e, 0)[16] !== "none") nodes.add(e.el);
        const hasNode = new Set();
        for (const n of nodes) for (let p = n.parentElement; p; p = p.parentElement) hasNode.add(p);
        for (const e of els) if (hasNode.has(e.el) && !nodes.has(e.el) && nonDefault(val(e, 0))) nodes.add(e.el);
        const clips = (e) =>
            (e.cs.overflowX !== "visible" ||
                e.cs.overflowY !== "visible" ||
                /paint|strict|content/.test(e.cs.contain)) &&
            !(e.cs.display === "inline");
        for (const e of els) {
            e.node = nodes.has(e.el);
            e.inline = e.cs.display === "inline" && !["IMG", "VIDEO", "CANVAS", "svg", "IFRAME"].includes(e.el.tagName);
            const vs = e.fr ? [...new Set(e.fr.map((x) => x.v))] : [e.base];
            if (e.node) {
                e.everT =
                    vs.some(
                        (v) =>
                            v[0] !== "none" ||
                            v[1] !== "none" ||
                            v[2] !== "none" ||
                            v[3] !== "none" ||
                            v[5] !== "none" ||
                            v[9] !== "none" ||
                            v[11] !== "none",
                    ) && !e.inline;
                e.group = vs.some(nonDefault) || e.iso;
                if (e.everT) e.el.setAttribute("lyr-t", "");
                if (e.group) e.el.setAttribute("lyr-g", "");
                nodesList.push(e);
            }
            e.stacking =
                e.group ||
                nonDefault(vs[0]) ||
                e.cs.isolation === "isolate" ||
                e.cs.position === "fixed" ||
                e.cs.position === "sticky" ||
                /transform|opacity|filter/.test(e.cs.willChange) ||
                /paint|strict|content|layout/.test(e.cs.contain);
            e.clipper = e.parent && clips(e) && hasNode.has(e.el);
            if ((clips(e) && hasNode.has(e.el)) || !e.parent) {
                e.el.setAttribute("lyr-c", "");
                const pd = e.parent && css(e.el.parentElement).display;
                if (pd && /flex|grid/.test(pd)) e.el.setAttribute("lyr-cf", "");
                if (e.cs.display === "block" && e.parent) e.el.setAttribute("lyr-cb", "");
            }
            e.owner = e.node ? e : e.parent?.owner || null; // nearest node, self included
        }
        const bodyBad =
            (nodes.has(document.body) && els[0].fr && els[0].fr.some((x) => nonDefault(x.v))) ||
            nonDefault(val(els[0], 0));

        // paint order; when z-index values change, each stacking arrangement gets its own set of layers
        const zs = els.filter((e) => e.fr && e.fr.some((x) => x.v[13] !== e.fr[0].v[13])),
            zAt = Array.from({ length: N }, (_, f) => zs.map((e) => e.fr[f].v[13]).join());
        const variants = [...new Set(zAt)];
        let zf = 0;
        const order = [],
            fixedLike = (e) => e.el.tagName === "VIDEO" || e.cs.position !== "static";
        const paint = (ctx) => {
            order.push(ctx);
            const b = [],
                flow = [];
            let seq = 0;
            const go = (e, out) => {
                for (const k of e.kids) {
                    const z = val(k, zf)[13],
                        fl = /flex|grid/.test(e.cs.display),
                        zi = z !== "auto" && (fixedLike(k) || fl) ? +z : null;
                    if (k.stacking || fixedLike(k) || zi != null) {
                        const it = { z: zi || 0, seq: seq++, run: null };
                        b.push(it);
                        if (k.stacking || zi != null) it.run = () => paint(k);
                        else {
                            const sub = [k];
                            go(k, sub);
                            it.run = () => order.push(...sub);
                        }
                    } else {
                        out.push(k);
                        go(k, out);
                    }
                }
            };
            go(ctx, flow);
            b.sort((p, q) => p.z - q.z || p.seq - q.seq);
            for (const i of b) if (i.z < 0) i.run();
            order.push(...flow);
            for (const i of b) if (i.z >= 0) i.run();
        };

        // which elements paint something themselves?
        const paints = (e) => {
            if (e.el === document.body) return false;
            const el = e.el,
                c = css(el);
            if (
                e.atom ||
                ["IMG", "INPUT", "TEXTAREA", "SELECT", "BUTTON", "HR", "PROGRESS", "METER", "OBJECT", "EMBED"].includes(
                    el.tagName,
                )
            )
                return true;
            if (e.fr && e.contentVaries) return true;
            for (const n of el.childNodes) if (n.nodeType === 3 && n.data.trim()) return true;
            if (
                c.backgroundImage !== "none" ||
                !clear(c.backgroundColor) ||
                c.boxShadow !== "none" ||
                (c.outlineStyle !== "none" && parseFloat(c.outlineWidth))
            )
                return true;
            for (const s of ["Top", "Right", "Bottom", "Left"])
                if (c[`border${s}Style`] !== "none" && parseFloat(c[`border${s}Width`])) return true;
            for (const p of ["::before", "::after"]) {
                const q = css(el, p);
                if (q.content !== "none" && q.content !== "normal") return true;
            }
            if (c.display === "list-item" && c.listStyleType !== "none") return true;
            return false;
        };
        const isBox = (e) => {
            const el = e.el,
                c = css(el);
            if (
                e.atom ||
                !["DIV", "SPAN", "I", "B", "HR", "P", "SECTION"].includes(el.tagName) ||
                (el.childNodes.length && el.textContent.trim()) ||
                el.children.length ||
                e.inline
            )
                return false;
            if (c.backgroundImage !== "none" || c.boxShadow !== "none" || c.outlineStyle !== "none") return false;
            for (const s of ["Top", "Right", "Bottom", "Left"]) if (parseFloat(c[`border${s}Width`])) return false;
            for (const p of ["::before", "::after"]) {
                const q = css(el, p);
                if (q.content !== "none" && q.content !== "normal") return false;
            }
            return /^rgba?\([\d., ]+\)$/.test(c.backgroundColor);
        };

        // build the layer tree: groups (effects) containing slices, footage and boxes
        const cbChainClips = (e, upto) => {
            // overflow clips between e and its group element, following containing blocks
            const out = [];
            let pos = e.el.tagName === "VIDEO" ? "absolute" : e.cs.position;
            for (let p = e.parent; p; p = p.parent) {
                const makes =
                    p.cs.position !== "static" ||
                    p.everT ||
                    val(p, 0)[0] !== "none" ||
                    val(p, 0)[9] !== "none" ||
                    val(p, 0)[5] !== "none";
                const fixedCB = p.everT || val(p, 0)[0] !== "none" || val(p, 0)[5] !== "none";
                const applies = pos === "absolute" ? makes : pos === "fixed" ? fixedCB : true;
                if (applies) {
                    if (p.clipper) out.push(p);
                    pos = p.cs.position;
                }
                if (p === upto) break;
            }
            return out;
        };
        const slices = [],
            trees = [],
            MAXZ = 8;
        const groupPath = (e) => {
            const r = [];
            for (let p = e; p; p = p.parent) if (p.node && p.group && p.parent) r.unshift(p);
            return r;
        };
        for (let vi = 0; vi < Math.min(MAXZ, variants.length); vi++) {
            zf = zAt.indexOf(variants[vi]);
            order.length = 0;
            if (!els[0].atom) paint(els[0]);
            const tree = { kids: [], el: null, vi };
            trees.push(tree);
            let stack = [tree];
            for (const e of order) {
                if (!e.parent) continue;
                const video = e.el.tagName === "VIDEO";
                if (!video && !paints(e)) continue;
                const path = groupPath(e);
                let d = 0;
                while (d < path.length && stack[d + 1] && stack[d + 1].e === path[d]) d++;
                stack.length = d + 1;
                for (; d < path.length; d++) {
                    const up = stack[d],
                        g = { group: true, e: path[d], kids: [], clips: cbChainClips(path[d], up.e || null) };
                    up.kids.push(g);
                    stack.push(g);
                }
                const top = stack[stack.length - 1],
                    cl = path[path.length - 1] === e ? [] : cbChainClips(e, top.e || null),
                    last = top.kids[top.kids.length - 1];
                const own = e.owner,
                    kind = video ? "footage" : own === e && isBox(e) ? "box" : "picture";
                if (
                    kind === "picture" &&
                    last &&
                    last.kind === "picture" &&
                    last.owner === own &&
                    last.clips.length === cl.length &&
                    last.clips.every((c, i) => c === cl[i])
                ) {
                    last.members.push(e);
                    continue;
                }
                const s = {
                    kind,
                    owner: own,
                    members: [e],
                    clips: cl,
                    id: slices.length,
                    name: nameOf(e.el),
                    vi,
                    video: video ? [...document.querySelectorAll("video")].indexOf(e.el) : -1,
                    st: [],
                    pics: new Map(),
                };
                slices.push(s);
                top.kids.push(s);
            }
        }
        const mattes = []; // masks and clip shapes that are not written natively are captured as an alpha picture
        L.S = {
            val,
            nodes,
            slices,
            trees,
            treeAt: zAt.map((k) => variants.indexOf(k)),
            mattes,
            layoutKey,
            bodyBad,
            htmlTouched,
            tm,
        };
        // Listing the installed fonts takes Chrome a while. It can do that while the frames are recorded.
        const texts = slices.some(
            (s) =>
                s.kind === "picture" && s.members.some((m) => m.fr && m.contentVaries && m.el instanceof HTMLElement),
        );
        return { layers: slices.length, nodes: nodes.size, texts };
    };

    /* ---------- per-frame values ---------- */
    const parseFilter = (s) => {
        // -> list or null if unsupported
        if (!s || s === "none") return [];
        const out = [];
        const re = /([a-z-]+)\(((?:[^()]|\([^()]*\))*)\)/g;
        let m;
        if (/url\(/.test(s)) return null;
        while ((m = re.exec(s))) {
            const n = m[1],
                a = m[2];
            if (n === "blur") {
                const v = parseFloat(a) || 0;
                if (v > 0) out.push(["blur", v]);
            } else if (n === "drop-shadow") {
                const c = /(rgba?\([^)]*\))/.exec(a),
                    r = a
                        .replace(/[a-z]+\([^)]*\)/, "")
                        .trim()
                        .split(/\s+/)
                        .map(parseFloat);
                if (!c) return null;
                const k = c[1].match(/[\d.]+/g).map(Number);
                out.push(["shadow", r[0], r[1], r[2] || 0, k[0], k[1], k[2], k[3] ?? 1]);
            } else if (n === "hue-rotate") {
                const v = parseFloat(a) * (/rad$/.test(a) ? 180 / Math.PI : /turn$/.test(a) ? 360 : 1);
                if (v) out.push([n, v]);
            } else if (["brightness", "contrast", "saturate", "grayscale", "sepia", "invert", "opacity"].includes(n)) {
                const v = a.endsWith("%") ? parseFloat(a) / 100 : parseFloat(a),
                    id = ["brightness", "contrast", "saturate", "opacity"].includes(n) ? 1 : 0;
                if (v !== id) out.push([n, v]);
            } else return null;
        }
        return out;
    };
    const colorMatrix = (n, v) => {
        // 3x4 on 0..1 RGB, as in the filter-effects specification
        const g = (s) => [
            0.213 + 0.787 * s,
            0.715 - 0.715 * s,
            0.072 - 0.072 * s,
            0,
            0.213 - 0.213 * s,
            0.715 + 0.285 * s,
            0.072 - 0.072 * s,
            0,
            0.213 - 0.213 * s,
            0.715 - 0.715 * s,
            0.072 + 0.928 * s,
            0,
        ];
        if (n === "brightness") return [v, 0, 0, 0, 0, v, 0, 0, 0, 0, v, 0];
        if (n === "contrast") {
            const o = 0.5 - 0.5 * v;
            return [v, 0, 0, o, 0, v, 0, o, 0, 0, v, o];
        }
        if (n === "invert") {
            v = Math.min(1, v);
            const k = 1 - 2 * v;
            return [k, 0, 0, v, 0, k, 0, v, 0, 0, k, v];
        }
        if (n === "saturate") return g(v);
        if (n === "grayscale") {
            const s = 1 - Math.min(1, v);
            return [
                0.2126 + 0.7874 * s,
                0.7152 - 0.7152 * s,
                0.0722 - 0.0722 * s,
                0,
                0.2126 - 0.2126 * s,
                0.7152 + 0.2848 * s,
                0.0722 - 0.0722 * s,
                0,
                0.2126 - 0.2126 * s,
                0.7152 - 0.7152 * s,
                0.0722 + 0.9278 * s,
                0,
            ];
        }
        if (n === "sepia") {
            const s = 1 - Math.min(1, v);
            return [
                0.393 + 0.607 * s,
                0.769 - 0.769 * s,
                0.189 - 0.189 * s,
                0,
                0.349 - 0.349 * s,
                0.686 + 0.314 * s,
                0.168 - 0.168 * s,
                0,
                0.272 - 0.272 * s,
                0.534 - 0.534 * s,
                0.131 + 0.869 * s,
                0,
            ];
        }
        const a = (v * Math.PI) / 180,
            c = Math.cos(a),
            s = Math.sin(a);
        return [
            0.213 + c * 0.787 - s * 0.213,
            0.715 - c * 0.715 - s * 0.715,
            0.072 - c * 0.072 + s * 0.928,
            0,
            0.213 - c * 0.213 + s * 0.143,
            0.715 + c * 0.285 + s * 0.14,
            0.072 - c * 0.072 - s * 0.283,
            0,
            0.213 - c * 0.213 - s * 0.787,
            0.715 - c * 0.715 + s * 0.715,
            0.072 + c * 0.928 + s * 0.072,
            0,
        ];
    };
    const radii = (v, i, w, h) => {
        const r = [];
        for (let k = 0; k < 4; k++) {
            const p = v[i + k].split(" ");
            r.push(len(p[0], w), len(p[1] || p[0], h));
        }
        return fitR(r, w, h);
    };
    const fitR = (r, w, h) => {
        const f = Math.min(
            1,
            w / (r[0] + r[2] || 1e-9),
            w / (r[4] + r[6] || 1e-9),
            h / (r[1] + r[7] || 1e-9),
            h / (r[3] + r[5] || 1e-9),
        );
        return f < 1 ? r.map((x) => x * f) : r;
    };
    const parseClip = (s, r) => {
        // -> shape in neutral space, or null
        const m = /^(inset|circle|ellipse|polygon)\((.*)\)$/.exec(
            s.replace(/ (border-box|padding-box|content-box)$/, ""),
        );
        if (!m || /calc|var|min|max/.test(m[2])) return null;
        const a = m[2];
        if (m[1] === "polygon") {
            const p = a
                .replace(/^(nonzero|evenodd),\s*/, "")
                .split(",")
                .map((q) => q.trim().split(/\s+/));
            if (p.length > 24 || p.some((q) => q.length !== 2 || !q.every(lenOK))) return null;
            return ["p", p.length, ...p.flatMap((q) => [r[0] + len(q[0], r[2]), r[1] + len(q[1], r[3])])];
        }
        if (m[1] === "inset") {
            const [i, rd] = a.split(" round "),
                p = i.trim().split(/\s+/);
            if (!p.every(lenOK)) return null;
            const t = p[0],
                R = p[1] ?? t,
                b = p[2] ?? t,
                l = p[3] ?? R;
            const y = len(t, r[3]),
                x = len(l, r[2]),
                w = Math.max(0, r[2] - x - len(R, r[2])),
                h = Math.max(0, r[3] - y - len(b, r[3]));
            let q = [0, 0, 0, 0, 0, 0, 0, 0];
            if (rd) {
                const [hx, hy] = rd.split("/").map((z) => z.trim().split(/\s+/));
                if (![...hx, ...(hy || [])].every(lenOK)) return null;
                const four = (z) => [z[0], z[1] ?? z[0], z[2] ?? z[0], z[3] ?? z[1] ?? z[0]],
                    A = four(hx),
                    B = four(hy || hx);
                q = A.flatMap((z, k) => [len(z, r[2]), len(B[k], r[3])]);
            }
            return ["r", r[0] + x, r[1] + y, w, h, ...fitR(q, w, h)];
        }
        const [sz, at] = a.split(/\s*at\s+/),
            c = (at || "50% 50%").split(/\s+/);
        if (c.length !== 2 || !c.every(lenOK)) return null;
        const cx = len(c[0], r[2]),
            cy = len(c[1], r[3]),
            z = sz.trim() ? sz.trim().split(/\s+/) : [];
        const side = (s, p, S) =>
            s === "farthest-side" ? Math.max(p, S - p) : s === "closest-side" || !s ? Math.min(p, S - p) : null;
        if (m[1] === "circle") {
            const s = z[0];
            let R =
                s && lenOK(s)
                    ? s.endsWith("%")
                        ? ((parseFloat(s) / 100) * Math.hypot(r[2], r[3])) / Math.SQRT2
                        : parseFloat(s)
                    : s === "farthest-side"
                      ? Math.max(side(s, cx, r[2]), side(s, cy, r[3]))
                      : !s || s === "closest-side"
                        ? Math.min(side(s, cx, r[2]), side(s, cy, r[3]))
                        : null;
            return R == null ? null : ["e", r[0] + cx, r[1] + cy, R, R];
        }
        const rx = z[0] && lenOK(z[0]) ? len(z[0], r[2]) : side(z[0], cx, r[2]),
            ry = z[1] && lenOK(z[1]) ? len(z[1], r[3]) : side(z[1], cy, r[3]);
        return rx == null || ry == null ? null : ["e", r[0] + cx, r[1] + cy, rx, ry];
    };
    const BLENDS = new Set([
        "normal",
        "multiply",
        "screen",
        "overlay",
        "darken",
        "lighten",
        "color-dodge",
        "color-burn",
        "hard-light",
        "soft-light",
        "difference",
        "exclusion",
        "plus-lighter",
    ]);

    const inkPad = (el, pseudo) => {
        const c = css(el, pseudo);
        let p = 0;
        const f = parseFloat(c.fontSize) || 0;
        if (!pseudo && [...el.childNodes].some((n) => n.nodeType === 3 && n.data.trim())) p = f * 0.4;
        const shadow = (s, spread) => {
            if (!s || s === "none") return;
            for (const q of s.split(/,(?![^(]*\))/)) {
                if (/inset/.test(q)) continue;
                const n = q.replace(/[a-z]+\([^)]*\)/g, "").match(/-?[\d.]+px/g) || [];
                const v = n.map(parseFloat);
                p = Math.max(
                    p,
                    Math.max(Math.abs(v[0] || 0), Math.abs(v[1] || 0)) +
                        1.6 * (v[2] || 0) +
                        (spread ? Math.max(0, v[3] || 0) : 0) +
                        (spread ? 2 : f * 0.4),
                );
            }
        };
        shadow(c.boxShadow, true);
        shadow(c.textShadow, false);
        if (c.outlineStyle !== "none") p = Math.max(p, parseFloat(c.outlineWidth) + parseFloat(c.outlineOffset) + 2);
        p += parseFloat(c.webkitTextStrokeWidth) || 0;
        for (const q of parseFilter(c.filter) || [])
            p +=
                q[0] === "blur"
                    ? 3 * q[1]
                    : q[0] === "shadow"
                      ? Math.max(Math.abs(q[1]), Math.abs(q[2])) + 3 * q[3]
                      : 0;
        return p;
    };
    const measure = (members) => {
        // ink bounds in neutral space
        let b = [1e9, 1e9, -1e9, -1e9];
        const add = (r, p) => {
            if (r.width <= 0 && r.height <= 0) return;
            b = [
                Math.min(b[0], r.left - p),
                Math.min(b[1], r.top - p),
                Math.max(b[2], r.right + p),
                Math.max(b[3], r.bottom + p),
            ];
        };
        for (const e of members) {
            const el = e.el,
                p = inkPad(el);
            let anc = 0;
            for (let a = e.parent; a && !a.node; a = a.parent) if (val0(a)[5] !== "none") anc += inkPad(a.el);
            add(el.getBoundingClientRect(), p + anc);
            const rg = document.createRange();
            if (e.atom && !(el instanceof SVGElement)) {
                rg.selectNodeContents(el);
                for (const r of rg.getClientRects()) add(r, p + anc);
            }
            for (const n of el.childNodes)
                if (n.nodeType === 3 && n.data.trim()) {
                    rg.selectNodeContents(n);
                    for (const r of rg.getClientRects()) add(r, p + anc);
                }
            if (el instanceof SVGSVGElement && css(el).overflow !== "hidden")
                for (const k of el.querySelectorAll("*"))
                    if (k.getBBox) {
                        const sc = el.getScreenCTM?.()?.a || 1;
                        add(k.getBoundingClientRect(), (parseFloat(css(k).strokeWidth) || 0) * sc + 2);
                    }
            for (const ps of ["::before", "::after"]) {
                const c = css(el, ps);
                if (c.content === "none" || c.content === "normal") continue;
                const pp = inkPad(el, ps),
                    r = el.getBoundingClientRect(),
                    w = parseFloat(c.width) || 0,
                    h = parseFloat(c.height) || 0;
                if (c.position === "absolute" || c.position === "fixed") {
                    let q = el;
                    while (q !== root && css(q).position === "static" && css(q).transform === "none" && q.parentElement)
                        q = q.parentElement;
                    const cb = c.position === "fixed" ? { left: 0, top: 0 } : q.getBoundingClientRect(),
                        g =
                            c.transform === "none"
                                ? 0
                                : Math.hypot(w, h) * (new DOMMatrix(c.transform).a > 1.5 ? 2 : 0.7) +
                                  Math.max(
                                      Math.abs(new DOMMatrix(c.transform).e),
                                      Math.abs(new DOMMatrix(c.transform).f),
                                  ),
                        x = cb.left + (parseFloat(c.left) || 0),
                        y = cb.top + (parseFloat(c.top) || 0);
                    add({ left: x, top: y, right: x + w, bottom: y + h, width: w || 1, height: h || 1 }, pp + g);
                } else add({ left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: 1, height: 1 }, pp + 4);
            }
        }
        return b[2] < b[0] ? null : [Math.floor(b[0]), Math.floor(b[1]), Math.ceil(b[2]), Math.ceil(b[3])];
    };
    let val0;

    /* ---------- text and SVG shapes the native programs can draw themselves ---------- */
    // Returns what is needed to draw the members without Chrome, or null when something about them is not covered.
    // Runs in neutral space, at the frame whose state is wanted.
    const CHARS =
        /^[ -~\u00a1-\u00ac\u00ae-\u024f\u0370-\u0373\u0386-\u052f\u2010-\u2015\u2018-\u201e\u2020-\u2022\u2026\u2030\u2032\u2033\u2039\u203a\u20a0-\u20bf\u2122\u2190-\u2193\u2212]+$/;
    const rgba = (c) => {
        const m = /^rgba?\(([\d.]+), ([\d.]+), ([\d.]+)(?:, ([\d.]+))?\)$/.exec(c);
        return m && [+m[1], +m[2], +m[3], +(m[4] ?? 1)];
    };
    const px = (v) => (/^-?[\d.e-]+px$/.test(v) ? parseFloat(v) : NaN);
    const plainEffects = (c) =>
        c.filter === "none" && c.clipPath === "none" && c.maskImage === "none" && c.mixBlendMode === "normal";
    const baselines = new Map(); // font and size -> from the top of the text to its baseline
    let ruler;
    const baseline = (c, font) => {
        const key = [font, c.fontSize, c.textRendering].join();
        if (!baselines.has(key)) {
            if (!ruler) {
                ruler = document.createElement("div");
                ruler.append("x", document.createElement("i"));
                ruler.style.cssText = "all:initial;position:absolute;left:0;top:0;white-space:nowrap";
                ruler.lastChild.style.cssText = "all:initial;display:inline-block;width:0;height:0";
                document.body.append(ruler);
            }
            // On Linux, Chrome moves the baseline by a pixel for some values of text-rendering.
            for (const k of ["fontFamily", "fontWeight", "fontStyle", "fontStretch", "fontSize", "textRendering"])
                ruler.style[k] = c[k];
            const range = document.createRange();
            range.selectNodeContents(ruler.firstChild);
            baselines.set(key, ruler.lastChild.getBoundingClientRect().bottom - range.getBoundingClientRect().top);
        }
        return baselines.get(key);
    };
    const NORMAL = [
        "fontVariationSettings",
        "fontFeatureSettings",
        "fontVariantLigatures",
        "fontVariantCaps",
        "fontVariantNumeric",
        "fontVariantEastAsian",
        "fontVariantAlternates",
        "fontVariantPosition",
    ];
    // text-shadow as [dx, dy, sigma, rgba], top shadow first; null when the native programs cannot draw it.
    const textShadows = (s) => {
        if (s === "none") return [];
        if (!drawRich) return null;
        const out = [];
        for (const q of s.split(/,(?![^(]*\))/)) {
            const m = /^\s*(rgba?\([^)]*\))\s+(-?[\d.]+)px\s+(-?[\d.]+)px(?:\s+([\d.]+)px)?\s*$/.exec(q),
                color = m && rgba(m[1]);
            if (!color) return null;
            out.push([+m[2], +m[3], (+m[4] || 0) / 2, color]);
        }
        return out;
    };
    // why a layer is not drawn from outlines, by the number of the check that refused it (VILO_RENDER_DEBUG=outlines)
    const no = (why) => {
        L.whyNot[why] = (L.whyNot[why] ?? 0) + 1;
        return null;
    };
    L.whyNot = {};
    const describeText = (el) => {
        const c = css(el),
            texts = [...el.childNodes].filter((n) => n.nodeType === 3 && n.data.trim());
        if (el.children.length || texts.length !== 1) return no("text 1");
        for (const s of ["Top", "Right", "Bottom", "Left"])
            if (c[`border${s}Style`] !== "none" && parseFloat(c[`border${s}Width`])) return no("text 2");
        if (
            !clear(c.backgroundColor) ||
            c.backgroundImage !== "none" ||
            c.boxShadow !== "none" ||
            !textShadows(c.textShadow) ||
            (c.outlineStyle !== "none" && parseFloat(c.outlineWidth)) ||
            parseFloat(c.webkitTextStrokeWidth) ||
            c.display === "list-item" ||
            c.direction !== "ltr" ||
            c.writingMode !== "horizontal-tb" ||
            c.webkitTextSecurity !== "none" ||
            (c.textEmphasisStyle || "none") !== "none" ||
            (c.fontSizeAdjust || "none") !== "none" ||
            parseFloat(c.wordSpacing) ||
            NORMAL.some((k) => c[k] && c[k] !== "normal")
        )
            return no("text 3");
        for (let p = el; p; p = p.parentElement) if (css(p).textDecorationLine !== "none") return no("text 4");
        for (const ps of ["::before", "::after"]) {
            const q = css(el, ps).content;
            if (q !== "none" && q !== "normal") return no("text 5");
        }
        for (const ps of ["::first-letter", "::first-line"]) {
            const q = css(el, ps);
            if (["fontSize", "color", "fontWeight", "fontFamily"].some((k) => q[k] !== c[k])) return no("text 6");
        }
        const color = rgba(c.webkitTextFillColor),
            spacing = c.letterSpacing === "normal" ? 0 : px(c.letterSpacing),
            range = document.createRange();
        let text = texts[0].data;
        if (/^(normal|nowrap)$/.test(c.whiteSpace)) text = text.replace(/[ \t\r\n]+/g, " ").trim();
        if (c.textTransform === "uppercase") text = text.toUpperCase();
        else if (c.textTransform === "lowercase") text = text.toLowerCase();
        else if (c.textTransform !== "none") return no("text 7");
        range.selectNodeContents(texts[0]);
        const rects = range.getClientRects();
        if (!color || isNaN(spacing) || rects.length !== 1 || !CHARS.test(text)) return no("text 8");
        const font = [c.fontFamily, c.fontWeight, c.fontStyle, c.fontStretch].join("|");
        return {
            text,
            color,
            font,
            weight: +c.fontWeight,
            italic: c.fontStyle !== "normal",
            size: parseFloat(c.fontSize),
            spacing,
            x: rects[0].left,
            y: rects[0].top + baseline(c, font),
            width: rects[0].width,
            shadows: textShadows(c.textShadow),
        };
    };
    const n4 = (x) => +x.toFixed(4);
    const ellipse = (x, y, a, b) =>
        `M${x + a} ${y}A${a} ${b} 0 0 1 ${x} ${y + b}A${a} ${b} 0 0 1 ${x - a} ${y}A${a} ${b} 0 0 1 ${x} ${y - b}A${a} ${b} 0 0 1 ${x + a} ${y}Z`;
    const pathOf = (k, c) => {
        const v = (name) => k[name].baseVal.value;
        switch (k.tagName) {
            case "path":
                return /^path\("([^"]*)"\)$/.exec(c.d)?.[1] ?? null;
            case "line":
                return `M${v("x1")} ${v("y1")}L${v("x2")} ${v("y2")}`;
            case "polyline":
            case "polygon": {
                const p = [...k.points].map((q) => `${q.x} ${q.y}`);
                return p.length > 1 ? `M${p.join("L")}${k.tagName === "polygon" ? "Z" : ""}` : "";
            }
            case "circle":
                return ellipse(px(c.cx), px(c.cy), px(c.r), px(c.r));
            case "ellipse":
                return ellipse(px(c.cx), px(c.cy), px(c.rx), px(c.ry));
            case "rect": {
                const [x, y, w, h] = [c.x, c.y, c.width, c.height].map(px);
                let a = px(c.rx),
                    b = px(c.ry);
                if (isNaN(a) && isNaN(b)) a = b = 0;
                a = Math.min(isNaN(a) ? b : a, w / 2);
                b = Math.min(isNaN(b) ? a : b, h / 2);
                if (!(w > 0 && h > 0)) return "";
                if (!a || !b) return `M${x} ${y}H${x + w}V${y + h}H${x}Z`;
                const q = (X, Y) => `A${a} ${b} 0 0 1 ${X} ${Y}`;
                return `M${x + a} ${y}H${x + w - a}${q(x + w, y + b)}V${y + h - b}${q(x + w - a, y + h)}H${x + a}${q(x, y + h - b)}V${y + b}${q(x + a, y)}Z`;
            }
        }
        return null;
    };
    // A paint that is a linear gradient: its end points in the user space of `k`, and its stops as [offset, r, g, b, a].
    // false when the paint is a plain colour, null when the native programs cannot draw it.
    const gradientOf = (paint, k) => {
        if (!/^url\(/.test(paint)) return false;
        if (!drawRich) return null;
        const id = /#([^"')]+)["']?\)/.exec(paint)?.[1],
            g = id && document.getElementById(decodeURIComponent(id));
        if (!(g instanceof SVGLinearGradientElement) || g.hasAttribute("href") || g.hasAttribute("xlink:href"))
            return null;
        if (g.gradientTransform.baseVal.numberOfItems || g.spreadMethod.baseVal !== 1) return null; // pad only
        const v = (n) => g[n].animVal,
            user = g.gradientUnits.baseVal === 1;
        // in a bounding box, 100% and 1 are the same; other units are not
        const fraction = (n) =>
            v(n).unitType === SVGLength.SVG_LENGTHTYPE_NUMBER
                ? v(n).valueInSpecifiedUnits
                : v(n).unitType === SVGLength.SVG_LENGTHTYPE_PERCENTAGE
                  ? v(n).valueInSpecifiedUnits / 100
                  : NaN;
        let [x1, y1, x2, y2] = ["x1", "y1", "x2", "y2"].map((n) => (user ? v(n).value : fraction(n)));
        if ([x1, y1, x2, y2].some(isNaN)) return null;
        if (!user) {
            const b = k.getBBox();
            if (!(b.width > 0 && b.height > 0)) return null;
            [x1, x2] = [x1, x2].map((t) => b.x + t * b.width);
            [y1, y2] = [y1, y2].map((t) => b.y + t * b.height);
        }
        const stops = [];
        let last = 0;
        for (const st of g.querySelectorAll(":scope > stop")) {
            const c = css(st),
                color = rgba(c.stopColor);
            if (!color) return null;
            last = Math.min(1, Math.max(last, st.offset.animVal));
            stops.push([last, ...color.slice(0, 3), color[3] * +c.stopOpacity]);
        }
        return stops.length ? { p: [x1, y1, x2, y2], stops } : null;
    };
    const describeSvg = (svg) => {
        const c = css(svg),
            r = svg.getBoundingClientRect(),
            out = [];
        if (!clear(c.backgroundColor) || c.backgroundImage !== "none" || c.boxShadow !== "none") return null;
        if (c.outlineStyle !== "none" && parseFloat(c.outlineWidth)) return null;
        for (const s of ["Top", "Right", "Bottom", "Left"])
            if (parseFloat(c[`border${s}Width`]) || parseFloat(c[`padding${s}`])) return null;
        if (["TopLeft", "TopRight", "BottomRight", "BottomLeft"].some((k) => parseFloat(c[`border${k}Radius`])))
            return null;
        // <g clip-path="url(#id)"> with one upright rectangle inside, which Lottie puts around everything
        const clipped = (g, value, clip) => {
            const id = /^url\("?#([^")]+)"?\)$/.exec(value)?.[1],
                shape = id && document.getElementById(id),
                rect = shape?.firstElementChild,
                m = g.getScreenCTM();
            if (shape?.tagName !== "clipPath" || shape.children.length !== 1 || rect?.tagName !== "rect" || !m)
                return null;
            if (m.b || m.c || shape.clipPathUnits.baseVal !== 1 || css(shape).transform !== "none") return null;
            const s = css(rect),
                [x, y, w, h] = [s.x, s.y, s.width, s.height].map(px);
            if (s.transform !== "none" || parseFloat(s.rx) || parseFloat(s.ry) || isNaN(x + y + w + h)) return null;
            const box = [m.a * x + m.e, m.d * y + m.f, m.a * (x + w) + m.e, m.d * (y + h) + m.f];
            return clip.map((v, i) => (i < 2 ? Math.max(v, box[i]) : Math.min(v, box[i])));
        };
        const apart = (els) => {
            const all = els.map((k) => k.getBoundingClientRect());
            return all.every((a, i) =>
                all
                    .slice(i + 1)
                    .every(
                        (b) =>
                            a.right + 2 < b.left ||
                            b.right + 2 < a.left ||
                            a.bottom + 2 < b.top ||
                            b.bottom + 2 < a.top,
                    ),
            );
        };
        const go = (parent, clip, alpha) => {
            for (const k of parent.children) {
                if (/^(title|desc|metadata|style|defs|script)$/.test(k.tagName)) continue;
                const s = css(k),
                    o = +s.opacity * alpha;
                if (s.display === "none" || o === 0) continue;
                if (k.tagName === "g") {
                    const inside = s.clipPath === "none" ? clip : clipped(k, s.clipPath, clip);
                    if (!inside || s.filter !== "none" || s.maskImage !== "none" || s.mixBlendMode !== "normal")
                        return false;
                    if (k.getAttribute("mask")) return false;
                    // A group fades as one picture, which is the same as fading its shapes when they do not overlap.
                    if (s.opacity !== "1") {
                        const shapes = [...k.querySelectorAll("*")].filter((q) => q instanceof SVGGeometryElement);
                        if (shapes.length > 1 && !apart(shapes)) return false;
                    }
                    if (!go(k, inside, o)) return false;
                    continue;
                }
                if (!plainEffects(s)) return false;
                if (s.visibility !== "visible") continue;
                const d = k instanceof SVGGeometryElement ? pathOf(k, s) : null,
                    m = k.getScreenCTM();
                if (
                    d === null ||
                    /NaN/.test(d) ||
                    !m ||
                    (s.paintOrder || "normal") !== "normal" ||
                    s.vectorEffect !== "none" ||
                    s.markerStart !== "none" ||
                    s.markerMid !== "none" ||
                    s.markerEnd !== "none"
                )
                    return false;
                const fillGrad = gradientOf(s.fill, k),
                    strokeGrad = gradientOf(s.stroke, k);
                if (fillGrad === null || strokeGrad === null) return false;
                const fill = s.fill === "none" ? null : fillGrad ? [0, 0, 0, 1] : rgba(s.fill),
                    stroke = s.stroke === "none" ? null : strokeGrad ? [0, 0, 0, 1] : rgba(s.stroke),
                    width = px(s.strokeWidth);
                if ((s.fill !== "none" && !fill) || (s.stroke !== "none" && (!stroke || isNaN(width)))) return false;
                const filled = fill && fill[3] * +s.fillOpacity > 0 && k.tagName !== "line",
                    stroked = stroke && width > 0 && stroke[3] * +s.strokeOpacity > 0;
                if (o < 1 && filled && stroked) return false;
                if (!d) continue;
                const base = { d, m: [m.a, m.c, m.b, m.d, m.e, m.f], clip };
                if (filled)
                    out.push({
                        ...base,
                        color: [...fill.slice(0, 3), fill[3] * s.fillOpacity * o],
                        gradient: fillGrad || undefined,
                        evenOdd: s.fillRule === "evenodd",
                    });
                if (stroked) {
                    let dash = [];
                    if (s.strokeDasharray !== "none") {
                        dash = s.strokeDasharray.split(/[, ]+/).map(px);
                        if (dash.some((x) => !(x > 0))) return false;
                    }
                    const given = k.pathLength.baseVal,
                        unit = k.hasAttribute("pathLength") && given > 0 ? k.getTotalLength() / given : 1,
                        offset = px(s.strokeDashoffset);
                    if (isNaN(offset) || !/^(butt|round|square)$/.test(s.strokeLinecap)) return false;
                    if (!/^(miter|round|bevel)$/.test(s.strokeLinejoin)) return false;
                    out.push({
                        ...base,
                        color: [...stroke.slice(0, 3), stroke[3] * s.strokeOpacity * o],
                        gradient: strokeGrad || undefined,
                        width,
                        cap: ["butt", "round", "square"].indexOf(s.strokeLinecap),
                        join: ["miter", "round", "bevel"].indexOf(s.strokeLinejoin),
                        miter: +s.strokeMiterlimit,
                        dash: dash.map((x) => x * unit),
                        offset: offset * unit,
                    });
                }
            }
            return true;
        };
        const box = c.overflowX === "visible" ? [-1e5, -1e5, 1e5, 1e5] : [r.left, r.top, r.right, r.bottom];
        return go(svg, box, 1) ? out : null;
    };
    const describe = (s) => {
        const out = [];
        for (const e of s.members) {
            const c = css(e.el);
            if (c.visibility !== "visible") return no("layer 1");
            for (let p = e; p && p !== s.owner; p = p.parent) {
                const q = css(p.el);
                if (!plainEffects(q) || +q.opacity !== 1) return no("layer 2");
                if (["transform", "translate", "rotate", "scale"].some((k) => q[k] !== "none")) return no("layer 3");
            }
            for (let p = e; p; p = p.parent) {
                const q = css(p.el);
                if (!(e.atom && p === e && e.el instanceof SVGSVGElement))
                    if ((q.overflowX !== "visible" || q.overflowY !== "visible") && !p.el.hasAttribute("lyr-c"))
                        return no("layer 4");
                if (p === s.owner) break;
            }
            if (e.el instanceof SVGSVGElement) {
                const shapes = describeSvg(e.el);
                if (!shapes) return no("layer 5");
                out.push(...shapes);
            } else {
                const text = e.el instanceof HTMLElement && e.el.tagName !== "CANVAS" ? describeText(e.el) : null;
                if (!text) return no("layer 6");
                text.member = e.idx;
                out.push(text);
            }
        }
        return out;
    };

    L.record = (videoMeta) => {
        L.meta = videoMeta;
        const S = L.S,
            { val, slices, trees, mattes, layoutKey } = S;
        val0 = (e) => val(e, 0);
        const geoms = new Map(),
            frames = [],
            bad = new Array(N).fill(null),
            de = document.documentElement;
        const flag = (f, why) => {
            if (f < N && !bad[f]) bad[f] = why;
        };
        const needRect = new Set(nodesList);
        const eachT = (g, fn) => {
            for (const k of g.kids) {
                fn(k);
                if (k.group) eachT(k, fn);
            }
        };
        for (const tree of trees)
            eachT(tree, (k) => {
                for (const c of k.clips) needRect.add(c);
                if (k.members) for (const m of k.members) needRect.add(m);
            });
        for (const e of nodesList) if (e.parent) needRect.add(e.parent);
        const rectList = [...needRect];
        const geometry = (f) => {
            let g = geoms.get(layoutKey[f]);
            if (g) return g;
            de.classList.add("lyr--neu");
            g = { r: new Map(), b: new Map(), f };
            for (const e of rectList) {
                const r = e.el.getBoundingClientRect(),
                    c = css(e.el);
                g.r.set(e, [
                    r.left,
                    r.top,
                    r.width,
                    r.height,
                    parseFloat(c.borderLeftWidth) || 0,
                    parseFloat(c.borderTopWidth) || 0,
                    parseFloat(c.borderRightWidth) || 0,
                    parseFloat(c.borderBottomWidth) || 0,
                ]);
            }
            de.classList.remove("lyr--neu");
            geoms.set(layoutKey[f], g);
            return g;
        };
        // does removing the effects and clips keep the layout? (transforms aside)
        const size = (e) =>
            e.el.offsetWidth === undefined
                ? ""
                : e.el.offsetWidth + "x" + e.el.offsetHeight + "@" + e.el.offsetLeft + "," + e.el.offsetTop;
        L.seek(frameTime(0));
        applyVisibility(frameTime(0));
        const s0 = rectList.map(size);
        de.classList.add("lyr--neu");
        const s1 = rectList.map(size);
        de.classList.remove("lyr--neu");
        const moved = rectList.filter((e, i) => s0[i] !== s1[i]);
        if (moved.length) {
            notes.add("layout changes when effects are removed for capture (" + nameOf(moved[0].el) + ")");
        }
        const cacheM = new Map();
        const local = (e, v, r) => {
            // the element's own 4x4 matrix about its origin, neutral space
            if (e.inline || (v[0] === "none" && v[1] === "none" && v[2] === "none" && v[3] === "none")) return null;
            const k = v[0] + v[1] + v[2] + v[3] + v[8] + r.slice(0, 4).join();
            let m = cacheM.get(k);
            if (m) return m;
            const o = v[8].split(" ").map(parseFloat);
            m = new DOMMatrix().translateSelf(r[0] + o[0], r[1] + o[1], o[2] || 0);
            if (v[1] !== "none") {
                const p = v[1].split(" ");
                m.translateSelf(len(p[0], r[2]), p[1] ? len(p[1], r[3]) : 0, p[2] ? parseFloat(p[2]) : 0);
            }
            if (v[2] !== "none") {
                const p = v[2].split(" "),
                    a = p.pop();
                m.multiplySelf(
                    new DOMMatrix(
                        p.length === 0
                            ? `rotate(${a})`
                            : p.length === 1
                              ? `rotate${p[0].toUpperCase()}(${a})`
                              : `rotate3d(${p.join()},${a})`,
                    ),
                );
            }
            if (v[3] !== "none") {
                const p = v[3].split(" ").map(Number);
                m.scaleSelf(p[0], p[1] ?? p[0], p[2] ?? 1);
            }
            if (v[0] !== "none") m.multiplySelf(new DOMMatrix(v[0]));
            m.translateSelf(-r[0] - o[0], -r[1] - o[1], -(o[2] || 0));
            cacheM.set(k, m);
            return m;
        };
        const flat3 = (m) =>
            Math.abs(m.m13) + Math.abs(m.m23) + Math.abs(m.m31) + Math.abs(m.m32) < 1e-6 &&
            Math.abs(m.m33 - 1) < 1e-6 &&
            Math.abs(m.m43) < 1e-6 &&
            Math.abs(m.m14) + Math.abs(m.m24) < 1e-9;
        // touched elements that influence the look of each slice
        for (const s of [...slices]) {
            const inf = new Set();
            for (const m of s.members) for (let p = m; p; p = p.parent) if (p.fr && p.contentVaries) inf.add(p);
            s.infl = [...inf];
        }
        for (let f = 0; f < N; f++) if (!trees[S.treeAt[f]]) flag(f, "too many different z-index arrangements");
        const bodyBg = (() => {
            const h = css(de),
                b = css(document.body),
                none = (c) => c.backgroundImage === "none" && clear(c.backgroundColor),
                c = none(h) ? b : h;
            return none(c)
                ? "255 255 255"
                : c.backgroundImage === "none" && /^rgb\(/.test(c.backgroundColor)
                  ? c.backgroundColor
                        .match(/[\d.]+/g)
                        .slice(0, 3)
                        .join(" ")
                  : null;
        })();
        L.bgPic = !bodyBg; // gradients and pictures behind everything are captured once
        if (
            (S.htmlTouched && new Set(layoutKey).size > 1) ||
            els[0].fr?.some((x) => x.content !== els[0].fr[0].content)
        )
            for (let f = 0; f < N; f++) flag(f, "the page background changes");
        if (L.restyled) for (let f = 0; f < N; f++) flag(f, "a script changes the page's style rules");
        if (S.bodyBad) for (let f = 0; f < N; f++) flag(f, "effects on <body>");
        L.bg = bodyBg || "0 0 0";
        let needSeek = new Set(layoutKey).size > 1;
        if (!needSeek) {
            L.seek(frameTime(0));
            applyVisibility(frameTime(0));
        }

        for (let f = 0; f < N + moments.length; f++) {
            const t = frameTime(f);
            let sought = !needSeek;
            const go = () => {
                if (!sought) {
                    L.seek(t);
                    applyVisibility(t);
                    sought = true;
                }
            };
            if (!geoms.has(layoutKey[f])) go();
            const g = geometry(f);
            const Hm = new Map(),
                Op = new Map();
            for (const e of nodesList) {
                // document order: parents first
                const v = val(e, f),
                    r = g.r.get(e),
                    up = e.parent?.owner;
                let base = up ? Hm.get(up) : { m: I3, hidden: false };
                let L4 = local(e, v, r);
                const pe = e.parent;
                const pv = pe && val(pe, f);
                const f3 = L4 && !flat3(L4);
                if (pv && pv[9] !== "none" && f3) {
                    const pr = g.r.get(pe),
                        o = pv[10].split(" ").map(parseFloat),
                        P = new DOMMatrix();
                    P.m34 = -1 / Math.max(1, parseFloat(pv[9]));
                    L4 = new DOMMatrix()
                        .translateSelf(pr[0] + o[0], pr[1] + o[1])
                        .multiplySelf(P)
                        .translateSelf(-pr[0] - o[0], -pr[1] - o[1])
                        .multiplySelf(L4);
                }
                // inside preserve-3d the parent's 4x4 matrix is carried on; elsewhere every level is flattened
                const in3 = pv && pv[14] === "preserve-3d" && base.acc,
                    acc = in3 ? (L4 ? base.acc.multiply(L4) : base.acc) : L4,
                    from = in3 ? base.from : base.m;
                const m = acc ? mul(from, flat(acc)) : from;
                let hidden = base.hidden && !in3;
                if (v[15] === "hidden") {
                    const p = pt(m, r[0] + r[2] / 2, r[1] + r[3] / 2),
                        q = pt(m, r[0] + r[2] / 2 + 1, r[1] + r[3] / 2),
                        z = pt(m, r[0] + r[2] / 2, r[1] + r[3] / 2 + 1);
                    if ((q[0] - p[0]) * (z[1] - p[1]) - (q[1] - p[1]) * (z[0] - p[0]) < 0) hidden = true;
                }
                const three = f3 || base.three;
                Hm.set(e, { m, hidden, three, acc: acc || new DOMMatrix(), from });
                if (in3 && three && !hidden) {
                    const k = pe;
                    if (k.p3f === f) (k.p3 ||= new Set()).add(f);
                    k.p3f = f;
                } // two visible sides in one 3D space: depth order is not worked out
                if (v[24] && v[24] !== "none") flag(f, "offset-path");
            }
            const visOf = (s) => {
                if (s.vi !== S.treeAt[f]) return false;
                const o = s.owner;
                for (let c = o; c; c = c.parent) {
                    const ti = S.tm.get(c.el);
                    if (ti && !shown(ti, t)) return false;
                    if (val(c, f)[18] === "none") return false;
                }
                if (s.kind !== "footage" && o && val(o, f)[7] !== "visible") return false;
                if (o) {
                    if (Hm.get(o).hidden) return false;
                    for (let c = o; c; c = c.parent) if (c.node && +val(c, f)[4] === 0) return false;
                }
                return true;
            };
            const recs = [];
            if (f >= N) {
                for (const s of slices)
                    recs.push({
                        m: s.owner ? Hm.get(s.owner).m : I3,
                        off: s.kind === "picture" ? g.r.get(s.members[0]) : null,
                    });
                frames.push({ recs, Hm, g });
                continue;
            }
            for (const s of slices) {
                const m = s.owner ? Hm.get(s.owner).m : I3,
                    vis = visOf(s);
                let key = "";
                if (s.kind === "picture") {
                    for (const e of s.infl) key += e.idx + ":" + e.fr[f].content + "|";
                    const a = g.r.get(s.members[0]);
                    if (g.f) {
                        key += "/";
                        for (const e of s.members) {
                            const q = g.r.get(e);
                            key += `${Math.round((q[0] - a[0]) * 20)},${Math.round((q[1] - a[1]) * 20)},${Math.round(q[2] * 20)},${Math.round(q[3] * 20)};`;
                        }
                    } else key += s.k0 || "";
                    if (f === 0) {
                        s.k0 = "/";
                        for (const e of s.members) {
                            const q = g.r.get(e);
                            s.k0 += `${Math.round((q[0] - a[0]) * 20)},${Math.round((q[1] - a[1]) * 20)},${Math.round(q[2] * 20)},${Math.round(q[3] * 20)};`;
                        }
                        key += s.k0;
                    }
                    let c = s.pics.get(key);
                    if (!c) s.pics.set(key, (c = { key, f: -1, at: null, b: null, rasters: new Map() }));
                    if (vis && c.f < 0) {
                        go();
                        de.classList.add("lyr--neu");
                        c.b = measure(s.members);
                        if (s.infl.length && s.drawable !== false) {
                            c.drawing = describe(s);
                            s.drawable = !!c.drawing;
                        }
                        de.classList.remove("lyr--neu");
                        c.f = f;
                        c.at = [a[0], a[1]];
                    }
                    recs.push({
                        m: c.at ? mul(m, [1, 0, a[0] - c.at[0], 0, 1, a[1] - c.at[1], 0, 0, 1]) : m,
                        c,
                        vis: vis && !!c.b,
                        off: a,
                        own: m,
                    });
                } else recs.push({ m, vis, own: m });
            }
            frames.push({ recs, Hm, g });
        }
        ruler?.remove();
        L.R = { frames, bad, flag, geoms };
        return build(videoMeta);
    };

    /* ---------- pictures and the scene ---------- */
    const HOLD = 8,
        r6 = (x) => (Math.abs(x) < 5e-7 ? 0 : +x.toFixed(6)),
        M = (m) => m.map((x, i) => (i < 6 ? r6(x) : +x.toPrecision(9))).join(" ");
    const MAXPX = 12e6;
    function build(videoMeta) {
        const S = L.S,
            { val, slices, trees } = S,
            { frames, bad, flag } = L.R,
            pics = [];
        const hits = (m, b, p = 0) => {
            let x0 = 1e9,
                y0 = 1e9,
                x1 = -1e9,
                y1 = -1e9;
            for (const [x, y] of [
                [b[0], b[1]],
                [b[2], b[1]],
                [b[0], b[3]],
                [b[2], b[3]],
            ]) {
                const q = pt(m, x, y);
                if (q[2] <= 0) return true;
                x0 = Math.min(x0, q[0]);
                y0 = Math.min(y0, q[1]);
                x1 = Math.max(x1, q[0]);
                y1 = Math.max(y1, q[1]);
            }
            return x1 > -p && y1 > -p && x0 < W + p && y0 < H + p;
        };
        const pad = (s, f) => {
            let p = 0;
            for (let e = s.owner; e; e = e.parent)
                if (e.node)
                    for (const q of parseFilter(val(e, f)[5]) || [])
                        p += q[0] === "blur" ? 3 * q[1] * 2 : q[0] === "shadow" ? 200 : 0;
            return p;
        };
        const getPic = (s, c, R, f, matte) => {
            const k = M(R);
            let p = c.rasters.get(k);
            if (!p) {
                const b = c.b,
                    q = [
                        [b[0], b[1]],
                        [b[2], b[1]],
                        [b[0], b[3]],
                        [b[2], b[3]],
                    ].map(([x, y]) => pt(R, x, y)),
                    xs = q.map((z) => z[0]),
                    ys = q.map((z) => z[1]);
                p = {
                    id: pics.length,
                    s,
                    c,
                    R,
                    rk: k,
                    inv: null,
                    B: [
                        Math.floor(Math.min(...xs) + 1e-6),
                        Math.floor(Math.min(...ys) + 1e-6),
                        Math.ceil(Math.max(...xs) - 1e-6),
                        Math.ceil(Math.max(...ys) - 1e-6),
                    ].map((v, i, a) => (i > 1 ? Math.max(v, a[i - 2] + 1) : v)),
                    matte: matte || null,
                };
                p.inv = mul(inv(R), [1, 0, p.B[0], 0, 1, p.B[1], 0, 0, 1]);
                pics.push(p);
                c.rasters.set(k, p);
            }
            return p;
        };
        const capScale = (s, b) => {
            const a = (b[2] - b[0]) * (b[3] - b[1]);
            return Math.min(s, Math.sqrt(MAXPX / Math.max(1, a)));
        };
        if (L.bgPic) pics.push({ id: 0, bg: true, c: { f: 0 }, R: I3, rk: M(I3), B: [0, 0, W, H] });
        for (const s of slices)
            if (s.kind === "picture") {
                const st = frames.slice(0, N).map((x) => x.recs[s.id]);
                st.forEach((r, f) => {
                    if (
                        r.vis &&
                        (!hits(r.m, r.c.b, pad(s, f)) ||
                            (affine(r.m) &&
                                (Math.abs(r.m[0] * r.m[4] - r.m[1] * r.m[3]) < 1e-6 || axisScale(r.m, 0, 0) < 1e-3)))
                    )
                        r.vis = false;
                    r.ms = r.vis ? r.m.map((x) => x.toFixed(4)).join() : "";
                });
                // stretches where the layer rests: capture exactly as placed on screen (scale, rotation and sub-pixel position)
                const held = new Map(),
                    visible = st.filter((r) => r.vis).length;
                for (let f = 0; f < N;) {
                    let e = f;
                    while (e < N && st[e].ms === st[f].ms) e++;
                    if (st[f].vis && affine(st[f].m) && (e - f >= HOLD || e - f === visible)) {
                        const m = st[f].m,
                            rs = [
                                m[0],
                                m[1],
                                m[2] - Math.floor(m[2] + 1e-4),
                                m[3],
                                m[4],
                                m[5] - Math.floor(m[5] + 1e-4),
                                0,
                                0,
                                1,
                            ].map(r6),
                            sc = Math.max(Math.hypot(m[0], m[3]), Math.hypot(m[1], m[4]));
                        if (sc > 0.02 && capScale(sc, st[f].c.b) === sc) {
                            const k = M(rs),
                                h = held.get(k) || {
                                    R: rs,
                                    n: 0,
                                    pure: rs[1] === 0 && rs[3] === 0 && Math.abs(rs[0] - rs[4]) < 1e-6 && rs[0] > 0,
                                };
                            h.n += e - f;
                            held.set(k, h);
                            for (let i = f; i < e; i++) st[i].R = h;
                        }
                    }
                    f = e;
                }
                const hs = [...held.values()].sort((a, b) => b.n - a.n);
                hs.slice(6).forEach((h) => (h.drop = true));
                let max = 0;
                st.forEach((r) => {
                    if (!r.vis) return;
                    if (r.R && !r.R.drop) {
                        r.R = r.R.R;
                        return;
                    }
                    const b = r.c.b;
                    let sc = 0;
                    if (affine(r.m)) sc = axisScale(r.m, 0, 0);
                    else
                        for (const [x, y] of [
                            [b[0], b[1]],
                            [b[2], b[1]],
                            [b[0], b[3]],
                            [b[2], b[3]],
                            [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2],
                        ])
                            if (pt(r.m, x, y)[2] > 0.05) sc = Math.max(sc, axisScale(r.m, x, y));
                    r.sc = sc;
                    const h = hs
                        .filter((q) => q.pure && !q.drop && q.R[0] >= sc * 0.93 && q.R[0] <= sc * 1.9)
                        .sort((p, q) => p.R[0] - q.R[0])[0];
                    r.R = h ? h.R : null;
                    if (!h) max = Math.max(max, sc);
                });
                st.forEach((r) => {
                    if (r.vis && !r.R) {
                        let q = Math.min(4, Math.max(max, 0.02));
                        if (r.sc < max / 3) q = Math.min(q, 2 * r.sc);
                        q = Math.abs(q - 1) < 0.02 ? 1 : 2 ** (Math.ceil(Math.log2(q) * 8 - 1e-6) / 8);
                        if (q > max && r.sc >= max / 3) q = Math.min(4, Math.max(max, 0.02));
                        q = capScale(q, r.c.b);
                        r.R = [q, 0, 0, 0, q, 0, 0, 0, 1].map(r6);
                    }
                });
            }
        // the scene, one text block per frame
        const lines = [],
            sigs = [],
            blurred = [],
            fmt = (a) => a.map((x) => (typeof x === "number" ? r6(x) : x)).join(" ");
        for (let f = 0; f < N; f++) {
            const { recs, Hm, g } = frames[f];
            let out = [],
                sig = "";
            // A view says where everything is. This one is the frame itself; between() makes others.
            const now = { at: (e) => Hm.get(e).m, rect: (e) => g.r.get(e), place: (s) => recs[s.id].m };
            const clipOf = (view, c) => {
                const r = view.rect(c),
                    v = val(c, f),
                    m = c.owner ? view.at(c.owner) : I3,
                    x = r[0] + r[4],
                    y = r[1] + r[5],
                    w = Math.max(0, r[2] - r[4] - r[6]),
                    h = Math.max(0, r[3] - r[5] - r[7]),
                    q = radii(v, 20, r[2], r[3]),
                    bw = [r[4], r[5], r[6], r[5], r[6], r[7], r[4], r[7]].map((b, i) => Math.max(0, q[i] - b));
                if (m === I3 || m.every((z, i) => Math.abs(z - I3[i]) < 1e-9))
                    if (q.every((z) => !z) && x <= 0 && y <= 0 && x + w >= W && y + h >= H) return null;
                return "C r " + M(m) + " " + fmt([x, y, w, h, ...bw]);
            };
            const walk = (g0, alpha, clips, view) => {
                for (const k of g0.kids) {
                    if (view === soft) {
                        const views = shots(k, f, frames);
                        if (views) {
                            const from = out.length;
                            for (const v of views) {
                                const before = out.length;
                                walk({ kids: [k] }, alpha, clips, v);
                                if (out.length === before) break; // nothing of it shows
                                out.push("E");
                            }
                            if (out.length > from) out.splice(from, 0, `A ${views.length}`);
                            continue;
                        }
                    }
                    const cl = [...clips, ...k.clips.map((c) => clipOf(view, c)).filter(Boolean)];
                    if (k.group) {
                        const e = k.e,
                            v = val(e, f),
                            a = +v[4],
                            H3 = { m: view.at(e) },
                            r = view.rect(e);
                        if (a <= 0 || Hm.get(e).hidden) continue;
                        {
                            const ti = S.tm.get(e.el);
                            if (ti && !ti.video && !shown(ti, frameTime(f))) continue;
                        }
                        let any = false;
                        const chk = (q) => {
                            for (const z of q.kids) if (z.group ? (chk(z), any) : recs[z.id].vis) any = true;
                        };
                        chk(k);
                        const bd = v[11] !== "none" ? parseFilter(v[11]) : [];
                        if (!any && !(bd && bd.length && v[7] === "visible")) continue;
                        if (e.p3 && e.p3.has(f)) flag(f, "3D inside preserve-3d");
                        const fl = parseFilter(v[5]);
                        if (!fl || !bd) flag(f, "filter " + (fl ? v[11] : v[5]));
                        if (!BLENDS.has(v[12])) flag(f, "mix-blend-mode " + v[12]);
                        const extra = [];
                        let mask = null;
                        if (v[6] !== "none") {
                            const c = parseClip(v[6], r);
                            if (c) {
                                extra.push("C " + c[0] + " " + M(H3.m) + " " + fmt(c.slice(1)));
                                sig += "c";
                            } else mask = v[6];
                        }
                        if (v[16] !== "none") mask = (mask || "") + "m" + v[17];
                        const sc = scaleAt(H3.m, r[0] + r[2] / 2, r[1] + r[3] / 2),
                            conv = (list) => {
                                const o = [];
                                for (const q of list || []) {
                                    sig += q[0][0];
                                    if (q[0] === "blur") o.push("b " + r6(q[1] * sc));
                                    else if (q[0] === "shadow") {
                                        const p0 = pt(H3.m, r[0], r[1]),
                                            p1 = pt(H3.m, r[0] + q[1], r[1] + q[2]);
                                        o.push(
                                            "s " +
                                                fmt([p1[0] - p0[0], p1[1] - p0[1], q[3] * sc, q[4], q[5], q[6], q[7]]),
                                        );
                                    } else if (q[0] === "opacity") o.push("o " + r6(Math.min(1, q[1])));
                                    else o.push("m " + fmt(colorMatrix(q[0], q[1])));
                                }
                                return `${o.length} ${o.join(" ")}`;
                            };
                        if (H3.m && !affine(H3.m) && (fl?.length || bd?.length))
                            flag(f, "filter on a layer in perspective");
                        let mk = "-";
                        if (mask) {
                            const r = g.r.get(e), // the picture is the same for every view
                                key = "matte" + e.idx + mask + r.slice(0, 4).join();
                            let c = (S.matteC ||= new Map()).get(key);
                            if (!c)
                                S.matteC.set(
                                    key,
                                    (c = {
                                        key,
                                        f,
                                        b: [
                                            Math.floor(r[0]) - 1,
                                            Math.floor(r[1]) - 1,
                                            Math.ceil(r[0] + r[2]) + 1,
                                            Math.ceil(r[1] + r[3]) + 1,
                                        ],
                                        at: [r[0], r[1]],
                                        rasters: new Map(),
                                    }),
                                );
                            let q = Math.max(0.05, Math.min(2, axisScale(Hm.get(e).m, r[0], r[1])));
                            if (Math.abs(q - 1) < 0.02) q = 1;
                            const p = getPic(null, c, [q, 0, 0, 0, q, 0, 0, 0, 1], f, e);
                            p.use = p.use || f;
                            mk = p.id + " " + M(mul(H3.m, p.inv));
                            sig += "k";
                        }
                        if (bd && bd.length) {
                            const rr = radii(v, 20, r[2], r[3]);
                            sig += "D";
                            out.push(
                                `D ${r6(a)} ${conv(bd)} ${cl.length + extra.length + 1} C r ${M(H3.m)} ${fmt([...r.slice(0, 4), ...rr])} ${[...cl, ...extra].join(" ")}`,
                            );
                        }
                        const blend = v[12];
                        const leaves = k.kids.filter((z) => z.group || recs[z.id].vis);
                        if (
                            fl &&
                            !fl.length &&
                            !mask &&
                            blend === "normal" &&
                            !e.iso &&
                            (a === 1 || (leaves.length === 1 && !leaves[0].group))
                        ) {
                            walk(k, alpha * a, [...cl, ...extra], view);
                            continue;
                        }
                        sig += "G" + e.idx + (blend === "normal" ? "" : blend) + "(";
                        out.push(
                            `G ${r6(a * alpha)} ${blend} ${conv(fl)} ${cl.length + extra.length} ${[...cl, ...extra].join(" ")} ${mk}`,
                        );
                        walk(k, 1, [], view);
                        out.push("E");
                        sig += ")";
                        continue;
                    }
                    const r = recs[k.id];
                    if (!r.vis) continue;
                    const tail = `${cl.length} ${cl.join(" ")}`;
                    for (let q = k.owner; q; q = q.parent) if (q.p3 && q.p3.has(f)) flag(f, "3D inside preserve-3d");
                    sig += k.kind[0] + k.id + (affine(r.m) ? "" : "3") + ",";
                    if (k.kind === "picture") {
                        const p = getPic(k, r.c, r.R, f),
                            m = view.place(k);
                        if (!affine(m))
                            for (const [x, y] of [
                                [r.c.b[0], r.c.b[1]],
                                [r.c.b[2], r.c.b[1]],
                                [r.c.b[0], r.c.b[3]],
                                [r.c.b[2], r.c.b[3]],
                            ])
                                if (pt(m, x, y)[2] < 0.05) flag(f, "layer passes the camera");
                        out.push(`P ${p.id} ${r6(alpha)} ${M(mul(m, p.inv))} ${tail}`);
                        (k.used ||= new Set()).add(p.id);
                        (p.frames ||= new Set()).add(f);
                    } else if (k.kind === "box") {
                        const e = k.owner,
                            v = val(e, f),
                            q = view.rect(e),
                            c = v[19].match(/[\d.]+/g).map(Number),
                            al = alpha * (c[3] ?? 1);
                        if (al <= 0 || q[2] <= 0 || q[3] <= 0) continue;
                        const rr = radii(v, 20, q[2], q[3]);
                        out.push(
                            `B ${c.slice(0, 3).join(" ")} ${r6(al)} ${M(view.place(k))} ${fmt([...q.slice(0, 4), ...rr])} ${tail}`,
                        );
                    } else footage(k, view.place(k), f, view.rect(k.owner), alpha, cl, out, flag, videoMeta);
                }
            };
            const draw = (view) => {
                out = [];
                sig = "";
                if (trees[S.treeAt[f]]) walk(trees[S.treeAt[f]], 1, [], view);
                if (L.bgPic) out.unshift(`P 0 1 ${M(I3)} 0`);
                return out.join("\n");
            };
            const soft = { ...now };
            lines.push(draw(now));
            sigs.push("bg," + sig);
            const lines2 = poses[f] ? draw(soft) : null;
            blurred.push(lines2 === lines[f] ? null : lines2);
        }
        L.pics = pics;
        L.lines = lines;
        L.blurred = blurred;
        L.sigs = sigs;
        return true;
    }
    /**
     * The views of a layer or group while the shutter is open, or null when it does not move enough to blur.
     * Between the moments that were looked at, places are worked out. A jump, such as a cut, stays a jump.
     */
    const SLOW = 2, // pixels for each frame; HyperFrames leaves slower things sharp too
        STEP = 1.5; // pixels between two samples; wider ones show thin lines as a comb
    const calm = new Map();
    function shots(k, f, frames) {
        const e = k.group ? k.e : k.owner,
            pose = poses[f];
        if (!e) return null;
        if (!calm.has(e.el)) calm.set(e.el, !!e.el.closest('[data-motion-blur="off"]'));
        if (calm.get(e.el)) return null;
        const recs = frames[f].recs,
            leaves = [];
        const collect = (q) => (q.group ? q.kids.forEach(collect) : recs[q.id].vis && leaves.push(q));
        collect(k);
        if (!leaves.length) return null;
        const unit = (m) => (m[8] === 1 ? m : m.map((x) => x / m[8]));
        const place = (s, i) => {
            const own = frames[i].recs[s.id],
                m = own.own ?? own.m;
            if (s.kind !== "picture") return m;
            const { at } = recs[s.id].c; // the picture of this frame, moved to where the layer is at that moment
            return mul(m, [1, 0, own.off[0] - at[0], 0, 1, own.off[1] - at[1], 0, 0, 1]);
        };
        const rect = (e, i) => frames[i].g.r.get(e);
        const corners = (s, i) => {
            const b = s.kind === "picture" ? recs[s.id].c.b : rect(s.owner, i),
                [x0, y0, x1, y1] = s.kind === "picture" ? b : [b[0], b[1], b[0] + b[2], b[1] + b[3]],
                m = place(s, i);
            return [pt(m, x0, y0), pt(m, x1, y0), pt(m, x0, y1), pt(m, x1, y1)];
        };
        const far = (i, j) => {
            let most = 0;
            for (const s of leaves) {
                const a = corners(s, i),
                    b = corners(s, j);
                for (let c = 0; c < 4; c++) most = Math.max(most, Math.hypot(a[c][0] - b[c][0], a[c][1] - b[c][1]));
            }
            return most;
        };
        // A group blurs as one when it moves itself. Otherwise each thing in it is looked at on its own.
        if (k.group) {
            const own = pose.map((i) => frames[i].Hm.get(e).m),
                r = pose.map((i) => rect(e, i));
            const stays =
                own.every((m) => m.every((x, i) => Math.abs(x - own[0][i]) < 1e-9)) &&
                r.every((q) => Math.abs(q[0] - r[0][0]) + Math.abs(q[1] - r[0][1]) < 1e-9);
            if (stays) return null;
        }
        const { points, from, to } = shutter,
            n = points.length,
            step = pose.slice(1).map((i, j) => far(pose[j], i)),
            speed = step.map((d, j) => d / (points[j + 1] - points[j])),
            share = step.map((_, j) => Math.max(0, Math.min(to, points[j + 1]) - Math.max(from, points[j])));
        const path = speed.reduce((sum, v, j) => sum + v * share[j], 0);
        if (path / (to - from) < SLOW) return null;
        const next = (g, end) => {
            // the speed just outside this frame's moments, or none at the ends of the film
            const other = poses[g];
            if (!other) return g < 0 || g >= N ? null : 0;
            if (L.tape) return null;
            const gap = Math.abs(1 - (points[n - 1] - points[0]));
            const inside = end
                ? far(other[0], other[1]) / (points[1] - points[0])
                : far(other[n - 2], other[n - 1]) / (points[n - 1] - points[n - 2]);
            const between = gap > 0.05 ? (end ? far(pose[n - 1], other[0]) : far(other[n - 1], pose[0])) / gap : 0;
            return Math.max(inside, between);
        };
        const around = [next(f - 1, false), ...speed, next(f + 1, true)];
        const jump = step.map((d, j) => {
            const sides = [around[j], around[j + 2]].filter((v) => v !== null);
            return d > 4 && sides.length > 0 && speed[j] > 4 * Math.max(...sides, 0.5);
        });
        const smooth = !jump.some(Boolean) && Math.max(...speed) < 3 * Math.min(...speed);
        const weights = (s) => {
            let j = 0;
            while (j < n - 2 && s > points[j + 1]) j++;
            const w = Array(n).fill(0),
                x = Math.min(1, Math.max(0, (s - points[j]) / (points[j + 1] - points[j])));
            if (smooth && n > 2) {
                // a parabola through the three nearest moments
                const c = Math.min(n - 2, Math.max(1, x > 0.5 ? j + 1 : j)),
                    [a, b, d] = [points[c - 1], points[c], points[c + 1]];
                w[c - 1] = ((s - b) * (s - d)) / ((a - b) * (a - d));
                w[c] = ((s - a) * (s - d)) / ((b - a) * (b - d));
                w[c + 1] = ((s - a) * (s - b)) / ((d - a) * (d - b));
            } else if (jump[j]) w[x < 0.5 ? j : j + 1] = 1;
            else {
                w[j] = 1 - x;
                w[j + 1] = x;
            }
            return w;
        };
        // A layer that only shifts is drawn once and then copied, so there more samples cost next to nothing.
        const shifts = leaves.every((q) => {
            const [a, ...others] = pose.map((i) => unit(place(q, i)));
            return others.every((m) => [0, 1, 3, 4, 6, 7].every((c) => Math.abs(m[c] - a[c]) < 1e-6));
        });
        const samples =
            shutter.samples ?? Math.min(shifts ? 250 : 128, Math.max(5, Math.ceil(path / (shifts ? 1 : STEP))));
        return Array.from({ length: samples }, (_, i) => {
            const w = weights(from + ((to - from) * (i + 0.5)) / samples);
            const mix = (get) => {
                const all = pose.map(get);
                return all[0].map((x, c) =>
                    all.every((q) => Math.abs(q[c] - x) < 1e-9)
                        ? x // exactly, so a clip that covers the frame still does
                        : w.reduce((sum, v, j) => sum + (v ? v * all[j][c] : 0), 0),
                );
            };
            return {
                at: (e) => mix((i) => unit(frames[i].Hm.get(e).m)),
                rect: (e) => mix((i) => rect(e, i)),
                place: (s) => mix((i) => unit(place(s, i))),
            };
        });
    }
    // media time on the film's frame grid; past the end the last grid frame is held
    const srcTime = (mt, ms, x) => {
        const last = mt && mt.duration > ms ? Math.max(0, Math.round((mt.duration - ms) * fps) - 1) : 1e9;
        return ms + Math.min(last, Math.floor((x + 1e-5) * fps)) / fps;
    };
    function footage(k, m, f, q, alpha, cl, out, flag, meta) {
        const e = k.owner,
            v = L.S.val(e, f),
            c = css(e.el),
            mt = meta[k.video];
        if (!mt || mt.unsupported) {
            flag(f, "footage " + (mt?.unsupported || "missing"));
            return;
        }
        const el = e.el,
            start = num(el, "data-start", 0),
            ms = num(el, "data-media-start", num(el, "data-playback-start", 0)),
            rate = num(el, "data-playback-rate", 1);
        let lt = Math.max(0, frameTime(f) - start);
        if (el.hasAttribute("loop")) {
            const d = (mt.duration - ms) / rate;
            if (d > 0) lt %= d;
        }
        const src = srcTime(mt, ms, lt * rate);
        const x = q[0] + q[4],
            y = q[1] + q[5],
            w = q[2] - q[4] - q[6],
            h = q[3] - q[5] - q[7];
        if (w <= 0 || h <= 0) return;
        const rr = radii(v, 20, q[2], q[3]);
        if (q[4] || q[5] || q[6] || q[7]) {
            const cols = new Set(
                    ["Top", "Right", "Bottom", "Left"]
                        .filter((s) => parseFloat(c[`border${s}Width`]))
                        .map((s) => c[`border${s}Color`] + c[`border${s}Style`]),
                ),
                col = [...cols][0];
            if (cols.size > 1 || !/^rgb\(.*\)solid$/.test(col) || !/cover|fill/.test(c.objectFit)) {
                flag(f, "border on footage");
                return;
            }
            out.push(
                `B ${col
                    .match(/[\d.]+/g)
                    .slice(0, 3)
                    .join(
                        " ",
                    )} ${r6(alpha)} ${M(m)} ${[...q.slice(0, 4), ...rr].map(r6).join(" ")} ${cl.length} ${cl.join(" ")}`,
            );
            if (alpha < 1) flag(f, "border on fading footage");
        }
        let dw = w,
            dh = h;
        const s1 = w / mt.w,
            s2 = h / mt.h;
        const fit = c.objectFit;
        if (fit !== "fill") {
            const s =
                fit === "cover"
                    ? Math.max(s1, s2)
                    : fit === "contain"
                      ? Math.min(s1, s2)
                      : fit === "none"
                        ? 1
                        : Math.min(1, s1, s2);
            dw = mt.w * s;
            dh = mt.h * s;
        }
        const op = c.objectPosition.split(" ");
        if (!op.every(lenOK)) {
            flag(f, "object-position");
            return;
        }
        let dx = x + len(op[0], w - dw),
            dy = y + len(op[1] || "50%", h - dh);
        if (dw <= w + 1e-3 && dh <= h + 1e-3) {
            dw = Math.round(dx + dw) - Math.round(dx);
            dh = Math.round(dy + dh) - Math.round(dy);
            dx = Math.round(dx);
            dy = Math.round(dy);
        } // Chrome snaps pictures to whole pixels
        const inner = [q[4], q[5], q[6], q[5], q[6], q[7], q[4], q[7]].map((b, i) => r6(Math.max(0, rr[i] - b)));
        out.push(
            `V ${k.video} ${+src.toFixed(5)} ${r6(alpha)} ${M(m)} ${[dx, dy, dw, dh].map(r6).join(" ")} ${cl.length + 1} C r ${M(m)} ${[x, y, w, h].map(r6).join(" ")} ${inner.join(" ")} ${cl.join(" ")}`,
        );
        (L.vidUse ||= new Set()).add(k.video);
    }

    /* ---------- drawing without Chrome ---------- */
    const FEW = 3; // a layer with no more pictures than this is captured: Chrome's own picture is the safest one
    // The layers that change often enough, and what each of their pictures shows.
    let drawRich = false; // shadows on text: only the CPU program draws them so far
    L.rich = (on) => (drawRich = !!on);
    L.drawings = () => {
        const bySlice = new Map();
        for (const p of L.pics)
            if (p.s?.drawable && p.s.used?.has(p.id)) {
                if (!bySlice.has(p.s)) bySlice.set(p.s, []);
                bySlice.get(p.s).push(p);
            }
        const fonts = new Map(), // font -> an element that uses it
            out = [];
        for (const [s, pics] of bySlice) {
            if (pics.length <= FEW) no("few pictures");
            else if (pics.some((p) => !p.c.drawing)) no("a picture with no drawing");
            else if (pics.some((p) => !affine(p.R))) no("not affine");
            if (pics.length <= FEW || pics.some((p) => !p.c.drawing || !affine(p.R))) continue;
            for (const p of pics) {
                for (const t of p.c.drawing) if (t.font && !fonts.has(t.font)) fonts.set(t.font, els[t.member].el);
                out.push({
                    id: p.id,
                    slice: s.id,
                    R: p.R,
                    at: [p.B[0], p.B[1]],
                    w: p.B[2] - p.B[0],
                    h: p.B[3] - p.B[1],
                    items: p.c.drawing,
                });
            }
        }
        L.fontUsers = [...fonts.values()];
        return { fonts: [...fonts.keys()], pictures: out };
    };
    // slices: the ones drawn natively. Their pictures are not captured.
    L.draw = (slices) => {
        const set = new Set(slices);
        for (const p of L.pics) p.drawn = !!p.s && set.has(p.s.id);
        for (const s of L.S.slices) s.drawn = set.has(s.id);
    };

    /* ---------- capture ---------- */
    L.batches = () => {
        // pictures that do not overlap and share a state are taken in one screenshot
        const { frames, geoms } = L.R,
            out = [],
            left = new Set(L.pics.filter((p) => !p.drawn && !p.taken));
        for (const p of left) p.taken = true;
        const okAt = (p, f) => {
            if (p.bg) return false;
            if (p.matte)
                return (
                    p.c.f === f ||
                    (L.S.layoutKey[f] === L.S.layoutKey[p.c.f] && !p.matte.fr?.some((x) => x.v !== p.matte.fr[0].v))
                );
            const r = frames[f].recs[p.s.id];
            return (
                r.c === p.c && p.c.at && Math.abs(r.off[0] - p.c.at[0]) < 1e-3 && Math.abs(r.off[1] - p.c.at[1]) < 1e-3
            );
        };
        for (const p of L.pics) {
            if (!left.has(p)) continue;
            left.delete(p);
            const f = p.c.f,
                w = p.B[2] - p.B[0],
                h = p.B[3] - p.B[1];
            if (w > W || h > H) {
                const tiles = [];
                for (let y = 0; y < h; y += H)
                    for (let x = 0; x < w; x += W) tiles.push([x, y, Math.min(W, w - x), Math.min(H, h - y)]);
                out.push({ f, R: p.R, ox: p.B[0], oy: p.B[1], pics: [p.id], tiles, box: [0, 0, w, h] });
                continue;
            }
            const fits = (b, ox, oy) => b[0] >= ox && b[1] >= oy && b[2] <= ox + W && b[3] <= oy + H;
            const home = fits(p.B, 0, 0),
                ox = home ? 0 : p.B[0],
                oy = home ? 0 : p.B[1],
                b = [p];
            let box = [...p.B];
            for (const q of left)
                if (
                    q.rk === p.rk &&
                    !p.bg &&
                    !q.matte === !p.matte &&
                    fits(q.B, ox, oy) &&
                    okAt(q, f) &&
                    !b.some((z) => z.B[0] < q.B[2] && q.B[0] < z.B[2] && z.B[1] < q.B[3] && q.B[1] < z.B[3]) &&
                    !(p.matte && b.some((z) => z.matte.el.contains(q.matte.el) || q.matte.el.contains(z.matte.el)))
                ) {
                    b.push(q);
                    left.delete(q);
                    box = [
                        Math.min(box[0], q.B[0]),
                        Math.min(box[1], q.B[1]),
                        Math.max(box[2], q.B[2]),
                        Math.max(box[3], q.B[3]),
                    ];
                }
            out.push({
                f,
                R: p.R,
                ox,
                oy,
                pics: b.map((z) => z.id),
                tiles: null,
                box: [box[0] - ox, box[1] - oy, box[2] - ox, box[3] - oy],
            });
        }
        L.B = out;
        const users = (b) => {
            // the frames that need this screenshot, or null when it is a mask or a background
            const all = new Set();
            for (const id of b.pics) {
                if (!L.pics[id].frames) return null;
                for (const f of L.pics[id].frames) all.add(f);
            }
            return [...all];
        };
        // A canvas that scripts painted, alone in its layer and shown at its own size, is taken from what the script
        // painted instead of from a screenshot: its picture is already kept as a PNG.
        const plainCanvas = (b) => {
            if (!L.canvasPng || b.tiles || b.pics.length !== 1) return null;
            const p = L.pics[b.pics[0]];
            if (p.bg || p.matte || !p.s || p.s.members.length !== 1) return null;
            const el = p.s.members[0].el;
            if (!(el instanceof HTMLCanvasElement) || !el.width || !el.height) return null;
            const c = css(el);
            if (c.filter !== "none" || c.mixBlendMode !== "normal" || c.clipPath !== "none" || c.maskImage !== "none")
                return null;
            if (
                ["Top", "Right", "Bottom", "Left"].some(
                    (k) => parseFloat(c[`border${k}Width`]) || parseFloat(c[`padding${k}`]),
                )
            )
                return null;
            if (!clear(c.backgroundColor) || c.backgroundImage !== "none" || c.boxShadow !== "none") return null;
            if (["TopLeft", "TopRight", "BottomRight", "BottomLeft"].some((k) => parseFloat(c[`border${k}Radius`])))
                return null;
            const [a, x, , y, d] = [p.R[0], p.R[1], p.R[2], p.R[3], p.R[4]];
            if (Math.abs(a - 1) > 1e-6 || Math.abs(d - 1) > 1e-6 || Math.abs(x) > 1e-6 || Math.abs(y) > 1e-6)
                return null;
            const w = p.B[2] - p.B[0],
                h = p.B[3] - p.B[1];
            if (Math.abs(w - el.width) > 1e-3 || Math.abs(h - el.height) > 1e-3) return null;
            return { member: el, f: b.f };
        };
        L.directCanvas = new Map();
        return out.map((b, i) => ({
            i,
            canvas: (() => {
                const d = plainCanvas(b);
                if (d) L.directCanvas.set(i, d);
                return !!d;
            })(),
            f: b.f,
            users: users(b),
            tiles: b.tiles,
            box: b.box,
            pics: b.pics.map((id) => {
                const p = L.pics[id];
                return {
                    id,
                    x: p.B[0] - b.ox - b.box[0],
                    y: p.B[1] - b.oy - b.box[1],
                    w: p.B[2] - p.B[0],
                    h: p.B[3] - p.B[1],
                };
            }),
        }));
    };
    /** The picture of a batch that plainCanvas found, as base64 PNG, or null. */
    L.canvasBatch = (i) => {
        const d = L.directCanvas?.get(i);
        return d ? L.canvasPng(d.member, d.f) : null;
    };
    let lastSeek = -1;
    L.clear = () => {
        const de = document.documentElement;
        de.classList.remove("lyr--cap", "lyr--neu", "lyr--bg");
        document.body.style.removeProperty("transform");
        document.body.style.removeProperty("transform-origin");
        for (const e of document.querySelectorAll("[lyr-on]")) e.removeAttribute("lyr-on");
        for (const e of document.querySelectorAll("[lyr-matte]")) {
            e.removeAttribute("lyr-matte");
            e.setAttribute("lyr-g", "");
        }
    };
    L.show = async (i, tile) => {
        const b = L.B[i],
            de = document.documentElement;
        L.clear();
        if (lastSeek !== b.f) {
            L.seek(frameTime(b.f));
            applyVisibility(frameTime(b.f));
            lastSeek = b.f;
        }
        await L.paint?.();
        await drawSeek();
        for (const id of b.pics) {
            const p = L.pics[id];
            if (p.bg) {
                de.classList.add("lyr--bg");
                continue;
            }
            if (p.matte) {
                const el = p.matte.el;
                el.setAttribute("lyr-matte", "");
                el.removeAttribute("lyr-g");
                continue;
            }
            for (const m of p.s.members) {
                const cs = css(m.el);
                let vis = m.cs.visibility === "visible" || (m.owner && m.owner.fr);
                if (m !== m.owner && m.cs.visibility !== "visible" && m.owner?.cs.visibility === "visible") vis = false;
                if (vis) m.el.setAttribute("lyr-on", m.atom ? "atom" : "");
            }
        }
        de.classList.add("lyr--cap", "lyr--neu");
        const R = b.R,
            ox = b.ox + (tile ? tile[0] : 0),
            oy = b.oy + (tile ? tile[1] : 0);
        if (ox || oy || R.some((x, k) => Math.abs(x - I3[k]) > 1e-9)) {
            const r = document.body.getBoundingClientRect();
            document.body.style.setProperty("transform-origin", `${-r.left}px ${-r.top}px`, "important");
            document.body.style.setProperty(
                "transform",
                `matrix(${R[0]},${R[3]},${R[1]},${R[4]},${R[2] - ox},${R[5] - oy})`,
                "important",
            );
        }
    };

    /* ---------- whole page, for checks and full-page frames: footage is put in as pictures, as the normal renderer does ---------- */
    const COPY = [
        "object-fit",
        "object-position",
        "z-index",
        "filter",
        "mix-blend-mode",
        "backdrop-filter",
        "border-width",
        "border-style",
        "border-color",
        "border-radius",
        "overflow",
        "clip-path",
        "mask",
        "mask-image",
        "mask-size",
        "mask-position",
        "mask-repeat",
        "transform",
        "transform-origin",
        "translate",
        "rotate",
        "scale",
    ];
    L.whole = async (f, srcs) => {
        // srcs: video index -> image address
        L.clear();
        const t = frameTime(f);
        L.seek(t);
        applyVisibility(t);
        lastSeek = f;
        await L.paint?.();
        await drawSeek();
        const wait = [];
        document.querySelectorAll("video").forEach((v, i) => {
            let img = v.nextElementSibling;
            if (!img || !img.classList.contains("lyr--vf")) img = null;
            const c = timed.find((q) => q.el === v),
                on = shown(c, t) && srcs[i];
            if (!on) {
                img && img.remove();
                return;
            }
            if (!img) {
                img = document.createElement("img");
                img.className = "lyr--vf";
                v.after(img);
            }
            const s = css(v);
            for (const p of COPY) img.style.setProperty(p, s.getPropertyValue(p));
            Object.assign(img.style, {
                position: "absolute",
                inset: "auto",
                left: v.offsetLeft + "px",
                top: v.offsetTop + "px",
                width: v.offsetWidth + "px",
                height: v.offsetHeight + "px",
                boxSizing: "border-box",
                opacity: s.opacity,
                visibility: "visible",
            });
            img.decoding = "sync";
            if (img.getAttribute("src") !== srcs[i]) {
                img.src = srcs[i];
                wait.push(img.decode().catch(() => notes.add("a footage picture failed to load")));
            }
        });
        await Promise.all(wait);
        await new Promise((r) => window.__clock.frame(() => r()));
    };
    L.unwhole = () => document.querySelectorAll("img.lyr--vf").forEach((i) => i.remove());
    L.videosAt = (f) => {
        const t = frameTime(f);
        return [...document.querySelectorAll("video")]
            .map((v, i) => {
                const c = timed.find((q) => q.el === v);
                if (!shown(c, t)) return null;
                const s = num(v, "data-start", 0),
                    ms = num(v, "data-media-start", num(v, "data-playback-start", 0)),
                    r = num(v, "data-playback-rate", 1);
                let lt = Math.max(0, t - s);
                const mt = L.meta?.[i];
                if (v.hasAttribute("loop") && mt) {
                    const d = (mt.duration - ms) / r;
                    if (d > 0) lt %= d;
                }
                return { i, t: srcTime(mt, ms, lt * r) };
            })
            .filter(Boolean);
    };
    L.scene = () => ({
        lines: L.lines,
        blurred: L.blurred, // the same frames with motion blur; null where it changes nothing
        sigs: L.sigs,
        bad: L.R.bad,
        bg: L.bg,
        notes: [...notes],
        layers: L.S.slices.map((s) => ({
            id: s.name,
            kind: s.kind,
            drawn: !!s.drawn,
            captures: s.used && !s.drawn ? s.used.size : 0,
            keys: s.kind === "picture" ? new Set([...(s.used || [])].map((i) => L.pics[i].c)).size : 0,
        })),
        mattes: L.pics.filter((p) => p.matte).map((p) => nameOf(p.matte.el)),
    });
})();
