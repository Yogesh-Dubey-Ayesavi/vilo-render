// CPU backend: composites the scene file in planar YUV 4:2:0 and encodes with x264. No GPU, no platform frameworks.
// Footage is never converted to RGB. Alpha blending, scaling and blurring are linear, so they give the same result on
// Y'CbCr as on R'G'B'; only colour filters and blend modes need a detour through RGB, and only for the pixels they
// touch.
extern "C" {
#include <libavcodec/avcodec.h>
#include <libavformat/avformat.h>
#include <libavutil/hwcontext.h>
#include <libavutil/opt.h>
#include <libavutil/imgutils.h>
#include <libswscale/swscale.h>
}
#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cmath>
#include <condition_variable>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#ifdef _WIN32
// Windows hands programs their arguments in the local code page, so names outside it are lost. The wide command line
// is read instead and turned into UTF-8, which FFmpeg expects there too; files are opened by their wide names.
// Declared here rather than through <windows.h>, whose macros (near, far, min, max) clash with ordinary names.
#include <fcntl.h>
#include <io.h>
extern "C" {
__declspec(dllimport) wchar_t* __stdcall GetCommandLineW();
__declspec(dllimport) wchar_t** __stdcall CommandLineToArgvW(const wchar_t*, int*);
__declspec(dllimport) int __stdcall WideCharToMultiByte(unsigned, unsigned long, const wchar_t*, int, char*, int,
                                                        const char*, int*);
__declspec(dllimport) int __stdcall MultiByteToWideChar(unsigned, unsigned long, const char*, int, wchar_t*, int);
__declspec(dllimport) void* __stdcall LocalFree(void*);
}
static std::vector<std::string> utf8Arguments;
static std::vector<char*> utf8Pointers;

static void wideArguments(int& argc, char**& argv) {
    int n = 0;
    wchar_t** w = CommandLineToArgvW(GetCommandLineW(), &n);
    if (!w)
        return;
    for (int i = 0; i < n; i++) {
        int size = WideCharToMultiByte(65001, 0, w[i], -1, nullptr, 0, nullptr, nullptr);
        std::string a(size > 0 ? size - 1 : 0, '\0');
        if (size > 1)
            WideCharToMultiByte(65001, 0, w[i], -1, a.data(), size, nullptr, nullptr);
        utf8Arguments.push_back(a);
    }
    LocalFree(w);
    for (auto& a : utf8Arguments)
        utf8Pointers.push_back(a.data());
    utf8Pointers.push_back(nullptr);
    argc = n;
    argv = utf8Pointers.data();
    _setmode(_fileno(stdout), _O_BINARY);  // lines end in \n alone, as the engine reads them
}

static FILE* openFile(const char* name, const char* mode) {
    auto wide = [](const char* s) {
        int size = MultiByteToWideChar(65001, 0, s, -1, nullptr, 0);
        std::wstring w(size > 0 ? size - 1 : 0, L'\0');
        if (size > 1)
            MultiByteToWideChar(65001, 0, s, -1, w.data(), size);
        return w;
    };
    return _wfopen(wide(name).c_str(), wide(mode).c_str());
}
#else
static void wideArguments(int&, char**&) {}

static FILE* openFile(const char* name, const char* mode) {
    return fopen(name, mode);
}
#endif
typedef uint8_t u8;
typedef uint16_t u16;
typedef uint32_t u32;
using std::max;
using std::min;
using std::string;
using std::vector;
#define R_ __restrict

[[noreturn]] static void die(const string& s) {
    fprintf(stderr, "cpu backend: %s\n", s.c_str());
    exit(1);
}

static inline int div255(int x) {
    x += 128;
    return (x + (x >> 8)) >> 8;
}

// ---------------------------------------------------------------- scene
struct Mat {
    double m[9];

    bool affine() const {
        return fabs(m[6]) < 1e-9 && fabs(m[7]) < 1e-9;
    }

    bool axis() const {
        return affine() && fabs(m[1]) < 1e-7 && fabs(m[3]) < 1e-7 && m[0] > 0 && m[4] > 0;
    }

    void at(double x, double y, double& X, double& Y) const {
        double w = m[6] * x + m[7] * y + m[8];
        X = (m[0] * x + m[1] * y + m[2]) / w;
        Y = (m[3] * x + m[4] * y + m[5]) / w;
    }
};

static Mat mul(const Mat& a, const Mat& b) {
    Mat r;
    for (int i = 0; i < 3; i++)
        for (int j = 0; j < 3; j++)
            r.m[i * 3 + j] = a.m[i * 3] * b.m[j] + a.m[i * 3 + 1] * b.m[3 + j] + a.m[i * 3 + 2] * b.m[6 + j];
    return r;
}

static Mat inv(const Mat& M) {
    const double* m = M.m;
    double A = m[4] * m[8] - m[5] * m[7], B = m[5] * m[6] - m[3] * m[8], C = m[3] * m[7] - m[4] * m[6],
           d = m[0] * A + m[1] * B + m[2] * C, t = d ? 1 / d : 0;
    return {{A * t, (m[2] * m[7] - m[1] * m[8]) * t, (m[1] * m[5] - m[2] * m[4]) * t, B * t,
             (m[0] * m[8] - m[2] * m[6]) * t, (m[2] * m[3] - m[0] * m[5]) * t, C * t, (m[1] * m[6] - m[0] * m[7]) * t,
             (m[0] * m[4] - m[1] * m[3]) * t}};
}

struct Clip {
    char k;
    Mat m;
    double r[4], q[8];
    vector<double> p;
};

struct Filt {
    char k;
    double v[12];
};

struct Op {
    char k;
    int id = -1;
    double src = 0, alpha = 1;
    Mat m;
    double r[4], q[8];
    int rgb[3];
    vector<Clip> c;
    vector<Filt> f;
    string blend;
    int mask = -1;
    Mat mm;
    vector<Op> kids;
    char how = 0;  // for an average: see plan()
};

struct Frame {
    bool same = false;
    int full = -1;
    vector<Op> ops;
};

struct Tile {
    int sheet, sx, sy, dx, dy, w, h;
};

struct Video {
    string path;
    int w, h, rot;
    string matrix;
    int first = -1, last = -1;
};
struct Lay;
struct Pic;
struct Ink;

struct Scene {
    int w, h, n;
    double fps;
    int bg[3];
    std::map<int, string> sheets;
    vector<std::shared_ptr<Pic>> pics;
    vector<Video> vids;
    vector<Frame> frames;
} S;

// ---------------------------------------------------------------- planes
struct Lay {
    int x = 0, y = 0, w = 0, h = 0, s = 0, cs = 0;
    u8 *Y = 0, *A = 0, *U = 0, *V = 0, *C = 0;
    vector<u8> mem;
    bool opaque = false;
    vector<std::pair<int, int>> span;

    void init(int X0, int Y0, int X1, int Y1, bool clear = true) {
        X0 &= ~1;
        Y0 &= ~1;
        X1 = (X1 + 1) & ~1;
        Y1 = (Y1 + 1) & ~1;
        x = X0;
        y = Y0;
        w = max(0, X1 - X0);
        h = max(0, Y1 - Y0);
        s = (w + 31) & ~15;
        cs = (w / 2 + 31) & ~15;
        size_t a = (size_t)s * h, b = (size_t)cs * (h / 2);
        size_t need = 2 * a + 3 * b + 64;
        if (mem.size() < need || mem.size() > 4 * need + 65536) {
            vector<u8>().swap(mem);
            mem.resize(need);
        } else if (clear)
            memset(mem.data(), 0, need);
        Y = mem.data();
        A = Y + a;
        U = A + a;
        V = U + b;
        C = V + b;
    }
};

struct Pic {
    int w = 0, h = 0, first = -1, last = -1;
    vector<Tile> tiles;
    vector<u32> px;
    bool loaded = false, opaque = false;
    std::mutex mu;
    std::map<int, std::shared_ptr<Lay>> placed;
    vector<std::shared_ptr<Pic>> mips;
    std::atomic<int> uses{0};           // frames that still need it, when the video is made in parts
    std::shared_ptr<vector<Ink>> inks;  // drawn here from outlines; `px` is filled only when it is needed
};

// limited-range BT.709 from full-range RGB
static inline void yuv(double r, double g, double b, double& Y, double& U, double& V) {
    double y = .2126 * r + .7152 * g + .0722 * b;
    Y = 16 + y * 219 / 255;
    U = 128 + (b - y) / 1.8556 * 224 / 255;
    V = 128 + (r - y) / 1.5748 * 224 / 255;
}

// One screenshot often holds several layers. Threads that need the same one at the same time share it.
struct Sheet {
    std::mutex mu;
    std::weak_ptr<AVFrame> f;
};

static std::map<int, Sheet> sheetFiles;
static thread_local std::shared_ptr<AVFrame> lastSheet;

// ---------------------------------------------------------------- parsing
struct Tok {
    const char* p;

    bool line() {
        while (*p == ' ')
            p++;
        return *p && *p != '\n';
    }

    string s() {
        while (*p == ' ' || *p == '\n')
            p++;
        const char* q = p;
        while (*p && *p != ' ' && *p != '\n')
            p++;
        return string(q, p);
    }

    double d() {
        char* e;
        while (*p == ' ' || *p == '\n')
            p++;
        double v = strtod(p, &e);
        if (e == p)
            die("bad number in scene near: " + string(p, strnlen(p, 40)));
        p = e;
        return v;
    }

    int i() {
        return (int)d();
    }

    Mat m() {
        Mat r;
        for (double& x : r.m)
            x = d();
        return r;
    }
};

static void readOutline(Tok& t);
static std::shared_ptr<vector<Ink>> readInk(Tok& t);
static void inkPicture(const vector<Ink>& inks, int w, int h, vector<u32>& px);

static vector<Clip> readClips(Tok& t) {
    int n = t.i();
    vector<Clip> v(n);
    for (Clip& c : v) {
        if (t.s() != "C")
            die("clip expected");
        c.k = t.s()[0];
        c.m = t.m();
        if (c.k == 'r') {
            for (double& x : c.r)
                x = t.d();
            for (double& x : c.q)
                x = t.d();
        } else if (c.k == 'e') {
            double a = t.d(), b = t.d(), rx = t.d(), ry = t.d();
            c.k = 'r';
            c.r[0] = a - rx;
            c.r[1] = b - ry;
            c.r[2] = 2 * rx;
            c.r[3] = 2 * ry;
            for (int i = 0; i < 4; i++)
                c.q[2 * i] = rx, c.q[2 * i + 1] = ry;
        } else {
            int k = t.i();
            for (int i = 0; i < 2 * k; i++)
                c.p.push_back(t.d());
        }
    }
    return v;
}

static vector<Filt> readFilt(Tok& t) {
    int n = t.i();
    vector<Filt> v(n);
    for (Filt& f : v) {
        f.k = t.s()[0];
        int c = f.k == 'm' ? 12 : f.k == 's' ? 7 : 1;
        for (int i = 0; i < c; i++)
            f.v[i] = t.d();
    }
    return v;
}

static string decode(const string& s) {
    string r;
    for (size_t i = 0; i < s.size(); i++)
        if (s[i] == '%') {
            r += (char)strtol(s.substr(i + 1, 2).c_str(), 0, 16);
            i += 2;
        } else
            r += s[i];
    return r;
}

static void use(Pic& p, int f) {
    if (p.first < 0)
        p.first = f;
    p.last = f;
}

// Whether b is the same drawing as a, moved by dx, dy. The first thing that is compared sets dx and dy.
struct Moved {
    double dx = 0, dy = 0;
    bool known = false;

    bool by(double x, double y) {
        if (!known) {
            dx = x;
            dy = y;
            known = true;
        }
        return fabs(x - dx) < .02 && fabs(y - dy) < .02;
    }

    bool same(const Mat& a, const Mat& b, const double* p = 0, const double* q = 0) {
        if (!a.affine() || !b.affine())
            return false;
        for (int i : {0, 1, 3, 4, 8})
            if (fabs(a.m[i] - b.m[i]) > 2e-5)
                return false;
        if (p && (fabs(p[2] - q[2]) > .01 || fabs(p[3] - q[3]) > .01))
            return false;
        double x, y, X, Y;
        a.at(p ? p[0] : 0, p ? p[1] : 0, x, y);
        b.at(q ? q[0] : 0, q ? q[1] : 0, X, Y);
        return by(X - x, Y - y);
    }

    bool same(const vector<Clip>& a, const vector<Clip>& b) {
        if (a.size() != b.size())
            return false;
        for (size_t i = 0; i < a.size(); i++) {
            const Clip &c = a[i], &d = b[i];
            const bool r = c.k == 'r';
            if (c.k != d.k || c.p != d.p || !same(c.m, d.m, r ? c.r : 0, r ? d.r : 0))
                return false;
            for (int k = 0; r && k < 8; k++)
                if (fabs(c.q[k] - d.q[k]) > .01)
                    return false;
        }
        return true;
    }

    bool same(const vector<Op>& a, const vector<Op>& b) {
        if (a.size() != b.size())
            return false;
        for (size_t i = 0; i < a.size(); i++) {
            const Op &o = a[i], &u = b[i];
            if (o.k != u.k || o.id != u.id || o.src != u.src || o.alpha != u.alpha || o.blend != u.blend ||
                o.mask != u.mask || o.f.size() != u.f.size() || o.k == 'A' || o.k == 'D')
                return false;
            if (o.k == 'B' && memcmp(o.rgb, u.rgb, sizeof o.rgb))
                return false;
            for (size_t k = 0; k < o.f.size(); k++)
                if (o.f[k].k != u.f[k].k || memcmp(o.f[k].v, u.f[k].v, sizeof o.f[k].v))
                    return false;
            const bool r = o.k == 'V' || o.k == 'B';
            if (o.k != 'G' && !same(o.m, u.m, r ? o.r : 0, r ? u.r : 0))
                return false;
            if ((o.mask >= 0 && !same(o.mm, u.mm)) || !same(o.c, u.c) || !same(o.kids, u.kids))
                return false;
        }
        return true;
    }
};

static bool sameClip(const Clip& a, const Clip& b) {
    return a.k == b.k && a.p == b.p && !memcmp(a.m.m, b.m.m, sizeof a.m.m) &&
           (a.k != 'r' || (!memcmp(a.r, b.r, sizeof a.r) && !memcmp(a.q, b.q, sizeof a.q)));
}

#ifdef VULKAN
static bool averages(const vector<Op>& ops) {
    return std::any_of(ops.begin(), ops.end(), [](const Op& o) { return o.k == 'A' || averages(o.kids); });
}
#endif

// Whether drawing these needs what is already there.
static bool overWhatIsThere(const vector<Op>& ops) {
    for (const Op& o : ops)
        if (o.k == 'D' || (o.k == 'G' && o.blend != "normal") ||
            ((o.k == 'A' || o.k == 'S') && overWhatIsThere(o.kids)))
            return true;
    return false;
}

// Finds the cheapest way to average the views of A. how: 'b' each view is drawn over a copy of what is there,
// 's' the views are one drawing in several places, 'p' they are one picture, 0 anything else.
// For 's' a view's r has its place. Clips that do not move are taken out of the views and put on A.
static void plan(Op& o) {
    o.how = 0;
    if (o.kids.empty())
        return;
    if (overWhatIsThere(o.kids)) {
        o.how = 'b';
        return;
    }
    for (;;) {
        const Op& first = o.kids[0];
        if (first.kids.empty() || first.kids[0].c.empty())
            break;
        const Clip c = first.kids[0].c[0];
        bool all = true;
        for (const Op& v : o.kids)
            for (const Op& u : v.kids)
                all = all && !u.c.empty() && sameClip(u.c[0], c);
        if (!all)
            break;
        o.c.push_back(c);
        for (Op& v : o.kids)
            for (Op& u : v.kids)
                u.c.erase(u.c.begin());
    }
    bool shifts = true, one = true;
    const vector<Op>& a = o.kids[0].kids;
    for (Op& v : o.kids) {
        Moved q;
        shifts = shifts && q.same(a, v.kids);
        v.r[0] = q.dx;
        v.r[1] = q.dy;
        one = one && v.kids.size() == 1 && v.kids[0].k == 'P' && v.kids[0].c.empty() && v.kids[0].m.affine() &&
              v.kids[0].id == a[0].id && v.kids[0].alpha == a[0].alpha;
    }
    o.how = shifts ? 's' : one ? 'p' : 0;
}

static void readOps(Tok& t, vector<Op>& out, int f) {
    for (;;) {
        while (*t.p == '\n' || *t.p == ' ')
            t.p++;
        if (!*t.p || *t.p == 'F' || *t.p == '=')
            return;
        string k = t.s();
        if (k == "E")
            return;
        Op o;
        o.k = k[0];
        if (k == "P") {
            o.id = t.i();
            o.alpha = t.d();
            o.m = t.m();
            o.c = readClips(t);
            use(*S.pics[o.id], f);
        } else if (k == "B") {
            for (int& c : o.rgb)
                c = (int)(t.d() + .5);
            o.alpha = t.d();
            o.m = t.m();
            for (double& x : o.r)
                x = t.d();
            for (double& x : o.q)
                x = t.d();
            o.c = readClips(t);
            Clip c;
            c.k = 'r';
            c.m = o.m;
            memcpy(c.r, o.r, sizeof c.r);
            memcpy(c.q, o.q, sizeof c.q);
            o.c.push_back(c);
        } else if (k == "V") {
            o.id = t.i();
            o.src = t.d();
            o.alpha = t.d();
            o.m = t.m();
            for (double& x : o.r)
                x = t.d();
            o.c = readClips(t);
            Video& v = S.vids[o.id];
            if (v.first < 0)
                v.first = f;
            v.last = f;
        } else if (k == "D") {
            o.alpha = t.d();
            o.f = readFilt(t);
            o.c = readClips(t);
        } else if (k == "G") {
            o.alpha = t.d();
            o.blend = t.s();
            o.f = readFilt(t);
            o.c = readClips(t);
            string m = t.s();
            if (m != "-") {
                o.mask = atoi(m.c_str());
                o.mm = t.m();
                use(*S.pics[o.mask], f);
            }
            readOps(t, o.kids, f);
        } else if (k == "A") {  // the average of several views, for motion blur
            o.kids.resize(t.i());
            for (Op& v : o.kids) {
                v.k = 'S';
                readOps(t, v.kids, f);
            }
            plan(o);
        } else
            die("unknown operation " + k);
        out.push_back(std::move(o));
    }
}

static void readScene(const char* file) {
    FILE* fp = openFile(file, "rb");
    if (!fp)
        die("cannot read scene");
    string b;
    char buf[65536];
    size_t n;
    while ((n = fread(buf, 1, sizeof buf, fp)) > 0)
        b.append(buf, n);
    fclose(fp);
    Tok t{b.c_str()};
    if (t.s() != "scene1")
        die("not a scene file");
    S.w = t.i();
    S.h = t.i();
    S.fps = t.d();
    S.n = t.i();
    for (int& c : S.bg)
        c = (int)(t.d() + .5);
    for (;;) {
        while (*t.p == '\n')
            t.p++;
        if (!*t.p)
            break;
        string k = t.s();
        if (k == "sheet") {
            int i = t.i();
            S.sheets[i] = decode(t.s());
            sheetFiles[i];
        } else if (k == "pic") {
            int i = t.i();
            if ((int)S.pics.size() <= i)
                S.pics.resize(i + 1);
            auto p = std::make_shared<Pic>();
            p->w = t.i();
            p->h = t.i();
            int c = t.i();
            while (c--) {
                Tile q;
                q.sheet = t.i();
                q.sx = t.i();
                q.sy = t.i();
                q.dx = t.i();
                q.dy = t.i();
                q.w = t.i();
                q.h = t.i();
                p->tiles.push_back(q);
            }
            S.pics[i] = p;
        } else if (k == "path") {
            readOutline(t);
        } else if (k == "drawn") {
            int i = t.i();
            if ((int)S.pics.size() <= i)
                S.pics.resize(i + 1);
            auto p = std::make_shared<Pic>();
            p->w = t.i();
            p->h = t.i();
            p->inks = readInk(t);
            S.pics[i] = p;
        } else if (k == "video") {
            Video v;
            t.i();
            v.path = decode(t.s());
            v.w = t.i();
            v.h = t.i();
            v.rot = t.i();
            v.matrix = t.s();
            S.vids.push_back(v);
        } else if (k == "=") {
            Frame f;
            f.same = true;
            S.frames.push_back(f);
        } else if (k == "F") {
            Frame f;
            int id = (int)S.frames.size();
            if (t.line()) {
                f.full = atoi(t.s().c_str());
                use(*S.pics[f.full], id);
            }
            readOps(t, f.ops, id);
            S.frames.push_back(std::move(f));
        } else
            die("unknown record " + k);
    }
    if ((int)S.frames.size() != S.n)
        die("frame count mismatch");
}

// ---------------------------------------------------------------- pictures
static AVFrame* readImage(const string& path) {
    AVFormatContext* fc = 0;
    if (avformat_open_input(&fc, path.c_str(), 0, 0) < 0 || avformat_find_stream_info(fc, 0) < 0)
        die("cannot open picture " + path);
    auto* par = fc->streams[0]->codecpar;
    auto* cd = avcodec_find_decoder(par->codec_id);
    auto* cc = avcodec_alloc_context3(cd);
    avcodec_parameters_to_context(cc, par);
    cc->thread_count = 1;
    avcodec_open2(cc, cd, 0);
    AVPacket* pk = av_packet_alloc();
    AVFrame* fr = av_frame_alloc();
    if (av_read_frame(fc, pk) < 0 || avcodec_send_packet(cc, pk) < 0)
        die("cannot read picture");
    avcodec_send_packet(cc, 0);
    if (avcodec_receive_frame(cc, fr) < 0)
        die("cannot decode picture");
    av_packet_free(&pk);
    avcodec_free_context(&cc);
    avformat_close_input(&fc);
    if (fr->format != AV_PIX_FMT_RGBA && fr->format != AV_PIX_FMT_RGB24)
        die("unexpected picture format");
    return fr;
}

static const AVFrame* sheet(int id) {
    Sheet& s = sheetFiles.at(id);
    std::lock_guard<std::mutex> g(s.mu);
    auto f = s.f.lock();
    if (!f) {
        f = std::shared_ptr<AVFrame>(readImage(S.sheets[id]), [](AVFrame* p) { av_frame_free(&p); });
        s.f = f;
    }
    lastSheet = f;
    return f.get();
}

static void loadPic(Pic& p) {
    std::lock_guard<std::mutex> g(p.mu);
    if (p.loaded)
        return;
    if (p.inks) {
#ifdef VULKAN
        inkPicture(*p.inks, p.w, p.h, p.px);
#endif
        p.loaded = true;
        return;
    }
    p.px.assign((size_t)p.w * p.h, 0);
    int minA = 255;
    for (const Tile& t : p.tiles) {
        const AVFrame* f = sheet(t.sheet);
        int bpp = f->format == AV_PIX_FMT_RGBA ? 4 : 3;
        for (int y = 0; y < t.h && t.sy + y < f->height; y++) {
            const u8* s = f->data[0] + (size_t)(t.sy + y) * f->linesize[0] + t.sx * bpp;
            u32* d = &p.px[(size_t)(t.dy + y) * p.w + t.dx];
            int n = min(t.w, f->width - t.sx);
            for (int x = 0; x < n; x++, s += bpp) {
                int a = bpp == 4 ? s[3] : 255;
                minA = min(minA, a);
                if (!a)
                    continue;
                int r = s[0], g = s[1], b = s[2];  // 16.16 fixed point, premultiplied
                int Y = (11966 * r + 40254 * g + 4064 * b + (16 << 16)) >> 8,
                    U = (-6596 * r - 22189 * g + 28784 * b + (128 << 16)) >> 8,
                    V = (28784 * r - 26145 * g - 2639 * b + (128 << 16)) >> 8;
                auto q = [&](int v) { return (u32)min(255, (v * a / 255 + 128) >> 8); };
                d[x] = q(Y) | q(U) << 8 | q(V) << 16 | (u32)a << 24;
            }
        }
    }
    p.opaque = minA == 255;
    p.loaded = true;
}

static void freePic(Pic& p) {
    vector<u32>().swap(p.px);
    p.placed.clear();
    p.mips.clear();
    p.loaded = false;
}

static Pic* mip(Pic& p, int level) {
    std::lock_guard<std::mutex> g(p.mu);
    Pic* c = &p;
    for (int l = 0; l < level && c->w > 1 && c->h > 1; l++) {
        if ((int)p.mips.size() <= l) {
            auto q = std::make_shared<Pic>();
            q->w = (c->w + 1) / 2;
            q->h = (c->h + 1) / 2;
            q->px.resize((size_t)q->w * q->h);
            q->opaque = c->opaque;
            q->loaded = true;
            for (int y = 0; y < q->h; y++) {
                const u32 *a = &c->px[(size_t)2 * y * c->w], *b = &c->px[(size_t)min(2 * y + 1, c->h - 1) * c->w];
                for (int x = 0; x < q->w; x++) {
                    int x1 = min(2 * x + 1, c->w - 1);
                    u32 r = 0;
                    for (int s = 0; s < 32; s += 8)
                        r |= (((a[2 * x] >> s & 255) + (a[x1] >> s & 255) + (b[2 * x] >> s & 255) + (b[x1] >> s & 255) +
                               2) >>
                              2)
                             << s;
                    q->px[(size_t)y * q->w + x] = r;
                }
            }
            p.mips.push_back(q);
        }
        c = p.mips[l].get();
    }
    return c;
}

// 4:4:4 rows (as packed pixels) -> 4:2:0 premultiplied rows
static void pack(const u32* R_ a, const u32* R_ b, int n, u8* R_ Y0, u8* R_ Y1, u8* R_ A0, u8* R_ A1, u8* R_ U,
                 u8* R_ V, u8* R_ C) {
    for (int i = 0; i < n; i++) {
        Y0[i] = a[i];
        A0[i] = a[i] >> 24;
    }
    for (int i = 0; i < n; i++) {
        Y1[i] = b[i];
        A1[i] = b[i] >> 24;
    }
    for (int i = 0; i < n / 2; i++) {
        u32 m = 0xff00ff, p = a[2 * i], q = a[2 * i + 1], r = b[2 * i], s = b[2 * i + 1];
        u32 h = ((p >> 8) & m) + ((q >> 8) & m) + ((r >> 8) & m) + ((s >> 8) & m) + 0x20002,
            l = (p >> 16 & 255) + (q >> 16 & 255) + (r >> 16 & 255) + (s >> 16 & 255) + 2;
        U[i] = (h & 0xffff) >> 2;
        C[i] = h >> 18;
        V[i] = l >> 2;
    }
}

static Lay* place(Pic& p, int px, int py) {
    std::lock_guard<std::mutex> g(p.mu);
    auto& l = p.placed[py * 2 + px];
    if (l)
        return l.get();
    l = std::make_shared<Lay>();
    l->init(0, 0, p.w + px, p.h + py);
    vector<u32> a(l->w + 2), b(l->w + 2);
    l->opaque = p.opaque && !px && !py && !(p.w & 1) && !(p.h & 1);
    for (int y = 0; y < l->h; y += 2) {
        std::fill(a.begin(), a.end(), 0);
        std::fill(b.begin(), b.end(), 0);
        int r = y - py;
        if (r >= 0 && r < p.h)
            memcpy(&a[px], &p.px[(size_t)r * p.w], p.w * 4);
        if (r + 1 < p.h)
            memcpy(&b[px], &p.px[(size_t)(r + 1) * p.w], p.w * 4);
        size_t o = (size_t)y * l->s, c = (size_t)(y / 2) * l->cs;
        pack(a.data(), b.data(), l->w, l->Y + o, l->Y + o + l->s, l->A + o, l->A + o + l->s, l->U + c, l->V + c,
             l->C + c);
        int f = 0, e = l->w;
        while (f < e && !(a[f] >> 24) && !(b[f] >> 24))
            f++;
        while (e > f && !(a[e - 1] >> 24) && !(b[e - 1] >> 24))
            e--;
        l->span.push_back({f & ~1, (e + 1) & ~1});
    }
    if (p.placed.size() == 1) {
    }
    return l.get();
}

// ---------------------------------------------------------------- blending rows
struct Rows {
    const u8 *Y[2], *A[2] = {0, 0}, *U, *V, *C = 0;
};

static void mulRow(u8* R_ d, const u8* R_ s, const u8* R_ k, int n) {
    for (int i = 0; i < n; i++) {
        u16 v = s[i] * k[i] + 128;
        d[i] = (u16)(v + (v >> 8)) >> 8;
    }
}

static void overRow(u8* R_ d, const u8* R_ s, const u8* R_ a, int n) {
    for (int i = 0; i < n; i++) {
        u16 v = d[i] * (255 - a[i]) + 128;
        v = (u16)(v + (v >> 8)) >> 8;
        v += s[i];
        d[i] = v > 255 ? 255 : v;
    }
}

struct Scratch {
    vector<u8> b[16];

    u8* g(int i, int n) {
        if ((int)b[i].size() < n + 64)
            b[i].resize(n + 64);
        return b[i].data();
    }

    vector<u32> w[2];
    vector<u16> h[6];
    vector<int> ix[4];
    vector<u16> fx[4];
    vector<float> fl[16];
    std::deque<Lay> lays;
    int depth = 0;
    Lay tmp;
    vector<u8> bl[3];
    vector<u8> mp[8][3];
};

static thread_local Scratch T;

// rows start at x0 (even); cov is null when everything is covered
static void blend(Lay& D, int y, int x0, int x1, const Rows& s, int alpha, const u8* c0, const u8* c1) {
    int n = x1 - x0, m = n / 2;
    if (n <= 0)
        return;
    u8 *dY = D.Y + (size_t)(y - D.y) * D.s + (x0 - D.x), *dA = D.A ? D.A + (dY - D.Y) : 0;
    size_t co = (size_t)((y - D.y) / 2) * D.cs + (x0 - D.x) / 2;
    if (!s.A[0] && alpha == 255 && !c0) {
        memcpy(dY, s.Y[0], n);
        memcpy(dY + D.s, s.Y[1], n);
        memcpy(D.U + co, s.U, m);
        memcpy(D.V + co, s.V, m);
        if (dA) {
            memset(dA, 255, n);
            memset(dA + D.s, 255, n);
            memset(D.C + co, 255, m);
        }
        return;
    }
    const u8* k[2] = {c0, c1};
    const u8* kc = 0;
    const u8 *A[2] = {s.A[0], s.A[1]}, *Y[2] = {s.Y[0], s.Y[1]}, *U = s.U, *V = s.V, *C = s.C;
    if (c0 || alpha != 255) {
        u8 *q0 = T.g(0, n), *q1 = T.g(1, n), *qc = T.g(2, m);
        if (c0) {
            if (alpha == 255) {
                memcpy(q0, c0, n);
                memcpy(q1, c1, n);
            } else
                for (int i = 0; i < n; i++) {
                    q0[i] = div255(c0[i] * alpha);
                    q1[i] = div255(c1[i] * alpha);
                }
            for (int i = 0; i < m; i++)
                qc[i] = (q0[2 * i] + q0[2 * i + 1] + q1[2 * i] + q1[2 * i + 1] + 2) >> 2;
        } else {
            memset(q0, alpha, n);
            memset(q1, alpha, n);
            memset(qc, alpha, m);
        }
        k[0] = q0;
        k[1] = q1;
        kc = qc;
        for (int r = 0; r < 2; r++) {
            u8* o = T.g(3 + r, n);
            mulRow(o, Y[r], k[r], n);
            Y[r] = o;
            if (A[r]) {
                u8* a = T.g(5 + r, n);
                mulRow(a, A[r], k[r], n);
                A[r] = a;
            } else
                A[r] = k[r];
        }
        u8 *u = T.g(7, m), *v = T.g(8, m);
        mulRow(u, U, kc, m);
        mulRow(v, V, kc, m);
        U = u;
        V = v;
        if (C) {
            u8* c = T.g(9, m);
            mulRow(c, C, kc, m);
            C = c;
        } else
            C = kc;
    }
    overRow(dY, Y[0], A[0], n);
    overRow(dY + D.s, Y[1], A[1], n);
    overRow(D.U + co, U, C, m);
    overRow(D.V + co, V, C, m);
    if (dA) {
        overRow(dA, A[0], A[0], n);
        overRow(dA + D.s, A[1], A[1], n);
        overRow(D.C + co, C, C, m);
    }
}

// ---------------------------------------------------------------- clip coverage
struct Cov {
    struct S1 {
        bool poly;
        double L, Tp, R, B, q[8];
        vector<double> p;
        double x0, y0, x1, y1;
    };

    vector<S1> v;
    int x0, y0, x1, y1;  // bounds

    static void toPoly(const Clip& c, vector<double>& o) {
        auto add = [&](double x, double y) {
            double X, Y;
            c.m.at(x, y, X, Y);
            o.push_back(X);
            o.push_back(Y);
        };
        if (c.k == 'p') {
            for (size_t i = 0; i < c.p.size(); i += 2)
                add(c.p[i], c.p[i + 1]);
            return;
        }
        double L = c.r[0], Tp = c.r[1], R = L + c.r[2], B = Tp + c.r[3];
        const double cx[4] = {L + c.q[0], R - c.q[2], R - c.q[4], L + c.q[6]},
                     cy[4] = {Tp + c.q[1], Tp + c.q[3], B - c.q[5], B - c.q[7]};
        for (int k = 0; k < 4; k++) {
            double rx = c.q[2 * k], ry = c.q[2 * k + 1];
            int n = rx > 0 && ry > 0 ? 16 : 0;
            for (int i = 0; i <= n; i++) {
                double a = M_PI + k * M_PI / 2 + (n ? i * M_PI / 2 / n : 0);
                if (!n) {
                    add(k == 0 || k == 3 ? L : R, k < 2 ? Tp : B);
                } else
                    add(cx[k] + cos(a) * rx, cy[k] + sin(a) * ry);
            }
        }
    }

    Cov(const vector<Clip>& cs, int X0, int Y0, int X1, int Y1) : x0(X0), y0(Y0), x1(X1), y1(Y1) {
        for (const Clip& c : cs) {
            S1 s;
            s.poly = c.k == 'p' || !c.m.axis();
            if (!s.poly) {
                double a = c.m.m[0], d = c.m.m[4];
                s.L = c.r[0] * a + c.m.m[2];
                s.Tp = c.r[1] * d + c.m.m[5];
                s.R = s.L + c.r[2] * a;
                s.B = s.Tp + c.r[3] * d;
                for (double* e : {&s.L, &s.Tp, &s.R, &s.B})
                    if (fabs(*e - round(*e)) < 2e-3)
                        *e = round(*e);
                for (int i = 0; i < 4; i++)
                    s.q[2 * i] = c.q[2 * i] * a, s.q[2 * i + 1] = c.q[2 * i + 1] * d;
                s.x0 = s.L;
                s.y0 = s.Tp;
                s.x1 = s.R;
                s.y1 = s.B;
            } else {
                toPoly(c, s.p);
                s.x0 = s.y0 = 1e9;
                s.x1 = s.y1 = -1e9;
                for (size_t i = 0; i < s.p.size(); i += 2) {
                    s.x0 = min(s.x0, s.p[i]);
                    s.x1 = max(s.x1, s.p[i]);
                    s.y0 = min(s.y0, s.p[i + 1]);
                    s.y1 = max(s.y1, s.p[i + 1]);
                }
            }
            x0 = max(x0, (int)floor(max(-1e6, s.x0)));
            y0 = max(y0, (int)floor(max(-1e6, s.y0)));
            x1 = min(x1, (int)ceil(min(1e6, s.x1)));
            y1 = min(y1, (int)ceil(min(1e6, s.y1)));
            if (s.poly || s.L > X0 || s.Tp > Y0 || s.R < X1 || s.B < Y1 || round_(s, X0, Y0, X1, Y1))
                v.push_back(std::move(s));
        }
    }

    static bool round_(const S1& s, double X0, double Y0, double X1, double Y1) {
        auto in = [&](double x, double y) { return x > X0 && y > Y0 && x < X1 && y < Y1; };
        for (int i = 0; i < 4; i++)
            if (s.q[2 * i] > 0 && s.q[2 * i + 1] > 0) {
                double cx = i == 0 || i == 3 ? s.L + s.q[2 * i] : s.R - s.q[2 * i],
                       cy = i < 2 ? s.Tp + s.q[2 * i + 1] : s.B - s.q[2 * i + 1];
                (void)in;
                bool hx = i == 0 || i == 3 ? cx > X0 : cx < X1, hy = i < 2 ? cy > Y0 : cy < Y1;
                if (hx && hy)
                    return true;
            }
        return false;
    }

    bool full() const {
        return v.empty();
    }

    // 0 nothing, 1 all covered, 2 mixed (out filled for [a,b))
    int row(int y, int a, int b, u8* out) const {
        bool mixed = false;
        for (const S1& s : v) {
            int n = b - a;
            if (y + 1 <= s.y0 || y >= s.y1)
                return 0;
            if (!s.poly) {
                double cy = min<double>(y + 1, s.B) - max<double>(y, s.Tp);
                if (cy <= 0)
                    return 0;
                bool corner = false;
                for (int i = 0; i < 4; i++)
                    if (s.q[2 * i] > 0 && s.q[2 * i + 1] > 0 &&
                        (i < 2 ? y < s.Tp + s.q[2 * i + 1] : y + 1 > s.B - s.q[2 * i + 1]))
                        corner = true;
                if (cy >= 1 && !corner && s.L <= a && s.R >= b)
                    continue;
                u8* k = T.g(10, n);
                int f = (int)(min(1., cy) * 255 + .5);
                double lx = s.L, rx = s.R;  // straight part, then the four corners
                int fi = max(a, (int)floor(lx)), la = min(b, (int)ceil(rx));
                if (la <= fi)
                    return 0;
                memset(k, 0, n);
                memset(k + fi - a, f, la - fi);
                if (fi < lx)
                    k[fi - a] = (u8)(f * (min(fi + 1., rx) - lx) + .5);
                if (la > rx && la - 1 > fi)
                    k[la - 1 - a] = (u8)(f * (rx - (la - 1)) + .5);
                if (corner)
                    for (int i = 0; i < 4; i++) {
                        double qx = s.q[2 * i], qy = s.q[2 * i + 1];
                        if (qx <= 0 || qy <= 0)
                            continue;
                        bool left = i == 0 || i == 3, top = i < 2;
                        double ccx = left ? s.L + qx : s.R - qx, ccy = top ? s.Tp + qy : s.B - qy,
                               dy = top ? ccy - (y + .5) : y + .5 - ccy;
                        if (dy < -.5)
                            continue;
                        dy = max(0., dy);
                        int xa = left ? max(a, (int)floor(s.L)) : max(a, (int)floor(ccx)),
                            xb = left ? min(b, (int)ceil(ccx)) : min(b, (int)ceil(s.R));
                        {
                            const float w2 = (float)(dy * dy / (qy * qy)), g2 = (float)(dy * dy / (qy * qy * qy * qy)),
                                        iq = (float)(1 / qx), x0f = (float)(left ? ccx - .5 : .5 - ccx),
                                        sg = left ? -1.f : 1.f;
                            u8* R_ z = k - a;  // vectorised: distance to the ellipse, in pixels
                            for (int x = xa; x < xb; x++) {
                                float dx = max(0.f, x0f + sg * x), u = dx * iq, u2 = u * u, g = u2 + w2 + 1e-12f,
                                      h = sqrtf(g), gr = sqrtf(u2 * iq * iq + g2 + 1e-20f),
                                      c = min(1.f, max(0.f, .5f - (h - 1) * h / gr));
                                int v = dx > 0 ? (int)(c * 255 + .5f) : 255;
                                z[x] = v < z[x] ? v : z[x];
                            }
                        }
                    }
                if (!mixed) {
                    memcpy(out, k, n);
                    mixed = true;
                } else
                    for (int i = 0; i < n; i++)
                        out[i] = div255(out[i] * k[i]);
            } else {
                auto& acc = T.fl[0];
                acc.assign(n + 3, 0);
                const int SUB = 8;
                vector<std::pair<double, int>> xs;
                size_t m = s.p.size() / 2;
                for (int q = 0; q < SUB; q++) {
                    double sy = y + (q + .5) / SUB;
                    xs.clear();
                    for (size_t i = 0; i < m; i++) {
                        size_t j = (i + 1) % m;
                        double ya = s.p[2 * i + 1], yb = s.p[2 * j + 1];
                        if ((ya <= sy) == (yb <= sy))
                            continue;
                        xs.push_back(
                            {s.p[2 * i] + (sy - ya) / (yb - ya) * (s.p[2 * j] - s.p[2 * i]), ya < yb ? 1 : -1});
                    }
                    std::sort(xs.begin(), xs.end());
                    int w = 0;
                    for (size_t i = 0; i + 1 < xs.size(); i++) {
                        w += xs[i].second;
                        if (!w)
                            continue;
                        double l = max<double>(xs[i].first, a) - a, r = min<double>(xs[i + 1].first, b) - a;
                        if (r <= l)
                            continue;  // difference array of box coverage
                        auto edge = [&](double x, float sgn) {
                            int e = (int)x;
                            float fr = (float)(x - e);
                            acc[e] += sgn * (1 - fr);
                            acc[e + 1] += sgn * fr;
                        };
                        edge(l, 1.f / SUB);
                        edge(r, -1.f / SUB);
                    }
                }
                float sum = 0;
                u8* k = T.g(10, n);
                for (int i = 0; i < n; i++) {
                    sum += acc[i];
                    k[i] = (u8)(min(1.f, max(0.f, sum)) * 255 + .5f);
                }
                if (!mixed) {
                    memcpy(out, k, n);
                    mixed = true;
                } else
                    for (int i = 0; i < n; i++)
                        out[i] = div255(out[i] * k[i]);
            }
        }
        return mixed ? 2 : 1;
    }
};

struct Region {
    int x0, y0, x1, y1;

    bool empty() const {
        return x1 <= x0 || y1 <= y0;
    }
};

#include "draw.hpp"

// runs fn for each pair of rows with its coverage; fn(y, a, b, rows) -> fills rows
template <class F>
static void eachPair(Lay& D, const Cov& C, const Mat*, int alpha, F fn) {
    int a = C.x0 & ~1, b = min(D.x + D.w, (C.x1 + 1) & ~1);
    if (b <= a || C.y1 <= C.y0)
        return;
    for (int y = C.y0 & ~1; y < C.y1; y += 2) {
        int aa = a, bb = b;
        Rows r;
        const u8 *k0 = 0, *k1 = 0;
        if (!C.full()) {
            u8 *p = T.g(11, b - a), *q = T.g(12, b - a);
            int s = C.row(y, a, b, p), t = C.row(y + 1, a, b, q);
            if (!s && !t)
                continue;
            if (s != 1 || t != 1) {
                if (s != 2)
                    memset(p, s ? 255 : 0, b - a);
                if (t != 2)
                    memset(q, t ? 255 : 0, b - a);
                k0 = p;
                k1 = q;
            }
        }
        if (!fn(y, aa, bb, r))
            continue;
        blend(D, y, aa, bb, r, alpha, k0 ? k0 + (aa - a) : 0, k1 ? k1 + (aa - a) : 0);
    }
}

// ---------------------------------------------------------------- pictures onto a layer
static bool whole(double v, int& i) {
    i = (int)lround(v);
    return fabs(v - i) < 0.02;
}

static void bounds(const Mat& m, double x, double y, double w, double h, double& a, double& b, double& c, double& d) {
    a = b = 1e9;
    c = d = -1e9;
    for (int i = 0; i < 4; i++) {
        double X, Y;
        m.at(x + (i & 1) * w, y + (i >> 1) * h, X, Y);
        a = min(a, X);
        b = min(b, Y);
        c = max(c, X);
        d = max(d, Y);
    }
}

static void blitLay(Lay& D, const Lay& L, int ox, int oy, const vector<Clip>& clips, int alpha,
                    Region R) {  // ox, oy even
    Cov C(clips, max(R.x0, L.x + ox), max(R.y0, L.y + oy), min(R.x1, L.x + ox + L.w), min(R.y1, L.y + oy + L.h));
    eachPair(D, C, 0, alpha, [&](int y, int& a, int& b, Rows& r) {
        int ly = y - oy - L.y;
        if (!L.span.empty()) {
            auto sp = L.span[ly / 2];
            a = max(a, sp.first + L.x + ox);
            b = min(b, sp.second + L.x + ox);
            if (b <= a)
                return false;
        }
        size_t o = (size_t)ly * L.s + (a - ox - L.x), c = (size_t)(ly / 2) * L.cs + (a - ox - L.x) / 2;
        r.Y[0] = L.Y + o;
        r.Y[1] = r.Y[0] + L.s;
        r.U = L.U + c;
        r.V = L.V + c;
        if (!L.opaque) {
            r.A[0] = L.A + o;
            r.A[1] = r.A[0] + L.s;
            r.C = L.C + c;
        }
        return true;
    });
}

static inline u32 lerp32(u32 a, u32 b, u32 f) {
    const u32 m = 0xff00ff;
    u32 l = (a & m) * (256 - f) + (b & m) * f + 0x800080,
        h = ((a >> 8) & m) * (256 - f) + ((b >> 8) & m) * f + 0x800080;
    return ((l >> 8) & m) | (h & ~m);
}

static double scaleOf(const Mat& m, double x, double y) {
    double a, b, c, d, e, f;
    m.at(x, y, a, b);
    m.at(x + 1, y, c, d);
    m.at(x, y + 1, e, f);
    return min(hypot(c - a, d - b), hypot(e - a, f - b));
}

static int levelFor(double s) {
    if (s <= 0)
        return 8;
    double l = -log2(s);
    return min(8, max(0, (int)floor(l + 1e-6)));
}

static void sampleRow(const Pic& p, const Mat& I, int y, int a, int b, u32* o) {  // bilinear; outside is transparent
    int w = p.w, h = p.h;
    const u32* px = p.px.data();
    auto get = [&](int x, int yy) -> u32 {
        return (unsigned)x < (unsigned)w && (unsigned)yy < (unsigned)h ? px[(size_t)yy * w + x] : 0;
    };
    memset(o, 0, (b - a) * 4);
    if (I.affine()) {
        double u0 = I.m[0] * (a + .5) + I.m[1] * (y + .5) + I.m[2] - .5,
               v0 = I.m[3] * (a + .5) + I.m[4] * (y + .5) + I.m[5] - .5, du = I.m[0], dv = I.m[3];
        int s = 0, e = b - a;
        auto cut = [&](double q0, double dq, double hi) {
            if (fabs(dq) < 1e-9) {
                if (q0 <= -1 || q0 >= hi)
                    e = 0;
                return;
            }
            double t0 = (-1 - q0) / dq, t1 = (hi - q0) / dq;
            if (t0 > t1)
                std::swap(t0, t1);
            s = max(s, (int)max(-1e6, floor(t0)));
            e = min(e, (int)min(1e6, ceil(t1)) + 1);
        };
        cut(u0, du, w);
        cut(v0, dv, h);
        if (e <= s)
            return;
        int64_t U = llround((u0 + s * du) * 65536), V = llround((v0 + s * dv) * 65536), dU = llround(du * 65536),
                dV = llround(dv * 65536);
        for (int i = s; i < e; i++, U += dU, V += dV) {
            int x = (int)(U >> 16), yy = (int)(V >> 16);
            u32 f = (U >> 8) & 255, g = (V >> 8) & 255;
            if (x >= 0 && yy >= 0 && x + 1 < w && yy + 1 < h) {
                const u32* q = px + (size_t)yy * w + x;
                if (!(q[0] | q[1] | q[w] | q[w + 1]))
                    continue;
                o[i] = lerp32(lerp32(q[0], q[1], f), lerp32(q[w], q[w + 1], f), g);
            } else
                o[i] = lerp32(lerp32(get(x, yy), get(x + 1, yy), f), lerp32(get(x, yy + 1), get(x + 1, yy + 1), f), g);
        }
        return;
    }
    for (int i = a; i < b; i++) {
        double W = I.m[6] * (i + .5) + I.m[7] * (y + .5) + I.m[8];
        if (W <= 0)
            continue;
        double u = (I.m[0] * (i + .5) + I.m[1] * (y + .5) + I.m[2]) / W - .5,
               v = (I.m[3] * (i + .5) + I.m[4] * (y + .5) + I.m[5]) / W - .5;
        if (u <= -1 || v <= -1 || u >= w || v >= h)
            continue;
        int x = (int)floor(u), yy = (int)floor(v);
        u32 f = (u32)((u - x) * 256), g = (u32)((v - yy) * 256);
        o[i - a] = lerp32(lerp32(get(x, yy), get(x + 1, yy), f), lerp32(get(x, yy + 1), get(x + 1, yy + 1), f), g);
    }
}

static void drawPic(Lay& D, Pic& p0, const Mat& m, const vector<Clip>& clips, double alpha, Region R) {
    int al = (int)(alpha * 255 + .5);
    if (al <= 0)
        return;
    int tx, ty;
    const bool still = m.affine() && fabs(m.m[0] - 1) < 2e-5 && fabs(m.m[4] - 1) < 2e-5 && fabs(m.m[1]) < 2e-5 &&
                       fabs(m.m[3]) < 2e-5 && whole(m.m[2], tx) && whole(m.m[5], ty);
    if (p0.inks) {
        if (still && clips.empty() && (al == 255 || p0.inks->size() == 1)) {
            drawInk(D, *p0.inks, tx, ty, al, R);
            return;
        }
        std::lock_guard<std::mutex> g(p0.mu);
        if (p0.px.empty())
            inkPicture(*p0.inks, p0.w, p0.h, p0.px);
    }
    if (still) {
        int px = tx & 1, py = ty & 1;
        blitLay(D, *place(p0, px, py), tx - px, ty - py, clips, al, R);
        return;
    }
    double a, b, c, d;
    bounds(m, 0, 0, p0.w, p0.h, a, b, c, d);
    int lv = levelFor(scaleOf(m, p0.w / 2., p0.h / 2.));
    Pic& p = *mip(p0, lv);
    Mat I = inv(m);
    double kx = (double)p.w / p0.w, ky = (double)p.h / p0.h;
    for (int i = 0; i < 3; i++)
        I.m[i] *= kx, I.m[3 + i] *= ky;
    Cov C(clips, max(R.x0, (int)floor(a) - 1), max(R.y0, (int)floor(b) - 1), min(R.x1, (int)ceil(c) + 1),
          min(R.y1, (int)ceil(d) + 1));
    eachPair(D, C, 0, al, [&](int y, int& a, int& b, Rows& r) {
        int n = b - a;
        if ((int)T.w[0].size() < n + 8)
            T.w[0].resize(n + 8), T.w[1].resize(n + 8);
        sampleRow(p, I, y, a, b, T.w[0].data());
        sampleRow(p, I, y + 1, a, b, T.w[1].data());
        int s = 0, e = n;
        const u32 *q0 = T.w[0].data(), *q1 = T.w[1].data();
        while (s < e && !q0[s] && !q0[s + 1] && !q1[s] && !q1[s + 1])
            s += 2;
        while (e > s && !q0[e - 1] && !q0[e - 2] && !q1[e - 1] && !q1[e - 2])
            e -= 2;
        if (e <= s)
            return false;
        b = a + e;
        a += s;
        n = e - s;
        u8 *Y0 = T.g(13, 2 * n + 64), *Y1 = Y0 + n, *A0 = T.g(14, 2 * n + 64), *A1 = A0 + n,
           *U = T.g(15, 3 * (n / 2) + 64), *V = U + n / 2, *Cc = V + n / 2;
        pack(q0 + s, q1 + s, n, Y0, Y1, A0, A1, U, V, Cc);
        r.Y[0] = Y0;
        r.Y[1] = Y1;
        r.A[0] = A0;
        r.A[1] = A1;
        r.U = U;
        r.V = V;
        r.C = Cc;
        return true;
    });
}

static void drawBox(Lay& D, const Op& o, Region R) {
    double Y, U, V;
    yuv(o.rgb[0], o.rgb[1], o.rgb[2], Y, U, V);
    Cov C(o.c, R.x0, R.y0, R.x1, R.y1);
    if (C.x1 <= C.x0 || C.y1 <= C.y0)
        return;
    int n = R.x1 - R.x0 + 4;
    u8 *y = T.g(13, n), *u = T.g(14, n), *v = T.g(15, n);
    memset(y, (int)(Y + .5), n);
    memset(u, (int)(U + .5), n);
    memset(v, (int)(V + .5), n);
    eachPair(D, C, 0, (int)(o.alpha * 255 + .5), [&](int, int&, int&, Rows& r) {
        r.Y[0] = r.Y[1] = y;
        r.U = u;
        r.V = v;
        return true;
    });
}

// ---------------------------------------------------------------- footage onto a layer
struct Img {
    const u8* p[3];
    int s[3], w, h, cw, ch;
};

static void halve(const u8* s, int ss, int w, int h, vector<u8>& o, int& W, int& H, int& os) {
    W = (w + 1) / 2;
    H = (h + 1) / 2;
    os = (W + 15) & ~15;
    o.resize((size_t)os * H + 16);
    for (int y = 0; y < H; y++) {
        const u8 *R_ a = s + (size_t)2 * y * ss, *R_ b = s + (size_t)min(2 * y + 1, h - 1) * ss;
        u8* R_ d = &o[(size_t)y * os];
        int n = w / 2;
        for (int x = 0; x < n; x++)
            d[x] = (a[2 * x] + a[2 * x + 1] + b[2 * x] + b[2 * x + 1] + 2) >> 2;
        if (w & 1)
            d[W - 1] = (a[w - 1] + b[w - 1] + 1) >> 1;
    }
}

// one plane, axis-aligned: horizontal pass per source row (kept while it is needed), vertical blend per output row
struct Scaler {
    const u8* p;
    int ss, w, h;
    vector<int>* ix;
    vector<u16>* fx;
    vector<u16>* row[2];
    int have[2] = {-1, -1};
    double sy, ty;
    int n;

    void init(const u8* P, int SS, int W, int H, double sx, double tx, double Sy, double Ty, int a, int N, int slot) {
        p = P;
        ss = SS;
        w = W;
        h = H;
        sy = Sy;
        ty = Ty;
        n = N;
        ix = &T.ix[slot];
        fx = &T.fx[slot];
        row[0] = &T.h[slot * 2];
        row[1] = &T.h[slot * 2 + 1];
        ix->resize(n);
        fx->resize(n);
        row[0]->resize(n + 16);
        row[1]->resize(n + 16);
        for (int i = 0; i < n; i++) {
            double u = min(max((a + i + .5) * sx + tx - .5, 0.), W - 1.);
            int x = min((int)u, max(0, W - 2));
            (*ix)[i] = x;
            (*fx)[i] = (u16)lround((u - x) * 256);
        }
    }

    const u16* hrow(int y, int keep) {
        for (int k = 0; k < 2; k++)
            if (have[k] == y)
                return row[k]->data();
        int k = have[0] == keep ? 1 : 0;
        have[k] = y;
        const u8* R_ s = p + (size_t)y * ss;
        u16* R_ o = row[k]->data();
        const int* R_ I = ix->data();
        const u16* R_ F = fx->data();
        int nx = w > 1;
        for (int i = 0; i < n; i++) {
            const u8* q = s + I[i];
            o[i] = q[0] * (256 - F[i]) + q[nx] * F[i];
        }
        return o;
    }

    void get(int y, u8* R_ d) {
        double v = min(max((y + .5) * sy + ty - .5, 0.), h - 1.);
        int yy = min((int)v, max(0, h - 2)), y2 = min(yy + 1, h - 1);
        u32 g = (u32)lround((v - yy) * 256);
        const u16* a = hrow(yy, y2);
        if (!g) {
            for (int i = 0; i < n; i++)
                d[i] = (a[i] + 128) >> 8;
            return;
        }
        const u16* b = hrow(y2, yy);
        a = hrow(yy, y2);
        for (int i = 0; i < n; i++)
            d[i] = (a[i] * (256 - g) + b[i] * g + 32768) >> 16;
    }
};

static bool videoDirect(const Op& o, const Video& v, const AVFrame* f, int& tx, int& ty) {
    return !v.rot && o.m.axis() && fabs(o.r[2] * o.m.m[0] - f->width) < .02 &&
           fabs(o.r[3] * o.m.m[4] - f->height) < .02 && whole(o.r[0] * o.m.m[0] + o.m.m[2], tx) &&
           whole(o.r[1] * o.m.m[4] + o.m.m[5], ty) && !(tx & 1) && !(ty & 1);
}

static void drawVideo(Lay& D, const Op& o, const AVFrame* f, Region R) {
    const Video& vd = S.vids[o.id];
    int al = (int)(o.alpha * 255 + .5), tx, ty;
    if (al <= 0)
        return;
    if (videoDirect(o, vd, f, tx, ty)) {
        Cov C(o.c, max(R.x0, tx), max(R.y0, ty), min(R.x1, tx + f->width), min(R.y1, ty + f->height));
        eachPair(D, C, 0, al, [&](int y, int& a, int&, Rows& r) {
            r.Y[0] = f->data[0] + (size_t)(y - ty) * f->linesize[0] + (a - tx);
            r.Y[1] = r.Y[0] + (y + 1 - ty < f->height ? f->linesize[0] : 0);
            r.U = f->data[1] + (size_t)((y - ty) / 2) * f->linesize[1] + (a - tx) / 2;
            r.V = f->data[2] + (size_t)((y - ty) / 2) * f->linesize[2] + (a - tx) / 2;
            return true;
        });
        return;
    }
    Img g;
    g.w = f->width;
    g.h = f->height;
    g.cw = (g.w + 1) / 2;
    g.ch = (g.h + 1) / 2;
    for (int i = 0; i < 3; i++)
        g.p[i] = f->data[i], g.s[i] = f->linesize[i];
    int dw = vd.rot % 180 ? g.h : g.w, dh = vd.rot % 180 ? g.w : g.h;
    Mat q{{o.r[2] / dw, 0, o.r[0], 0, o.r[3] / dh, o.r[1], 0, 0, 1}};  // display pixels -> page
    Mat rot = vd.rot == 90    ? Mat{{0, -1, (double)g.h, 1, 0, 0, 0, 0, 1}}
              : vd.rot == 180 ? Mat{{-1, 0, (double)g.w, 0, -1, (double)g.h, 0, 0, 1}}
              : vd.rot == 270 ? Mat{{0, 1, 0, -1, 0, (double)g.w, 0, 0, 1}}
                              : Mat{{1, 0, 0, 0, 1, 0, 0, 0, 1}};  // stored -> display
    Mat m = mul(o.m, mul(q, rot));
    int lv = levelFor(scaleOf(m, g.w / 2., g.h / 2.));
    double ow = g.w, oh = g.h;
    for (int l = 0; l < lv && g.cw > 2 && g.ch > 2; l++) {
        int W, H, s;
        int w[3] = {g.w, g.cw, g.cw}, h[3] = {g.h, g.ch, g.ch};
        for (int i = 0; i < 3; i++) {
            halve(g.p[i], g.s[i], w[i], h[i], T.mp[l][i], W, H, s);
            g.p[i] = T.mp[l][i].data();
            g.s[i] = s;
            if (!i)
                g.w = W, g.h = H;
            else if (i == 2)
                g.cw = W, g.ch = H;
        }
    }
    double A, B, Cx, Dy;
    bounds(m, 0, 0, ow, oh, A, B, Cx, Dy);
    Cov C(o.c, max(R.x0, (int)floor(A)), max(R.y0, (int)floor(B)), min(R.x1, (int)ceil(Cx)), min(R.y1, (int)ceil(Dy)));
    if (C.x1 <= C.x0 || C.y1 <= C.y0)
        return;
    int a0 = C.x0 & ~1, n = ((C.x1 + 1) & ~1) - a0;
    Mat I = inv(m);
    u8 *Y0 = T.g(13, 2 * n + 64), *Y1 = Y0 + n, *U = T.g(14, n + 64), *V = T.g(15, n + 64);
    if (m.axis()) {
        Scaler sY, sU, sV;
        double kx = g.w / ow, ky = g.h / oh, cx = g.cw / ow, cy = g.ch / oh;
        sY.init(g.p[0], g.s[0], g.w, g.h, I.m[0] * kx, I.m[2] * kx, I.m[4] * ky, I.m[5] * ky, a0, n, 0);
        sU.init(g.p[1], g.s[1], g.cw, g.ch, 2 * I.m[0] * cx, I.m[2] * cx, 2 * I.m[4] * cy, I.m[5] * cy, a0 / 2, n / 2,
                1);
        sV = sU;
        sV.p = g.p[2];
        sV.ss = g.s[2];
        sV.row[0] = &T.h[4];
        sV.row[1] = &T.h[5];
        T.h[4].resize(n + 16);
        T.h[5].resize(n + 16);
        eachPair(D, C, 0, al, [&](int y, int& a, int&, Rows& r) {
            sY.get(y, Y0);
            sY.get(y + 1, Y1);
            sU.get(y / 2, U);
            sV.get(y / 2, V);
            int d = a - a0;
            r.Y[0] = Y0 + d;
            r.Y[1] = Y1 + d;
            r.U = U + d / 2;
            r.V = V + d / 2;
            return true;
        });
        return;
    }
    auto samp = [&](int pl, double x0, double y0, double step, int cnt, u8* d) {
        int w = pl ? g.cw : g.w, h = pl ? g.ch : g.h, s = g.s[pl];
        const u8* p = g.p[pl];
        double kx = w / ow, ky = h / oh;
        auto one = [&](double u, double v) {
            u = min(max(u * kx - .5, 0.), w - 1.001);
            v = min(max(v * ky - .5, 0.), h - 1.001);
            int x = (int)u, y = (int)v, f = (int)((u - x) * 256), e = (int)((v - y) * 256);
            const u8* q = p + (size_t)y * s + x;
            return (u8)(((q[0] * (256 - f) + q[1] * f) * (256 - e) + (q[s] * (256 - f) + q[s + 1] * f) * e + 32768) >>
                        16);
        };
        if (I.affine()) {
            double u = I.m[0] * x0 + I.m[1] * y0 + I.m[2], v = I.m[3] * x0 + I.m[4] * y0 + I.m[5], du = I.m[0] * step,
                   dv = I.m[3] * step;
            int64_t Uf = llround((u * kx - .5) * 65536), Vf = llround((v * ky - .5) * 65536),
                    dU = llround(du * kx * 65536), dV = llround(dv * ky * 65536);
            int64_t mu = ((int64_t)(w - 1) << 16) - 1, mv = ((int64_t)(h - 1) << 16) - 1;
            for (int i = 0; i < cnt; i++, Uf += dU, Vf += dV) {
                int64_t uu = Uf < 0 ? 0 : Uf > mu ? mu : Uf, vv = Vf < 0 ? 0 : Vf > mv ? mv : Vf;
                int f = (uu >> 8) & 255, e = (vv >> 8) & 255;
                const u8* q = p + (size_t)(vv >> 16) * s + (uu >> 16);
                d[i] =
                    ((q[0] * (256 - f) + q[1] * f) * (256 - e) + (q[s] * (256 - f) + q[s + 1] * f) * e + 32768) >> 16;
            }
        } else
            for (int i = 0; i < cnt; i++) {
                double u, v;
                I.at(x0 + i * step, y0, u, v);
                d[i] = one(u, v);
            }
    };
    eachPair(D, C, 0, al, [&](int y, int& a, int& b, Rows& r) {
        samp(0, a + .5, y + .5, 1, b - a, Y0);
        samp(0, a + .5, y + 1.5, 1, b - a, Y1);
        samp(1, a + 1, y + 1, 2, (b - a) / 2, U);
        samp(2, a + 1, y + 1, 2, (b - a) / 2, V);
        r.Y[0] = Y0;
        r.Y[1] = Y1;
        r.U = U;
        r.V = V;
        return true;
    });
}

// ---------------------------------------------------------------- filters
static void gauss(vector<u8>& io, int w, int h, int s, double sg) {  // separable, 8-bit weights that add up to 256
    int r = min(31, max(1, (int)ceil(sg * 2.8)));
    int k[32];
    double f[32], t = 0;
    for (int i = 0; i <= r; i++)
        t += (i ? 2 : 1) * (f[i] = exp(-i * i / (2 * sg * sg)));
    int sum = 0;
    for (int i = r; i > 0; i--)
        sum += 2 * (k[i] = (int)lround(f[i] / t * 256));
    k[0] = 256 - sum;
    auto& tmp = T.bl[2];
    tmp.resize(io.size());
    vector<u16> acc(w + 64);
    vector<u8> line(w + 2 * r + 64);
    for (int y = 0; y < h; y++) {
        u8* l = line.data();
        memset(l, 0, r);
        memcpy(l + r, &io[(size_t)y * s], w);
        memset(l + r + w, 0, r);
        u16* R_ a = acc.data();
        const u8* R_ c = l + r;
        for (int x = 0; x < w; x++)
            a[x] = c[x] * k[0] + 128;
        for (int i = 1; i <= r; i++) {
            if (!k[i])
                continue;
            const u8 *R_ p = c - i, *R_ q = c + i;
            int kk = k[i];
            for (int x = 0; x < w; x++)
                a[x] += (p[x] + q[x]) * kk;
        }
        u8* R_ d = &tmp[(size_t)y * s];
        for (int x = 0; x < w; x++)
            d[x] = a[x] >> 8;
    }
    for (int y = 0; y < h; y++) {
        u16* R_ a = acc.data();
        const u8* R_ c = &tmp[(size_t)y * s];
        for (int x = 0; x < w; x++)
            a[x] = c[x] * k[0] + 128;
        for (int i = 1; i <= r; i++) {
            if (!k[i])
                continue;
            int kk = k[i];
            if (y - i >= 0) {
                const u8* R_ p = &tmp[(size_t)(y - i) * s];
                for (int x = 0; x < w; x++)
                    a[x] += p[x] * kk;
            }
            if (y + i < h) {
                const u8* R_ p = &tmp[(size_t)(y + i) * s];
                for (int x = 0; x < w; x++)
                    a[x] += p[x] * kk;
            }
        }
        u8* R_ d = &io[(size_t)y * s];
        for (int x = 0; x < w; x++)
            d[x] = a[x] >> 8;
    }
}

static void blurPlane(u8* p, int s, int w, int h, double sg) {
    if (sg < 0.15)
        return;
    int k = 0;
    double q = sg;
    while (q > 4 && min(w, h) >> k > 8)
        q /= 2, k++;  // small pictures are blurred at a fraction of the size
    vector<u8>&a = T.bl[0], &b = T.bl[1];
    int W = w, H = h, st = s;
    if (!k) {
        a.resize((size_t)s * h);
        memcpy(a.data(), p, a.size());
        gauss(a, w, h, s, q);
        memcpy(p, a.data(), a.size());
        return;
    }
    halve(p, s, w, h, a, W, H, st);
    for (int i = 1; i < k; i++) {
        int W2, H2, s2;
        halve(a.data(), st, W, H, b, W2, H2, s2);
        a.swap(b);
        W = W2;
        H = H2;
        st = s2;
    }
    double f = 1 << k, v = sg * sg / (f * f) - 1. / 6 - (1 - 1 / (f * f)) / 12;
    gauss(a, W, H, st, sqrt(max(.1, v)));
    vector<u16> r0(w + 16), r1(w + 16);
    vector<int> ix(w);
    vector<u16> fx(w);
    for (int i = 0; i < w; i++) {
        double u = min(max((i + .5) / f - .5, 0.), W - 1.);
        ix[i] = min((int)u, max(0, W - 2));
        fx[i] = (u16)lround((u - ix[i]) * 256);
    }
    int h0 = -1, h1 = -1;
    int nx = W > 1;
    auto row = [&](int y, vector<u16>& o) {
        const u8* R_ l = &a[(size_t)y * st];
        u16* R_ d = o.data();
        for (int i = 0; i < w; i++)
            d[i] = l[ix[i]] * (256 - fx[i]) + l[ix[i] + nx] * fx[i];
    };
    for (int y = 0; y < h; y++) {
        double u = min(max((y + .5) / f - .5, 0.), H - 1.);
        int y0 = min((int)u, max(0, H - 2)), y1 = min(y0 + 1, H - 1);
        u32 g = (u32)lround((u - y0) * 256);
        if (h1 == y0)
            r0.swap(r1), std::swap(h0, h1);
        if (h0 != y0)
            row(y0, r0), h0 = y0;
        if (h1 != y1)
            row(y1, r1), h1 = y1;
        u8* R_ d = p + (size_t)y * s;
        const u16 *R_ A = r0.data(), *R_ B = r1.data();
        for (int i = 0; i < w; i++)
            d[i] = (A[i] * (256 - g) + B[i] * g + 32768) >> 16;
    }
}

static void blurLay(Lay& L, double sg) {
    if (sg < .15)
        return;
    bool wasOpaque = L.opaque;
    blurPlane(L.Y, L.s, L.w, L.h, sg);
    if (!wasOpaque)
        blurPlane(L.A, L.s, L.w, L.h, sg);
    blurPlane(L.U, L.cs, L.w / 2, L.h / 2, sg / 2);
    blurPlane(L.V, L.cs, L.w / 2, L.h / 2, sg / 2);
    if (!wasOpaque)
        blurPlane(L.C, L.cs, L.w / 2, L.h / 2, sg / 2);
}

// straight (not premultiplied) RGB of a row in 0..1, plus alpha
static void toRGB(const u8* R_ Y, const u8* R_ A, const u8* R_ U, const u8* R_ V, const u8* R_ C, int n, float* R_ r,
                  float* R_ g, float* R_ b, float* R_ al) {
    // chroma is doubled first: the arithmetic below then runs several pixels at a time
    auto dbl = [n](int slot, const u8* R_ s) {
        u8* R_ d = T.g(slot, n);
        for (int i = 0; i < n / 2; i++) {
            d[2 * i] = s[i];
            d[2 * i + 1] = s[i];
        }
        return d;
    };
    U = dbl(0, U);
    V = dbl(1, V);
    if (C)
        C = dbl(2, C);
    if (!A) {
        for (int i = 0; i < n; i++) {
            float y = (Y[i] - 16.f) * (1.f / 219), u = (U[i] - 128.f) * (1.f / 224), v = (V[i] - 128.f) * (1.f / 224);
            r[i] = min(1.f, max(0.f, y + 1.5748f * v));
            g[i] = min(1.f, max(0.f, y - .18732f * u - .46812f * v));
            b[i] = min(1.f, max(0.f, y + 1.8556f * u));
            al[i] = 1;
        }
        return;
    }
    for (int i = 0; i < n; i++) {
        float a = A[i], ia = 255.f / (a + 1e-6f), ic = 255.f / (C[i] + 1e-6f), y = (Y[i] * ia - 16.f) * (1.f / 219),
              u = (U[i] * ic - 128.f) * (1.f / 224), v = (V[i] * ic - 128.f) * (1.f / 224), R = y + 1.5748f * v,
              G = y - .18732f * u - .46812f * v, B = y + 1.8556f * u;
        R = R < 0 ? 0 : R;
        G = G < 0 ? 0 : G;
        B = B < 0 ? 0 : B;
        r[i] = R > 1 ? 1 : R;
        g[i] = G > 1 ? 1 : G;
        b[i] = B > 1 ? 1 : B;
        al[i] = a * (1.f / 255);
    }
}

static void fromRGB(const float* R_ r, const float* R_ g, const float* R_ b, const float* R_ a, int n, u8* R_ Y,
                    float* R_ u, float* R_ v) {
    for (int i = 0; i < n; i++) {
        float y = .2126f * r[i] + .7152f * g[i] + .0722f * b[i];
        Y[i] = (u8)(int)((16 + 219 * y) * a[i] + .5f);
        u[i] = (128 + 224 / 1.8556f * (b[i] - y)) * a[i];
        v[i] = (128 + 224 / 1.5748f * (r[i] - y)) * a[i];
    }
}

static float* F(int i, int n) {
    if ((int)T.fl[i].size() < n + 16)
        T.fl[i].resize(n + 16);
    return T.fl[i].data();
}

static void halfUV(const float* R_ a, const float* R_ b, int m, u8* R_ d) {
    for (int i = 0; i < m; i++)
        d[i] = (u8)(int)((a[2 * i] + a[2 * i + 1] + b[2 * i] + b[2 * i + 1]) * .25f + .5f);
}

static void colorLay(Lay& L, const vector<const Filt*>& fs) {
    int n = L.w;
    float *r = F(1, n), *g = F(2, n), *b = F(3, n), *a = F(4, n), *u[2] = {F(5, n), F(6, n)},
          *v[2] = {F(7, n), F(8, n)};
    for (int y = 0; y < L.h; y += 2) {
        size_t c = (size_t)(y / 2) * L.cs;
        for (int k = 0; k < 2; k++) {
            size_t o = (size_t)(y + k) * L.s;
            toRGB(L.Y + o, L.opaque ? 0 : L.A + o, L.U + c, L.V + c, L.opaque ? 0 : L.C + c, n, r, g, b, a);
            for (const Filt* f : fs) {
                float q[12];
                for (int i = 0; i < 12; i++)
                    q[i] = (float)f->v[i];
                float *R_ x = r, *R_ yy = g, *R_ z = b;
                for (int i = 0; i < n; i++) {
                    float R = x[i], G = yy[i], B = z[i];
                    x[i] = min(1.f, max(0.f, q[0] * R + q[1] * G + q[2] * B + q[3]));
                    yy[i] = min(1.f, max(0.f, q[4] * R + q[5] * G + q[6] * B + q[7]));
                    z[i] = min(1.f, max(0.f, q[8] * R + q[9] * G + q[10] * B + q[11]));
                }
            }
            fromRGB(r, g, b, a, n, L.Y + o, u[k], v[k]);
        }
        halfUV(u[0], u[1], n / 2, L.U + c);
        halfUV(v[0], v[1], n / 2, L.V + c);
    }
}

static double filterPad(const vector<Filt>& f) {
    double p = 0;
    for (const Filt& q : f)
        p += q.k == 'b' ? 3 * q.v[0] : q.k == 's' ? max(fabs(q.v[0]), fabs(q.v[1])) + 3 * q.v[2] : 0;
    return p;
}

static void applyFilters(Lay& L, const vector<Filt>& fs) {
    for (size_t i = 0; i < fs.size(); i++) {
        const Filt& f = fs[i];
        if (f.k == 'b')
            blurLay(L, f.v[0]);
        else if (f.k == 'm') {
            vector<const Filt*> run;
            while (i < fs.size() && fs[i].k == 'm')
                run.push_back(&fs[i++]);
            i--;
            colorLay(L, run);
        } else if (f.k == 'o') {
            int k = (int)(f.v[0] * 255 + .5);
            auto sc = [&](u8* p, size_t n) {
                for (size_t j = 0; j < n; j++)
                    p[j] = div255(p[j] * k);
            };
            sc(L.Y, (size_t)L.s * L.h);
            if (L.opaque) {
                memset(L.A, 255, (size_t)L.s * L.h);
                memset(L.C, 255, (size_t)L.cs * L.h / 2);
                L.opaque = false;
            }
            sc(L.A, (size_t)L.s * L.h);
            for (u8* p : {L.U, L.V, L.C})
                sc(p, (size_t)L.cs * (L.h / 2));
        } else if (f.k == 's') {
            Lay sh;
            sh.init(L.x, L.y, L.x + L.w, L.y + L.h);
            int ox = (int)lround(f.v[0]), oy = (int)lround(f.v[1]);
            double yy, u, v;
            yuv(f.v[3], f.v[4], f.v[5], yy, u, v);
            int al = (int)(f.v[6] * 255 + .5);
            for (int y = 0; y < L.h; y++) {
                int s = y - oy;
                if (s < 0 || s >= L.h)
                    continue;
                int a = max(0, ox), b = min(L.w, L.w + ox);
                if (b <= a)
                    continue;
                const u8* q = L.A + (size_t)s * L.s + a - ox;
                u8* d = sh.A + (size_t)y * sh.s + a;
                if (L.opaque)
                    memset(d, al, b - a);
                else
                    for (int x = 0; x < b - a; x++)
                        d[x] = div255(q[x] * al);
            }
            blurPlane(sh.A, sh.s, sh.w, sh.h, f.v[2]);
            for (int y = 0; y < L.h; y += 2) {
                size_t o = (size_t)y * L.s, c = (size_t)(y / 2) * L.cs;
                u8 *a0 = sh.A + o, *a1 = a0 + L.s, *C = sh.C + c;
                for (int x = 0; x < L.w / 2; x++)
                    C[x] = (a0[2 * x] + a0[2 * x + 1] + a1[2 * x] + a1[2 * x + 1] + 2) >> 2;
                int Yi = (int)(yy + .5), Ui = (int)(u + .5), Vi = (int)(v + .5);
                for (int k = 0; k < 2; k++) {
                    u8 *R_ d = sh.Y + o + k * L.s, *R_ s = sh.A + o + k * L.s;
                    for (int x = 0; x < L.w; x++)
                        d[x] = div255(s[x] * Yi);
                    overRow(d, L.Y + o + k * L.s, L.A + o + k * L.s, L.w);
                    overRow(s, L.A + o + k * L.s, L.A + o + k * L.s, L.w);
                }
                u8 *R_ U = sh.U + c, *R_ V = sh.V + c;
                for (int x = 0; x < L.w / 2; x++)
                    U[x] = div255(C[x] * Ui), V[x] = div255(C[x] * Vi);
                overRow(U, L.U + c, L.C + c, L.w / 2);
                overRow(V, L.V + c, L.C + c, L.w / 2);
                overRow(C, L.C + c, L.C + c, L.w / 2);
            }
            if (!L.opaque)
                std::swap(L, sh);
        }
    }
}

static inline float bl(int m, float b, float s) {
    switch (m) {
        case 0:
            return b * s;
        case 1:
            return b + s - b * s;
        case 2:
            return b <= .5f ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s);
        case 3:
            return min(b, s);
        case 4:
            return max(b, s);
        case 5:
            return b <= 0 ? 0 : s >= 1 ? 1 : min(1.f, b / (1 - s));
        case 6:
            return b >= 1 ? 1 : s <= 0 ? 0 : 1 - min(1.f, (1 - b) / s);
        case 7:
            return s <= .5f ? 2 * b * s : 1 - 2 * (1 - b) * (1 - s);
        case 8: {
            if (s <= .5f)
                return b - (1 - 2 * s) * b * (1 - b);
            float d = b <= .25f ? ((16 * b - 12) * b + 4) * b : sqrtf(b);
            return b + (2 * s - 1) * (d - b);
        }
        case 9:
            return fabsf(b - s);
        case 10:
            return b + s - 2 * b * s;
    }
    return s;
}

static int blendId(const string& s) {
    const char* n[] = {"multiply",   "screen",     "overlay",    "darken",     "lighten",   "color-dodge",
                       "color-burn", "hard-light", "soft-light", "difference", "exclusion", "plus-lighter"};
    for (int i = 0; i < 12; i++)
        if (s == n[i])
            return i;
    return -1;
}

template <int M>
static void blendRGB(const float* R_ br, const float* R_ ba, const float* R_ sr, const float* R_ sa, float* R_ o,
                     int n) {
    for (int i = 0; i < n; i++) {
        float b = br[i], s = sr[i], B = ba[i], A = sa[i];
        o[i] = M == 11 ? min(1.f, b * B + s * A) : A * ((1 - B) * s + B * bl(M, b, s)) + (1 - A) * b * B;
    }
}  // premultiplied result

typedef void (*BlendFn)(const float*, const float*, const float*, const float*, float*, int);
static const BlendFn BF[] = {blendRGB<0>, blendRGB<1>, blendRGB<2>, blendRGB<3>, blendRGB<4>,  blendRGB<5>,
                             blendRGB<6>, blendRGB<7>, blendRGB<8>, blendRGB<9>, blendRGB<10>, blendRGB<11>};

static void finish(const float* R_ q, const float* R_ sa, const float* R_ ba, int n, u8* R_ Y, float* R_ u, float* R_ v,
                   u8* R_ A) {
    const float *g = q + n, *b = q + 2 * n;
    for (int i = 0; i < n; i++) {
        float a = sa[i] + ba[i] * (1 - sa[i]), y = .2126f * q[i] + .7152f * g[i] + .0722f * b[i];
        Y[i] = (u8)(int)(16 * a + 219 * y + .5f);
        u[i] = 128 * a + 224 / 1.8556f * (b[i] - y);
        v[i] = 128 * a + 224 / 1.5748f * (q[i] - y);
    }
    if (A)
        for (int i = 0; i < n; i++)
            A[i] = (u8)(int)((sa[i] + ba[i] * (1 - sa[i])) * 255 + .5f);
}

static void blendLay(Lay& D, const Lay& L, int mode, int x0, int y0, int x1, int y1) {
    x0 = max(max(x0, L.x), D.x) & ~1;
    y0 = max(max(y0, L.y), D.y) & ~1;
    x1 = min(min((x1 + 1) & ~1, L.x + L.w), D.x + D.w);
    y1 = min(min((y1 + 1) & ~1, L.y + L.h), D.y + D.h);
    int n = x1 - x0;
    if (n <= 0)
        return;
    float* f[15];
    for (int i = 1; i < 15; i++)
        f[i] = F(i, n);
    for (int y = y0; y < y1; y += 2) {
        size_t dc = (size_t)((y - D.y) / 2) * D.cs + (x0 - D.x) / 2,
               lc = (size_t)((y - L.y) / 2) * L.cs + (x0 - L.x) / 2;
        bool any = false;
        for (int i = 0; i < n / 2 && !any; i++)
            any = L.C[lc + i];
        if (!any && !L.opaque)
            continue;
        float *u[2] = {f[11], f[12]}, *v[2] = {f[13], f[14]};
        for (int k = 0; k < 2; k++) {
            size_t d = (size_t)(y + k - D.y) * D.s + (x0 - D.x), l = (size_t)(y + k - L.y) * L.s + (x0 - L.x);
            toRGB(D.Y + d, D.A ? D.A + d : 0, D.U + dc, D.V + dc, D.A ? D.C + dc : 0, n, f[1], f[2], f[3], f[4]);
            toRGB(L.Y + l, L.opaque ? 0 : L.A + l, L.U + lc, L.V + lc, L.opaque ? 0 : L.C + lc, n, f[5], f[6], f[7],
                  f[8]);
            float* q = F(0, 4 * n + 64);
            for (int c = 0; c < 3; c++)
                BF[mode](f[1 + c], f[4], f[5 + c], f[8], q + c * n, n);
            finish(q, f[8], f[4], n, D.Y + d, u[k], v[k], D.A ? D.A + d : 0);
        }
        halfUV(u[0], u[1], n / 2, D.U + dc);
        halfUV(v[0], v[1], n / 2, D.V + dc);
        if (D.A)
            for (int i = 0; i < n / 2; i++) {
                size_t d = (size_t)(y - D.y) * D.s + (x0 - D.x) + 2 * i;
                D.C[dc + i] = (D.A[d] + D.A[d + 1] + D.A[d + D.s] + D.A[d + D.s + 1] + 2) >> 2;
            }
    }
}

// ---------------------------------------------------------------- frames
struct Job {
    int n;
    const Frame* f;
    std::map<std::pair<int, double>, AVFrame*> v;
    AVFrame* out = 0;
    bool done = false;
};

static const AVFrame* foot(const Job& j, const Op& o) {
    auto i = j.v.find({o.id, o.src});
    return i == j.v.end() ? 0 : i->second;
}

static Region opBounds(const vector<Op>& ops, Region R) {
    Region u{1 << 30, 1 << 30, -(1 << 30), -(1 << 30)};
    for (const Op& o : ops) {
        double a = -1e9, b = -1e9, c = 1e9, d = 1e9;
        if (o.k == 'P')
            bounds(o.m, 0, 0, S.pics[o.id]->w, S.pics[o.id]->h, a, b, c, d);
        else if (o.k == 'V' || o.k == 'B')
            bounds(o.m, o.r[0], o.r[1], o.r[2], o.r[3], a, b, c, d);
        else if (o.k == 'A' || o.k == 'S') {
            Region q = opBounds(o.kids, R);
            if (q.empty())
                continue;
            a = q.x0, b = q.y0, c = q.x1, d = q.y1;
        } else if (o.k == 'G') {
            double p = filterPad(o.f);
            Region q = opBounds(o.kids, {(int)(R.x0 - p), (int)(R.y0 - p), (int)(R.x1 + p), (int)(R.y1 + p)});
            a = q.x0 - p;
            b = q.y0 - p;
            c = q.x1 + p;
            d = q.y1 + p;
            if (q.empty())
                continue;
        }
        Cov C(o.c, max(R.x0, (int)floor(max(-1e8, a)) - 1), max(R.y0, (int)floor(max(-1e8, b)) - 1),
              min(R.x1, (int)ceil(min(1e8, c)) + 1), min(R.y1, (int)ceil(min(1e8, d)) + 1));
        if (C.x1 <= C.x0 || C.y1 <= C.y0)
            continue;
        u.x0 = min(u.x0, C.x0);
        u.y0 = min(u.y0, C.y0);
        u.x1 = max(u.x1, C.x1);
        u.y1 = max(u.y1, C.y1);
    }
    return u;
}

static void draw(Lay& D, const vector<Op>& ops, const Job& j, Region R, size_t from = 0);

static void addTo(u16* R_ d, const u8* R_ s, int n) {
    for (int i = 0; i < n; i++)
        d[i] += s[i];
}

// Adds one row of a picture to four sums for each pixel; the same as sampleRow, but it never leaves the sums.
static void addRow(const Pic& p, const Mat& I, int y, int a, int b, u16* R_ o) {
    typedef u8 Two __attribute__((vector_size(8)));
    typedef u16 Wide __attribute__((vector_size(16)));
    typedef u16 One __attribute__((vector_size(8)));
    const int w = p.w, h = p.h;
    const double u0 = I.m[0] * (a + .5) + I.m[1] * (y + .5) + I.m[2] - .5,
                 v0 = I.m[3] * (a + .5) + I.m[4] * (y + .5) + I.m[5] - .5, du = I.m[0], dv = I.m[3];
    double s = 0, e = b - a;
    auto cut = [&](double q0, double dq, double hi) {
        if (fabs(dq) < 1e-9) {
            if (q0 <= -1 || q0 >= hi)
                e = 0;
            return;
        }
        double t0 = (-1 - q0) / dq, t1 = (hi - q0) / dq;
        if (t0 > t1)
            std::swap(t0, t1);
        s = max(s, floor(t0));
        e = min(e, ceil(t1) + 1);
    };
    cut(u0, du, w);
    cut(v0, dv, h);
    if (e <= s)
        return;
    const u32* px = p.px.data();
    auto get = [&](int x, int yy) -> u32 {
        return (unsigned)x < (unsigned)w && (unsigned)yy < (unsigned)h ? px[(size_t)yy * w + x] : 0;
    };
    int64_t U = llround((u0 + s * du) * 65536), V = llround((v0 + s * dv) * 65536);
    const int64_t dU = llround(du * 65536), dV = llround(dv * 65536);
    o += 4 * (int)s;
    for (int i = (int)s, end = (int)e; i < end; i++, U += dU, V += dV, o += 4) {
        const int x = (int)(U >> 16), yy = (int)(V >> 16);
        const u16 f = (U >> 8) & 255, g = (V >> 8) & 255;
        u32 q[4];
        if (x >= 0 && yy >= 0 && x + 1 < w && yy + 1 < h) {
            const u32* r = px + (size_t)yy * w + x;
            memcpy(q, r, 8);
            memcpy(q + 2, r + w, 8);
        } else
            q[0] = get(x, yy), q[1] = get(x + 1, yy), q[2] = get(x, yy + 1), q[3] = get(x + 1, yy + 1);
        if (!(q[0] | q[1] | q[2] | q[3]))
            continue;
        Two t, u;
        memcpy(&t, q, 8);
        memcpy(&u, q + 2, 8);
        const u16 F = 256 - f, G = 256 - g;
        const Wide k = {F, F, F, F, f, f, f, f};
        const Wide m = ((__builtin_convertvector(t, Wide) * G + __builtin_convertvector(u, Wide) * g + 128) >> 8) * k;
        One l, r, d;
        memcpy(&l, &m, 8);
        memcpy(&r, (const char*)&m + 8, 8);
        memcpy(&d, o, 8);
        d += (l + r + 128) >> 8;
        memcpy(o, &d, 8);
    }
}

// One picture in several places, turned or scaled: every row is the average of its rows in all views.
static void averagePicture(Lay& sum, const Op& o) {
    struct View {
        Pic* p;
        Mat I;
        int x0, y0, x1, y1;
    };

    static thread_local vector<View> views;
    static thread_local vector<u16> store;
    views.clear();
    Pic& p0 = *S.pics[o.kids[0].kids[0].id];
    if (p0.inks) {
        std::lock_guard<std::mutex> g(p0.mu);
        if (p0.px.empty())
            inkPicture(*p0.inks, p0.w, p0.h, p0.px);
    }
    for (const Op& v : o.kids) {
        const Mat& m = v.kids[0].m;
        double a, b, c, d;
        bounds(m, 0, 0, p0.w, p0.h, a, b, c, d);
        View q;
        q.p = mip(p0, levelFor(scaleOf(m, p0.w / 2., p0.h / 2.)));
        q.I = inv(m);
        for (int i = 0; i < 3; i++)
            q.I.m[i] *= (double)q.p->w / p0.w, q.I.m[3 + i] *= (double)q.p->h / p0.h;
        q.x0 = max(sum.x, (int)floor(max(-1e8, a)) - 1);
        q.y0 = max(sum.y, (int)floor(max(-1e8, b)) - 1);
        q.x1 = min(sum.x + sum.w, (int)ceil(min(1e8, c)) + 1);
        q.y1 = min(sum.y + sum.h, (int)ceil(min(1e8, d)) + 1);
        if (q.x1 > q.x0 && q.y1 > q.y0)
            views.push_back(q);
    }
    const int n = sum.w;
    const u32 k = (65536 + o.kids.size() / 2) / o.kids.size();
    store.resize(8 * (size_t)n);
    if ((int)T.w[0].size() < 2 * n)
        T.w[0].resize(2 * n), T.w[1].resize(2 * n);
    u32* px = T.w[0].data();
    for (int y = 0; y < sum.h; y += 2) {
        memset(store.data(), 0, 16 * (size_t)n);
        for (const View& v : views)
            for (int r = 0; r < 2; r++)
                if (sum.y + y + r >= v.y0 && sum.y + y + r < v.y1)
                    addRow(*v.p, v.I, sum.y + y + r, v.x0, v.x1, &store[4 * (size_t)(r * n + v.x0 - sum.x)]);
        u8* R_ d = (u8*)px;
        const u16* R_ s = store.data();
        for (int i = 0; i < 8 * n; i++)
            d[i] = (u8)min(255u, (s[i] * k + 32768) >> 16);
        const size_t q = (size_t)y * sum.s, c = (size_t)(y / 2) * sum.cs;
        pack(px, px + n, n, sum.Y + q, sum.Y + q + sum.s, sum.A + q, sum.A + q + sum.s, sum.U + c, sum.V + c,
             sum.C + c);
    }
}

// Copies what D and L both cover from one to the other. A frame has no opacity of its own.
static void copyLay(Lay& D, const Lay& L) {
    const int x0 = max(L.x, D.x), x1 = min(L.x + L.w, D.x + D.w), n = x1 - x0;
    for (int y = max(L.y, D.y); n > 0 && y < min(L.y + L.h, D.y + D.h); y++) {
        const size_t d = (size_t)(y - D.y) * D.s + x0 - D.x, s = (size_t)(y - L.y) * L.s + x0 - L.x;
        memcpy(D.Y + d, L.Y + s, n);
        if (D.A && L.A)
            memcpy(D.A + d, L.A + s, n);
        else if (D.A)
            memset(D.A + d, 255, n);
        if (y & 1)
            continue;
        const size_t e = (size_t)((y - D.y) / 2) * D.cs + (x0 - D.x) / 2,
                     c = (size_t)((y - L.y) / 2) * L.cs + (x0 - L.x) / 2;
        memcpy(D.U + e, L.U + c, n / 2);
        memcpy(D.V + e, L.V + c, n / 2);
        if (D.A && L.A)
            memcpy(D.C + e, L.C + c, n / 2);
        else if (D.A)
            memset(D.C + e, 255, n / 2);
    }
}

// Draws every view and puts their average on D.
static void drawAverage(Lay& D, const Op& o, const Job& j, Region R) {
    if (!o.c.empty()) {
        const Cov C(o.c, R.x0, R.y0, R.x1, R.y1);
        R = {max(R.x0, C.x0), max(R.y0, C.y0), min(R.x1, C.x1), min(R.y1, C.y1)};
        if (R.empty())
            return;
    }
    const Region b = opBounds(o.kids, R);
    if (b.empty())
        return;
    if ((int)T.lays.size() < T.depth + 2)
        T.lays.resize(T.depth + 2);
    Lay &sum = T.lays[T.depth], &L = T.lays[T.depth + 1];
    T.depth += 2;
    sum.span.clear();
    sum.opaque = false;
    sum.init(b.x0, b.y0, b.x1, b.y1);
    L.span.clear();
    L.opaque = false;
    if (o.how == 'p')
        averagePicture(sum, o);
    else {
        const size_t a = (size_t)sum.s * sum.h, c = (size_t)sum.cs * (sum.h / 2);
        // a list, because what is drawn below may hold an average too
        vector<u16> store(2 * a + 3 * c);
        u16* const planes[5] = {&store[0], &store[a], &store[2 * a], &store[2 * a + c], &store[2 * a + 2 * c]};
        const int n = (int)o.kids.size();
        if (o.how == 's') {
            double x0 = 0, y0 = 0, x1 = 0, y1 = 0;
            for (const Op& v : o.kids) {
                x0 = min(x0, v.r[0]);
                y0 = min(y0, v.r[1]);
                x1 = max(x1, v.r[0]);
                y1 = max(y1, v.r[1]);
            }
            const Region Q{(int)floor(R.x0 - x1) - 3, (int)floor(R.y0 - y1) - 3, (int)ceil(R.x1 - x0) + 3,
                           (int)ceil(R.y1 - y0) + 3};
            const Region q = opBounds(o.kids[0].kids, Q);
            if (!q.empty()) {
                L.init(q.x0 - 2, q.y0 - 2, q.x1 + 2, q.y1 + 2);  // with an empty edge
                draw(L, o.kids[0].kids, j, q);
            } else
                L.init(0, 0, 0, 0);
            for (const Op& v : o.kids) {
                const int ix = (int)lround(v.r[0]), iy = (int)lround(v.r[1]);
                int lo = max(sum.x, L.x + ix), hi = min(sum.x + sum.w, L.x + L.w + ix);
                for (int y = max(sum.y, L.y + iy); lo < hi && y < min(sum.y + sum.h, L.y + L.h + iy); y++) {
                    const size_t d = (size_t)(y - sum.y) * sum.s + lo - sum.x,
                                 s = (size_t)(y - iy - L.y) * L.s + lo - ix - L.x;
                    addTo(planes[0] + d, L.Y + s, hi - lo);
                    addTo(planes[1] + d, L.A + s, hi - lo);
                }
                // Colour has half the size, so after an odd move each value lies between two others.
                const int ox = ix & 1, oy = iy & 1, mx = (ix - ox) / 2, my = (iy - oy) / 2;
                const int cx = L.x / 2 + mx + ox, cy = L.y / 2 + my + oy;
                lo = max(sum.x / 2, cx);
                hi = min((sum.x + sum.w) / 2, L.x / 2 + L.w / 2 + mx);
                for (int y = max(sum.y / 2, cy); lo < hi && y < min((sum.y + sum.h) / 2, (L.y + L.h) / 2 + my); y++) {
                    const size_t d = (size_t)(y - sum.y / 2) * sum.cs + lo - sum.x / 2,
                                 s = (size_t)(y - my - L.y / 2) * L.cs + lo - mx - L.x / 2;
                    int k = 2;
                    for (const u8* P : {L.U, L.V, L.C}) {
                        if (!ox && !oy)
                            addTo(planes[k] + d, P + s, hi - lo);
                        else {
                            const u8 *R_ p = P + s, *R_ q = p - ox, *R_ r = p - (size_t)oy * L.cs, *R_ t = r - ox;
                            u16* R_ e = planes[k] + d;
                            for (int i = 0; i < hi - lo; i++)
                                e[i] += (p[i] + q[i] + r[i] + t[i] + 2) >> 2;
                        }
                        k++;
                    }
                }
            }
        } else {
            for (const Op& v : o.kids) {
                if (o.how == 'b') {
                    L.init(sum.x, sum.y, sum.x + sum.w, sum.y + sum.h);
                    copyLay(L, D);
                    draw(L, v.kids, j, b);
                } else {
                    const Region q = opBounds(v.kids, R);
                    if (q.empty())
                        continue;
                    L.init(max(q.x0, sum.x), max(q.y0, sum.y), min(q.x1, sum.x + sum.w), min(q.y1, sum.y + sum.h));
                    draw(L, v.kids, j, q);
                }
                const int x = L.x - sum.x, y = L.y - sum.y;
                for (int r = 0; r < L.h; r++) {
                    const size_t d = (size_t)(y + r) * sum.s + x;
                    addTo(planes[0] + d, L.Y + (size_t)r * L.s, L.w);
                    addTo(planes[1] + d, L.A + (size_t)r * L.s, L.w);
                }
                for (int r = 0; r < L.h / 2; r++) {
                    const size_t d = (size_t)(y / 2 + r) * sum.cs + x / 2, s = (size_t)r * L.cs;
                    addTo(planes[2] + d, L.U + s, L.w / 2);
                    addTo(planes[3] + d, L.V + s, L.w / 2);
                    addTo(planes[4] + d, L.C + s, L.w / 2);
                }
            }
        }
        const u32 k = (65536 + n / 2) / n;
        const u16* R_ s = store.data();
        u8* R_ d = sum.Y;
        for (size_t i = 0; i < store.size(); i++)
            d[i] = (u8)min(255u, (s[i] * k + 32768) >> 16);
    }
    T.depth -= 2;
    if (o.how == 'b') {
        copyLay(D, sum);  // what was there is in the average
        return;
    }
    blitLay(D, sum, 0, 0, o.c, o.how == 'p' ? (int)(o.kids[0].kids[0].alpha * 255 + .5) : 255, R);
}

static void draw(Lay& D, const vector<Op>& ops, const Job& j, Region R, size_t from) {
    for (size_t i = from; i < ops.size(); i++) {
        const Op& o = ops[i];
        if (o.k == 'P')
            drawPic(D, *S.pics[o.id], o.m, o.c, o.alpha, R);
        else if (o.k == 'B')
            drawBox(D, o, R);
        else if (o.k == 'V') {
            if (const AVFrame* f = foot(j, o))
                drawVideo(D, o, f, R);
        } else if (o.k == 'A')
            drawAverage(D, o, j, R);
        else if (o.k == 'D') {
            Cov C(o.c, R.x0, R.y0, R.x1, R.y1);
            if (C.x1 <= C.x0 || C.y1 <= C.y0)
                continue;
            double sg = 0;
            for (const Filt& f : o.f)
                if (f.k == 'b')
                    sg += f.v[0];
            int p = (int)ceil(3 * sg);
            static thread_local Lay L;
            int x0 = C.x0 & ~1, y0 = C.y0 & ~1, x1 = min(D.x + D.w, (C.x1 + 1) & ~1),
                y1 = min(D.y + D.h, (C.y1 + 1) & ~1);
            p = (p + 1) & ~1;
            L.init(x0 - p, y0 - p, x1 + p, y1 + p);
            L.opaque = !D.A;  // edges are mirrored, as Chrome does
            auto cp = [&](const u8* s, int ss, u8* d, int ds, int w, int h, int pd) {
                auto mir = [](int v, int n) {
                    v = v < 0 ? -1 - v : v;
                    v %= 2 * n;
                    return v < n ? v : 2 * n - 1 - v;
                };
                for (int y = -pd; y < h + pd; y++) {
                    const u8* q = s + (size_t)mir(y, h) * ss;
                    u8* e = d + (size_t)(y + pd) * ds;
                    for (int x = 0; x < pd; x++)
                        e[x] = q[mir(x - pd, w)], e[pd + w + x] = q[mir(w + x, w)];
                    memcpy(e + pd, q, w);
                }
            };
            size_t so = (size_t)(y0 - D.y) * D.s + (x0 - D.x), co = (size_t)((y0 - D.y) / 2) * D.cs + (x0 - D.x) / 2;
            int w = x1 - x0, h = y1 - y0;
            cp(D.Y + so, D.s, L.Y, L.s, w, h, p);
            cp(D.U + co, D.cs, L.U, L.cs, w / 2, h / 2, p / 2);
            cp(D.V + co, D.cs, L.V, L.cs, w / 2, h / 2, p / 2);
            if (D.A) {
                cp(D.A + so, D.s, L.A, L.s, w, h, p);
                cp(D.C + co, D.cs, L.C, L.cs, w / 2, h / 2, p / 2);
            }
            applyFilters(L, o.f);
            blitLay(D, L, 0, 0, o.c, (int)(o.alpha * 255 + .5), R);
        } else if (o.k == 'G') {
            double p = filterPad(o.f);
            Region Q{(int)floor(R.x0 - p), (int)floor(R.y0 - p), (int)ceil(R.x1 + p), (int)ceil(R.y1 + p)};
            Region b = opBounds(o.kids, Q);
            if (b.empty())
                continue;
            if ((int)T.lays.size() <= T.depth)
                T.lays.emplace_back();
            Lay& L = T.lays[T.depth++];
            L.span.clear();
            L.opaque = false;
            L.init((int)floor(b.x0 - p), (int)floor(b.y0 - p), (int)ceil(b.x1 + p), (int)ceil(b.y1 + p));
            Region in{L.x, L.y, L.x + L.w, L.y + L.h};
            draw(L, o.kids, j, {max(in.x0, Q.x0), max(in.y0, Q.y0), min(in.x1, Q.x1), min(in.y1, Q.y1)});
            applyFilters(L, o.f);
            if (o.mask >= 0) {
                static thread_local Lay K;
                K.init(L.x, L.y, L.x + L.w, L.y + L.h);
                drawPic(K, *S.pics[o.mask], o.mm, {}, 1, in);
                for (int y = 0; y < L.h; y++) {
                    size_t q = (size_t)y * L.s;
                    mulRow(L.Y + q, vector<u8>(L.Y + q, L.Y + q + L.w).data(), K.A + q, L.w);
                    mulRow(L.A + q, vector<u8>(L.A + q, L.A + q + L.w).data(), K.A + q, L.w);
                }
                for (int y = 0; y < L.h / 2; y++)
                    for (u8* P : {L.U, L.V, L.C}) {
                        size_t q = (size_t)y * L.cs;
                        mulRow(P + q, vector<u8>(P + q, P + q + L.w / 2).data(), K.C + q, L.w / 2);
                    }
            }
            int m = blendId(o.blend);
            if (m < 0)
                blitLay(D, L, 0, 0, o.c, (int)(o.alpha * 255 + .5), R);
            else {
                static thread_local Lay K;
                K.opaque = false;
                const Lay* src = &L;
                if (!o.c.empty() || o.alpha < 1) {
                    K.init(L.x, L.y, L.x + L.w, L.y + L.h);
                    blitLay(K, L, 0, 0, o.c, (int)(o.alpha * 255 + .5), in);
                    src = &K;
                }
                blendLay(D, *src, m, R.x0, R.y0, R.x1, R.y1);
            }
            T.depth--;
        }
    }
}

static bool covers(const Op& o, const Job& j) {
    if (o.alpha < .999)
        return false;
    double a, b, c, d;
    Mat m = o.m;
    if (!m.affine() || !m.axis())
        return false;
    if (o.k == 'P') {
        if (!S.pics[o.id]->opaque)
            return false;
        bounds(m, 0, 0, S.pics[o.id]->w, S.pics[o.id]->h, a, b, c, d);
    } else if (o.k == 'V' || o.k == 'B') {
        if (o.k == 'V' && !foot(j, o))
            return false;
        bounds(m, o.r[0], o.r[1], o.r[2], o.r[3], a, b, c, d);
    } else
        return false;
    return a < .01 && b < .01 && c > S.w - .01 && d > S.h - .01 && Cov(o.c, 0, 0, S.w, S.h).full();
}

static bool fullRange(const AVFrame* f) {
    return f->format == AV_PIX_FMT_YUVJ420P || f->color_range == AVCOL_RANGE_JPEG;
}

static AVFrame* plain(const AVFrame* f, const Video& v);

static AVFrame* newFrame() {
    AVFrame* f = av_frame_alloc();
    f->format = AV_PIX_FMT_YUV420P;
    f->width = S.w;
    f->height = S.h;
    if (av_frame_get_buffer(f, 32) < 0)
        die("out of memory");
    return f;
}

#ifdef VULKAN
#include "vulkan.hpp"
#endif

static void compose(Job& j) {
    const Frame& f = *j.f;
    size_t from = 0;
    bool bg = true;
    for (size_t i = f.ops.size(); i-- > 0;)
        if (covers(f.ops[i], j)) {
            from = i;
            bg = false;
            break;
        }
    if (!bg && f.full < 0 && from + 1 == f.ops.size() && f.ops[from].k == 'V') {
        int tx, ty;
        const AVFrame* v = foot(j, f.ops[from]);
        if (videoDirect(f.ops[from], S.vids[f.ops[from].id], v, tx, ty) && !tx && !ty && v->width == S.w &&
            v->height == S.h) {
#ifdef VULKAN
            j.out = plain(v, S.vids[f.ops[from].id]);
#else
            j.out = av_frame_clone(v);
#endif
            return;
        }
    }  // untouched footage
#ifdef VULKAN
    // The card cannot average views, so frames with motion blur are drawn here.
    if (!averages(f.ops)) {
        j.out = card->compose(j, from);
        return;
    }
#endif
    j.out = newFrame();
    Lay D;
    D.w = (S.w + 1) & ~1;
    D.h = (S.h + 1) & ~1;
    D.s = j.out->linesize[0];
    D.cs = j.out->linesize[1];
    D.Y = j.out->data[0];
    D.U = j.out->data[1];
    D.V = j.out->data[2];
    if (bg) {
        double Y, U, V;
        yuv(S.bg[0], S.bg[1], S.bg[2], Y, U, V);
        memset(D.Y, (int)(Y + .5), (size_t)D.s * S.h);
        memset(D.U, (int)(U + .5), (size_t)D.cs * (S.h / 2));
        memset(D.V, (int)(V + .5), (size_t)D.cs * (S.h / 2));
    }
    Region R{0, 0, S.w, S.h};
    if (f.full >= 0) {
        Mat I{{1, 0, 0, 0, 1, 0, 0, 0, 1}};
        drawPic(D, *S.pics[f.full], I, {}, 1, R);
    } else
        draw(D, f.ops, j, R, from);
}

// ---------------------------------------------------------------- decoding and encoding
struct Decoder {
    AVFormatContext* fc = 0;
    AVCodecContext* cc = 0;
    int st = -1;
    AVFrame *cur = 0, *next = 0;
    AVPacket* pk = av_packet_alloc();
    bool eof = false, drained = false;
    double tb = 0, t0 = 0;
    const Video* v;

    double pts(AVFrame* f) {
        return f->best_effort_timestamp * tb - t0;
    }

    Decoder(const Video& V, int threads) : v(&V) {
        if (avformat_open_input(&fc, V.path.c_str(), 0, 0) < 0 || avformat_find_stream_info(fc, 0) < 0)
            die("cannot open footage " + V.path);
        const AVCodec* cd = 0;
#if LIBAVFORMAT_VERSION_MAJOR < 59
        st = av_find_best_stream(fc, AVMEDIA_TYPE_VIDEO, -1, -1, (AVCodec**)&cd, 0);
#else
        st = av_find_best_stream(fc, AVMEDIA_TYPE_VIDEO, -1, -1, &cd, 0);
#endif
        if (st < 0)
            die("no video in " + V.path);
        cc = avcodec_alloc_context3(cd);
        avcodec_parameters_to_context(cc, fc->streams[st]->codecpar);
        cc->thread_count = threads;
        if (avcodec_open2(cc, cd, 0) < 0)
            die("no decoder for " + V.path);
        tb = av_q2d(fc->streams[st]->time_base);
        t0 = fc->start_time != AV_NOPTS_VALUE ? fc->start_time / 1e6 : 0;
        if (t0 > 0)
            t0 = 0;
    }

    ~Decoder() {
        av_frame_free(&cur);
        av_frame_free(&next);
        av_packet_free(&pk);
        avcodec_free_context(&cc);
        avformat_close_input(&fc);
    }

    AVFrame* read() {
        AVFrame* f = av_frame_alloc();
        for (;;) {
            int r = avcodec_receive_frame(cc, f);
            if (r == 0)
                return f;
            if (r == AVERROR_EOF || eof) {
                drained = true;
                av_frame_free(&f);
                return 0;
            }
            for (;;) {
                r = av_read_frame(fc, pk);
                if (r < 0) {
                    eof = true;
                    avcodec_send_packet(cc, 0);
                    break;
                }
                if (pk->stream_index == st) {
                    avcodec_send_packet(cc, pk);
                    av_packet_unref(pk);
                    break;
                }
                av_packet_unref(pk);
            }
            if (eof) {
                r = avcodec_receive_frame(cc, f);
                if (r == 0)
                    return f;
                drained = true;
                av_frame_free(&f);
                return 0;
            }
        }
    }

    void seek(double t) {
        av_frame_free(&cur);
        av_frame_free(&next);
        eof = drained = false;
        avcodec_flush_buffers(cc);
        if (t > 0.5)
            av_seek_frame(fc, st, (int64_t)((t + t0 - .05) / tb), AVSEEK_FLAG_BACKWARD);
        else
            av_seek_frame(fc, st, INT64_MIN / 2, AVSEEK_FLAG_BACKWARD),
                avformat_seek_file(fc, st, INT64_MIN, 0, INT64_MAX, 0);
    }

    AVFrame* at(double t) {
        t += 1e-3;
        if (!cur || pts(cur) > t || (next && pts(next) < t - 3)) {
            if (cur || t > .5)
                seek(t);
            cur = read();
        }
        if (!cur)
            return 0;
        while (true) {
            if (!next && !drained)
                next = read();
            if (!next || pts(next) > t)
                break;
            av_frame_free(&cur);
            cur = next;
            next = 0;
        }
        return av_frame_clone(cur);
    }

    // cameras record luma beyond 16..235; a browser clips it when it converts to RGB, so it is clipped here too
    static AVFrame* legal(const AVFrame* f) {
        int w = f->width, h = f->height;
        u8 lo = 255, hi = 0;
        for (int y = 0; y < h; y++) {
            const u8* R_ p = f->data[0] + (size_t)y * f->linesize[0];
            for (int x = 0; x < w; x++) {
                lo = p[x] < lo ? p[x] : lo;
                hi = p[x] > hi ? p[x] : hi;
            }
        }
        if (lo >= 16 && hi <= 235)
            return av_frame_clone(f);
        AVFrame* o = av_frame_alloc();
        o->format = f->format;
        o->width = w;
        o->height = h;
        if (av_frame_get_buffer(o, 32) < 0)
            die("out of memory");
        for (int y = 0; y < h; y++) {
            const u8* R_ p = f->data[0] + (size_t)y * f->linesize[0];
            u8* R_ d = o->data[0] + (size_t)y * o->linesize[0];
            for (int x = 0; x < w; x++) {
                u8 v = p[x] < 16 ? 16 : p[x];
                d[x] = v > 235 ? 235 : v;
            }
        }
        for (int i = 1; i < 3; i++)
            for (int y = 0; y < (h + 1) / 2; y++)
                memcpy(o->data[i] + (size_t)y * o->linesize[i], f->data[i] + (size_t)y * f->linesize[i], (w + 1) / 2);
        return o;
    }

    // Brings a frame to plain BT.709. The compositing threads call this, because it is slow.
    static AVFrame* fix(const AVFrame* f, const Video& v) {
        bool j = fullRange(f);
        bool m601 = v.matrix == "601";
        if (f->format == AV_PIX_FMT_YUV420P && !j && !m601)
            return legal(f);  // anything unusual is brought to plain BT.709 first

        static thread_local struct Converter {
            SwsContext* sw = 0;
            int w = 0, h = 0, format = -1;
            bool j = false, m601 = false;

            ~Converter() {
                sws_freeContext(sw);
            }
        } c;

        if (!c.sw || c.w != f->width || c.h != f->height || c.format != f->format || c.j != j || c.m601 != m601) {
            sws_freeContext(c.sw);
            c.sw = sws_getContext(f->width, f->height, (AVPixelFormat)f->format, f->width, f->height,
                                  AV_PIX_FMT_YUV420P, SWS_BILINEAR | SWS_ACCURATE_RND, 0, 0, 0);
            if (!c.sw)
                die("cannot convert the footage's colours");
            c.w = f->width, c.h = f->height, c.format = f->format, c.j = j, c.m601 = m601;
            const int *from = sws_getCoefficients(m601 ? SWS_CS_ITU601 : SWS_CS_ITU709),
                      *to = sws_getCoefficients(SWS_CS_ITU709);
            sws_setColorspaceDetails(c.sw, from, j, to, 0, 0, 1 << 16, 1 << 16);
        }
        AVFrame* o = av_frame_alloc();
        o->format = AV_PIX_FMT_YUV420P;
        o->width = f->width;
        o->height = f->height;
        av_frame_get_buffer(o, 32);
        o->opaque = o;  // marks it as plain BT.709, whatever the footage was
        sws_scale(c.sw, f->data, f->linesize, 0, f->height, o->data, o->linesize);
        return o;
    }
};

static AVFrame* plain(const AVFrame* f, const Video& v) {
    return Decoder::fix(f, v);
}

struct Encoder {
    AVFormatContext* oc = 0;
    AVCodecContext* cc = 0;
    AVStream* st = 0;
    AVPacket* pk = av_packet_alloc();
    vector<AVPacket*> kept;  // the packets, when there is no file to write them to
    bool nv12 = false, upload = false;
    int packets = 0;
    int64_t n = 0;

    struct Limits {
        int64_t bitrate = 0, highest = 0, buffer = 0;
        int keyframes = 0;
    };

    Encoder(const char* path, const char* preset, const char* crf, int threads, const Limits& limits,
            const string& name) {
        const AVCodec* cd = avcodec_find_encoder_by_name(name.c_str());
        if (!cd)
            die("this FFmpeg has no " + name);
        cc = avcodec_alloc_context3(cd);
        cc->width = S.w;
        cc->height = S.h;
        cc->pix_fmt = AV_PIX_FMT_YUV420P;
        AVRational fr = av_d2q(S.fps, 1001000);
        cc->time_base = av_inv_q(fr);
        cc->framerate = fr;
        cc->color_range = AVCOL_RANGE_MPEG;
        cc->colorspace = AVCOL_SPC_BT709;
        cc->color_primaries = AVCOL_PRI_BT709;
        cc->color_trc = AVCOL_TRC_BT709;
        if (name == "libx264")
            cc->thread_count = threads;
        else
            hardware(name, atof(crf), limits.bitrate > 0);
        cc->flags |= AV_CODEC_FLAG_GLOBAL_HEADER;
        if (name == "libx264")
            av_opt_set(cc->priv_data, "preset", preset, 0);
        if (limits.bitrate)
            cc->bit_rate = limits.bitrate;
        else if (name == "libx264")
            av_opt_set(cc->priv_data, "crf", crf, 0);
        if (limits.highest)
            cc->rc_max_rate = limits.highest, cc->rc_buffer_size = (int)limits.buffer;
        if (limits.keyframes)
            cc->gop_size = limits.keyframes;
        if (name == "libx264")
            av_opt_set(cc->priv_data, "x264-params", "rc-lookahead=10:sync-lookahead=0", 0);
        if (avcodec_open2(cc, cd, 0) < 0)
            die("cannot start " + name);
        if (path)
            open(path);
    }

    void open(const char* path) {
        avformat_alloc_output_context2(&oc, 0, "mp4", path);
        st = avformat_new_stream(oc, 0);
        avcodec_parameters_from_context(st->codecpar, cc);
        st->time_base = cc->time_base;
        st->avg_frame_rate = cc->framerate;
        if (avio_open(&oc->pb, path, AVIO_FLAG_WRITE) < 0)
            die("cannot write output");
        if (avformat_write_header(oc, 0) < 0)
            die("cannot write header");
    }

    // A graphics card's encoder. It aims at a bitrate, or as close to x264's crf as its own scale allows.
    void hardware(const string& name, double crf, bool bitrate) {
        void* o = cc->priv_data;
        int q = (int)(crf + .5);
        cc->max_b_frames = 0;  // some of these encoders give reordered frames the wrong times
        if (name == "h264_nvenc") {
            av_opt_set(o, "preset", "p5", 0);
            av_opt_set(o, "rc", "vbr", 0);
            if (!bitrate)
                av_opt_set_double(o, "cq", crf, 0);
        } else if (name == "h264_amf") {
            av_opt_set(o, "rc", bitrate ? "vbr_peak" : "cqp", 0);
            for (const char* k : {"qp_i", "qp_p", "qp_b"})
                av_opt_set_int(o, k, q, 0);
        } else if (!bitrate)
            cc->global_quality = q;  // Quick Sync and VAAPI
        if (name != "h264_nvenc") {
            cc->pix_fmt = AV_PIX_FMT_NV12;
            nv12 = true;
        }
        if (name == "h264_vaapi") {
            av_opt_set(o, "rc_mode", bitrate ? "VBR" : "CQP", 0);
            AVBufferRef* device = 0;
            if (av_hwdevice_ctx_create(&device, AV_HWDEVICE_TYPE_VAAPI, 0, 0, 0) < 0)
                die("no VAAPI device");
            cc->hw_frames_ctx = av_hwframe_ctx_alloc(device);
            av_buffer_unref(&device);
            auto* h = (AVHWFramesContext*)cc->hw_frames_ctx->data;
            h->format = cc->pix_fmt = AV_PIX_FMT_VAAPI;
            h->sw_format = AV_PIX_FMT_NV12;
            h->width = S.w;
            h->height = S.h;
            h->initial_pool_size = 20;
            if (av_hwframe_ctx_init(cc->hw_frames_ctx) < 0)
                die("VAAPI cannot take these frames");
            upload = true;
        }
    }

    // The frame in the form the encoder takes: as it is, as NV12, or as NV12 in the graphics card's memory.
    AVFrame* suited(const AVFrame* f) {
        if (!nv12)
            return av_frame_clone(f);
        AVFrame* o = av_frame_alloc();
        o->format = AV_PIX_FMT_NV12;
        o->width = S.w;
        o->height = S.h;
        if (av_frame_get_buffer(o, 32) < 0)
            die("out of memory");
        for (int y = 0; y < S.h; y++)
            memcpy(o->data[0] + (size_t)y * o->linesize[0], f->data[0] + (size_t)y * f->linesize[0], S.w);
        for (int y = 0; y < S.h / 2; y++) {
            const u8 *R_ u = f->data[1] + (size_t)y * f->linesize[1], *R_ v = f->data[2] + (size_t)y * f->linesize[2];
            u8* R_ d = o->data[1] + (size_t)y * o->linesize[1];
            for (int x = 0; x < S.w / 2; x++)
                d[2 * x] = u[x], d[2 * x + 1] = v[x];
        }
        if (upload) {
            AVFrame* g = av_frame_alloc();
            if (av_hwframe_get_buffer(cc->hw_frames_ctx, g, 0) < 0 || av_hwframe_transfer_data(g, o, 0) < 0)
                die("cannot copy a frame to the graphics card");
            av_frame_free(&o);
            o = g;
        }
        return o;
    }

    void drain() {
        while (avcodec_receive_packet(cc, pk) == 0) {
            if (oc)
                write(pk);
            else {
                kept.push_back(av_packet_alloc());
                av_packet_move_ref(kept.back(), pk);
            }
        }
    }

    void write(AVPacket* p) {
        av_packet_rescale_ts(p, cc->time_base, st->time_base);
        if (!p->duration)
            p->duration = av_rescale_q(1, cc->time_base, st->time_base);
        p->stream_index = 0;
        packets++;
        if (av_interleaved_write_frame(oc, p) < 0)
            die("write failed");
    }

    void put(const AVFrame* f) {
        AVFrame* c = suited(f);
        c->pts = n++;
        c->pict_type = AV_PICTURE_TYPE_NONE;
        av_frame_remove_side_data(c, AV_FRAME_DATA_A53_CC);
        if (avcodec_send_frame(cc, c) < 0)
            die("encoding failed");
        av_frame_free(&c);
        drain();
    }

    void end() {
        avcodec_send_frame(cc, 0);
        drain();
        if (oc)
            finish();
    }

    void finish() {
        av_write_trailer(oc);
        avio_closep(&oc->pb);
    }

    ~Encoder() {
        for (AVPacket*& p : kept)
            av_packet_free(&p);
        av_packet_free(&pk);
        avcodec_free_context(&cc);
        avformat_free_context(oc);
    }
};

static void eachVideo(const vector<Op>& ops, const std::function<void(const Op&)>& fn) {
    for (const Op& o : ops) {
        if (o.k == 'V')
            fn(o);
        eachVideo(o.kids, fn);
    }
}

static void eachPic(const vector<Op>& ops, const std::function<void(int)>& fn) {
    for (const Op& o : ops) {
        if (o.k == 'P')
            fn(o.id);
        if (o.mask >= 0)
            fn(o.mask);
        eachPic(o.kids, fn);
    }
}

static AVFrame* rgbToYuv(AVFrame* f) {
    AVFrame* o = av_frame_alloc();
    o->format = AV_PIX_FMT_YUV420P;
    o->width = f->width;
    o->height = f->height;
    av_frame_get_buffer(o, 32);
    int bpp = f->format == AV_PIX_FMT_RGBA ? 4 : 3;
    vector<double> U(f->width + 2), V(f->width + 2);
    for (int y = 0; y < f->height; y++) {
        const u8* s = f->data[0] + (size_t)y * f->linesize[0];
        if (!(y & 1))
            std::fill(U.begin(), U.end(), 0), std::fill(V.begin(), V.end(), 0);
        for (int x = 0; x < f->width; x++) {
            double a, b, c;
            yuv(s[x * bpp], s[x * bpp + 1], s[x * bpp + 2], a, b, c);
            o->data[0][(size_t)y * o->linesize[0] + x] = (u8)(a + .5);
            U[x / 2] += b;
            V[x / 2] += c;
        }
        if (y & 1)
            for (int x = 0; x < f->width / 2; x++) {
                o->data[1][(size_t)(y / 2) * o->linesize[1] + x] = (u8)(U[x] / 4 + .5);
                o->data[2][(size_t)(y / 2) * o->linesize[2] + x] = (u8)(V[x] / 4 + .5);
            }
    }
    return o;
}

static void writePNM(const char* p, AVFrame* f) {
    FILE* o = openFile(p, "wb");
    fprintf(o, "P6\n%d %d\n255\n", f->width, f->height);
    vector<u8> l(f->width * 3);
    for (int y = 0; y < f->height; y++) {
        for (int x = 0; x < f->width; x++) {
            double Y = (f->data[0][(size_t)y * f->linesize[0] + x] - 16) / 219.,
                   U = (f->data[1][(size_t)(y / 2) * f->linesize[1] + x / 2] - 128) / 224.,
                   V = (f->data[2][(size_t)(y / 2) * f->linesize[2] + x / 2] - 128) / 224.;
            double c[3] = {Y + 1.5748 * V, Y - .18732 * U - .46812 * V, Y + 1.8556 * U};
            for (int i = 0; i < 3; i++)
                l[x * 3 + i] = (u8)(min(1., max(0., c[i])) * 255 + .5);
        }
        fwrite(l.data(), 1, l.size(), o);
    }
    fclose(o);
}

// --check: renders single frames with still pictures as footage and compares each with a Chrome screenshot
static int check(int argc, char** argv) {
    std::map<int, AVFrame*> still;
    vector<std::pair<int, string>> todo;
    string dump;
    for (int i = 3; i < argc; i++) {
        string a = argv[i];
        if (a == "--still") {
            int v = atoi(argv[++i]);
            AVFrame* f = readImage(argv[++i]);
            still[v] = rgbToYuv(f);
            av_frame_free(&f);
        } else if (a == "--frame") {
            int n = atoi(argv[++i]);
            todo.push_back({n, argv[++i]});
        } else if (a == "--dump")
            dump = argv[++i];
    }
    for (Video& v : S.vids)
        v.rot = 0, v.matrix = "709";
    for (auto& t : todo) {
        int k = t.first;
        while (S.frames[k].same)
            k--;
        Job j;
        j.n = k;
        j.f = &S.frames[k];
        eachVideo(j.f->ops, [&](const Op& o) {
            if (still.count(o.id))
                j.v[{o.id, o.src}] = still[o.id];
        });
        eachPic(j.f->ops, [&](int p) { loadPic(*S.pics[p]); });
        if (j.f->full >= 0)
            loadPic(*S.pics[j.f->full]);
        compose(j);
        AVFrame *r0 = readImage(t.second), *r = rgbToYuv(r0);
        const int B = 24;
        int bad = 0, tot = 0;
        double worst = 0, sum = 0;
        for (int y = 0; y + B <= S.h; y += B / 2)
            for (int x = 0; x + B <= S.w; x += B / 2) {
                double d = 0;
                for (int p = 0; p < 3; p++) {
                    int sh = p ? 1 : 0, c = p ? 2 : 4, bx = B >> sh;
                    double e = 0;
                    int cells = 0;
                    for (int yy = 0; yy < bx; yy += c)
                        for (int xx = 0; xx < bx; xx += c) {
                            int s = 0;
                            for (int q = 0; q < c; q++) {
                                const u8 *a = j.out->data[p] + (size_t)((y >> sh) + yy + q) * j.out->linesize[p] +
                                              (x >> sh) + xx,
                                         *b = r->data[p] + (size_t)((y >> sh) + yy + q) * r->linesize[p] + (x >> sh) +
                                              xx;
                                for (int z = 0; z < c; z++)
                                    s += a[z] - b[z];
                            }
                            e += abs(s) / (double)(c * c);
                            cells++;
                        }
                    d = max(d, e / cells * (p ? 1.5 : 1));
                }
                tot++;
                sum += d;
                worst = max(worst, d);
                if (d > 12)
                    bad++;
            }
        printf("%d %d %d %.2f %.3f\n", t.first, bad, tot, worst, sum / tot);
        if (!dump.empty())
            writePNM((dump + std::to_string(t.first) + ".ppm").c_str(), j.out);
        av_frame_free(&j.out);
        av_frame_free(&r0);
        av_frame_free(&r);
    }
    return 0;
}

// --probe: encodes a few grey frames, to see whether a graphics card's encoder really works here
static int probe(const string& name, const char* path) {
    S.w = 1080, S.h = 1920, S.fps = 30;
    Encoder e(path, "", "18", 1, {}, name);
    AVFrame* f = av_frame_alloc();
    f->format = AV_PIX_FMT_YUV420P;
    f->width = S.w;
    f->height = S.h;
    av_frame_get_buffer(f, 32);
    for (int i = 0; i < 3; i++)
        memset(f->data[i], 128, (size_t)f->linesize[i] * (i ? S.h / 2 : S.h));
    for (int i = 0; i < 5; i++)
        e.put(f);
    e.end();
    av_frame_free(&f);
    if (e.packets != 5)
        die(name + " lost frames");
    return 0;
}

#ifndef VULKAN
// The video in parts that start at keyframes. A few threads each decode, combine and encode a part, and the parts are
// joined without encoding again. x264's own threads wait for each other, so this is about a tenth faster. It is only
// used without footage: with footage, starting to read the files in several places costs more than it gains.
static void renderParts(const char* path, const char* preset, const char* crf, const Encoder::Limits& limits,
                        const vector<int>& starts, int together, int threads) {
    const int parts = (int)starts.size() - 1;
    auto source = [](int n) {
        while (S.frames[n].same)
            n--;
        return n;
    };
    auto pics = [](const Frame& f, const std::function<void(Pic&)>& fn) {
        eachPic(f.ops, [&](int p) { fn(*S.pics[p]); });
        if (f.full >= 0)
            fn(*S.pics[f.full]);
    };
    for (int i = 0; i < parts; i++)
        for (int n = starts[i]; n < starts[i + 1]; n++)
            if (n == starts[i] || !S.frames[n].same)
                pics(S.frames[source(n)], [](Pic& p) { p.uses++; });
    vector<std::unique_ptr<Encoder>> made(parts);
    std::mutex mu;
    std::condition_variable cv;
    std::atomic<int> next{0};
    int encoded = 0;
    vector<std::thread> pool;
    for (int w = 0; w < min(together, parts); w++)
        pool.emplace_back([&] {
            for (int i; (i = next++) < parts;) {
                auto e = std::make_unique<Encoder>(nullptr, preset, crf, threads, limits, "libx264");
                std::map<int, std::unique_ptr<Decoder>> decoders;
                AVFrame* last = 0;
                for (int n = starts[i]; n < starts[i + 1]; n++) {
                    if (!last || !S.frames[n].same) {
                        Job j;
                        j.n = source(n);
                        j.f = &S.frames[j.n];
                        eachVideo(j.f->ops, [&](const Op& o) {
                            if (j.v.count({o.id, o.src}))
                                return;
                            auto& d = decoders[o.id];
                            if (!d)
                                d.reset(new Decoder(S.vids[o.id], 1));
                            if (AVFrame* f = d->at(o.src)) {
                                j.v[{o.id, o.src}] = Decoder::fix(f, S.vids[o.id]);
                                av_frame_free(&f);
                            }
                        });
                        for (auto d = decoders.begin(); d != decoders.end();)
                            d = S.vids[d->first].last < n ? decoders.erase(d) : std::next(d);
                        pics(*j.f, loadPic);
                        compose(j);
                        pics(*j.f, [](Pic& p) {
                            if (!--p.uses)
                                freePic(p);
                        });
                        for (auto& v : j.v)
                            av_frame_free(&v.second);
                        av_frame_free(&last);
                        last = j.out;
                    }
                    e->put(last);
                    std::lock_guard<std::mutex> l(mu);
                    encoded++;
                    if (100LL * encoded / S.n != 100LL * (encoded - 1) / S.n) {
                        printf("frame %d\n", encoded);
                        fflush(stdout);
                    }
                }
                av_frame_free(&last);
                lastSheet.reset();
                e->end();
                std::lock_guard<std::mutex> l(mu);
                made[i] = std::move(e);
                cv.notify_all();
            }
        });
    std::unique_ptr<Encoder> file;
    for (int i = 0; i < parts; i++) {
        std::unique_ptr<Encoder> e;
        {
            std::unique_lock<std::mutex> l(mu);
            cv.wait(l, [&] { return !!made[i]; });
            e = std::move(made[i]);
        }
        const bool first = !file;
        if (first)
            e->open(path);
        Encoder& out = first ? *e : *file;
        for (AVPacket* p : e->kept) {
            p->pts += starts[i];
            p->dts += starts[i];
            out.write(p);
        }
        if (first)
            file = std::move(e);
    }
    file->finish();
    for (auto& t : pool)
        t.join();
}

// Where the parts start. x264 begins a new part after 250 frames anyway, and short ones make the file larger.
static vector<int> cutParts(int together, int keyframes) {
    int length = min(250, max(48, (S.n + together - 1) / together));
    if (keyframes)
        length = (length + keyframes - 1) / keyframes * keyframes;
    const int parts = (S.n + length - 1) / length;
    vector<int> starts;
    for (int i = 0; i <= parts; i++)
        starts.push_back(keyframes ? min(S.n, i * length) : (int)((int64_t)S.n * i / parts));
    return starts;
}
#endif

int main(int argc, char** argv) {
    wideArguments(argc, argv);
    av_log_set_level(AV_LOG_ERROR);
    if (argc == 4 && string(argv[1]) == "--probe")
        return probe(argv[2], argv[3]);
#ifdef VULKAN
    if (argc == 2 && string(argv[1]) == "--card") {  // which card would be used, and whether it is only software
        Vulkan v;
        printf("%s\n%s\n", v.software() ? "software" : "card", v.name());
        return 0;
    }
#endif
    if (argc < 3)
        die("usage: cpu scene out.mp4 [--workers n] [--preset p] [--crf q | --bitrate b] [--max-bitrate b --buffer b] "
            "[--keyframes n] [--encoder name] | cpu --probe encoder out.mp4 | cpu scene --check ...");
    readScene(argv[1]);
#ifdef VULKAN
    card = new Vulkan;
#endif
    if (string(argv[2]) == "--check")
        return check(argc, argv);
    int hw = max(1u, std::thread::hardware_concurrency()), workers = 0;
    string preset = "superfast", crf = "18", encoder = "libx264";
    bool noenc = false;
    Encoder::Limits limits;
    for (int i = 3; i < argc; i++) {
        string a = argv[i];
        if (a == "--workers")
            workers = atoi(argv[++i]);
        else if (a == "--preset")
            preset = argv[++i];
        else if (a == "--crf")
            crf = argv[++i];
        else if (a == "--encoder")
            encoder = argv[++i];
        else if (a == "--bitrate")
            limits.bitrate = atoll(argv[++i]);
        else if (a == "--max-bitrate")
            limits.highest = atoll(argv[++i]);
        else if (a == "--buffer")
            limits.buffer = atoll(argv[++i]);
        else if (a == "--keyframes")
            limits.keyframes = atoi(argv[++i]);
        else if (a == "--no-encode")
            noenc = true;
    }
    const int given = workers;
#ifdef VULKAN
    if (workers < 1)
        workers = 2;  // they mostly wait for the card
#endif
    if (workers < 1)  // x264 needs most of the cores; a graphics card's encoder leaves them free
        workers = encoder == "libx264" ? max(min(3, hw - 1), hw / 3) : min(8, hw - 1);
    workers = max(1, workers);
#ifndef VULKAN
    if (encoder == "libx264" && !noenc && !given && !limits.bitrate && !limits.highest && S.vids.empty()) {
        // each part needs memory for about sixty frames
        const int fit = (int)max(1., 8 * 1080. * 1920 / ((double)S.w * S.h)), together = min(fit, max(2, hw / 2));
        const vector<int> starts = cutParts(together, limits.keyframes);
        if (hw > 1 && together > 1 && (int)starts.size() > together) {
            renderParts(argv[2], preset.c_str(), crf.c_str(), limits, starts, together, max(1, hw / together));
            return 0;
        }
    }
#endif
    std::mutex mu;
    std::condition_variable cv;
    std::deque<std::shared_ptr<Job>> order, ready;
    bool closed = false;
    const size_t LIMIT = workers + 3;
    vector<std::thread> pool;
    for (int w = 0; w < workers; w++)
        pool.emplace_back([&] {
            for (;;) {
                std::shared_ptr<Job> j;
                {
                    std::unique_lock<std::mutex> l(mu);
                    cv.wait(l, [&] { return closed || !ready.empty(); });
                    if (ready.empty())
                        return;
                    j = ready.front();
                    ready.pop_front();
                }
                if (!j->f->same) {
                    for (auto& v : j->v) {
#ifdef VULKAN  // the card does this itself for ordinary footage
                        if (v.second->format == AV_PIX_FMT_YUV420P || v.second->format == AV_PIX_FMT_YUVJ420P)
                            continue;
#endif
                        AVFrame* f = Decoder::fix(v.second, S.vids[v.first.first]);
                        av_frame_free(&v.second);
                        v.second = f;
                    }
                    compose(*j);
                }
                {
                    std::lock_guard<std::mutex> l(mu);
                    j->done = true;
                }
                cv.notify_all();
            }
        });
    std::atomic<int> encoded{0};
    std::thread enc([&] {
        std::unique_ptr<Encoder> e(
            noenc ? 0 : new Encoder(argv[2], preset.c_str(), crf.c_str(), max(min(hw, 6), hw / 2), limits, encoder));
        AVFrame* last = 0;
        for (int n = 0; n < S.n; n++) {
            std::shared_ptr<Job> j;
            {
                std::unique_lock<std::mutex> l(mu);
                cv.wait(l, [&] { return !order.empty() && order.front()->done; });
                j = order.front();
            }
            if (!j->f->same) {
                av_frame_free(&last);
                last = j->out;
                j->out = 0;
            }
            for (auto& v : j->v)
                av_frame_free(&v.second);
            if (e)
                e->put(last);
            {
                std::lock_guard<std::mutex> l(mu);
                order.pop_front();
                encoded = n + 1;
            }
            cv.notify_all();
            if (e && (100LL * (n + 1)) / S.n != (100LL * n) / S.n) {
                printf("frame %d\n", n + 1);
                fflush(stdout);
            }
        }
        av_frame_free(&last);
        if (e)
            e->end();
    });
    std::map<int, std::unique_ptr<Decoder>> dec;
    auto drop = [&](int before) {
        for (auto& p : S.pics)
            if (p && p->loaded && p->last < before) {
#ifdef VULKAN
                card->forget(*p);
#endif
                freePic(*p);
            }
    };
    for (int n = 0; n < S.n; n++) {
        auto j = std::make_shared<Job>();
        j->n = n;
        j->f = &S.frames[n];
        {
            std::unique_lock<std::mutex> l(mu);
            cv.wait(l, [&] { return order.size() < LIMIT; });
        }
        drop(encoded);
        eachVideo(j->f->ops, [&](const Op& o) {
            if (j->v.count({o.id, o.src}))
                return;
            auto& d = dec[o.id];
            if (!d)
                d.reset(new Decoder(S.vids[o.id], min(hw, 4)));
            if (AVFrame* f = d->at(o.src))
                j->v[{o.id, o.src}] = f;
        });
        for (auto i = dec.begin(); i != dec.end();)
            if (S.vids[i->first].last < n)
                i = dec.erase(i);
            else
                ++i;
        eachPic(j->f->ops, [&](int p) { loadPic(*S.pics[p]); });
        if (j->f->full >= 0)
            loadPic(*S.pics[j->f->full]);
        {
            std::lock_guard<std::mutex> l(mu);
            order.push_back(j);
            ready.push_back(j);
        }
        cv.notify_all();
    }
    lastSheet.reset();
    enc.join();
    {
        std::lock_guard<std::mutex> l(mu);
        closed = true;
    }
    cv.notify_all();
    for (auto& t : pool)
        t.join();
    return 0;
}
