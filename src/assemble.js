// A page can keep parts of itself in other files: <div data-composition-src="compositions/captions.html">.
// They are put into the page before anything else reads it, so fonts, layers and timing see one complete page.
import { existsSync, readFileSync, statSync } from "node:fs";
import { posix, resolve, sep } from "node:path";

const MOUNT = "data-composition-src";

/** Returns the complete page, and the text of every file it was made from. */
export async function assemble(html, project, browser, blank, variables = {}) {
    const sources = [html];
    const usesVariables = /data-composition-variables|data-variable-values|data-var-(text|src)|getVariables/.test(html);
    if (!html.includes(MOUNT) && !usesVariables && !variables.given) return { html, sources };
    const inside = (path) => {
        const f = resolve(project, path);
        return f.startsWith(project + sep) && existsSync(f) && statSync(f).isFile() ? f : null;
    };
    const page = await browser.newPage();
    try {
        await page.goto(blank);
        await page.exposeFunction("readPart", (path) => {
            const f = inside(path);
            if (!f) return null;
            const text = readFileSync(f, "utf8");
            sources.push(text);
            return text;
        });
        // An address inside a part is relative to that part's folder if such a file exists there, otherwise to the project.
        await page.exposeFunction("assetPath", (part, address) => {
            if (!address || /^([a-z][a-z\d+.-]*:|\/|#)/i.test(address)) return address;
            const [, path, rest] = /^([^?#]*)(.*)$/s.exec(address),
                near = posix.join(posix.dirname(part), path);
            try {
                return inside(decodeURIComponent(near)) ? near + rest : address;
            } catch {
                return address;
            }
        });
        return { html: await page.evaluate(join, html, MOUNT, variables), sources };
    } finally {
        await page.close();
    }
}

/* Everything below runs inside Chrome. */
async function join(html, MOUNT, { given = null, strict = false } = {}) {
    const { readPart, assetPath } = window;
    const parse = (text) => new DOMParser().parseFromString(text, "text/html");
    const doc = parse(html),
        scripts = [];
    let count = 0;

    const eachAddress = async (text, part) => {
        const found = [...text.matchAll(/url\(\s*(["']?)([^"')]+)\1\s*\)/g)];
        for (const [whole, , address] of found) {
            const path = await assetPath(part, address.trim());
            if (path !== address.trim()) text = text.replaceAll(whole, `url("${path}")`);
        }
        return text;
    };

    // The part's rules apply inside the part only. Fonts and keyframes cannot be limited, so they stay outside.
    const scoped = (css, scope, authored) => {
        css = css.replace(/\/\*[\s\S]*?\*\//g, "");
        const inner = [],
            outer = [];
        for (let i = 0; i < css.length;) {
            let j = i,
                depth = 0,
                quote = null;
            for (; j < css.length; j++) {
                const c = css[j];
                if (quote) {
                    if (c === "\\") j++;
                    else if (c === quote) quote = null;
                } else if (c === '"' || c === "'") quote = c;
                else if (c === "{") depth++;
                else if ((c === "}" && --depth <= 0) || (c === ";" && !depth)) {
                    j++;
                    break;
                }
            }
            const rule = css.slice(i, j).trim();
            if (rule)
                (/^@(font-face|(-webkit-)?keyframes|import|property|charset|namespace)/i.test(rule)
                    ? outer
                    : inner
                ).push(rule);
            i = j;
        }
        const selectors = (text) =>
            text.replace(/([^{};]+)\{/g, (all, s) => {
                if (s.trim().startsWith("@")) return all;
                s = s.replace(/(^|[\s,>+~(])(:root|html|body)(?![\w-])/g, "$1:scope");
                if (authored)
                    s = s.replace(
                        new RegExp(
                            `#${RegExp.escape ? RegExp.escape(authored) : authored.replace(/[^\w-]/g, "\\$&")}(?![\\w-])`,
                            "g",
                        ),
                        (id) => `:is(${id}, [data-part-root="${authored}"])`,
                    );
                return s + "{";
            });
        return `${outer.join("\n")}\n@scope (${scope}) {\n${selectors(inner.join("\n"))}\n}`;
    };

    const mount = async (host, trail) => {
        const part = host.getAttribute(MOUNT),
            text = await readPart(part);
        if (trail.includes(part)) throw new Error(`${part} loads itself`);
        if (!text?.trim()) throw new Error(`the page loads ${part}, which is missing, empty or outside the project`);
        const source = parse(text),
            template = source.querySelector("template"),
            content = template ? template.content : source;
        const id = host.getAttribute("data-composition-id"),
            all = [...content.querySelectorAll("[data-composition-id]")];
        const inner = all.find((e) => e.getAttribute("data-composition-id") === id) || all[0] || null;
        // The part's own variables: declared on its file's <html> or root, given values by the element that mounts it
        const declaredHere = declared(source.documentElement, part) ?? declared(inner, part) ?? [];
        host.setAttribute(
            "data-part-vars",
            JSON.stringify(values(declaredHere, readValues(host, part), `${part}'s data-variable-values`)),
        );
        const name = inner?.getAttribute("data-composition-id") || id || "";
        const number = String(++count),
            scope = `[data-part="${number}"]`;
        if (!id && name) host.setAttribute("data-composition-id", name);
        host.setAttribute("data-part", number);
        host.removeAttribute(MOUNT);

        const pieces = (selector) => [
            ...new Set([
                ...(template ? source.head.querySelectorAll(selector) : []),
                ...content.querySelectorAll(selector),
            ]),
        ];
        const authored = inner?.id || "";
        for (const link of pieces("link[rel~=stylesheet], link[rel~=preconnect]")) {
            link.setAttribute("href", await assetPath(part, link.getAttribute("href")));
            doc.head.append(doc.importNode(link, true));
            link.remove();
        }
        for (const style of pieces("style")) {
            const made = doc.createElement("style");
            made.textContent = scoped(await eachAddress(style.textContent, part), scope, authored);
            doc.head.append(made);
            style.remove();
        }
        for (const script of pieces("script")) {
            const type = (script.type || "").toLowerCase();
            if (type && !/^(text|application)\/javascript$|^module$/.test(type)) continue; // data, not code
            scripts.push(
                script.hasAttribute("src")
                    ? { src: await assetPath(part, script.getAttribute("src")), type }
                    : { code: script.textContent, type, scope, name },
            );
            script.remove();
        }
        const body = inner || (template ? content : source.body);
        for (const e of body.querySelectorAll("[src], [href], [poster], [style]"))
            for (const a of ["src", "href", "poster", "style"])
                if (e.hasAttribute(a))
                    e.setAttribute(
                        a,
                        a === "style"
                            ? await eachAddress(e.getAttribute(a), part)
                            : await assetPath(part, e.getAttribute(a)),
                    );
        if (inner) {
            for (const a of ["data-width", "data-height", "data-duration"])
                if (inner.hasAttribute(a) && !host.hasAttribute(a)) host.setAttribute(a, inner.getAttribute(a));
            for (const a of [
                "data-composition-id",
                "data-start",
                "data-duration",
                "data-end",
                "data-track-index",
                "id",
            ])
                inner.removeAttribute(a);
            if (authored) inner.setAttribute("data-part-root", authored);
            host.replaceChildren(doc.importNode(inner, true));
        } else host.replaceChildren(...[...body.childNodes].map((n) => doc.importNode(n, true)));
        for (const next of host.querySelectorAll(`[${MOUNT}]`)) await mount(next, [...trail, part]);
    };
    // Variables, as HyperFrames has them: an array of { id, type, default } declared on <html> (or a part's root),
    // values given at render time or by a part's host, and bound with data-var-text, data-var-src, var(--id) and
    // window.__hyperframes.getVariables().
    function declared(el, where) {
        const text = el?.getAttribute?.("data-composition-variables");
        if (!text) return null;
        let list;
        try {
            list = JSON.parse(text);
        } catch {
            throw new Error(`data-composition-variables in ${where} is not valid JSON`);
        }
        if (!Array.isArray(list) || list.some((d) => !d || typeof d.id !== "string"))
            throw new Error(`data-composition-variables in ${where} must be a list of { id, type, default }`);
        return list;
    }
    function readValues(host, where) {
        const text = host.getAttribute("data-variable-values");
        if (!text) return {};
        try {
            const v = JSON.parse(text);
            if (v && typeof v === "object" && !Array.isArray(v)) return v;
        } catch {
            /* reported below */
        }
        throw new Error(`data-variable-values for ${where} must be a JSON object`);
    }
    function values(list, set, where) {
        const out = {};
        for (const d of list) if (d.default !== undefined) out[d.id] = d.default;
        for (const [k, v] of Object.entries(set)) {
            if (!list.some((d) => d.id === k)) {
                if (strict) throw new Error(`${where} sets "${k}", which is not a declared variable`);
                continue; // HyperFrames leaves out values that nothing declares
            }
            out[k] = v;
        }
        return out;
    }
    const cssValue = (v) => (typeof v === "string" ? v : typeof v === "boolean" ? (v ? "1" : "0") : String(v));
    /** Puts the values into the elements of one scope: the page outside its parts, or one part outside deeper ones. */
    const bind = (scope, own, vals) => {
        for (const [k, v] of Object.entries(vals))
            if (/^[\w-]+$/.test(k)) scope.style?.setProperty("--" + k, cssValue(v));
        for (const e of scope.querySelectorAll("[data-var-text], [data-var-src]")) {
            if ((e.closest("[data-part]") || null) !== own) continue;
            const t = e.getAttribute("data-var-text"),
                s = e.getAttribute("data-var-src");
            if (t && t in vals) e.textContent = String(vals[t]);
            if (s && s in vals) {
                const v = String(vals[s]);
                if (e.tagName === "VIDEO" || e.tagName === "AUDIO")
                    e.querySelectorAll("source").forEach((x) => x.remove());
                e.setAttribute("src", v);
            }
        }
    };
    const rootVars = values(declared(doc.documentElement, "index.html") ?? [], given ?? {}, "--variables");
    doc.documentElement.setAttribute("data-root-vars", JSON.stringify(rootVars));

    for (const host of [...doc.querySelectorAll(`[${MOUNT}]`)]) await mount(host, []);

    bind(doc.documentElement, null, rootVars);
    for (const host of doc.querySelectorAll("[data-part-vars]"))
        bind(host, host, JSON.parse(host.getAttribute("data-part-vars")));

    // A part's script looks for elements in its own part first, so two parts can use the same ids.
    const helper = (scope, name, run) => {
        const host = document.querySelector(scope);
        const find = (s) => {
            if (typeof s === "string")
                s = s.replace(/#([\w-]+)/g, (id, n) =>
                    host.querySelector(`[data-part-root="${n}"]`) ? `[data-part-root="${n}"]` : id,
                );
            const own = [...(host.matches(s) ? [host] : []), ...host.querySelectorAll(s)];
            return own.length ? own : [...document.querySelectorAll(s)];
        };
        const mine = {
            querySelector: (s) => find(s)[0] ?? null,
            querySelectorAll: find,
            getElementById: (id) => find("#" + CSS.escape(id))[0] ?? null,
        };
        const view = new Proxy(document, {
            get: (d, k) => mine[k] ?? (typeof d[k] === "function" ? d[k].bind(d) : d[k]),
            set: (d, k, v) => {
                d[k] = v;
                return true;
            },
        });
        const timelines = (window.__timelines ||= {}),
            before = timelines[name];
        const go = () => {
            const outer = window.__partVars;
            window.__partVars = JSON.parse(host.getAttribute("data-part-vars") || "null");
            try {
                run(view);
            } finally {
                window.__partVars = outer;
            }
        };
        if (window.gsap?.context) window.gsap.context(go, { querySelectorAll: find });
        else go();
        if (timelines[name] && timelines[name] !== before)
            (window.__partTimelines ||= []).push([host, timelines[name]]);
    };
    const add = (code, attributes = {}) => {
        const s = doc.createElement("script");
        for (const [k, v] of Object.entries(attributes)) if (v) s.setAttribute(k, v);
        s.textContent = code;
        doc.body.append(s);
    };
    const present = new Set([...doc.querySelectorAll("script[src]")].map((s) => s.getAttribute("src")));
    const library = (src) => /\/(gsap)@[^/]+\/.*?([^/]+)$/.exec(src)?.slice(1).join("/") || src; // one copy of GSAP, whatever its version
    const loaded = new Set([...present].map(library));
    // first, so every script can ask for the values
    const first = doc.createElement("script");
    first.textContent = `window.__hyperframes = Object.assign(window.__hyperframes || {}, { getVariables: () => ({ ...(window.__partVars || JSON.parse(document.documentElement.getAttribute("data-root-vars") || "{}")) }) });`;
    doc.head.prepend(first);
    add(`window.__part = ${helper};`);
    for (const s of scripts) {
        if (s.src) {
            if (!loaded.has(library(s.src))) {
                loaded.add(library(s.src));
                add("", { src: s.src, type: s.type });
            }
            continue;
        }
        if (s.type === "module") {
            add(s.code, { type: "module" });
            continue;
        } // may import, so it cannot be wrapped
        add(
            `window.__part(${JSON.stringify(s.scope)}, ${JSON.stringify(s.name)}, function (document) { (function () {\n${s.code}\n})(); });`,
        );
    }
    return "<!doctype html>\n" + doc.documentElement.outerHTML;
}
