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

/** Seconds. */
type Time = number;
/** Pixels, or any CSS length such as "50%". */
type Size = number | string;
type Move = "fade" | "rise" | "drop" | "left" | "right" | "zoom" | "pop" | "blur";
/** "linear", "in", "out", "in-out", "back", or any CSS easing. */
type Easing = string;
type Position =
    "center" | "top" | "bottom" | "left" | "right" | "top-left" | "top-right" | "bottom-left" | "bottom-right";

export interface Keyframe {
    /** Seconds from the layer's start. */
    at: Time;
    x?: Size;
    y?: Size;
    scale?: number;
    /** Degrees. */
    rotate?: number;
    opacity?: number;
    blur?: number;
    /** How it moves from here to the next keyframe. Default "in-out". */
    ease?: Easing;
}

/** What every layer can do. */
export interface LayerOptions {
    start?: Time;
    /** Default: until the end of the video, or of its group. */
    duration?: Time;
    /** Default: the whole frame, or the centre for text. */
    position?: Position;
    /** Space to the edges, with position. */
    margin?: Size;
    /** Top left corner, instead of position. */
    x?: Size;
    y?: Size;
    width?: Size;
    height?: Size;
    rotate?: number;
    scale?: number;
    /** 0 to 1. */
    opacity?: number;
    blend?:
        | "normal"
        | "multiply"
        | "screen"
        | "overlay"
        | "darken"
        | "lighten"
        | "color-dodge"
        | "color-burn"
        | "hard-light"
        | "soft-light"
        | "difference"
        | "exclusion"
        | "plus-lighter";
    /** Pixels. */
    blur?: number;
    /** 1 leaves these three as they are. */
    brightness?: number;
    contrast?: number;
    saturation?: number;
    /** 0 to 1. */
    grayscale?: number;
    /** Rounded corners. */
    radius?: Size;
    /** CSS, such as "4px solid white". */
    border?: string;
    /** true, or a CSS shadow. */
    shadow?: boolean | string;
    /** An image file or a CSS gradient. The layer shows where it is opaque. */
    mask?: string;
    animate?: Move | { type: Move; duration?: Time; ease?: Easing };
    exit?: Move | { type: Move; duration?: Time; ease?: Easing };
    keyframes?: Keyframe[];
    /** Extra CSS for the layer's content. */
    css?: string | Record<string, string | number>;
}

export interface ClipOptions extends LayerOptions {
    /** Start this far into the file. */
    trim?: Time;
    speed?: number;
    volume?: number;
    muted?: boolean;
    fadeIn?: Time;
    fadeOut?: Time;
    fit?: "cover" | "contain" | "fill";
    /** Fade over the end of the clip before it, for this long. */
    transition?: Time;
}

export interface ImageOptions extends LayerOptions {
    fit?: "cover" | "contain" | "fill";
}

export interface TextureOptions extends LayerOptions {
    fit?: "cover" | "contain" | "fill" | "tile";
    /** Size of one tile. */
    size?: Size;
    trim?: Time;
    speed?: number;
}

export interface ShapeOptions extends LayerOptions {
    /** A CSS colour or gradient. */
    fill?: string;
}

export interface TextOptions extends LayerOptions {
    /** A system font, or a name given to font(). */
    font?: string;
    size?: Size;
    weight?: number | string;
    color?: string;
    align?: "left" | "center" | "right";
    lineHeight?: number;
    letterSpacing?: Size;
    /** Outline, such as "6px black". */
    stroke?: string;
    background?: string;
    padding?: Size;
    /** Bring the text in piece by piece, with `animate`. */
    by?: "word" | "letter";
    /** Seconds between pieces. */
    stagger?: Time;
}

export interface CaptionLine {
    text?: string;
    start?: Time;
    end?: Time;
    /** Times of each word, to light it up as it is said. */
    words?: { text: string; start: Time; end: Time }[];
}

export interface AudioOptions {
    start?: Time;
    duration?: Time;
    trim?: Time;
    speed?: number;
    volume?: number;
    fadeIn?: Time;
    fadeOut?: Time;
    loop?: boolean;
}

/** Later layers are on top. Every method returns the same object, so calls can be chained. */
export interface Layers {
    /** Footage. Clips that fill the frame play one after another unless they have a start. */
    clip(file: string, options?: ClipOptions): this;
    image(file: string, options?: ImageOptions): this;
    /** A built-in texture, or an image or footage file, laid over what is below. */
    texture(source: "grain" | "paper" | "scanlines" | "vignette" | (string & {}), options?: TextureOptions): this;
    shape(form: "rectangle" | "circle", options?: ShapeOptions): this;
    text(words: string, options?: TextOptions): this;
    captions(lines: CaptionLine[], options?: Omit<TextOptions, "start" | "duration"> & { highlight?: string }): this;
    /** Any HTML, for what the other methods do not cover. */
    html(markup: string, options?: LayerOptions): this;
    /** Several layers that move, fade and blend as one. Times inside count from the group's start. */
    group(build: (group: Layers) => void, options?: LayerOptions): this;
    audio(file: string, options?: AudioOptions): this;
}

export interface Video extends Layers {
    /** Makes a font file available to text under this name. */
    font(name: string, file: string, options?: { weight?: string }): this;
    /** CSS for the whole video, for use with html(). */
    style(css: string): this;
    render(output: string, options?: Omit<RenderOptions, "dir" | "output" | "composition" | "batch">): Promise<Report>;
    /** Writes the video as a page and its files. Returns the folder, for render({ dir }). */
    save(dir: string): Promise<string>;
}

export function createVideo(options?: {
    /** Even whole numbers. Default 1920 x 1080. */
    width?: number;
    height?: number;
    fps?: number | string;
    /** Default: long enough for every layer. */
    duration?: Time;
    /** A CSS colour or gradient. Default black. */
    background?: string;
}): Video;
