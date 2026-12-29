// Compiles the native programs on first use and again when their source changes.
import { existsSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { run } from "./run.js";

const home = dirname(dirname(fileURLToPath(import.meta.url)));
const LIBRARIES = ["libavcodec", "libavformat", "libswscale", "libavutil"];
const windows = process.platform === "win32";
const exe = (name) => (windows ? name + ".exe" : name);
const current = (program, source) => existsSync(program) && statSync(program).mtimeMs >= statSync(source).mtimeMs;

// Compiled beside the target and then moved, so two renders starting together never see half a program.
async function compile(program, command, args) {
    mkdirSync(dirname(program), { recursive: true });
    // the extension stays last, as Windows needs
    const partial = program.replace(/(\.exe)?$/, `.${process.pid}.${Math.random().toString(36).slice(2)}$1`);
    await run(command, [...args, "-o", partial]);
    renameSync(partial, program);
}

async function buildCpu(
    program = join(home, exe("build/cpu-render")),
    sources = [join(home, "native/draw.hpp"), join(home, "native/cpu.cpp")],
    extra = [],
    more = [],
) {
    const source = sources.at(-1);
    if (sources.every((s) => current(program, s))) return program;
    const flags = async (kind) => (await run("pkg-config", [kind, ...LIBRARIES, ...more])).split(/\s+/).filter(Boolean);
    let cflags, libs;
    try {
        [cflags, libs] = await Promise.all([flags("--cflags"), flags("--libs")]);
    } catch (e) {
        throw new Error(
            "The FFmpeg development files are missing. Install them with: brew install ffmpeg pkg-config (Mac), " +
                "sudo apt install ffmpeg g++ pkg-config libavcodec-dev libavformat-dev libswscale-dev (Linux), or " +
                "pacman -S mingw-w64-ucrt-x86_64-gcc mingw-w64-ucrt-x86_64-ffmpeg mingw-w64-ucrt-x86_64-pkgconf in an MSYS2 UCRT64 shell (Windows). " +
                e.message,
        );
    }
    const machine = process.arch === "x64" ? ["-march=x86-64-v3"] : [];
    await compile(program, process.env.CXX || "c++", [
        "-std=c++17",
        "-O3",
        "-ffast-math",
        ...machine,
        ...extra,
        "-Wno-deprecated-declarations",
        ...cflags,
        source,
        ...libs,
        "-lpthread",
        ...(windows ? ["-lshell32"] : []), // the wide command line, for names outside the local code page
    ]);
    return program;
}

/** The experimental version of the CPU program that combines layers with Vulkan. Only built when it is asked for. */
export async function buildVulkan() {
    if (process.platform !== "linux") throw new Error("--vulkan is only for Linux");
    const program = join(home, "build/vulkan-render"),
        shader = join(home, "native/vulkan.comp"),
        header = join(home, "build/vulkan.comp.h"),
        sources = [shader, ...["vulkan.hpp", "draw.hpp", "cpu.cpp"].map((f) => join(home, "native", f))];
    if (sources.every((s) => current(program, s))) return program;
    try {
        await run("pkg-config", ["--exists", "vulkan"]);
        await compile(header, "glslangValidator", ["-V", "--vn", "vulkanShader", shader]);
    } catch (e) {
        throw new Error(
            "--vulkan needs more programs. Install them with: sudo apt install libvulkan-dev glslang-tools. " +
                e.message,
        );
    }
    return buildCpu(program, sources, ["-DVULKAN", "-I", dirname(header)], ["vulkan"]);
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
