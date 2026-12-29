// GPU backend (macOS): AVFoundation decodes and encodes on the media engine, Metal composites.
// Reads the same scene file as cpu.cpp.
import AVFoundation
import CoreVideo
import Foundation
import ImageIO
import Metal
import MetalPerformanceShaders
import VideoToolbox

func die(_ s: String) -> Never {
    FileHandle.standardError.write((s + "\n").data(using: .utf8)!)
    exit(1)
}
let shaders = """
    #include <metal_stdlib>
    using namespace metal;

    struct VO {
        float4 p [[position]];
    };

    vertex VO vs(uint i [[vertex_id]], constant float4& b [[buffer(0)]],
                 constant float4& t [[buffer(1)]]) {  // b: box on screen; t: target origin and size
        float2 q = float2(i & 1 ? b.z : b.x, i & 2 ? b.w : b.y);
        float2 n = (q - t.xy) / t.zw * 2 - 1;
        return {float4(n.x, -n.y, 0, 1)};
    }

    constexpr sampler S0(filter::linear, mip_filter::nearest, address::clamp_to_zero),
        SE(filter::linear, mip_filter::nearest, address::clamp_to_edge), SM(filter::nearest, address::mirrored_repeat);

    static float3 mulM(constant float* m, float2 p) {
        return float3(m[0] * p.x + m[1] * p.y + m[2], m[3] * p.x + m[4] * p.y + m[5], m[6] * p.x + m[7] * p.y + m[8]);
    }

    static float cover(constant float* c, float2 p, constant float* pts) {  // one clip
        if (c[0] == 0) {
            float L = c[4], T = c[5], R = c[6], B = c[7];
            float2 a = p - .5, b = p + .5;
            float cx = clamp(min(b.x, R) - max(a.x, L), 0., 1.), cy = clamp(min(b.y, B) - max(a.y, T), 0., 1.),
                  k = cx * cy;
            for (int i = 0; i < 4; i++) {
                float2 q = float2(c[8 + 2 * i], c[9 + 2 * i]);
                if (q.x <= 0 || q.y <= 0)
                    continue;
                bool l = i == 0 || i == 3, t = i < 2;
                float2 o = float2(l ? L + q.x : R - q.x, t ? T + q.y : B - q.y),
                       d = float2(l ? o.x - p.x : p.x - o.x, t ? o.y - p.y : p.y - o.y);
                if (d.x <= 0 || d.y <= 0)
                    continue;
                float2 u = d / q;
                float h = length(u), g = length(u / q) / max(h, 1e-9);
                k = min(k, clamp(.5 - (h - 1) / g, 0., 1.));
            }
            return k;
        }
        if (c[0] == 1) {
            float3 w = mulM(c + 16, p);
            float2 v = w.xy / w.z, lo = float2(c[4], c[5]), hi = float2(c[6], c[7]), m = (lo + hi) / 2,
                   d = abs(v - m) - (hi - lo) / 2;
            int i = v.x < m.x ? (v.y < m.y ? 0 : 3) : (v.y < m.y ? 1 : 2);
            float2 q = float2(c[8 + 2 * i], c[9 + 2 * i]);
            float r = min(q.x, q.y);
            float2 e = d + r;
            float s = min(max(e.x, e.y), 0.) + length(max(e, 0.)) - r;
            if (q.x != q.y && q.x > 0 && q.y > 0) {
                float2 z = (d + q) / q;
                if (z.x > 0 && z.y > 0) {
                    float h = length(z);
                    s = (h - 1) * h / max(length(z / q), 1e-9);
                }
            }
            return clamp(.5 - s / max(1e-6, length(float2(dfdx(s), dfdy(s)))), 0., 1.);
        }
        int o = int(c[1]), n = int(c[2]);
        float d = 1e9;
        int wn = 0;
        for (int i = 0; i < n; i++) {
            float2 a = float2(pts[o + 2 * i], pts[o + 2 * i + 1]);
            int j = (i + 1) % n;
            float2 b = float2(pts[o + 2 * j], pts[o + 2 * j + 1]), e = b - a, w = p - a;
            d = min(d, length(w - e * clamp(dot(w, e) / max(dot(e, e), 1e-9), 0., 1.)));
            if ((a.y <= p.y) != (b.y <= p.y)) {
                float x = a.x + (p.y - a.y) / (b.y - a.y) * e.x;
                if (x > p.x)
                    wn += a.y < b.y ? 1 : -1;
            }
        }
        return clamp(.5 + (wn ? d : -d), 0., 1.);
    }

    static float bl(int m, float b, float s) {
        switch (m) {
            case 1:
                return b * s;
            case 2:
                return b + s - b * s;
            case 3:
                return b <= .5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s);
            case 4:
                return min(b, s);
            case 5:
                return max(b, s);
            case 6:
                return b <= 0 ? 0 : s >= 1 ? 1 : min(1., b / (1 - s));
            case 7:
                return b >= 1 ? 1 : s <= 0 ? 0 : 1 - min(1., (1 - b) / s);
            case 8:
                return s <= .5 ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s);
            case 9: {
                if (s <= .5)
                    return b - (1 - 2 * s) * b * (1 - b);
                float d = b <= .25 ? ((16 * b - 12) * b + 4) * b : sqrt(b);
                return b + (2 * s - 1) * (d - b);
            }
            case 10:
                return abs(b - s);
            case 11:
                return b + s - 2 * b * s;
        }
        return s;
    }

    fragment float4 fs(VO in [[stage_in]], float4 dst [[color(0)]], constant float* U [[buffer(0)]],
                       constant float* pts [[buffer(1)]], texture2d<float> t [[texture(0)]],
                       texture2d<float> c [[texture(1)]], texture2d<float> k [[texture(2)]]) {
        float2 p = in.p.xy + float2(U[4], U[5]);
        int kind = int(U[0]);
        float4 s;
        float3 w = mulM(U + 6, p);
        float2 uv = w.xy / w.z;
        if (w.z <= 0)
            return dst;
        if (kind == 0)
            s = t.sample(S0, uv, level(U[15]));
        else if (kind == 1) {
            float y = t.sample(SE, uv).r;
            float2 q = c.sample(SE, uv).rg;
            float a = (y - 16. / 255) * 255 / 219, u = (q.x - 128. / 255) * 255 / 224,
                  v = (q.y - 128. / 255) * 255 / 224;
            s = float4(saturate(U[16] ? float3(a + 1.402 * v, a - .344136 * u - .714136 * v, a + 1.772 * u)
                                      : float3(a + 1.5748 * v, a - .18732 * u - .46812 * v, a + 1.8556 * u)),
                       1);
        } else if (kind == 2)
            s = float4(U[16], U[17], U[18], 1);
        else
            s = t.sample(SE, uv, level(U[15]));
        float a = U[1];
        int n = int(U[3]);
        for (int i = 0; i < n; i++)
            a *= cover(U + 32 + 28 * i, p, pts);
        if (U[19] > 0) {
            float3 z = mulM(U + 20, p);
            a *= k.sample(S0, z.xy / z.z).a;
        }
        s *= a;
        int m = int(U[2]);
        if (m == 12)
            return min(dst + s, 1);
        if (m == 13) // one share of an average
            return dst + s;
        if (m == 14)
            return s;
        if (m && s.a > 0) {
            float3 cs = s.rgb / s.a, cb = dst.a > 0 ? saturate(dst.rgb / dst.a) : 0;
            float3 B = float3(bl(m, cb.r, cs.r), bl(m, cb.g, cs.g), bl(m, cb.b, cs.b));
            s.rgb = s.a * mix(cs, B, dst.a);
        }
        return s + dst * (1 - s.a);
    }

    fragment float4 yuvfs(VO in [[stage_in]], constant float* U [[buffer(0)]], texture2d<float> t [[texture(0)]],
                          texture2d<float> c [[texture(1)]]) {
        float2 uv = in.p.xy / float2(t.get_width(), t.get_height());
        float y = t.sample(SE, uv).r;
        float2 q = c.sample(SE, uv).rg;
        float a = (y - 16. / 255) * 255 / 219, u = (q.x - 128. / 255) * 255 / 224, v = (q.y - 128. / 255) * 255 / 224;
        return float4(saturate(U[0] ? float3(a + 1.402 * v, a - .344136 * u - .714136 * v, a + 1.772 * u)
                                    : float3(a + 1.5748 * v, a - .18732 * u - .46812 * v, a + 1.8556 * u)),
                      1);
    }

    fragment float4 matfs(VO in [[stage_in]], constant float* m [[buffer(0)]], texture2d<float> t [[texture(0)]]) {
        float4 s = t.read(uint2(in.p.xy));
        if (s.a <= 0)
            return s;
        float3 c = s.rgb / s.a;
        float4 q = float4(c, 1);
        return float4(saturate(float3(dot(float4(m[0], m[1], m[2], m[3]), q), dot(float4(m[4], m[5], m[6], m[7]), q),
                                      dot(float4(m[8], m[9], m[10], m[11]), q))) *
                          s.a,
                      s.a);
    }

    fragment float4 shadowfs(VO in [[stage_in]], constant float* m [[buffer(0)]], texture2d<float> t [[texture(0)]],
                             texture2d<float> b [[texture(1)]]) {
        float4 s = t.read(uint2(in.p.xy));
        float a = b.sample(S0, (in.p.xy - float2(m[0], m[1])) / float2(b.get_width(), b.get_height())).a * m[6];
        return s + float4(m[3], m[4], m[5], 1) * a * (1 - s.a);
    }

    fragment float4 scalefs(VO in [[stage_in]], constant float* m [[buffer(0)]], texture2d<float> t [[texture(0)]]) {
        return t.read(uint2(in.p.xy)) * m[0];
    }

    fragment float4 mirrorfs(VO in [[stage_in]], constant float* m [[buffer(0)]], texture2d<float> t [[texture(0)]]) {
        float2 p = in.p.xy - m[0];
        float2 z = float2(m[3], m[4]);
        p = z - abs(z - fmod(p + 4 * z, 2 * z));
        p = clamp(p, .5, z - .5);
        return t.read(uint2(p + float2(m[1], m[2])));
    }

    kernel void out(texture2d<float, access::read> t [[texture(0)]], texture2d<float, access::write> y [[texture(1)]],
                    texture2d<float, access::write> c [[texture(2)]], uint2 g [[thread_position_in_grid]]) {
        float3 s = 0;
        for (uint i = 0; i < 4; i++) {
            uint2 q = g * 2 + uint2(i & 1, i >> 1);
            float3 r = t.read(q).rgb;
            s += r;
            y.write(float4((16 + 219 * dot(r, float3(.2126, .7152, .0722))) / 255), q);
        }
        s /= 4;
        float l = dot(s, float3(.2126, .7152, .0722));
        c.write(float4((128 + 224 * (s.b - l) / 1.8556) / 255, (128 + 224 * (s.r - l) / 1.5748) / 255, 0, 0), g);
    }
    """

let dev: MTLDevice = {
    guard let d = MTLCreateSystemDefaultDevice(), d.supportsFamily(.apple1) else { die("no Apple GPU available") }
    return d
}()
let queue: MTLCommandQueue = dev.makeCommandQueue()!
if CommandLine.arguments.dropFirst().first == "--probe" {  // a usable GPU and a hardware encoder
    var s: VTCompressionSession?
    let spec = [kVTVideoEncoderSpecification_RequireHardwareAcceleratedVideoEncoder: true] as CFDictionary
    if VTCompressionSessionCreate(
        allocator: nil,
        width: 1080,
        height: 1920,
        codecType: kCMVideoCodecType_H264,
        encoderSpecification: spec,
        imageBufferAttributes: nil,
        compressedDataAllocator: nil,
        outputCallback: nil,
        refcon: nil,
        compressionSessionOut: &s
    ) != 0 {
        die("no hardware video encoder")
    }
    print("ok")
    exit(0)
}
let lib: MTLLibrary = {
    do { return try dev.makeLibrary(source: shaders, options: nil) } catch { die("shaders: \(error)") }
}()
func pipe(_ f: String, _ format: MTLPixelFormat = .rgba8Unorm) -> MTLRenderPipelineState {
    let d = MTLRenderPipelineDescriptor()
    d.vertexFunction = lib.makeFunction(name: "vs")
    d.fragmentFunction = lib.makeFunction(name: f)
    d.colorAttachments[0].pixelFormat = format
    do { return try dev.makeRenderPipelineState(descriptor: d) } catch { die("pipeline \(f): \(error)") }
}
let P = ["fs", "yuvfs", "matfs", "shadowfs", "scalefs", "mirrorfs"].reduce(into: [String: MTLRenderPipelineState]()) {
    $0[$1] = pipe($1)
}
let share = pipe("fs", .rgba16Float)
let outK = try! dev.makeComputePipelineState(function: lib.makeFunction(name: "out")!)

// ---------- scene ----------
typealias Mat = [Double]
func mul(_ a: Mat, _ b: Mat) -> Mat {
    var r = Mat(repeating: 0, count: 9)
    for i in 0..<3 {
        for j in 0..<3 { r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j] }
    }
    return r
}
func inv(_ m: Mat) -> Mat {
    let A = m[4] * m[8] - m[5] * m[7]
    let B = m[5] * m[6] - m[3] * m[8]
    let C = m[3] * m[7] - m[4] * m[6]
    let d = m[0] * A + m[1] * B + m[2] * C
    let t = d != 0 ? 1 / d : 0
    return [
        A * t, (m[2] * m[7] - m[1] * m[8]) * t, (m[1] * m[5] - m[2] * m[4]) * t, B * t, (m[0] * m[8] - m[2] * m[6]) * t,
        (m[2] * m[3] - m[0] * m[5]) * t, C * t, (m[1] * m[6] - m[0] * m[7]) * t, (m[0] * m[4] - m[1] * m[3]) * t,
    ]
}
func at(_ m: Mat, _ x: Double, _ y: Double) -> (Double, Double) {
    let w = m[6] * x + m[7] * y + m[8]
    return ((m[0] * x + m[1] * y + m[2]) / w, (m[3] * x + m[4] * y + m[5]) / w)
}
func scale(_ m: Mat, _ x: Double, _ y: Double) -> Double {
    let a = at(m, x, y)
    let b = at(m, x + 1, y)
    let c = at(m, x, y + 1)
    return min(hypot(b.0 - a.0, b.1 - a.1), hypot(c.0 - a.0, c.1 - a.1))
}
func level(_ s: Double) -> Int { s <= 0 ? 8 : min(8, max(0, Int(floor(-log2(s) + 1e-6)))) }
struct Clip {
    var k: Character
    var m: Mat
    var r: [Double]
    var q: [Double]
}
struct Filt {
    var k: Character
    var v: [Double]
}
final class Op {
    var k: Character = "P"
    var id = -1, src = 0.0, alpha = 1.0, m: Mat = [1, 0, 0, 0, 1, 0, 0, 0, 1], r: [Double] = [], q: [Double] = [],
        rgb: [Double] = [], c: [Clip] = [], f: [Filt] = [], blend = "normal", mask = -1, mm: Mat = [], kids: [Op] = []
}
struct Frame { var same = false, ops: [Op] = [] }
// Text and SVG shapes that change in every frame are drawn from their outlines. native/draw.hpp does the same.
struct Ink {
    var kind = "f", color: [Double] = [], m: [Double] = [], clip: [Double] = [], pen: [Double] = [],
        dash: [CGFloat] = [], puts: [(Int, Double, Double)] = []
}
struct Pic { var w = 0, h = 0, tiles: [[Int]] = [], last = -1, tex: MTLTexture?, inks: [Ink]? }
var outlines: [CGPath] = []
struct Vid { var path = "", w = 0, h = 0, rot = 0, m601 = false, last = -1 }
var W = 0
var H = 0
var FPS = 30.0
var N = 0
var bg: [Double] = []
var sheets: [Int: String] = [:]
var pics: [Pic] = []
var vids: [Vid] = []
var frames: [Frame] = []
let args = CommandLine.arguments
if args.count < 3 {
    die("usage: gpu scene out.mp4 [--quality 0-1 | --bitrate b] [--max-bitrate b --buffer b] [--keyframes n]")
}
guard let text = try? String(contentsOfFile: args[1], encoding: .utf8) else { die("cannot read scene") }
let lines = text.split(separator: "\n", omittingEmptySubsequences: true)
struct Tok {
    var t: [Substring], i = 0
    mutating func s() -> String {
        i += 1
        return String(t[i - 1])
    }
    mutating func d() -> Double {
        i += 1
        return Double(t[i - 1])!
    }
    mutating func n() -> Int { Int(d()) }
    mutating func ds(_ k: Int) -> [Double] { (0..<k).map { _ in d() } }
    var more: Bool { i < t.count }
}
func clips(_ t: inout Tok) -> [Clip] {
    (0..<t.n()).map { _ in
        _ = t.s()
        let k = t.s().first!
        let m = t.ds(9)
        if k == "r" { return Clip(k: "r", m: m, r: t.ds(4), q: t.ds(8)) }
        if k == "e" {
            let e = t.ds(4)
            return Clip(
                k: "r",
                m: m,
                r: [e[0] - e[2], e[1] - e[3], 2 * e[2], 2 * e[3]],
                q: [e[2], e[3], e[2], e[3], e[2], e[3], e[2], e[3]]
            )
        }
        let n = t.n()
        return Clip(k: "p", m: m, r: [], q: t.ds(2 * n))
    }
}
func filts(_ t: inout Tok) -> [Filt] {
    (0..<t.n()).map { _ in
        let k = t.s().first!
        return Filt(k: k, v: t.ds(k == "m" ? 12 : k == "s" ? 7 : 1))
    }
}
var stack: [Op] = []
for l in lines {
    var t = Tok(t: l.split(separator: " "))
    let k = t.s()
    let f = frames.count - 1
    func add(_ o: Op) { if let g = stack.last { g.kids.append(o) } else { frames[f].ops.append(o) } }
    switch k {
    case "scene1":
        W = t.n()
        H = t.n()
        FPS = t.d()
        N = t.n()
        bg = t.ds(3)
    case "sheet":
        let i = t.n()
        sheets[i] = t.s().removingPercentEncoding!
    case "pic":
        let i = t.n()
        while pics.count <= i { pics.append(Pic()) }
        pics[i].w = t.n()
        pics[i].h = t.n()
        pics[i].tiles = (0..<t.n()).map { _ in (0..<7).map { _ in t.n() } }
    case "path":
        _ = t.n()
        let p = CGMutablePath()
        func pt() -> CGPoint { CGPoint(x: t.d(), y: t.d()) }
        for c in t.s() {
            switch c {
            case "M": p.move(to: pt())
            case "L": p.addLine(to: pt())
            case "Q":
                let a = pt()
                p.addQuadCurve(to: pt(), control: a)
            case "C":
                let a = pt()
                let b = pt()
                p.addCurve(to: pt(), control1: a, control2: b)
            case "Z": p.closeSubpath()
            default: break
            }
        }
        outlines.append(p)
    case "drawn":
        let i = t.n()
        while pics.count <= i { pics.append(Pic()) }
        pics[i].w = t.n()
        pics[i].h = t.n()
        pics[i].inks = (0..<t.n()).map { _ in
            var k = Ink()
            k.kind = t.s()
            k.color = t.ds(4)
            k.m = t.ds(4)
            k.clip = t.ds(4)
            if k.kind == "s" {
                k.pen = t.ds(5)
                k.dash = t.ds(t.n()).map { CGFloat($0) }
            }
            k.puts = (0..<t.n()).map { _ in (t.n(), t.d(), t.d()) }
            return k
        }
    case "video":
        _ = t.n()
        vids.append(Vid(path: t.s().removingPercentEncoding!, w: t.n(), h: t.n(), rot: t.n(), m601: t.s() == "601"))
    case "=": frames.append(Frame(same: true))
    case "F":
        frames.append(Frame())
        stack = []
        if t.more {
            let o = Op()
            o.id = t.n()
            pics[o.id].last = f + 1
            frames[f + 1].ops.append(o)
        }
    case "P":
        let o = Op()
        o.id = t.n()
        o.alpha = t.d()
        o.m = t.ds(9)
        o.c = clips(&t)
        pics[o.id].last = f
        add(o)
    case "B":
        let o = Op()
        o.k = "B"
        o.rgb = t.ds(3)
        o.alpha = t.d()
        o.m = t.ds(9)
        o.r = t.ds(4)
        o.q = t.ds(8)
        o.c = clips(&t) + [Clip(k: "r", m: o.m, r: o.r, q: o.q)]
        add(o)
    case "V":
        let o = Op()
        o.k = "V"
        o.id = t.n()
        o.src = t.d()
        o.alpha = t.d()
        o.m = t.ds(9)
        o.r = t.ds(4)
        o.c = clips(&t)
        vids[o.id].last = f
        add(o)
    case "D":
        let o = Op()
        o.k = "D"
        o.alpha = t.d()
        o.f = filts(&t)
        o.c = clips(&t)
        add(o)
    case "G":
        let o = Op()
        o.k = "G"
        o.alpha = t.d()
        o.blend = t.s()
        o.f = filts(&t)
        o.c = clips(&t)
        let m = t.s()
        if m != "-" {
            o.mask = Int(m)!
            o.mm = t.ds(9)
            pics[o.mask].last = f
        }
        add(o)
        stack.append(o)
    case "A":  // the average of several views, for motion blur; each view ends with E
        let o = Op()
        o.k = "A"
        o.kids = (0..<t.n()).map { _ in
            let v = Op()
            v.k = "S"
            return v
        }
        add(o)
        stack += o.kids.reversed()
    case "E": stack.removeLast()
    default: die("unknown record \(k)")
    }
}
if frames.count != N { die("frame count mismatch") }

// ---------- textures ----------
func texture(
    _ w: Int,
    _ h: Int,
    mips: Bool = false,
    shared: Bool = false,
    format: MTLPixelFormat = .rgba8Unorm
) -> MTLTexture {
    let d = MTLTextureDescriptor.texture2DDescriptor(pixelFormat: format, width: w, height: h, mipmapped: mips)
    d.usage = [.shaderRead, .renderTarget, .shaderWrite]
    d.storageMode = shared ? .shared : .private
    guard let t = dev.makeTexture(descriptor: d) else { die("out of GPU memory") }
    return t
}
var sheetC: (Int, [UInt8], Int, Int) = (-1, [], 0, 0)
let sRGB = CGColorSpace(name: CGColorSpace.sRGB)!
// Drawn into memory that the graphics card reads as it is.
func drawInk(_ p: Pic) -> MTLTexture {
    let align = max(64, dev.minimumLinearTextureAlignment(for: .rgba8Unorm))
    let stride = (p.w * 4 + align - 1) / align * align
    guard let b = dev.makeBuffer(length: stride * p.h, options: .storageModeShared),
        let g = CGContext(
            data: b.contents(),
            width: p.w,
            height: p.h,
            bitsPerComponent: 8,
            bytesPerRow: stride,
            space: sRGB,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        )
    else { die("out of memory") }
    g.translateBy(x: 0, y: CGFloat(p.h))
    g.scaleBy(x: 1, y: -1)
    for k in p.inks! {
        g.saveGState()
        let c = k.clip.map { max(-1e5, min(1e5, $0.rounded())) }
        g.clip(to: CGRect(x: c[0], y: c[1], width: max(0, c[2] - c[0]), height: max(0, c[3] - c[1])))
        let color = CGColor(
            colorSpace: sRGB,
            components: [k.color[0] / 255, k.color[1] / 255, k.color[2] / 255, k.color[3]].map { CGFloat($0) }
        )!
        g.setFillColor(color)
        g.setStrokeColor(color)
        func place(_ x: Double, _ y: Double) -> CGAffineTransform {
            CGAffineTransform(a: k.m[0], b: k.m[2], c: k.m[1], d: k.m[3], tx: x, ty: y)
        }
        if k.kind == "s" {
            g.concatenate(place(k.puts[0].1, k.puts[0].2))
            g.addPath(outlines[k.puts[0].0])
            g.setLineWidth(k.pen[0])
            g.setLineCap([.butt, .round, .square][Int(k.pen[1])])
            g.setLineJoin([.miter, .round, .bevel][Int(k.pen[2])])
            g.setMiterLimit(k.pen[3])
            if !k.dash.isEmpty { g.setLineDash(phase: k.pen[4], lengths: k.dash) }
            g.strokePath()
        } else {
            let all = CGMutablePath()
            for (i, x, y) in k.puts { all.addPath(outlines[i], transform: place(x, y)) }
            g.addPath(all)
            g.fillPath(using: k.kind == "e" ? .evenOdd : .winding)
        }
        g.restoreGState()
    }
    let d = MTLTextureDescriptor.texture2DDescriptor(
        pixelFormat: .rgba8Unorm,
        width: p.w,
        height: p.h,
        mipmapped: false
    )
    d.usage = .shaderRead
    d.storageMode = .shared
    guard let t = b.makeTexture(descriptor: d, offset: 0, bytesPerRow: stride) else { die("out of GPU memory") }
    return t
}
// Draws what the next frames need, on all cores.
func drawAhead(_ from: Int, _ to: Int) {
    var need = Set<Int>()
    func find(_ ops: [Op]) {
        for o in ops {
            if o.k == "P" && pics[o.id].inks != nil && pics[o.id].tex == nil { need.insert(o.id) }
            find(o.kids)
        }
    }
    for n in from..<min(N, to) { find(frames[n].ops) }
    let list = Array(need)
    if list.isEmpty { return }
    var made = [MTLTexture?](repeating: nil, count: list.count)
    made.withUnsafeMutableBufferPointer { out in
        nonisolated(unsafe) let out = out
        DispatchQueue.concurrentPerform(iterations: list.count) { i in out[i] = drawInk(pics[list[i]]) }
    }
    for (i, t) in made.enumerated() { pics[list[i]].tex = t }
}
func loadPic(_ i: Int) -> MTLTexture {
    if let t = pics[i].tex { return t }
    let p = pics[i]
    if p.inks != nil {
        let t = drawInk(p)
        pics[i].tex = t
        return t
    }
    let t = texture(p.w, p.h, mips: min(p.w, p.h) > 1, shared: true)
    for q in p.tiles {
        if sheetC.0 != q[0] {
            guard let s = CGImageSourceCreateWithURL(URL(fileURLWithPath: sheets[q[0]]!) as CFURL, nil),
                let im = CGImageSourceCreateImageAtIndex(s, 0, nil)
            else { die("cannot read picture") }
            var b = [UInt8](repeating: 0, count: im.width * im.height * 4)
            let sp = im.colorSpace ?? CGColorSpaceCreateDeviceRGB()
            b.withUnsafeMutableBytes {
                CGContext(
                    data: $0.baseAddress,
                    width: im.width,
                    height: im.height,
                    bitsPerComponent: 8,
                    bytesPerRow: im.width * 4,
                    space: sp,
                    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
                )!.draw(im, in: CGRect(x: 0, y: 0, width: im.width, height: im.height))
            }
            sheetC = (q[0], b, im.width, im.height)
        }
        let w = min(q[5], sheetC.2 - q[1])
        let h = min(q[6], sheetC.3 - q[2])
        if w > 0 && h > 0 {
            sheetC.1.withUnsafeBytes {
                t.replace(
                    region: MTLRegionMake2D(q[3], q[4], w, h),
                    mipmapLevel: 0,
                    withBytes: $0.baseAddress! + (q[2] * sheetC.2 + q[1]) * 4,
                    bytesPerRow: sheetC.2 * 4
                )
            }
        }
    }
    if t.mipmapLevelCount > 1 {
        let c = queue.makeCommandBuffer()!
        let b = c.makeBlitCommandEncoder()!
        b.generateMipmaps(for: t)
        b.endEncoding()
        c.commit()
    }
    pics[i].tex = t
    return t
}
var cache: CVMetalTextureCache!
CVMetalTextureCacheCreate(nil, nil, dev, nil, &cache)
func plane(_ b: CVPixelBuffer, _ i: Int) -> (MTLTexture, CVMetalTexture) {
    var c: CVMetalTexture?
    CVMetalTextureCacheCreateTextureFromImage(
        nil,
        cache,
        b,
        nil,
        i == 0 ? .r8Unorm : .rg8Unorm,
        CVPixelBufferGetWidthOfPlane(b, i),
        CVPixelBufferGetHeightOfPlane(b, i),
        i,
        &c
    )
    guard let c = c, let t = CVMetalTextureGetTexture(c) else { die("cannot use video frame on the GPU") }
    return (t, c)
}
final class Decoder {
    let asset: AVURLAsset, track: AVAssetTrack
    var reader: AVAssetReader!, out: AVAssetReaderTrackOutput!, cur: CMSampleBuffer?, next: CMSampleBuffer?,
        begun = -1.0
    init(_ p: String) {
        asset = AVURLAsset(url: URL(fileURLWithPath: p))
        guard let t = asset.tracks(withMediaType: .video).first else {
            die("AVFoundation cannot read \((p as NSString).lastPathComponent)")
        }
        track = t
    }
    func start(_ t: Double) {
        reader?.cancelReading()
        guard let r = try? AVAssetReader(asset: asset) else { die("cannot read footage") }
        reader = r
        out = AVAssetReaderTrackOutput(
            track: track,
            outputSettings: [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
                kCVPixelBufferMetalCompatibilityKey as String: true,
            ]
        )
        out.alwaysCopiesSampleData = false
        r.add(out)
        let s = max(0, t - 0.2)
        r.timeRange = CMTimeRange(start: CMTime(seconds: s, preferredTimescale: 90000), duration: .positiveInfinity)
        if !r.startReading() { die("cannot decode footage: \(r.error?.localizedDescription ?? "")") }
        begun = s
        cur = read()
        next = read()
    }
    func read() -> CMSampleBuffer? {
        while let b = out.copyNextSampleBuffer() { if CMSampleBufferGetImageBuffer(b) != nil { return b } }
        return nil
    }
    func pts(_ b: CMSampleBuffer) -> Double { CMSampleBufferGetPresentationTimeStamp(b).seconds }
    func frame(_ t0: Double) -> CVPixelBuffer? {
        let t = t0 + 1e-3
        if reader == nil || cur == nil || pts(cur!) > t && begun > 0 { start(t) }
        while let n = next, pts(n) <= t {
            cur = n
            next = read()
        }
        return cur.flatMap { CMSampleBufferGetImageBuffer($0) }
    }
}

// ---------- compositing ----------
struct Reg {
    var x0: Int, y0: Int, x1: Int, y1: Int
    var w: Int { x1 - x0 }
    var h: Int { y1 - y0 }
}
var poolT: [String: [MTLTexture]] = [:]
final class Ctx {
    let cb: MTLCommandBuffer
    var keep: [Any] = [], used: [MTLTexture] = [], views: [MTLTexture] = [], foot: [String: CVPixelBuffer] = [:]
    init() { cb = queue.makeCommandBuffer()! }
    func tmp(_ w: Int, _ h: Int) -> MTLTexture {
        let k = "\(w)x\(h)"
        if let t = poolT[k]?.popLast() {
            used.append(t)
            return t
        }
        let t = texture(w, h)
        used.append(t)
        return t
    }
    /// For sums. Few sizes, because smears have a different one in every frame.
    func sum(_ w: Int, _ h: Int) -> MTLTexture {
        let fit = { (v: Int) in [128, 256, 512, 1024, 2048].first { $0 >= v } ?? v }
        let (w, h) = (fit(w), fit(h))
        let k = "sum\(w)x\(h)"
        let t = poolT[k]?.popLast() ?? texture(w, h, format: .rgba16Float)
        t.label = k
        used.append(t)
        return t
    }
    func pass(_ t: MTLTexture, clear: [Double]? = nil) -> MTLRenderCommandEncoder {
        let d = MTLRenderPassDescriptor()
        d.colorAttachments[0].texture = t
        d.colorAttachments[0].storeAction = .store
        if let c = clear {
            d.colorAttachments[0].loadAction = .clear
            d.colorAttachments[0].clearColor = MTLClearColor(red: c[0], green: c[1], blue: c[2], alpha: c[3])
        } else {
            d.colorAttachments[0].loadAction = .load
        }
        return cb.makeRenderCommandEncoder(descriptor: d)!
    }
    func full(_ p: String, _ dst: MTLTexture, _ src: [MTLTexture], _ u: [Float]) {
        let e = pass(dst, clear: [0, 0, 0, 0])
        e.setRenderPipelineState(P[p]!)
        quad(e, Reg(x0: 0, y0: 0, x1: dst.width, y1: dst.height), Reg(x0: 0, y0: 0, x1: dst.width, y1: dst.height))
        e.setFragmentBytes(u.isEmpty ? [0] : u, length: max(1, u.count) * 4, index: 0)
        for (i, t) in src.enumerated() { e.setFragmentTexture(t, index: i) }
        e.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 4)
        e.endEncoding()
    }
    func quad(_ e: MTLRenderCommandEncoder, _ b: Reg, _ t: Reg) {
        var a = SIMD4<Float>(Float(b.x0), Float(b.y0), Float(b.x1), Float(b.y1))
        var c = SIMD4<Float>(Float(t.x0), Float(t.y0), Float(t.w), Float(t.h))
        e.setVertexBytes(&a, length: 16, index: 0)
        e.setVertexBytes(&c, length: 16, index: 1)
    }
}
let blends = [
    "normal", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge", "color-burn", "hard-light",
    "soft-light", "difference", "exclusion", "plus-lighter",
]
func bounds(_ m: Mat, _ r: [Double], _ R: Reg) -> Reg {
    var a = 1e9
    var b = 1e9
    var c = -1e9
    var d = -1e9
    for i in 0..<4 {
        let q = at(m, r[0] + (i & 1 == 1 ? r[2] : 0), r[1] + (i > 1 ? r[3] : 0))
        a = min(a, q.0)
        b = min(b, q.1)
        c = max(c, q.0)
        d = max(d, q.1)
    }
    let z = { (v: Double) in max(-1e6, min(1e6, v)) }
    return Reg(
        x0: max(R.x0, Int(floor(z(a))) - 1),
        y0: max(R.y0, Int(floor(z(b))) - 1),
        x1: min(R.x1, Int(ceil(z(c))) + 1),
        y1: min(R.y1, Int(ceil(z(d))) + 1)
    )
}
func filtered(_ x: Ctx, _ t0: MTLTexture, _ fs: [Filt]) -> MTLTexture {
    var t = t0
    for f in fs {
        let o = x.tmp(t.width, t.height)
        let v = f.v.map { Float($0) }
        if f.k == "b" {
            if v[0] < 0.15 { continue }
            let b = MPSImageGaussianBlur(device: dev, sigma: v[0])
            b.edgeMode = .zero
            b.encode(commandBuffer: x.cb, sourceTexture: t, destinationTexture: o)
        } else if f.k == "m" {
            x.full("matfs", o, [t], v)
        } else if f.k == "o" {
            x.full("scalefs", o, [t], v)
        } else {
            var b = t
            if v[2] > 0.15 {
                b = x.tmp(t.width, t.height)
                let g = MPSImageGaussianBlur(device: dev, sigma: v[2])
                g.edgeMode = .zero
                g.encode(commandBuffer: x.cb, sourceTexture: t, destinationTexture: b)
            }
            x.full("shadowfs", o, [t, b], [v[0], v[1], v[2], v[3] / 255, v[4] / 255, v[5] / 255, v[6]])
        }
        t = o
    }
    return t
}
func overWhatIsThere(_ ops: [Op]) -> Bool {
    ops.contains {
        $0.k == "D" || $0.k == "G" && $0.blend != "normal" || "AS".contains($0.k) && overWhatIsThere($0.kids)
    }
}
/// Where these can show inside R.
func reach(_ ops: [Op], _ R: Reg) -> Reg {
    var u = Reg(x0: R.x1, y0: R.y1, x1: R.x0, y1: R.y0)
    for o in ops {
        var b = R
        switch o.k {
        case "P": b = bounds(o.m, [0, 0, Double(pics[o.id].w), Double(pics[o.id].h)], R)
        case "B", "V": b = bounds(o.m, o.r, R)
        case "S", "A": b = reach(o.kids, R)
        default: break
        }
        if b.w <= 0 || b.h <= 0 { continue }
        u = Reg(x0: min(u.x0, b.x0), y0: min(u.y0, b.y0), x1: max(u.x1, b.x1), y1: max(u.y1, b.y1))
    }
    return u
}
/// weight: what is drawn adds this share to T, which is a sum. Otherwise it is drawn over T.
func draw(_ x: Ctx, _ T: MTLTexture, _ R: Reg, _ ops: [Op], clear: [Double]?, weight: Double? = nil) {
    var e: MTLRenderCommandEncoder! = x.pass(T, clear: clear)
    let I: Mat = [1, 0, 0, 0, 1, 0, 0, 0, 1]
    func emit(
        _ kind: Int,
        _ m: Mat,
        _ box: Reg,
        _ o: Op,
        _ tex: [MTLTexture],
        lod: Int = 0,
        color: [Double] = [0, 0, 0],
        blend: Int = 0,
        alpha: Double? = nil,
        mask: (MTLTexture, Mat)? = nil
    ) {  // m: screen -> texture coordinates
        var u = [Float](repeating: 0, count: 32 + 28 * max(1, o.c.count))
        var pts: [Float] = [0, 0]
        var box = box
        u[0] = Float(kind)
        u[1] = Float((alpha ?? o.alpha) * (weight ?? 1))
        u[2] = Float(weight == nil ? blend : 13)
        u[3] = Float(o.c.count)
        u[4] = Float(R.x0)
        u[5] = Float(R.y0)
        for i in 0..<9 { u[6 + i] = Float(m[i]) }
        u[15] = Float(lod)
        for i in 0..<3 { u[16 + i] = Float(color[i]) }
        if let k = mask {
            u[19] = 1
            for i in 0..<9 { u[20 + i] = Float(k.1[i]) }
        }
        for (i, c) in o.c.enumerated() {
            let b = 32 + 28 * i
            if c.k == "p" {
                u[b] = 2
                u[b + 1] = Float(pts.count)
                u[b + 2] = Float(c.q.count / 2)
                var j = 0
                while j < c.q.count {
                    let q = at(c.m, c.q[j], c.q[j + 1])
                    pts += [Float(q.0), Float(q.1)]
                    j += 2
                }
                continue
            }
            let m = c.m
            let axis = abs(m[1]) + abs(m[3]) + abs(m[6]) + abs(m[7]) < 1e-7 && m[0] > 0 && m[4] > 0
            box = bounds(m, c.r, box)
            if axis {
                u[b] = 0
                var v = [
                    c.r[0] * m[0] + m[2], c.r[1] * m[4] + m[5], (c.r[0] + c.r[2]) * m[0] + m[2],
                    (c.r[1] + c.r[3]) * m[4] + m[5],
                ]
                for j in 0..<4 {
                    if abs(v[j] - v[j].rounded()) < 2e-3 { v[j] = v[j].rounded() }
                    u[b + 4 + j] = Float(v[j])
                    u[b + 8 + 2 * j] = Float(c.q[2 * j] * m[0])
                    u[b + 9 + 2 * j] = Float(c.q[2 * j + 1] * m[4])
                }
            } else {
                u[b] = 1
                let v = [c.r[0], c.r[1], c.r[0] + c.r[2], c.r[1] + c.r[3]]
                let n = inv(m)
                for j in 0..<4 { u[b + 4 + j] = Float(v[j]) }
                for j in 0..<8 { u[b + 8 + j] = Float(c.q[j]) }
                for j in 0..<9 { u[b + 16 + j] = Float(n[j]) }
            }
        }
        if box.w <= 0 || box.h <= 0 { return }
        e.setRenderPipelineState(weight == nil ? P["fs"]! : share)
        // the size of T, which can be larger than R
        x.quad(e, box, Reg(x0: R.x0, y0: R.y0, x1: R.x0 + T.width, y1: R.y0 + T.height))
        if u.count * 4 <= 4096 {
            e.setFragmentBytes(u, length: u.count * 4, index: 0)
        } else {
            e.setFragmentBuffer(dev.makeBuffer(bytes: u, length: u.count * 4), offset: 0, index: 0)
        }
        e.setFragmentBuffer(dev.makeBuffer(bytes: pts, length: pts.count * 4), offset: 0, index: 1)
        for (i, t) in tex.enumerated() { e.setFragmentTexture(t, index: i) }
        if let k = mask { e.setFragmentTexture(k.0, index: 2) }
        e.drawPrimitives(type: .triangleStrip, vertexStart: 0, vertexCount: 4)
    }
    func norm(_ m: Mat, _ w: Double, _ h: Double) -> Mat { mul([1 / w, 0, 0, 0, 1 / h, 0, 0, 0, 1], inv(m)) }
    for o in ops {
        switch o.k {
        case "P":
            let p = pics[o.id]
            let t = loadPic(o.id)
            var m = o.m
            if abs(m[0] - 1) + abs(m[4] - 1) + abs(m[1]) + abs(m[3]) + abs(m[6]) + abs(m[7]) < 4e-5
                && abs(m[2] - m[2].rounded()) < 0.02 && abs(m[5] - m[5].rounded()) < 0.02
            {
                m = [1, 0, m[2].rounded(), 0, 1, m[5].rounded(), 0, 0, 1]
            }
            emit(
                0,
                norm(m, Double(p.w), Double(p.h)),
                bounds(m, [0, 0, Double(p.w), Double(p.h)], R),
                o,
                [t],
                lod: min(t.mipmapLevelCount - 1, level(scale(m, Double(p.w) / 2, Double(p.h) / 2)))
            )
        case "B": emit(2, I, bounds(o.m, o.r, R), o, [], color: o.rgb.map { $0 / 255 })
        case "V":
            guard let b = x.foot["\(o.id) \(o.src)"] else { continue }
            let v = vids[o.id]
            let y = plane(b, 0)
            let c = plane(b, 1)
            x.keep += [b, y.1, c.1] as [Any]
            let rot: Mat =
                v.rot == 90
                ? [0, -1, 1, 1, 0, 0, 0, 0, 1]
                : v.rot == 180 ? [-1, 0, 1, 0, -1, 1, 0, 0, 1] : v.rot == 270 ? [0, 1, 0, -1, 0, 1, 0, 0, 1] : I
            let m = mul(o.m, mul([o.r[2], 0, o.r[0], 0, o.r[3], o.r[1], 0, 0, 1], rot))
            let im = inv(m)
            let sw = Double(y.0.width)
            let sh = Double(y.0.height)
            let lv = level(scale(mul(m, [1 / sw, 0, 0, 0, 1 / sh, 0, 0, 0, 1]), sw / 2, sh / 2))
            let box = bounds(o.m, o.r, R)
            if lv == 0 {
                emit(1, im, box, o, [y.0, c.0], color: [v.m601 ? 1 : 0, 0, 0])
            } else {
                e.endEncoding()
                let key = "mip\(o.id)-\(y.0.width)x\(y.0.height)"
                let t =
                    poolT[key]?.popLast()
                    ?? {
                        let t = texture(y.0.width, y.0.height, mips: true)
                        t.label = key
                        return t
                    }()
                t.label = key
                x.used.append(t)
                x.full("yuvfs", t, [y.0, c.0], [v.m601 ? 1 : 0])
                let bl = x.cb.makeBlitCommandEncoder()!
                bl.generateMipmaps(for: t)
                bl.endEncoding()
                e = x.pass(T)
                emit(3, im, box, o, [t], lod: lv)
            }
        case "A":
            let b = reach(o.kids, R)
            if b.w <= 0 || b.h <= 0 { continue }
            e.endEncoding()
            let sum = x.sum(b.w, b.h)
            let over = overWhatIsThere(o.kids)
            let n = 1 / Double(o.kids.count)
            let size = (Double(sum.width), Double(sum.height))
            let place: Mat = [1, 0, Double(b.x0), 0, 1, Double(b.y0), 0, 0, 1]
            if over {
                for (i, v) in o.kids.enumerated() {
                    let t = x.tmp(sum.width, sum.height)
                    let back = x.pass(t, clear: [0, 0, 0, 0])
                    back.endEncoding()
                    let copy = x.cb.makeBlitCommandEncoder()!
                    copy.copy(
                        from: T,
                        sourceSlice: 0,
                        sourceLevel: 0,
                        sourceOrigin: MTLOrigin(x: b.x0 - R.x0, y: b.y0 - R.y0, z: 0),
                        sourceSize: MTLSize(width: b.w, height: b.h, depth: 1),
                        to: t,
                        destinationSlice: 0,
                        destinationLevel: 0,
                        destinationOrigin: MTLOrigin(x: 0, y: 0, z: 0)
                    )
                    copy.endEncoding()
                    draw(x, t, b, v.kids, clear: nil)
                    let all = Op()
                    all.k = "T"
                    all.m = place
                    x.views.append(t)
                    all.id = x.views.count - 1
                    draw(x, sum, b, [all], clear: i == 0 ? [0, 0, 0, 0] : nil, weight: n)
                }
            } else {
                // Things that lie over each other are put together first; a single one goes straight into the sum.
                let views = o.kids.map { v -> Op in
                    if v.kids.count == 1 && v.kids[0].k != "A" { return v.kids[0] }
                    let g = Op()
                    g.k = "G"
                    g.kids = v.kids
                    return g
                }
                draw(x, sum, b, views, clear: [0, 0, 0, 0], weight: n)
            }
            e = x.pass(T)
            emit(3, norm(place, size.0, size.1), b, o, [sum], blend: over ? 14 : 0)
        case "T":  // a view that is ready
            let t = x.views[o.id]
            emit(3, norm(o.m, Double(t.width), Double(t.height)), R, o, [t])
        case "D":
            e.endEncoding()
            var b = R
            for c in o.c where c.k == "r" { b = bounds(c.m, c.r, b) }
            b = Reg(x0: max(R.x0, b.x0 + 1), y0: max(R.y0, b.y0 + 1), x1: min(R.x1, b.x1 - 1), y1: min(R.y1, b.y1 - 1))
            if b.w <= 0 || b.h <= 0 {
                e = x.pass(T)
                continue
            }
            let sg = o.f.filter { $0.k == "b" }.reduce(0) { $0 + $1.v[0] }
            let p = Int(ceil(3 * sg))
            let t = x.tmp(b.w + 2 * p, b.h + 2 * p)
            x.full("mirrorfs", t, [T], [Float(p), Float(b.x0 - R.x0), Float(b.y0 - R.y0), Float(b.w), Float(b.h)])
            let f = filtered(x, t, o.f)
            e = x.pass(T)
            emit(
                3,
                norm([1, 0, Double(b.x0 - p), 0, 1, Double(b.y0 - p), 0, 0, 1], Double(t.width), Double(t.height)),
                b,
                o,
                [f]
            )
        case "G":
            e.endEncoding()
            let p = Int(
                ceil(
                    o.f.reduce(0) {
                        $0
                            + ($1.k == "b"
                                ? 3 * $1.v[0] : $1.k == "s" ? max(abs($1.v[0]), abs($1.v[1])) + 3 * $1.v[2] : 0)
                    }
                )
            )
            let G = Reg(x0: R.x0 - p, y0: R.y0 - p, x1: R.x1 + p, y1: R.y1 + p)
            let t = x.tmp(G.w, G.h)
            draw(x, t, G, o.kids, clear: [0, 0, 0, 0])
            let f = filtered(x, t, o.f)
            e = x.pass(T)
            emit(
                3,
                norm([1, 0, Double(G.x0), 0, 1, Double(G.y0), 0, 0, 1], Double(G.w), Double(G.h)),
                R,
                o,
                [f],
                blend: blends.firstIndex(of: o.blend) ?? 0,
                mask: o.mask < 0 ? nil : (loadPic(o.mask), norm(o.mm, Double(pics[o.mask].w), Double(pics[o.mask].h)))
            )
        default: break
        }
    }
    e.endEncoding()
}

// ---------- run ----------
let url = URL(fileURLWithPath: args[2])
try? FileManager.default.removeItem(at: url)
guard let writer = try? AVAssetWriter(outputURL: url, fileType: .mp4) else { die("cannot write output") }
let tags = [
    AVVideoColorPrimariesKey: AVVideoColorPrimaries_ITU_R_709_2,
    AVVideoTransferFunctionKey: AVVideoTransferFunction_ITU_R_709_2,
    AVVideoYCbCrMatrixKey: AVVideoYCbCrMatrix_ITU_R_709_2,
]
func option(_ name: String) -> Double? {
    args.firstIndex(of: name).flatMap { $0 + 1 < args.count ? Double(args[$0 + 1]) : nil }
}
var compression: [String: Any] = [
    AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel, AVVideoExpectedSourceFrameRateKey: FPS,
    AVVideoMaxKeyFrameIntervalKey: Int(option("--keyframes") ?? 250),
]
if let b = option("--bitrate") {
    compression[AVVideoAverageBitRateKey] = Int(b)
} else {
    compression[AVVideoQualityKey] = option("--quality") ?? 0.75
}
if let most = option("--max-bitrate") {  // as x264's buffer: this many bytes in the time the buffer lasts
    let buffer = option("--buffer") ?? 2 * most
    compression[kVTCompressionPropertyKey_DataRateLimits as String] = [buffer / 8, buffer / most]
}
let input = AVAssetWriterInput(
    mediaType: .video,
    outputSettings: [
        AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: W, AVVideoHeightKey: H,
        AVVideoColorPropertiesKey: tags,
        AVVideoCompressionPropertiesKey: compression,
    ]
)
input.expectsMediaDataInRealTime = false
let adaptor = AVAssetWriterInputPixelBufferAdaptor(
    assetWriterInput: input,
    sourcePixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange,
        kCVPixelBufferWidthKey as String: W, kCVPixelBufferHeightKey as String: H,
        kCVPixelBufferMetalCompatibilityKey as String: true,
        kCVPixelBufferIOSurfacePropertiesKey as String: [:] as [String: Any],
    ]
)
writer.add(input)
if !writer.startWriting() { die("encoder did not start: \(writer.error?.localizedDescription ?? "")") }
writer.startSession(atSourceTime: .zero)
var decs: [Int: Decoder] = [:]
var flight: [(Int, Ctx?, CVPixelBuffer)] = []
var lastBuf: CVPixelBuffer!
func eachV(_ ops: [Op], _ f: (Op) -> Void) {
    for o in ops {
        if o.k == "V" { f(o) }
        eachV(o.kids, f)
    }
}
// 30000/1001 and the like are not whole numbers
func time(_ n: Int) -> CMTime {
    FPS == FPS.rounded()
        ? CMTime(value: Int64(n), timescale: Int32(FPS))
        : CMTime(value: Int64(n) * 1001, timescale: Int32((FPS * 1001).rounded()))
}
func retire() {
    let (n, x, b) = flight.removeFirst()
    if let x = x {
        x.cb.waitUntilCompleted()
        if let e = x.cb.error { die("GPU error: \(e.localizedDescription)") }
        for t in x.used { poolT[t.label ?? "\(t.width)x\(t.height)", default: []].append(t) }
    }
    while !input.isReadyForMoreMediaData {
        if writer.status == .failed { die("encoder failed: \(writer.error?.localizedDescription ?? "")") }
        usleep(500)
    }
    if !adaptor.append(b, withPresentationTime: time(n)) {
        die("encoder failed: \(writer.error?.localizedDescription ?? "")")
    }
    if 100 * (n + 1) / N != 100 * n / N {
        print("frame \(n + 1)")
        fflush(stdout)
    }
}
let AHEAD = 6
for n in 0..<N {
    autoreleasepool {
        if n % AHEAD == 0 { drawAhead(n, n + AHEAD) }
        if frames[n].same {
            flight.append((n, nil, lastBuf))
        } else {
            let x = Ctx()
            eachV(frames[n].ops) { o in
                let k = "\(o.id) \(o.src)"
                if x.foot[k] == nil {
                    let d =
                        decs[o.id]
                        ?? {
                            let d = Decoder(vids[o.id].path)
                            decs[o.id] = d
                            return d
                        }()
                    x.foot[k] = d.frame(o.src)
                }
            }
            let T = x.tmp(W, H)
            draw(x, T, Reg(x0: 0, y0: 0, x1: W, y1: H), frames[n].ops, clear: bg.map { $0 / 255 } + [1])
            var b: CVPixelBuffer?
            CVPixelBufferPoolCreatePixelBuffer(nil, adaptor.pixelBufferPool!, &b)
            guard let b = b else { die("no output buffer") }
            let y = plane(b, 0)
            let c = plane(b, 1)
            x.keep += [y.1, c.1] as [Any]
            for (k, v) in [
                (kCVImageBufferColorPrimariesKey, kCVImageBufferColorPrimaries_ITU_R_709_2),
                (kCVImageBufferTransferFunctionKey, kCVImageBufferTransferFunction_ITU_R_709_2),
                (kCVImageBufferYCbCrMatrixKey, kCVImageBufferYCbCrMatrix_ITU_R_709_2),
            ] { CVBufferSetAttachment(b, k, v, .shouldPropagate) }
            let e = x.cb.makeComputeCommandEncoder()!
            e.setComputePipelineState(outK)
            e.setTexture(T, index: 0)
            e.setTexture(y.0, index: 1)
            e.setTexture(c.0, index: 2)
            e.dispatchThreads(
                MTLSize(width: W / 2, height: H / 2, depth: 1),
                threadsPerThreadgroup: MTLSize(width: 16, height: 16, depth: 1)
            )
            e.endEncoding()
            x.cb.commit()
            lastBuf = b
            flight.append((n, x, b))
        }
        while flight.count > 3 { retire() }
        for i in pics.indices where pics[i].tex != nil && pics[i].last < n - 4 { pics[i].tex = nil }
        for (i, _) in decs where vids[i].last < n { decs[i] = nil }
    }
}
while !flight.isEmpty { retire() }
input.markAsFinished()
let sem = DispatchSemaphore(value: 0)
writer.endSession(atSourceTime: time(N))
writer.finishWriting { sem.signal() }
sem.wait()
if writer.status != .completed { die("encoder failed: \(writer.error?.localizedDescription ?? "")") }
