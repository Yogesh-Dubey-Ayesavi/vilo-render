// Text and SVG shapes that change in every frame are drawn here from their outlines, instead of in Chrome.
// A pixel's coverage is the exact area of the outline inside it. Chrome's own text and shapes come out the same way
// once font hinting is off, as it is for every render. Included by cpu.cpp.

static void blurPlane(u8* p, int s, int w, int h, double sg);

struct Outline {
    string k;  // M L Q C Z
    vector<double> p;
};

struct Ink {
    struct Put {
        int path;
        double x, y;
    };

    bool stroke = false, evenOdd = false;
    int rgb[3];
    double alpha = 1, m[4], clip[4];  // m: the 2x2 part shared by all outlines
    vector<Put> puts;
    double width = 0, miter = 4, offset = 0;
    double sigma = 0;  // a blurred fill, such as a text-shadow
    // A linear gradient instead of rgb: its end points in the picture, and its colours along it as Y, U, V and alpha
    bool grad = false;
    double g[4];
    vector<std::array<u8, 4>> lut;
    int cap = 0, join = 0;  // butt round square; miter round bevel
    vector<double> dash;
};

static vector<Outline> outlines;

static void readOutline(Tok& t) {
    size_t i = t.i();
    if (outlines.size() <= i)
        outlines.resize(i + 1);
    Outline& o = outlines[i];
    o.k = t.s();
    if (o.k == "-")
        o.k.clear();
    for (char c : o.k)
        for (int n = c == 'Z' ? 0 : c == 'Q' ? 4 : c == 'C' ? 6 : 2; n--;)
            o.p.push_back(t.d());
}

static std::shared_ptr<vector<Ink>> readInk(Tok& t) {
    auto v = std::make_shared<vector<Ink>>(t.i());
    for (Ink& k : *v) {
        string kind = t.s();
        k.grad = kind.size() > 1 && kind.back() == '+';
        if (k.grad)
            kind.pop_back();
        k.stroke = kind == "s";
        k.evenOdd = kind == "e";
        for (int& c : k.rgb)
            c = (int)(t.d() + .5);
        k.alpha = t.d();
        for (double& x : k.m)
            x = t.d();
        for (double& x : k.clip)
            x = t.d();
        if (kind == "b")
            k.sigma = t.d();
        if (k.grad) {
            for (double& x : k.g)
                x = t.d();
            vector<std::array<double, 5>> stops(t.i());
            for (auto& st : stops)
                for (double& x : st)
                    x = t.d();
            // 1024 steps along the gradient; colours mix in R'G'B' like Chrome's, which is the same as in Y'CbCr
            k.lut.resize(1024);
            for (int i = 0; i < 1024; i++) {
                double at = i / 1023., c[4];
                size_t j = 0;
                while (j < stops.size() && stops[j][0] < at)
                    j++;
                const auto &a = stops[j ? j - 1 : 0], &b = stops[min(j, stops.size() - 1)];
                double f = b[0] > a[0] ? (at - a[0]) / (b[0] - a[0]) : 1;
                f = min(1., max(0., f));
                for (int q = 0; q < 4; q++)
                    c[q] = a[q + 1] + (b[q + 1] - a[q + 1]) * f;
                double Y, U, V;
                yuv((int)(c[0] + .5), (int)(c[1] + .5), (int)(c[2] + .5), Y, U, V);
                k.lut[i] = {(u8)(Y + .5), (u8)(U + .5), (u8)(V + .5), (u8)lround(min(1., max(0., c[3])) * 255)};
            }
        }
        if (k.stroke) {
            k.width = t.d();
            k.cap = t.i();
            k.join = t.i();
            k.miter = t.d();
            k.offset = t.d();
            k.dash.resize(t.i());
            for (double& x : k.dash)
                x = t.d();
        }
        k.puts.resize(t.i());
        for (Ink::Put& p : k.puts) {
            p.path = t.i();
            p.x = t.d();
            p.y = t.d();
        }
    }
    return v;
}

struct P2 {
    double x, y;
    bool corner = true;
};

// Calls line(from, to, corner) for every straight piece; curves are cut so that they stay within `tol`.
template <class Move, class Line, class Close>
static void flatten(const Outline& o, double tol, Move move, Line line, Close close) {
    const double* p = o.p.data();
    P2 at{0, 0}, start{0, 0};
    for (char k : o.k) {
        if (k == 'M') {
            at = start = {p[0], p[1]};
            move(at);
            p += 2;
        } else if (k == 'L') {
            at = {p[0], p[1]};
            line(at);
            p += 2;
        } else if (k == 'Z') {
            close();
            at = start;
        } else {
            bool cubic = k == 'C';
            P2 a = at, b{p[0], p[1]}, c{p[2], p[3]}, d = cubic ? P2{p[4], p[5]} : c;
            double e = hypot(a.x - 2 * b.x + c.x, a.y - 2 * b.y + c.y);
            if (cubic)
                e = 3 * max(e, hypot(b.x - 2 * c.x + d.x, b.y - 2 * c.y + d.y));
            int n = min(2000, max(1, (int)ceil(sqrt(e / (4 * tol)))));
            for (int i = 1; i <= n; i++) {
                double t = (double)i / n, u = 1 - t;
                P2 q = d;
                if (i < n) {
                    if (cubic) {
                        double w0 = u * u * u, w1 = 3 * u * u * t, w2 = 3 * u * t * t, w3 = t * t * t;
                        q = {w0 * a.x + w1 * b.x + w2 * c.x + w3 * d.x, w0 * a.y + w1 * b.y + w2 * c.y + w3 * d.y};
                    } else
                        q = {u * u * a.x + 2 * u * t * b.x + t * t * c.x, u * u * a.y + 2 * u * t * b.y + t * t * c.y};
                    q.corner = false;
                }
                line(q);
            }
            at = d;
            p += cubic ? 6 : 4;
        }
    }
}

// The outline of a dashed, thick line, as many small shapes that all turn the same way.
struct Stroker {
    const Ink& k;
    std::function<void(const P2*, int)> shape;  // a convex shape
    double h;                                   // half the width
    int steps;                                  // of a quarter circle

    Stroker(const Ink& ink, double scale, std::function<void(const P2*, int)> f)
        : k(ink), shape(std::move(f)), h(ink.width / 2), steps(max(2, (int)ceil(sqrt(h * scale) * 1.6))) {}

    // a circle's sector around c, from the direction a to b (both of length h)
    void sector(P2 c, P2 a, P2 b, double angle) const {
        vector<P2> v{c};
        int n = max(1, (int)ceil(fabs(angle) / (M_PI / 2) * steps));
        for (int i = 0; i <= n; i++) {
            double t = angle * i / n, s = sin(t), q = cos(t);
            v.push_back({c.x + a.x * q - a.y * s, c.y + a.x * s + a.y * q});
        }
        v.back() = {c.x + b.x, c.y + b.y};
        shape(v.data(), (int)v.size());
    }

    void cap(P2 p, P2 d) const {  // d: the direction the line leaves in
        P2 n{-d.y * h, d.x * h};
        if (k.cap == 1)
            sector(p, n, {-n.x, -n.y}, -M_PI);
        else if (k.cap == 2) {
            P2 v[4] = {{p.x + n.x, p.y + n.y},
                       {p.x + n.x + d.x * h, p.y + n.y + d.y * h},
                       {p.x - n.x + d.x * h, p.y - n.y + d.y * h},
                       {p.x - n.x, p.y - n.y}};
            shape(v, 4);
        }
    }

    void corner(P2 p, P2 a, P2 b, bool sharp) const {  // from direction a to direction b
        double cross = a.x * b.y - a.y * b.x, dot = a.x * b.x + a.y * b.y;
        if (fabs(cross) < 1e-9 && dot > 0)
            return;
        double s = cross > 0 ? -h : h;  // the outside of the bend
        P2 na{-a.y * s, a.x * s}, nb{-b.y * s, b.x * s};
        int join = sharp ? k.join : 0;
        if (join == 1) {
            sector(p, na, nb, atan2(cross, dot));
            return;
        }
        double half = sqrt(max(0., (1 + dot) / 2));  // cosine of half the turn
        P2 v[4] = {p, {p.x + na.x, p.y + na.y}, {p.x + nb.x, p.y + nb.y}};
        if (join == 0 && half > 1e-6 && 1 / half <= (sharp ? k.miter : 4)) {
            v[3] = v[2];
            double g = 1 / (2 * half * half);
            v[2] = {p.x + (na.x + nb.x) * g, p.y + (na.y + nb.y) * g};
            shape(v, 4);
        } else
            shape(v, 3);
    }

    void line(const vector<P2>& in, bool closed) const {
        vector<P2> v;
        for (const P2& p : in)
            if (v.empty() || hypot(p.x - v.back().x, p.y - v.back().y) > 1e-9)
                v.push_back(p);
            else if (p.corner)
                v.back().corner = true;
        if (closed && v.size() > 1 && hypot(v[0].x - v.back().x, v[0].y - v.back().y) < 1e-9)
            v.pop_back();
        size_t n = v.size();
        if (n < 2)
            return;
        size_t pieces = closed ? n : n - 1;
        vector<P2> d(pieces);
        for (size_t i = 0; i < pieces; i++) {
            const P2 &a = v[i], &b = v[(i + 1) % n];
            double l = hypot(b.x - a.x, b.y - a.y);
            d[i] = {(b.x - a.x) / l, (b.y - a.y) / l};
            P2 q{-d[i].y * h, d[i].x * h};
            P2 s[4] = {{a.x + q.x, a.y + q.y}, {b.x + q.x, b.y + q.y}, {b.x - q.x, b.y - q.y}, {a.x - q.x, a.y - q.y}};
            shape(s, 4);
            if (i)
                corner(a, d[i - 1], d[i], a.corner);
        }
        if (closed)
            corner(v[0], d[pieces - 1], d[0], true);
        else {
            cap(v[0], {-d[0].x, -d[0].y});
            cap(v[n - 1], d[pieces - 1]);
        }
    }

    void dashed(const vector<P2>& v, bool closed) const {
        double total = 0;
        for (double x : k.dash)
            total += x;
        if (k.dash.empty() || total <= 0)
            return line(v, closed);
        size_t i = 0;
        double left = fmod(k.offset, total * (k.dash.size() & 1 ? 2 : 1));
        if (left < 0)
            left += total * (k.dash.size() & 1 ? 2 : 1);
        while (left >= k.dash[i % k.dash.size()])
            left -= k.dash[i++ % k.dash.size()];
        left = k.dash[i % k.dash.size()] - left;  // what remains of this dash or gap
        vector<P2> piece;
        size_t n = v.size() + (closed ? 1 : 0);
        for (size_t j = 0; j + 1 < n; j++) {
            P2 a = v[j], b = v[(j + 1) % v.size()];
            double l = hypot(b.x - a.x, b.y - a.y), at = 0;
            if (!(i & 1))
                piece.push_back(a);
            while (l - at > left) {
                at += left;
                P2 q{a.x + (b.x - a.x) * at / l, a.y + (b.y - a.y) * at / l, false};
                if (!(i & 1)) {
                    piece.push_back(q);
                    line(piece, false);
                    piece.clear();
                } else
                    piece = {q};
                left = k.dash[++i % k.dash.size()];
            }
            left -= l - at;
            if (!(i & 1) && j + 2 == n)
                piece.push_back(b);
        }
        if (piece.size() > 1)
            line(piece, false);
    }
};

// Adds up signed areas: every edge changes the coverage of the pixels to its right.
struct Cover {
    struct Edge {
        float x0, y0, x1, y1;
    };

    vector<Edge> edges;
    vector<float> acc;
    vector<int> lo, hi;
    double bx0, by0, bx1, by1;
    int x = 0, y = 0, w = 0, h = 0;

    void begin() {
        edges.clear();
        bx0 = by0 = 1e9;
        bx1 = by1 = -1e9;
    }

    void edge(P2 a, P2 b) {
        bx0 = min(bx0, min(a.x, b.x));
        bx1 = max(bx1, max(a.x, b.x));
        by0 = min(by0, min(a.y, b.y));
        by1 = max(by1, max(a.y, b.y));
        if (a.y != b.y)
            edges.push_back({(float)a.x, (float)a.y, (float)b.x, (float)b.y});
    }

    // false when nothing is inside the region
    bool fill(Region R) {
        if (edges.empty())
            return false;
        x = max(R.x0, (int)floor(bx0)) & ~1;
        y = max(R.y0, (int)floor(by0)) & ~1;
        w = min(R.x1, (int)ceil(bx1)) - x;
        h = min(R.y1, (int)ceil(by1)) - y;
        if (w <= 0 || h <= 0)
            return false;
        w = (w + 1) & ~1;
        h = (h + 1) & ~1;
        if (acc.size() < (size_t)(w + 2) * h)
            acc.resize((size_t)(w + 2) * h, 0);
        lo.assign(h, w);
        hi.assign(h, 0);
        for (const Edge& e : edges)
            add(e.x0 - x, e.y0 - y, e.x1 - x, e.y1 - y);
        return true;
    }

    void add(float ax, float ay, float bx, float by) {
        float dir = 1;
        if (ay > by) {
            std::swap(ax, bx);
            std::swap(ay, by);
            dir = -1;
        }
        if (by <= 0 || ay >= h)
            return;
        const float slope = (bx - ax) / (by - ay), W = (float)w;
        const int first = max(0, (int)ay), last = min(h, (int)ceilf(by));
        for (int r = first; r < last; r++) {
            const float t0 = max((float)r, ay), t1 = min((float)(r + 1), by), dy = t1 - t0;
            if (dy <= 0)
                continue;
            const float d = dy * dir;
            float p = min(W, max(0.f, ax + (t0 - ay) * slope)), q = min(W, max(0.f, ax + (t1 - ay) * slope));
            if (p > q)
                std::swap(p, q);
            float* a = &acc[(size_t)r * (w + 2)];
            const int i = (int)p, j = (int)ceilf(q);
            lo[r] = min(lo[r], i);
            hi[r] = max(hi[r], max(j, i + 1) + 1);
            if (j <= i + 1) {
                const float m = .5f * (p + q) - i;
                a[i] += d - d * m;
                a[i + 1] += d * m;
                continue;
            }
            const float s = 1 / (q - p), f = 1 - (p - i), a0 = .5f * s * f * f, g = q - j + 1, am = .5f * s * g * g;
            a[i] += d * a0;
            if (j == i + 2)
                a[i + 1] += d * (1 - a0 - am);
            else {
                const float a1 = s * (.5f + f);
                a[i + 1] += d * (a1 - a0);
                for (int c = i + 2; c < j - 1; c++)
                    a[c] += d * s;
                a[j - 1] += d * (1 - a1 - (j - i - 3) * s - am);
            }
            a[j] += d * am;
        }
    }

    // Coverage of one row in [a, b), and the row is cleared for the next shape.
    void row(int r, int a, int b, bool evenOdd, u8* R_ out) {
        memset(out, 0, b - a);
        if (lo[r] >= hi[r])
            return;
        float* v = &acc[(size_t)r * (w + 2)];
        float sum = 0;
        for (int i = lo[r], e = min(b, hi[r]); i < e; i++) {
            sum += v[i];
            float c = fabsf(sum);
            if (evenOdd) {
                c = fmodf(c, 2);
                c = c > 1 ? 2 - c : c;
            }
            out[i - a] = (u8)(min(1.f, c) * 255 + .5f);
        }
        memset(v + lo[r], 0, (min(w + 2, hi[r] + 1) - lo[r]) * sizeof(float));
    }
};

static thread_local Cover cover;

// The outlines of one ink, moved by (tx, ty), as coverage in `cover`.
static bool trace(const Ink& k, double tx, double ty, Region R) {
    cover.begin();
    const double a = k.m[0], b = k.m[1], c = k.m[2], d = k.m[3], scale = sqrt(max(1e-12, fabs(a * d - b * c)));
    for (const Ink::Put& u : k.puts) {
        const double ox = u.x + tx, oy = u.y + ty;
        auto place = [&](P2 p) { return P2{a * p.x + b * p.y + ox, c * p.x + d * p.y + oy, p.corner}; };
        const Outline& o = outlines[u.path];
        if (!k.stroke) {
            P2 at{0, 0}, start{0, 0};
            auto close = [&] {
                cover.edge(at, start);
                at = start;
            };
            flatten(
                o, .03 / scale,
                [&](P2 p) {
                    close();
                    at = start = place(p);
                },
                [&](P2 p) {
                    P2 q = place(p);
                    cover.edge(at, q);
                    at = q;
                },
                close);
            close();
            continue;
        }
        Stroker s(k, scale, [&](const P2* p, int n) {
            double area = 0;
            for (int i = 0; i < n; i++)
                area += p[i].x * p[(i + 1) % n].y - p[(i + 1) % n].x * p[i].y;
            bool turn = (area < 0) != (a * d - b * c < 0);
            for (int i = 0; i < n; i++) {
                P2 q = place(p[i]), r = place(p[(i + 1) % n]);
                turn ? cover.edge(r, q) : cover.edge(q, r);
            }
        });
        vector<P2> v;
        auto end = [&](bool closed) {
            if (v.size() > 1)
                s.dashed(v, closed);
        };
        flatten(
            o, .02 / scale,
            [&](P2 p) {
                end(false);
                v = {p};
            },
            [&](P2 p) { v.push_back(p); },
            [&] {
                end(true);
                v = {v[0]};
            });
        end(false);
    }
    R.x0 = max(R.x0, (int)lround(k.clip[0] + tx));
    R.y0 = max(R.y0, (int)lround(k.clip[1] + ty));
    R.x1 = min(R.x1, (int)lround(k.clip[2] + tx));
    R.y1 = min(R.y1, (int)lround(k.clip[3] + ty));
    if (R.empty() || !cover.fill(R))
        return false;
    // `fill` rounds its corner down to even; nothing outside the clip may show
    cover.bx0 = R.x0, cover.by0 = R.y0, cover.bx1 = R.x1, cover.by1 = R.y1;
    return true;
}

static void inkRow(const Ink& k, int r, u8* out) {
    Cover& C = cover;
    C.row(r, 0, C.w, k.evenOdd, out);
    int y = C.y + r, a = max(0, (int)C.bx0 - C.x), b = min(C.w, (int)C.bx1 - C.x);
    if (y < C.by0 || y >= C.by1)
        memset(out, 0, C.w);
    else {
        memset(out, 0, a);
        memset(out + b, 0, C.w - b);
    }
}

// A blurred ink: its coverage, blurred, in `mask`, whose corner is at (mx, my) and which is mw x mh. The outlines are
// traced a margin beyond the region, so the blur near the region's edge sees what lies outside it.
static thread_local vector<u8> blurMask;

static bool blurredCover(const Ink& k, double tx, double ty, Region R, int& mx, int& my, int& mw, int& mh) {
    const int e = ((int)ceil(3 * k.sigma) + 2) & ~1;
    if (!trace(k, tx, ty, {R.x0 - e, R.y0 - e, R.x1 + e, R.y1 + e}))
        return false;
    mx = cover.x - e, my = cover.y - e, mw = cover.w + 2 * e, mh = cover.h + 2 * e;
    blurMask.assign((size_t)mw * mh, 0);
    for (int i = 0; i < cover.h; i++)
        inkRow(k, i, &blurMask[(size_t)(i + e) * mw + e]);
    blurPlane(blurMask.data(), mw, mw, mh, k.sigma);
    return true;
}

// The gradient's colour at a point of the picture.
static inline const std::array<u8, 4>& gradAt(const Ink& k, double x, double y) {
    const double dx = k.g[2] - k.g[0], dy = k.g[3] - k.g[1], l = dx * dx + dy * dy;
    double t = l > 0 ? ((x - k.g[0]) * dx + (y - k.g[1]) * dy) / l : 1;
    return k.lut[(int)(min(1., max(0., t)) * 1023 + .5)];
}

// Straight into a frame or layer.
static void drawInk(Lay& D, const vector<Ink>& inks, int tx, int ty, int alpha, Region R) {
    for (const Ink& k : inks) {
        int al = (int)(alpha * k.alpha + .5);
        if (al <= 0)
            continue;
        if (k.sigma > 0) {
            int mx, my, mw, mh;
            if (!blurredCover(k, tx, ty, R, mx, my, mw, mh))
                continue;
            double Y, U, V;
            yuv(k.rgb[0], k.rgb[1], k.rgb[2], Y, U, V);
            const int x0 = max(mx, (R.x0 + 1) & ~1), x1 = min(mx + mw, R.x1) & ~1;
            if (x1 <= x0)
                continue;
            u8 *y = T.g(13, mw), *u = T.g(14, mw), *v = T.g(15, mw);
            memset(y, (int)(Y + .5), mw);
            memset(u, (int)(U + .5), mw);
            memset(v, (int)(V + .5), mw);
            Rows r;
            r.Y[0] = r.Y[1] = y;
            r.U = u;
            r.V = v;
            for (int i = max(my, (R.y0 + 1) & ~1); i + 1 < min(my + mh, R.y1); i += 2)
                blend(D, i, x0, x1, r, al, &blurMask[(size_t)(i - my) * mw + x0 - mx],
                      &blurMask[(size_t)(i + 1 - my) * mw + x0 - mx]);
            continue;
        }
        if (!trace(k, tx, ty, R))
            continue;
        double Y, U, V;
        yuv(k.rgb[0], k.rgb[1], k.rgb[2], Y, U, V);
        const int w = cover.w;
        u8 *c0 = T.g(11, w), *c1 = T.g(12, w), *y = T.g(13, w), *u = T.g(14, w), *v = T.g(15, w);
        memset(y, (int)(Y + .5), w);
        memset(u, (int)(U + .5), w);
        memset(v, (int)(V + .5), w);
        Rows r;
        r.Y[0] = r.Y[1] = y;
        r.U = u;
        r.V = v;
        u8* y1 = k.grad ? T.g(10, w) : y;
        r.Y[1] = y1;
        for (int i = 0; i < cover.h; i += 2) {
            int a = min(cover.lo[i], cover.lo[i + 1]) & ~1, b = min(w, (max(cover.hi[i], cover.hi[i + 1]) + 1) & ~1);
            if (b <= a)
                continue;
            inkRow(k, i, c0);
            inkRow(k, i + 1, c1);
            if (k.grad)
                for (int x = a; x < b; x += 2) {
                    const double X = cover.x + x - tx, Y0 = cover.y + i - ty;
                    for (int q = 0; q < 2; q++) {
                        const auto &p = gradAt(k, X + q + .5, Y0 + .5), &n = gradAt(k, X + q + .5, Y0 + 1.5);
                        y[x + q] = p[0], y1[x + q] = n[0];
                        c0[x + q] = (u8)div255(c0[x + q] * p[3]);
                        c1[x + q] = (u8)div255(c1[x + q] * n[3]);
                    }
                    const auto& m = gradAt(k, X + 1, Y0 + 1);
                    u[x / 2] = m[1], v[x / 2] = m[2];
                }
            Rows q = r;  // blend reads the colours from the first pixel it draws
            if (k.grad)
                q.Y[0] = y + a, q.Y[1] = y1 + a, q.U = u + a / 2, q.V = v + a / 2;
            blend(D, cover.y + i, cover.x + a, cover.x + b, q, al, c0 + a, c1 + a);
        }
    }
}

// As a picture of its own, for layers that are also scaled, turned, clipped or faded.
static void inkPicture(const vector<Ink>& inks, int w, int h, vector<u32>& px) {
    px.assign((size_t)w * h, 0);
    vector<u8> c;
    for (const Ink& k : inks) {
        int cx, cy, cw, ch;  // where the coverage is
        if (k.sigma > 0) {
            if (!blurredCover(k, 0, 0, {0, 0, w, h}, cx, cy, cw, ch))
                continue;
        } else {
            if (!trace(k, 0, 0, {0, 0, w, h}))
                continue;
            cx = cover.x, cy = cover.y, cw = cover.w, ch = cover.h;
        }
        double Y, U, V;
        yuv(k.rgb[0], k.rgb[1], k.rgb[2], Y, U, V);
        const u32 v[4] = {(u32)(Y + .5), (u32)(U + .5), (u32)(V + .5), 255};
        c.resize(cw);
        for (int i = 0; i < ch; i++) {
            if (cy + i < 0 || cy + i >= h)
                continue;
            if (k.sigma > 0)
                memcpy(c.data(), &blurMask[(size_t)i * cw], cw);
            else
                inkRow(k, i, c.data());
            u32* d = &px[(size_t)(cy + i) * w] + cx;
            for (int x = max(0, -cx); x < cw && cx + x < w; x++) {
                int a = (int)(c[x] * k.alpha + .5);
                if (!a)
                    continue;
                const u32* col = v;
                u32 gv[4];
                if (k.grad) {
                    const auto& p = gradAt(k, cx + x + .5, cy + i + .5);
                    gv[0] = p[0], gv[1] = p[1], gv[2] = p[2], gv[3] = 255;
                    a = div255(a * p[3]);
                    col = gv;
                    if (!a)
                        continue;
                }
                u32 o = 0;
                for (int q = 0; q < 4; q++)
                    o |= (u32)min(255, div255(col[q] * a) + div255((d[x] >> (8 * q) & 255) * (255 - a))) << (8 * q);
                d[x] = o;
            }
        }
    }
}
