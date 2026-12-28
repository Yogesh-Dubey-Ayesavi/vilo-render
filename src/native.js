// Compiles the native programs on first use and again when their source changes.
import { existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "./run.js";

const home = dirname(dirname(fileURLToPath(import.meta.url)));
const LIBRARIES = ["libavcodec", "libavformat", "libswscale", "libavutil"];
const current = (program, source) => existsSync(program) && statSync(program).mtimeMs >= statSync(source).mtimeMs;

// Compiled beside the target and then moved, so two renders starting together never see half a program.
async function compile(program, command, args) {
    mkdirSync(dirname(program), { recursive: true });
    const partial = `${program}.${process.pid}.${Math.random().toString(36).slice(2)}`;
    await run(command, [...args, "-o", partial]);
    renameSync(partial, program);
}

async function buildCpu() {
    const source = join(home, "native/cpu.cpp"),
        program = join(home, "build/cpu-render");
    if (current(program, source)) return program;
    const flags = async (kind) => (await run("pkg-config", [kind, ...LIBRARIES])).split(/\s+/).filter(Boolean);
    let cflags, libs;
    try {
        [cflags, libs] = await Promise.all([flags("--cflags"), flags("--libs")]);
    } catch (e) {
        throw new Error(
            "The FFmpeg development files are missing. Install them with: brew install ffmpeg pkg-config (Mac), or: sudo apt install ffmpeg g++ pkg-config libavcodec-dev libavformat-dev libswscale-dev (Linux). " +
                e.message,
        );
    }
    const machine = process.arch === "x64" ? ["-march=x86-64-v3"] : [];
    await compile(program, process.env.CXX || "c++", [
        "-std=c++17",
        "-O3",
        "-ffast-math",
        ...machine,
        "-Wno-deprecated-declarations",
        ...cflags,
        source,
        ...libs,
        "-lpthread",
    ]);
    return program;
}

async function buildGpu() {
    if (process.platform !== "darwin") return null;
    const source = join(home, "native/gpu.swift"),
        program = join(home, "build/gpu-render");
    if (!current(program, source)) await compile(program, "swiftc", ["-O", source]);
    return program;
}

let building;
export function build() {
    building ||= (async () => {
        const [cpu, gpu] = await Promise.allSettled([buildCpu(), buildGpu()]);
        if (cpu.status === "rejected") throw cpu.reason;
        return { cpu: cpu.value, gpu: gpu.value ?? null, gpuError: gpu.reason?.message ?? null };
    })().catch((e) => {
        building = null;
        throw e;
    });
    return building;
}
