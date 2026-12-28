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
    /**
     * Default: graphics hardware when it works and no x264 option (crf, preset, bitrates, keyframeInterval) is set.
     * true requires it, false uses only the CPU.
     */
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
    /** Keep the working files; the report's warnings say where. */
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
    /** Experimental, Linux only: combine layers on the graphics card through Vulkan. */
    vulkan?: boolean;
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
    /** progress goes from 0 to 1; seconds is the time so far. */
    onProgress?: (event: { progress: number; seconds: number; step: string }) => void;
    /** Stops the render. */
    signal?: AbortSignal;
}

/** This engine made the video. All times are in seconds. */
export interface EngineReport {
    renderer: "vilo-render";
    output: string;
    width: number;
    height: number;
    fps: number;
    /** Length of the video. */
    duration: number;
    frames: number;
    audioTracks: number;
    /** Time with Chrome open, then time compositing and encoding. */
    prepareTime: number;
    encodeTime: number;
    totalTime: number;
    /** What combined the layers. */
    backend: "cpu" | "gpu" | "vulkan";
    /** FFmpeg's name of the encoder, such as "libx264" or "h264_nvenc". */
    encoder: string;
    layers: { id: string; mode: string; screenshots: number }[];
    screenshots: number;
    /** Frames that Chrome had to draw whole. */
    fullPageFrames: number;
    /** Missing media, page errors, slow frames. */
    warnings: string[];
}

/** HyperFrames made the video; the warnings say why. */
export interface HyperframesReport {
    renderer: "hyperframes";
    /** Missing for a batch without an output. */
    output?: string;
    totalTime: number;
    warnings: string[];
}

export type Report = EngineReport | HyperframesReport;

export function render(options?: RenderOptions): Promise<Report>;
/** Compiles the native programs if they are missing or out of date. render() does this itself. */
export function build(): Promise<{ cpu: string; gpu: string | null; gpuError: string | null }>;
export function findChrome(): string;

/** CSS properties in camelCase, as in React. Plain numbers are pixels. url() takes the path of a local file. */
export type Style = Partial<Omit<CSSStyleDeclaration, "length" | "parentRule">> | Record<string, string | number>;

export interface LayerOptions {
    /** Seconds. Default 0. Times inside a group count from the group's start. */
    start?: number;
    /** Seconds. Default: until the end of the video, or of the group. */
    duration?: number;
    style?: Style;
}

export interface AudioOptions {
    start?: number;
    duration?: number;
    /** Start this many seconds into the file, like FFmpeg's -ss. */
    ss?: number;
    /** As on HTMLMediaElement: 1 is normal. */
    playbackRate?: number;
    volume?: number;
    loop?: boolean;
    /** Seconds. */
    fadeIn?: number;
    fadeOut?: number;
}

/** The names of FFmpeg's xfade filter. */
export type Transition =
    | "fade"
    | "wipeleft"
    | "wiperight"
    | "wipeup"
    | "wipedown"
    | "slideleft"
    | "slideright"
    | "slideup"
    | "slidedown"
    | "circleopen";

export interface VideoOptions extends LayerOptions, AudioOptions {
    muted?: boolean;
    /** How this video replaces the one before it. Duration in seconds. */
    xfade?: { transition: Transition; duration: number };
}

export interface Layer {
    /** The same as Element.animate(). Times are in milliseconds and count from the layer's start. */
    animate(keyframes: Keyframe[] | PropertyIndexedKeyframes, options: number | KeyframeAnimationOptions): this;
}

/** Later layers are on top. */
export interface Group extends Layer {
    /** Videos that have no start play one after another. */
    addVideo(src: string, options?: VideoOptions): Layer;
    addAudio(src: string, options?: AudioOptions): void;
    addImage(src: string, options?: LayerOptions): Layer;
    addText(text: string, options?: LayerOptions): Layer;
    addHTML(html: string, options?: LayerOptions): Layer;
    /** An .srt or .vtt file. */
    addSubtitles(src: string, options?: { style?: Style }): void;
    /** A box that holds other layers, like a <div>. */
    addGroup(options?: LayerOptions): Group;
}

export interface Video extends Omit<Group, "animate"> {
    /** Like new FontFace(family, source, descriptors), with the path of a font file. */
    addFont(family: string, src: string, descriptors?: Record<string, string>): void;
    /** A style sheet for the whole video. */
    addStyle(css: string): void;
    render(output: string, options?: Omit<RenderOptions, "dir" | "output" | "composition" | "batch">): Promise<Report>;
    /** Writes the video as a page and its files. Returns the folder, for render({ dir }). */
    save(dir: string): Promise<string>;
}

export function createVideo(options?: {
    /** Even whole numbers. Default 1920 x 1080. */
    width?: number;
    height?: number;
    fps?: number | string;
    /** Seconds. Default: long enough for every layer. */
    duration?: number;
    /** CSS background. Default black. */
    background?: string;
}): Video;
