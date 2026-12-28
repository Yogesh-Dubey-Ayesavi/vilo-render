/**
 * The options of `hyperframes render` 0.10.68 in camelCase, with the same meanings and defaults.
 * src/options.js says how each one is handled.
 */
export interface RenderOptions {
    /** Project folder. Default: the current folder. */
    dir?: string;
    /** Default: renders/<project>_<date>_<time>.mp4 in the project folder. */
    output?: string;
    /** 30, or a fraction such as "30000/1001". Default: the page's data-fps, else 30. */
    fps?: number | string;
    /** Default "looks". */
    quality?: "draft" | "looks" | "delivery" | "standard" | "high";
    /** Seconds. */
    start?: number;
    end?: number;
    workers?: number | "auto";
    /** Exact x264 quality. Not together with videoBitrate. */
    crf?: number;
    /** Bitrates: "8M", "800k" or bits per second. */
    videoBitrate?: string | number;
    maxBitrate?: string | number;
    bufferSize?: string | number;
    /** Seconds. */
    keyframeInterval?: number;
    /** Put frames together and encode on the Mac's GPU. */
    gpu?: boolean;
    sdr?: boolean;
    /** false stops the render when media is missing. Default true. */
    bestEffort?: boolean;
    /** Seconds. Default 60. */
    browserTimeout?: number;
    /** Milliseconds. Default 45000. */
    playerReadyTimeout?: number;
    quiet?: boolean;
    json?: boolean;
    /** Keep the working files; the report's notes say where. */
    debug?: boolean;

    // Passed to HyperFrames when used.
    composition?: string;
    format?: "mp4" | "webm" | "mov" | "gif" | "png-sequence" | "hls";
    chromaSubsampling?: "420" | "444";
    resolution?: string;
    hdr?: boolean;
    docker?: boolean;
    variables?: string | Record<string, unknown>;
    variablesFile?: string;
    strictVariables?: boolean;
    batch?: string;
    batchConcurrency?: number;
    batchFailFast?: boolean;
    gifLoop?: number;
    hlsSegmentSeconds?: number;
    proresProfile?: string;
    vp9CpuUsed?: number;
    strict?: boolean;
    strictAll?: boolean;
    includeOutsideFiles?: boolean;

    // Accepted. They only tune how HyperFrames captures with Chrome.
    lintVerbose?: boolean;
    refuseOutsideFiles?: boolean;
    pageMotionBlur?: string;
    maxConcurrentRenders?: number;
    videoFrameFormat?: string;
    browserGpu?: boolean;
    lowMemoryMode?: boolean;
    pageSideCompositing?: boolean;
    protocolTimeout?: number;
    experimentalFastCapture?: boolean;
    framesCacheDir?: string;
    wait?: boolean;
    resume?: boolean;
    keepSegments?: boolean;
    skill?: string;

    // Only in this engine.
    /** x264 speed, instead of the one `quality` picks. */
    preset?: string;
    /** false throws instead of passing the render to HyperFrames. Default true. */
    fallback?: boolean;
    /** Folder whose node_modules has hyperframes. Default: found from the project and the engine. */
    hyperframes?: string;
    /** Path to chrome-headless-shell. */
    chrome?: string;
    /** Compare layers with Chrome before rendering. Default true. */
    check?: boolean;
    /** Let Chrome draw every frame, to judge this engine's picture. */
    reference?: boolean;
    onProgress?: (step: { seconds: number; step: string }) => void;
    /** Stops the render. */
    signal?: AbortSignal;
}

export interface Layer {
    id: string;
    mode: string;
    chrome_captures: number;
}

/** This engine made the video. */
export interface EngineReport {
    renderer: "vilo-render";
    output: string;
    width: number;
    height: number;
    fps: string;
    duration_s: number;
    frames: number;
    sound_clips: number;
    /** Time with Chrome open, then time putting frames together and encoding. */
    prepare_s: number;
    render_s: number;
    total_s: number;
    backend: "cpu" | "gpu";
    layers: Layer[];
    chrome_captures: number;
    layer_screenshots: number;
    check_screenshots: number;
    /** Frames Chrome had to draw whole. */
    full_page_frames: number;
    /** What the caller should know: missing media, page errors, slow frames. */
    notes: string[];
}

/** HyperFrames made the video; the notes say why. */
export interface HyperframesReport {
    renderer: "hyperframes";
    /** Missing for a batch without an output. */
    output?: string;
    total_s: number;
    notes: string[];
}

export type Report = EngineReport | HyperframesReport;

export function render(options?: RenderOptions): Promise<Report>;
/** Compiles the native programs if they are missing or out of date. render() does this itself. */
export function build(): Promise<{ cpu: string; gpu: string | null; gpuError: string | null }>;
export function findChrome(): string;
