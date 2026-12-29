// Serves the project to Chrome. Footage is never sent: the native program decodes it, and Chrome only sees still pictures.
import {
    createReadStream,
    createWriteStream,
    existsSync,
    mkdirSync,
    renameSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import { pipeline } from "node:stream/promises";

const TYPES = {
    ".html": "text/html",
    ".js": "text/javascript",
    ".mjs": "text/javascript",
    ".css": "text/css",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".ttf": "font/ttf",
    ".json": "application/json",
    ".wasm": "application/wasm",
};
const MEDIA = /\.(mp4|webm|mov|m4v|wav|mp3|m4a|aac)$/i;
const CDN = /https:\/\/cdn\.jsdelivr\.net\/[^"'\s)]+\.js/g;

// Scripts from jsDelivr are downloaded once and kept, so later renders work offline.
async function script(url) {
    if (!url.startsWith("https://cdn.jsdelivr.net/")) throw new Error("not a jsDelivr address");
    const folder = join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "vilo-render");
    const file = join(folder, url.replace(/[^\w.@-]+/g, "_"));
    if (!existsSync(file)) {
        const reply = await fetch(url);
        if (!reply.ok) throw new Error("cannot fetch " + url);
        mkdirSync(folder, { recursive: true });
        const partial = `${file}.${process.pid}`;
        writeFileSync(partial, Buffer.from(await reply.arrayBuffer()));
        renameSync(partial, file);
    }
    return file;
}

/** Starts empty; call show(html) before opening the page. */
export async function serve(project, work, note) {
    let html = "";
    const server = createServer(async (request, reply) => {
        try {
            const path = decodeURIComponent(new URL(request.url, "http://x").pathname);
            if (path === "/" || path === "/index.html") {
                reply.setHeader("content-type", "text/html; charset=utf-8");
                return reply.end(html);
            }
            if (path === "/__empty") {
                reply.setHeader("content-type", "text/html; charset=utf-8");
                return reply.end("<!doctype html>");
            }
            if (request.method === "PUT") {
                const [, name] = /^\/__tmp\/([\w-]+\.f32)$/.exec(path); // sound that Chrome has worked on
                await pipeline(request, createWriteStream(join(work, name)));
                return reply.end();
            }
            let file;
            if (path.startsWith("/__cdn/"))
                file = await script(path.slice(7)).catch((e) => {
                    note(e.message);
                    throw e;
                });
            else {
                const folder = path.startsWith("/__tmp/") ? work : project;
                file = resolve(folder, "." + (folder === work ? path.slice(6) : path));
                if (!file.startsWith(folder + sep) || MEDIA.test(file) || !existsSync(file) || !statSync(file).isFile())
                    throw new Error("not found");
            }
            reply.setHeader("content-type", TYPES[extname(file).toLowerCase()] || "application/octet-stream");
            createReadStream(file).pipe(reply);
        } catch {
            reply.statusCode = 404;
            reply.end();
        }
    });
    await new Promise((done, fail) => {
        server.once("error", fail);
        server.listen(0, "127.0.0.1", done);
    });
    const address = `http://127.0.0.1:${server.address().port}/`;
    return {
        address,
        show: (page) => {
            html = page.replace(CDN, (url) => "/__cdn/" + encodeURIComponent(url));
        },
        close: () => {
            server.close();
            server.closeAllConnections();
        },
    };
}
