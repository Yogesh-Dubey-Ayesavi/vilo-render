/**
 * Runs inside Chrome before the page's own scripts, so it must not use anything outside itself.
 * With run: false it only notices whether something asks for animation frames, in window.__clock.wanted.
 * With run: true, time stands still. Timers, animation frames, dates and random numbers follow a clock that moves only
 * when tape.js moves it, so a script does the same thing in every render.
 * now: the date at the start of the film, in milliseconds.
 */
export function clock({ run, now: began, shader = false }) {
    const real = {
        frame: window.requestAnimationFrame.bind(window),
        timeout: window.setTimeout.bind(window),
    };
    const C = (window.__clock = { frame: real.frame, run, wanted: false, now: 0, hfSeek: false });
    // HyperFrames' seek protocol: a page that listens for "hf-seek" draws when page.js says which time to show,
    // and may hand a promise to window.__hf.buildReady while it builds itself.
    window.__hf ??= {};
    // HyperShader's transitions blend two live scenes, as HyperFrames draws them: page.js seeks through
    // window.__hf.seek, which HyperShader wraps, and asks it to draw each frame.
    if (shader) {
        window.__HF_PAGE_SIDE_COMPOSITING__ = window.__HF_VIRTUAL_TIME__ = true;
        window.__hf.seek = Object.assign(() => {}, { vilo: true });
        C.hfSeek = true;
    }
    // Elements that scripts scroll: scrolling changes what shows without changing the page, so it is noticed here.
    C.scrolled = new Set();
    for (const name of ["scrollTop", "scrollLeft"]) {
        const own = Object.getOwnPropertyDescriptor(Element.prototype, name);
        Object.defineProperty(Element.prototype, name, {
            ...own,
            set(v) {
                C.scrolled.add(this);
                own.set.call(this, v);
            },
        });
    }
    for (const name of ["scroll", "scrollTo", "scrollBy", "scrollIntoView"]) {
        const own = Element.prototype[name];
        if (own)
            Element.prototype[name] = function (...args) {
                if (name === "scrollIntoView")
                    for (let p = this.parentElement; p; p = p.parentElement) C.scrolled.add(p);
                else C.scrolled.add(this);
                return own.apply(this, args);
            };
    }
    for (const name of ["scroll", "scrollTo", "scrollBy"]) {
        const own = window[name].bind(window);
        window[name] = (...args) => {
            C.scrolled.add(document.scrollingElement || document.documentElement);
            return own(...args);
        };
    }
    // Shadow roots, open and closed, so what scripts change inside them can be seen.
    C.shadows = new Map(); // host -> its shadow root
    const attach = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (...args) {
        const root = attach.apply(this, args);
        C.shadows.set(this, root);
        C.onShadow?.(root);
        return root;
    };
    const listen = window.addEventListener;
    window.addEventListener = function (type, ...rest) {
        if (type === "hf-seek") C.hfSeek = true;
        return listen.call(this, type, ...rest);
    };
    if (!run) {
        window.requestAnimationFrame = (callback) => {
            // GSAP and Lottie ask for frames too, but they are moved to each frame's time.
            if (!C.wanted && !/gsap|lottie|TweenMax/i.test(new Error().stack)) C.wanted = true;
            return real.frame(callback);
        };
        return;
    }

    let frames = new Map(),
        timers = new Map(),
        id = 1e6,
        stopped = false;
    const report = (e) => real.timeout(() => window.reportError(e)); // shown, as a browser would, without stopping the rest
    const call = (callback, args) => {
        try {
            if (typeof callback === "function") callback.apply(window, args);
            else window.eval(String(callback));
        } catch (e) {
            report(e);
        }
    };
    window.requestAnimationFrame = (callback) => {
        if (!stopped) frames.set(++id, callback);
        return id;
    };
    window.cancelAnimationFrame = (i) => void frames.delete(i);
    let firing = false;
    const add = (callback, wait, args, every) => {
        // Inside a timer the next one waits a little, so a chain of zero waits ends.
        const ms = Math.max(firing || every ? 1 : 0, Number(wait) || 0);
        if (!stopped) timers.set(++id, { callback, args, due: C.now + ms, every: every ? ms : 0 });
        return id;
    };
    window.setTimeout = (callback, wait, ...args) => add(callback, wait, args, false);
    window.setInterval = (callback, wait, ...args) => add(callback, wait, args, true);
    window.clearTimeout = window.clearInterval = (i) => void timers.delete(i);
    window.requestIdleCallback = (callback) =>
        add(callback, 1, [{ didTimeout: false, timeRemaining: () => 10 }], false);
    window.cancelIdleCallback = window.clearTimeout;

    const RealDate = Date;
    window.Date = class Date extends RealDate {
        constructor(...given) {
            if (given.length) super(...given);
            else super(began + C.now);
        }
        static now() {
            return Math.floor(began + C.now);
        }
    };
    performance.now = () => C.now;
    let seed = 0x9e3779b9;
    Math.random = () => {
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
    };
    Crypto.prototype.getRandomValues = (a) => {
        const bytes = new Uint8Array(a.buffer, a.byteOffset, a.byteLength);
        for (let i = 0; i < bytes.length; i++) bytes[i] = Math.random() * 256;
        return a;
    };

    // Lets everything run that waits for a promise. Timers are ours, so a message is used.
    const { port1, port2 } = new MessageChannel(),
        waiting = [];
    port1.onmessage = () => waiting.shift()();
    C.settle = () =>
        new Promise((done) => {
            waiting.push(done);
            port2.postMessage(0);
        });

    const next = (until) => {
        let first = null;
        for (const [i, t] of timers) if (t.due <= until && (!first || t.due < first[1].due)) first = [i, t];
        return first;
    };
    const fire = ([i, t]) => {
        if (t.every) t.due += t.every;
        else timers.delete(i);
        firing = true;
        call(t.callback, t.args);
        firing = false;
    };
    const flush = () => {
        const all = frames;
        frames = new Map();
        for (const [i, callback] of all) {
            all.delete(i);
            call(callback, [C.now]);
        }
    };
    /** Moves time forward: first the timers that are due, in order, then one animation frame. */
    C.advance = async (to, afterEach) => {
        for (let t; (t = next(to + 1e-6));) {
            C.now = Math.max(C.now, t[1].due);
            fire(t);
            await C.settle();
            afterEach();
        }
        // the workers' own timers and frames, up to the same time; what they drew arrives with their answer
        await Promise.all(workers.map((w) => w.advance(to)));
        C.now = to;
        flush();
        afterEach(true);
        await C.settle();
    };
    /** Runs what is waiting without moving time, for a page that is still building itself. */
    C.setup = async () => {
        const t = next(Infinity);
        if (t) fire(t);
        flush();
        await C.settle();
    };
    C.stop = () => {
        stopped = true;
        frames.clear();
        timers.clear();
    };

    // Which canvases were drawn on since the last look.
    C.drawn = new Set();

    // Web workers run on this clock too. Each starts with the same stand-ins for timers, frames, dates and random
    // numbers (inWorker below), and moves only when this clock moves it. A canvas handed to a worker with
    // transferControlToOffscreen comes back as a PNG of what the worker drew, after every step.
    const workers = [],
        offscreenIds = new WeakMap();
    C.placeholders = new Map(); // id -> the page's canvas whose drawing a worker does
    C.workerPictures = new Map(); // that canvas -> what the worker drew last, as a PNG
    const transfer = HTMLCanvasElement.prototype.transferControlToOffscreen;
    if (transfer)
        HTMLCanvasElement.prototype.transferControlToOffscreen = function () {
            const off = transfer.call(this),
                id = C.placeholders.size + 1;
            offscreenIds.set(off, id);
            C.placeholders.set(id, this);
            this.solid = true; // it cannot be painted on later, see tape.js
            return off;
        };
    const RealWorker = window.Worker,
        post = RealWorker?.prototype.postMessage;
    if (RealWorker)
        window.Worker = function Worker(url, options = {}) {
            const address = new URL(url, location.href).href,
                start =
                    options.type === "module"
                        ? `await import(${JSON.stringify(address)});`
                        : `importScripts(${JSON.stringify(address)});`;
            const code = `(${inWorker})(${JSON.stringify(address)}, ${began}, ${C.now}, ${workers.length});\n${start}`;
            const w = new RealWorker(URL.createObjectURL(new Blob([code], { type: "text/javascript" })), options);
            const channel = new MessageChannel(),
                answers = new Map();
            post.call(w, { __vclock: channel.port2 }, [channel.port2]);
            w.postMessage = function (data, more) {
                const list = Array.isArray(more) ? more : (more?.transfer ?? []);
                return post.call(this, { __vclockData: data, ids: list.map((x) => offscreenIds.get(x) ?? 0) }, more);
            };
            channel.port1.onmessage = ({ data }) => {
                for (const [id, blob] of data.pictures) {
                    const c = C.placeholders.get(id);
                    if (!c) continue;
                    C.workerPictures.set(c, blob);
                    C.drawn.add(c);
                }
                answers.get(data.done)?.();
                answers.delete(data.done);
            };
            let asked = 0;
            workers.push({
                advance: (to) =>
                    new Promise((done) => {
                        answers.set(++asked, done);
                        channel.port1.postMessage({ to, n: asked });
                    }),
            });
            return w;
        };
    if (RealWorker) window.Worker.prototype = RealWorker.prototype;

    /** Runs first inside every worker. */
    function inWorker(address, began, now, which) {
        let frames = new Map(),
            timers = new Map(),
            id = 1e6,
            firing = false;
        const drawn = new Set(),
            ids = new WeakMap(),
            realTimeout = self.setTimeout.bind(self);
        // the worker runs from a copy, so its own relative addresses are resolved against its real file
        const load = self.importScripts?.bind(self);
        if (load) self.importScripts = (...urls) => load(...urls.map((u) => new URL(u, address).href));
        const get = self.fetch.bind(self);
        self.fetch = (u, ...rest) => get(typeof u === "string" ? new URL(u, address).href : u, ...rest);
        const call = (callback, args) => {
            try {
                if (typeof callback === "function") callback.apply(self, args);
            } catch (e) {
                realTimeout(() => {
                    throw e;
                });
            }
        };
        self.requestAnimationFrame = (callback) => (frames.set(++id, callback), id);
        self.cancelAnimationFrame = (i) => void frames.delete(i);
        const add = (callback, wait, args, every) => {
            const ms = Math.max(firing || every ? 1 : 0, Number(wait) || 0);
            timers.set(++id, { callback, args, due: now + ms, every: every ? ms : 0 });
            return id;
        };
        self.setTimeout = (callback, wait, ...args) => add(callback, wait, args, false);
        self.setInterval = (callback, wait, ...args) => add(callback, wait, args, true);
        self.clearTimeout = self.clearInterval = (i) => void timers.delete(i);
        const RealDate = Date;
        self.Date = class Date extends RealDate {
            constructor(...given) {
                if (given.length) super(...given);
                else super(began + now);
            }
            static now() {
                return Math.floor(began + now);
            }
        };
        performance.now = () => now;
        let seed = (0x9e3779b9 + which * 0x632be5ab) | 0;
        Math.random = () => {
            seed = (seed + 0x6d2b79f5) | 0;
            let t = Math.imul(seed ^ (seed >>> 15), seed | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
        };
        for (const [type, names] of [
            [
                self.OffscreenCanvasRenderingContext2D,
                "fillRect clearRect strokeRect fill stroke fillText strokeText drawImage putImageData reset",
            ],
            [self.WebGLRenderingContext, "clear drawArrays drawElements"],
            [self.WebGL2RenderingContext, "clear drawArrays drawElements drawArraysInstanced drawElementsInstanced"],
        ])
            for (const name of names.split(" ")) {
                const own = type?.prototype[name];
                if (own)
                    type.prototype[name] = function (...args) {
                        drawn.add(this.canvas);
                        return own.apply(this, args);
                    };
            }
        const settle = () => new Promise((r) => realTimeout(r, 0));
        const advance = async ({ to, n }) => {
            for (;;) {
                let first = null;
                for (const [i, t] of timers) if (t.due <= to + 1e-6 && (!first || t.due < first[1].due)) first = [i, t];
                if (!first) break;
                const [i, t] = first;
                now = Math.max(now, t.due);
                if (t.every) t.due += t.every;
                else timers.delete(i);
                firing = true;
                call(t.callback, t.args);
                firing = false;
                await settle();
            }
            now = to;
            const all = frames;
            frames = new Map();
            for (const callback of all.values()) call(callback, [now]);
            await settle();
            const pictures = [];
            for (const c of drawn)
                if (ids.has(c) && c.convertToBlob) pictures.push([ids.get(c), await c.convertToBlob()]);
            drawn.clear();
            port.postMessage({ done: n, pictures });
        };
        // the first message brings the clock's port; the page's own messages come wrapped, with which canvases came
        let port = null;
        const find = (v, out, depth = 0) => {
            if (!v || typeof v !== "object" || depth > 4) return;
            if (typeof OffscreenCanvas !== "undefined" && v instanceof OffscreenCanvas) return void out.push(v);
            for (const k in v) find(v[k], out, depth + 1);
        };
        self.addEventListener("message", (e) => {
            const d = e.data;
            if (d && d.__vclock) {
                e.stopImmediatePropagation();
                port = d.__vclock;
                port.onmessage = (m) => advance(m.data);
            } else if (d && "__vclockData" in d) {
                e.stopImmediatePropagation();
                const found = [];
                find(d.__vclockData, found);
                const given = d.ids.filter(Boolean);
                found.forEach((c, i) => given[i] && ids.set(c, given[i]));
                self.dispatchEvent(new MessageEvent("message", { data: d.__vclockData, ports: [...e.ports] }));
            }
        });
    }
    const watch = (type, names) => {
        for (const name of names) {
            const own = type?.prototype[name];
            if (own)
                type.prototype[name] = function (...args) {
                    C.drawn.add(this.canvas);
                    return own.apply(this, args);
                };
        }
    };
    const flat = "fillRect clearRect strokeRect fill stroke fillText strokeText drawImage putImageData reset".split(
            " ",
        ),
        solid =
            "clear drawArrays drawElements drawArraysInstanced drawElementsInstanced drawRangeElements blitFramebuffer clearBufferfv".split(
                " ",
            );
    watch(window.CanvasRenderingContext2D, flat);
    watch(window.WebGLRenderingContext, solid);
    watch(window.WebGL2RenderingContext, solid);
    watch(window.ImageBitmapRenderingContext, ["transferFromImageBitmap"]);
    const context = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (kind, ...rest) {
        const c = context.call(this, kind, ...rest);
        if (c && kind !== "2d") this.solid = true; // it cannot be painted on later, see tape.js
        return c;
    };
}
