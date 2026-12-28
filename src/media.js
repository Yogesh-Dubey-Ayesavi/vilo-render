// Puts the files a video uses into one folder, under names that are safe in a web page.
import { copyFileSync, existsSync, linkSync, mkdirSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { probe } from "./footage.js";
import { run } from "./run.js";

export function findFile(path) {
    if (typeof path !== "string" || !path) throw new Error("a file path is expected");
    if (/^https?:/i.test(path)) throw new Error(`${path} is a web address: download it first and give the file's path`);
    const file = resolve(path);
    if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`file not found: ${file}`);
    return file;
}

/** A link where possible, so large footage is not copied. */
export function place(file, target) {
    mkdirSync(join(target, ".."), { recursive: true });
    try {
        linkSync(file, target);
    } catch {
        copyFileSync(file, target);
    }
}

export class Assets {
    #names = new Map();

    /** The address of a file inside the page. */
    add(path) {
        const file = findFile(path);
        if (!this.#names.has(file))
            this.#names.set(
                file,
                `assets/${this.#names.size}${extname(file)
                    .toLowerCase()
                    .replace(/[^.\w]/g, "")}`,
            );
        return this.#names.get(file);
    }

    placeIn(folder) {
        for (const [file, name] of this.#names) place(file, join(folder, name));
    }
}

/** Length in seconds, whether the file has sound, and the shape of its picture (width / height), if it has one. */
export async function inspect(path) {
    const file = findFile(path);
    const args = ["-v", "error", "-show_entries", "stream=codec_type:format=duration", "-of", "json", file];
    const { streams = [], format = {} } = JSON.parse(await run("ffprobe", args));
    const has = (type) => streams.some((s) => s.codec_type === type);
    const picture = has("video") ? await probe(file) : null;
    return {
        duration: Number(format.duration) || 0,
        sound: has("audio"),
        shape: picture ? picture.w / picture.h : null,
    };
}
