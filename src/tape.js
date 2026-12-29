// Runs inside Chrome, for pages whose scripts follow the clock. Such a script cannot jump: what it does next depends on
// what it did before. So it runs once from the start of the film, and what it changed is kept for every frame.
// Afterwards any frame can be shown in any order by putting those values back. The script itself never runs again.
(() => {
    const L = window.__layers,
        C = window.__clock;
    // One track for each thing that a script changes: { el, kind, name, values: one for each frame }.
    // over: a value from a transition or animation that a script started; it wins over the element's own style.
    const tracks = new Map(),
        ids = new WeakMap(),
        base = new Set(), // animations that were there before any script ran
        live = new Map(), // the others -> when they started
        canvases = new Map(); // canvas -> { versions: one for each frame, pictures }
    let N,
        first,
        fps,
        count = 0;

    const idOf = (el) => ids.get(el) ?? (ids.set(el, ++count), count);
    const track = (el, kind, name, before, f) => {
        const key = `${idOf(el)} ${kind} ${name}`;
        let t = tracks.get(key);
        if (!t) tracks.set(key, (t = { el, kind, name, values: Array(Math.max(0, f)).fill(before) }));
        return t;
    };
    const nameOf = (a) => `${a.animationName} ${a.effect?.pseudoElement} ${idOf(a.effect?.target ?? document)}`;
    const styles = (text) => {
        const s = document.createElement("i").style;
        s.cssText = text || "";
        return s;
    };
    const inline = (s, p) => {
        const v = s.getPropertyValue(p);
        return v ? [v, s.getPropertyPriority(p)].join("\n") : "";
    };
    const read = ({ el, kind, name }) =>
        kind === "scroll"
            ? `${el.scrollLeft},${el.scrollTop}`
            : kind === "style"
              ? inline(el.style, name)
              : kind === "attr"
                ? el.getAttribute(name)
                : kind === "data"
                  ? el.data
                  : [...el.childNodes];

    /** What the scripts changed since the last look. The values are read when the frame is complete. */
    const notice = (records, f) => {
        const old = new Map();
        for (const r of records) {
            const el = r.target;
            if (r.type === "characterData") track(el, "data", "", r.oldValue, f);
            else if (r.type === "childList") {
                if (old.has(el)) continue;
                old.set(el, 1);
                if (tracks.has(`${idOf(el)} kids `)) continue;
                // what was inside before all of these changes, by undoing them from the last to the first
                const kids = [...el.childNodes];
                for (const q of records.filter((q) => q.type === "childList" && q.target === el).reverse()) {
                    for (const n of q.addedNodes) if (kids.includes(n)) kids.splice(kids.indexOf(n), 1);
                    const at = q.nextSibling ? kids.indexOf(q.nextSibling) : kids.length;
                    kids.splice(at < 0 ? kids.length : at, 0, ...q.removedNodes);
                }
                track(el, "kids", "", kids, f);
            } else if (r.attributeName === "style" && el.style) {
                if (old.has(el.style)) continue;
                old.set(el.style, 1);
                const was = styles(r.oldValue),
                    now = el.style;
                for (const p of new Set([...was, ...now]))
                    if (inline(was, p) !== inline(now, p)) track(el, "style", p, inline(was, p), f);
            } else track(el, "attr", r.attributeName, r.oldValue, f);
        }
    };

    /** Transitions and animations that a script started are kept at the clock's time. */
    const animations = () => {
        for (const a of document.getAnimations()) {
            if (base.has(a) || live.has(a)) continue;
            if (a instanceof CSSAnimation && [...base].some((b) => b.animationName && nameOf(b) === nameOf(a))) {
                base.add(a); // the same one, back after its element was hidden
                continue;
            }
            live.set(a, C.now);
        }
        for (const [a, from] of live) {
            const end = a.effect.getComputedTiming().endTime / (a.playbackRate || 1),
                fill = a.effect.getComputedTiming().fill;
            if (a.playState === "idle") live.delete(a);
            else if (C.now - from >= end && !/forwards|both/.test(fill)) {
                live.delete(a);
                const { target } = a.effect;
                if (a instanceof CSSTransition) {
                    a.cancel();
                    target?.dispatchEvent(
                        new TransitionEvent("transitionend", { bubbles: true, propertyName: a.transitionProperty }),
                    );
                } else a.finish();
            } else {
                a.pause();
                a.currentTime = (C.now - from) * (a.playbackRate || 1);
            }
        }
    };
    const NOT = new Set(["offset", "computedOffset", "easing", "composite"]);
    const sampled = (f) => {
        for (const a of live.keys()) {
            const { target: el, pseudoElement } = a.effect;
            if (!el || pseudoElement) {
                if (el) L.note(`an animation that a script starts on ${pseudoElement} is not shown`);
                continue;
            }
            const now = getComputedStyle(el);
            for (const k of a.effect.getKeyframes())
                for (const p in k) {
                    if (NOT.has(p)) continue;
                    const name = p.startsWith("--") ? p : p.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()),
                        t = track(el, "over", name, "", f);
                    t.values[f] = now.getPropertyValue(name);
                }
        }
    };

    const snapshots = (f, waiting) => {
        // A page on HyperFrames' seek protocol draws its canvases itself whenever a frame is shown.
        if (C.hfSeek) return C.drawn.clear();
        for (const c of C.drawn) {
            if (!(c instanceof HTMLCanvasElement) || !c.isConnected || !c.width || !c.height) continue;
            if (!canvases.has(c)) canvases.set(c, { versions: Array(Math.max(0, f)).fill(0), pictures: [null] });
            const { pictures } = canvases.get(c),
                i = f < 0 ? 0 : pictures.length; // before the first frame only the last picture counts
            if (C.workerPictures.has(c)) {
                pictures[i] = C.workerPictures.get(c); // a worker draws it, and sent its picture
                continue;
            }
            try {
                waiting.push(
                    new Promise((done) =>
                        c.toBlob((b) => {
                            pictures[i] = b;
                            done();
                        }),
                    ),
                );
                pictures[i] = null;
            } catch {
                L.note("a canvas holds a picture from another site, so it cannot be read");
            }
        }
        C.drawn.clear();
        if (f >= 0) for (const c of canvases.values()) c.versions[f] = c.pictures.length - 1;
    };

    /** Runs the film once. After this, L.seek shows any frame. */
    L.play = async (o) => {
        ({ fps, frames: N } = o);
        first = Math.round(o.start * fps);
        const seen = [], // records arrive here whenever a script waits
            observer = new MutationObserver((records) => seen.push(...records)),
            changes = () => [...seen.splice(0), ...observer.takeRecords()],
            ticks = Math.max(1, Math.round(60 / fps)); // a screen shows about 60 frames a second, and scripts expect that
        const watch = {
            attributes: true,
            attributeOldValue: true,
            characterData: true,
            characterDataOldValue: true,
            childList: true,
            subtree: true,
        };
        observer.observe(document.documentElement, watch);
        // inside shadow roots too, those there now and those that scripts make while they run
        for (const r of C.shadows.values()) observer.observe(r, watch);
        C.onShadow = (r) => observer.observe(r, watch);
        L.seek(0);
        for (const a of document.getAnimations()) base.add(a);
        changes();
        for (let k = 0; k < first + N; k++) {
            const f = k - first,
                waiting = [];
            const after = (last) => {
                notice(changes(), f);
                animations();
                if (last === "end") snapshots(f, waiting);
            };
            for (let i = k ? 1 : ticks; i <= ticks; i++) {
                const t = (k - 1 + i / ticks) / fps;
                notice(changes(), f);
                L.seek(t); // first the timelines: scripts read what those set
                changes();
                await C.advance(t * 1000, (drew) => after(drew && i === ticks ? "end" : ""));
            }
            after();
            if (f >= 0) {
                // scroll positions, from the first frame in which a script scrolled
                for (const el of C.scrolled) if (!tracks.has(`${idOf(el)} scroll `)) track(el, "scroll", "", "0,0", f);
                for (const t of tracks.values()) if (t.kind !== "over") t.values[f] = read(t);
                sampled(f);
            }
            await Promise.all(waiting);
        }
        observer.disconnect();
        C.onShadow = null;
        C.stop();
        for (const a of live.keys()) a.cancel();
        // A canvas with 3D contents cannot be painted on, so a plain one takes its place.
        for (const [c, kept] of [...canvases]) {
            if (!c.solid) continue;
            const plain = c.cloneNode();
            c.replaceWith(plain);
            canvases.delete(c);
            canvases.set(plain, kept);
            for (const t of tracks.values()) {
                if (t.el === c) t.el = plain;
                if (t.kind === "kids") t.values = t.values.map((v) => v?.map((n) => (n === c ? plain : n)));
            }
        }
        for (const [k, t] of tracks)
            if (t.kind !== "over" && t.values.every((v) => same(v, t.values[0]))) {
                put(t, 0);
                tracks.delete(k);
            }
        L.restyled = [...tracks.values()].some((t) => {
            const el = t.el.nodeType === 1 ? t.el : t.el.parentElement;
            return el?.closest("head, style");
        });
        L.tape = replay;
        return { tracks: tracks.size, canvases: canvases.size };
    };
    const same = (a, b) => a === b || (Array.isArray(a) && a.length === b?.length && a.every((n, i) => n === b[i]));

    const under = new Map(); // what an element's own style said where a transition's value stands now
    const put = (t, f) => {
        const { el, kind, name } = t,
            v = t.values[f];
        if (kind === "over") {
            const key = `${idOf(el)} ${name}`;
            if (v) {
                if (!under.has(key)) under.set(key, inline(el.style, name));
                // Not "important": the rules that page.js captures layers with must win. Nothing else competes, because
                // transitions are off by now and the animations that scripts started are cancelled.
                if (inline(el.style, name) !== v + "\n") el.style.setProperty(name, v);
            } else if (under.has(key)) {
                const [was, priority] = (tracks.has(`${idOf(el)} style ${name}`) ? "" : under.get(key)).split("\n");
                if (was) el.style.setProperty(name, was, priority);
                else el.style.removeProperty(name);
                under.delete(key);
            }
            return;
        }
        if (same(read(t), v)) return;
        if (kind === "scroll") {
            const [x, y] = v.split(",").map(Number);
            el.scrollLeft = x;
            el.scrollTop = y;
        } else if (kind === "data") el.data = v;
        else if (kind === "kids") el.replaceChildren(...v);
        else if (kind === "style") {
            const [was, priority] = v.split("\n");
            if (was) el.style.setProperty(name, was, priority);
            else el.style.removeProperty(name);
        } else if (v === null) el.removeAttribute(name);
        else el.setAttribute(name, v);
    };
    let at = 0;
    const replay = (time) => {
        at = Math.min(N - 1, Math.max(0, Math.floor(time * fps + 1e-3) - first));
        // Overrides go first when they end, and last when they hold, so the style below is right in both cases.
        const over = [...tracks.values()].filter((t) => t.kind === "over");
        for (const t of over) if (!t.values[at]) put(t, at);
        for (const t of tracks.values()) if (t.kind !== "over") put(t, at);
        for (const t of over) if (t.values[at]) put(t, at);
        for (const a of document.getAnimations())
            if (!base.has(a) && ![...base].some((b) => b.animationName && nameOf(b) === nameOf(a))) a.cancel();
    };
    /** The PNG that a canvas showed in frame f, as base64, or null when there is none. */
    L.canvasPng = async (c, f) => {
        const kept = canvases.get(c),
            blob = kept?.pictures[kept.versions[f]];
        if (!blob) return null;
        const bytes = new Uint8Array(await blob.arrayBuffer());
        let s = "";
        for (let i = 0; i < bytes.length; i += 32768) s += String.fromCharCode(...bytes.subarray(i, i + 32768));
        return btoa(s);
    };
    /** Which picture a canvas shows now. Equal numbers mean equal pictures. */
    L.canvasVersion = (c) => canvases.get(c)?.versions[at];
    /** Paints the canvases for the frame that was sought last. */
    L.paint = async () => {
        for (const [c, { versions, pictures }] of canvases) {
            const v = versions[at];
            if (c.shows === v) continue;
            c.shows = v;
            const picture = pictures[v] && (await createImageBitmap(pictures[v]));
            if (picture && (c.width !== picture.width || c.height !== picture.height)) {
                c.width = picture.width;
                c.height = picture.height;
            }
            const g = c.getContext("2d");
            g.reset();
            if (picture) g.drawImage(picture, 0, 0);
            picture?.close();
        }
    };
})();
