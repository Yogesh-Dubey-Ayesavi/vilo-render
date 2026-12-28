// EXPERIMENTAL: composites on a graphics card through Vulkan, for Linux. Part of cpu.cpp, compiled with -DVULKAN.
// Each compositing thread records its own frame as a list of compute steps (vulkan.comp), sends it and waits.
#include <vulkan/vulkan.h>
#include "vulkan.comp.h"

static void ok(VkResult r, const char* what) {
    if (r != VK_SUCCESS)
        die(string("Vulkan: ") + what + " failed (" + std::to_string(r) + ")");
}

class Vulkan {
    enum Mode { LAYER, BOX, FOOTAGE, MATRIX, SHADOW, SCALE, MIRROR, BLUR, RESIZE, RESULT };

    struct Image {
        VkImage image = 0;
        VkDeviceMemory memory = 0;
        VkImageView all = 0, top = 0;  // every mip level to read, the largest one to write
        int w = 0, h = 0, levels = 1, idle = 0;
    };

    struct Buffer {
        VkBuffer buffer = 0;
        VkDeviceMemory memory = 0;
        u8* data = 0;
        size_t size = 0;
    };

    // What one thread needs for the frame it is working on.
    struct Slot {
        VkCommandPool commands = 0;
        VkCommandBuffer list = 0;
        VkFence fence = 0;
        vector<VkDescriptorPool> pools;
        size_t sets = 0;
        Buffer numbers, footage, result;
        size_t footageUsed = 0;
        vector<float> U;
        vector<std::unique_ptr<Image>> free, used;
    };

    static constexpr size_t SETS = 256, NUMBERS = 1 << 20;

    VkInstance instance = 0;
    VkPhysicalDevice card = 0;
    VkDevice device = 0;
    VkQueue queue = 0;
    uint32_t family = 0;
    VkPhysicalDeviceMemoryProperties memories;
    VkPhysicalDeviceProperties about;
    VkSampler outside = 0, inside = 0;  // beyond the edges: transparent, or the edge's own colour
    VkDescriptorSetLayout shape = 0;
    VkPipelineLayout layout = 0;
    VkPipeline pipeline = 0;
    Image blank;
    std::mutex queueLock, picturesLock;
    std::map<const Pic*, std::unique_ptr<Image>> pictures;

    // ------------------------------------------------------------ memory
    VkDeviceMemory allocate(const VkMemoryRequirements& need, std::initializer_list<VkMemoryPropertyFlags> wishes) {
        for (VkMemoryPropertyFlags wish : wishes)
            for (uint32_t i = 0; i < memories.memoryTypeCount; i++)
                if (need.memoryTypeBits >> i & 1 && (memories.memoryTypes[i].propertyFlags & wish) == wish) {
                    VkMemoryAllocateInfo a{VK_STRUCTURE_TYPE_MEMORY_ALLOCATE_INFO, 0, need.size, i};
                    VkDeviceMemory m;
                    if (vkAllocateMemory(device, &a, 0, &m) == VK_SUCCESS)
                        return m;
                }
        die("Vulkan: out of graphics memory");
    }

    Buffer newBuffer(size_t size, bool read = false) {
        Buffer b;
        b.size = size;
        VkBufferCreateInfo c{VK_STRUCTURE_TYPE_BUFFER_CREATE_INFO};
        c.size = size;
        c.usage = VK_BUFFER_USAGE_STORAGE_BUFFER_BIT | VK_BUFFER_USAGE_TRANSFER_SRC_BIT;
        ok(vkCreateBuffer(device, &c, 0, &b.buffer), "making a buffer");
        VkMemoryRequirements need;
        vkGetBufferMemoryRequirements(device, b.buffer, &need);
        const VkMemoryPropertyFlags shared = VK_MEMORY_PROPERTY_HOST_VISIBLE_BIT | VK_MEMORY_PROPERTY_HOST_COHERENT_BIT;
        b.memory =
            read ? allocate(need, {shared | VK_MEMORY_PROPERTY_HOST_CACHED_BIT, shared}) : allocate(need, {shared});
        ok(vkBindBufferMemory(device, b.buffer, b.memory, 0), "binding a buffer");
        ok(vkMapMemory(device, b.memory, 0, VK_WHOLE_SIZE, 0, (void**)&b.data), "opening a buffer");
        return b;
    }

    void drop(Buffer& b) {
        vkDestroyBuffer(device, b.buffer, 0);
        vkFreeMemory(device, b.memory, 0);
        b = {};
    }

    Image newImage(int w, int h, int levels = 1) {
        if (max(w, h) > (int)about.limits.maxImageDimension2D)
            die("Vulkan: a picture of " + std::to_string(w) + "x" + std::to_string(h) + " is too large for this card");
        Image t;
        t.w = w;
        t.h = h;
        t.levels = levels;
        VkImageCreateInfo c{VK_STRUCTURE_TYPE_IMAGE_CREATE_INFO};
        c.imageType = VK_IMAGE_TYPE_2D;
        c.format = VK_FORMAT_R8G8B8A8_UNORM;
        c.extent = {(uint32_t)w, (uint32_t)h, 1};
        c.mipLevels = levels;
        c.arrayLayers = 1;
        c.samples = VK_SAMPLE_COUNT_1_BIT;
        c.usage = VK_IMAGE_USAGE_SAMPLED_BIT | VK_IMAGE_USAGE_STORAGE_BIT | VK_IMAGE_USAGE_TRANSFER_SRC_BIT |
                  VK_IMAGE_USAGE_TRANSFER_DST_BIT;
        ok(vkCreateImage(device, &c, 0, &t.image), "making a picture");
        VkMemoryRequirements need;
        vkGetImageMemoryRequirements(device, t.image, &need);
        t.memory = allocate(need, {VK_MEMORY_PROPERTY_DEVICE_LOCAL_BIT, 0});
        ok(vkBindImageMemory(device, t.image, t.memory, 0), "binding a picture");
        VkImageViewCreateInfo v{VK_STRUCTURE_TYPE_IMAGE_VIEW_CREATE_INFO};
        v.image = t.image;
        v.viewType = VK_IMAGE_VIEW_TYPE_2D;
        v.format = c.format;
        v.subresourceRange = {VK_IMAGE_ASPECT_COLOR_BIT, 0, (uint32_t)levels, 0, 1};
        ok(vkCreateImageView(device, &v, 0, &t.all), "making a view");
        v.subresourceRange.levelCount = 1;
        ok(vkCreateImageView(device, &v, 0, &t.top), "making a view");
        return t;
    }

    void drop(Image& t) {
        vkDestroyImageView(device, t.all, 0);
        vkDestroyImageView(device, t.top, 0);
        vkDestroyImage(device, t.image, 0);
        vkFreeMemory(device, t.memory, 0);
        t = {};
    }

    // ------------------------------------------------------------ recording
    // Every step waits for the one before it. Steps are few and large, so this costs little.
    static void wait(VkCommandBuffer list) {
        VkMemoryBarrier b{VK_STRUCTURE_TYPE_MEMORY_BARRIER, 0,
                          VK_ACCESS_SHADER_WRITE_BIT | VK_ACCESS_TRANSFER_WRITE_BIT,
                          VK_ACCESS_SHADER_READ_BIT | VK_ACCESS_SHADER_WRITE_BIT | VK_ACCESS_TRANSFER_READ_BIT |
                              VK_ACCESS_TRANSFER_WRITE_BIT | VK_ACCESS_HOST_READ_BIT};
        const auto steps = VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT | VK_PIPELINE_STAGE_TRANSFER_BIT;
        vkCmdPipelineBarrier(list, steps, steps | VK_PIPELINE_STAGE_HOST_BIT, 0, 1, &b, 0, 0, 0, 0);
    }

    // Pictures stay in the general layout, so this is only needed when one is new.
    static void open(VkCommandBuffer list, const Image& t) {
        VkImageMemoryBarrier b{VK_STRUCTURE_TYPE_IMAGE_MEMORY_BARRIER};
        b.dstAccessMask = VK_ACCESS_SHADER_READ_BIT | VK_ACCESS_SHADER_WRITE_BIT | VK_ACCESS_TRANSFER_WRITE_BIT;
        b.newLayout = VK_IMAGE_LAYOUT_GENERAL;
        b.srcQueueFamilyIndex = b.dstQueueFamilyIndex = VK_QUEUE_FAMILY_IGNORED;
        b.image = t.image;
        b.subresourceRange = {VK_IMAGE_ASPECT_COLOR_BIT, 0, (uint32_t)t.levels, 0, 1};
        vkCmdPipelineBarrier(list, VK_PIPELINE_STAGE_TOP_OF_PIPE_BIT,
                             VK_PIPELINE_STAGE_COMPUTE_SHADER_BIT | VK_PIPELINE_STAGE_TRANSFER_BIT, 0, 0, 0, 0, 0, 1,
                             &b);
    }

    static void shrink(VkCommandBuffer list, const Image& t) {
        auto side = [](int v, int l) { return max(1, v >> l); };
        for (int l = 1; l < t.levels; l++) {
            wait(list);
            VkImageBlit b{};
            b.srcSubresource = {VK_IMAGE_ASPECT_COLOR_BIT, (uint32_t)l - 1, 0, 1};
            b.dstSubresource = {VK_IMAGE_ASPECT_COLOR_BIT, (uint32_t)l, 0, 1};
            b.srcOffsets[1] = {side(t.w, l - 1), side(t.h, l - 1), 1};
            b.dstOffsets[1] = {side(t.w, l), side(t.h, l), 1};
            vkCmdBlitImage(list, t.image, VK_IMAGE_LAYOUT_GENERAL, t.image, VK_IMAGE_LAYOUT_GENERAL, 1, &b,
                           VK_FILTER_LINEAR);
        }
    }

    void clear(Slot& s, const Image& t, const VkClearColorValue& c) {
        wait(s.list);
        VkImageSubresourceRange r{VK_IMAGE_ASPECT_COLOR_BIT, 0, 1, 0, 1};
        vkCmdClearColorImage(s.list, t.image, VK_IMAGE_LAYOUT_GENERAL, &c, 1, &r);
    }

    static int levels(int w, int h, int most = 9) {
        int n = 1;
        while (n < most && max(w, h) >> n)
            n++;
        return n;
    }

    Image& scratch(Slot& s, int w, int h, int levels = 1) {
        for (size_t i = 0; i < s.free.size(); i++)
            if (s.free[i]->w == w && s.free[i]->h == h && s.free[i]->levels == levels) {
                s.used.push_back(std::move(s.free[i]));
                s.free.erase(s.free.begin() + i);
                return *s.used.back();
            }
        s.used.push_back(std::make_unique<Image>(newImage(w, h, levels)));
        open(s.list, *s.used.back());
        return *s.used.back();
    }

    static int numbers(Slot& s, std::initializer_list<double> v) {
        int at = (int)s.U.size();
        for (double x : v)
            s.U.push_back((float)x);
        return at;
    }

    VkDescriptorSet newSet(Slot& s) {
        size_t pool = s.sets++ / SETS;
        if (pool == s.pools.size()) {
            VkDescriptorPoolSize n[] = {{VK_DESCRIPTOR_TYPE_STORAGE_IMAGE, SETS},
                                        {VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER, 2 * SETS},
                                        {VK_DESCRIPTOR_TYPE_STORAGE_BUFFER, 3 * SETS}};
            VkDescriptorPoolCreateInfo c{VK_STRUCTURE_TYPE_DESCRIPTOR_POOL_CREATE_INFO, 0, 0, SETS, 3, n};
            s.pools.push_back(0);
            ok(vkCreateDescriptorPool(device, &c, 0, &s.pools.back()), "making descriptors");
        }
        VkDescriptorSetAllocateInfo a{VK_STRUCTURE_TYPE_DESCRIPTOR_SET_ALLOCATE_INFO, 0, s.pools[pool], 1, &shape};
        VkDescriptorSet set;
        ok(vkAllocateDescriptorSets(device, &a, &set), "taking descriptors");
        return set;
    }

    void step(Slot& s, Mode mode, int at, const Image& target, Region box, const Image* source = 0,
              const Image* other = 0, bool transparent = true) {
        if (box.empty())
            return;
        VkDescriptorSet set = newSet(s);
        VkDescriptorImageInfo pictures[] = {
            {0, target.top, VK_IMAGE_LAYOUT_GENERAL},
            {transparent ? outside : inside, (source ? source : &blank)->all, VK_IMAGE_LAYOUT_GENERAL},
            {outside, (other ? other : &blank)->all, VK_IMAGE_LAYOUT_GENERAL}};
        VkDescriptorBufferInfo buffers[] = {{s.numbers.buffer, 0, VK_WHOLE_SIZE},
                                            {s.footage.buffer, 0, VK_WHOLE_SIZE},
                                            {s.result.buffer, 0, VK_WHOLE_SIZE}};
        VkWriteDescriptorSet w[6];
        for (uint32_t i = 0; i < 6; i++) {
            w[i] = {VK_STRUCTURE_TYPE_WRITE_DESCRIPTOR_SET, 0, set, i, 0, 1};
            w[i].descriptorType = i == 0  ? VK_DESCRIPTOR_TYPE_STORAGE_IMAGE
                                  : i < 3 ? VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER
                                          : VK_DESCRIPTOR_TYPE_STORAGE_BUFFER;
            if (i < 3)
                w[i].pImageInfo = pictures + i;
            else
                w[i].pBufferInfo = buffers + i - 3;
        }
        vkUpdateDescriptorSets(device, 6, w, 0, 0);
        const int constants[] = {mode, at, box.x0, box.y0, box.x1 - box.x0, box.y1 - box.y0};
        wait(s.list);
        vkCmdBindDescriptorSets(s.list, VK_PIPELINE_BIND_POINT_COMPUTE, layout, 0, 1, &set, 0, 0);
        vkCmdPushConstants(s.list, layout, VK_SHADER_STAGE_COMPUTE_BIT, 0, sizeof constants, constants);
        vkCmdDispatch(s.list, (constants[4] + 7) / 8, (constants[5] + 7) / 8, 1);
    }

    static Region whole(const Image& t) {
        return {0, 0, t.w, t.h};
    }

    // ------------------------------------------------------------ pictures and footage
    void begin(VkCommandBuffer list) {
        VkCommandBufferBeginInfo b{VK_STRUCTURE_TYPE_COMMAND_BUFFER_BEGIN_INFO, 0,
                                   VK_COMMAND_BUFFER_USAGE_ONE_TIME_SUBMIT_BIT};
        ok(vkBeginCommandBuffer(list, &b), "starting a list");
        vkCmdBindPipeline(list, VK_PIPELINE_BIND_POINT_COMPUTE, pipeline);
    }

    void send(VkCommandBuffer list, VkFence fence) {
        ok(vkEndCommandBuffer(list), "ending a list");
        VkSubmitInfo i{VK_STRUCTURE_TYPE_SUBMIT_INFO};
        i.commandBufferCount = 1;
        i.pCommandBuffers = &list;
        {
            std::lock_guard<std::mutex> l(queueLock);
            ok(vkQueueSubmit(queue, 1, &i, fence), "sending work");
        }
        ok(vkWaitForFences(device, 1, &fence, VK_TRUE, UINT64_MAX), "the graphics card's work");
        ok(vkResetFences(device, 1, &fence), "resetting a fence");
    }

    void newCommands(VkCommandPool& pool, VkCommandBuffer& list, VkFence& fence) {
        VkCommandPoolCreateInfo p{VK_STRUCTURE_TYPE_COMMAND_POOL_CREATE_INFO, 0, 0, family};
        ok(vkCreateCommandPool(device, &p, 0, &pool), "making a list");
        VkCommandBufferAllocateInfo a{VK_STRUCTURE_TYPE_COMMAND_BUFFER_ALLOCATE_INFO, 0, pool,
                                      VK_COMMAND_BUFFER_LEVEL_PRIMARY, 1};
        ok(vkAllocateCommandBuffers(device, &a, &list), "making a list");
        VkFenceCreateInfo f{VK_STRUCTURE_TYPE_FENCE_CREATE_INFO};
        ok(vkCreateFence(device, &f, 0, &fence), "making a fence");
    }

    // Does something small on its own, outside any frame.
    void now(const std::function<void(VkCommandBuffer)>& work) {
        VkCommandPool pool;
        VkCommandBuffer list;
        VkFence fence;
        newCommands(pool, list, fence);
        begin(list);
        work(list);
        send(list, fence);
        vkDestroyFence(device, fence, 0);
        vkDestroyCommandPool(device, pool, 0);
    }

    const Image& picture(const Pic& p) {
        std::lock_guard<std::mutex> l(picturesLock);
        auto& t = pictures[&p];
        if (t)
            return *t;
        t = std::make_unique<Image>(newImage(p.w, p.h, levels(p.w, p.h)));
        Buffer b = newBuffer(p.px.size() * 4);
        memcpy(b.data, p.px.data(), b.size);
        now([&](VkCommandBuffer list) {
            open(list, *t);
            VkBufferImageCopy c{};
            c.imageSubresource = {VK_IMAGE_ASPECT_COLOR_BIT, 0, 0, 1};
            c.imageExtent = {(uint32_t)p.w, (uint32_t)p.h, 1};
            vkCmdCopyBufferToImage(list, b.buffer, t->image, VK_IMAGE_LAYOUT_GENERAL, 1, &c);
            shrink(list, *t);
            wait(list);
        });
        drop(b);
        return *t;
    }

    static size_t bytes(const AVFrame* f) {
        return (size_t)((f->width + 3) & ~3) * f->height +
               2 * (size_t)((f->width / 2 + 4) & ~3) * ((f->height + 1) / 2);
    }

    const Image& picture(Slot& s, const AVFrame* f, const Video& v, int levels) {
        const Image& t = scratch(s, f->width, f->height, levels);
        int at = numbers(s, {0, 0, 0, 0, 0, (double)f->width, (double)f->height,
                             (double)(v.matrix == "601" && !f->opaque), (double)fullRange(f)});
        for (int i = 0; i < 3; i++) {
            int w = i ? (f->width + 1) / 2 : f->width, h = i ? (f->height + 1) / 2 : f->height, stride = (w + 3) & ~3;
            s.U[at + i] = (float)(s.footageUsed / 4);
            s.U[at + (i ? 4 : 3)] = (float)stride;
            for (int y = 0; y < h; y++)
                memcpy(s.footage.data + s.footageUsed + (size_t)y * stride, f->data[i] + (size_t)y * f->linesize[i], w);
            s.footageUsed += (size_t)stride * h;
        }
        step(s, FOOTAGE, at, t, whole(t));
        shrink(s.list, t);
        return t;
    }

    // ------------------------------------------------------------ filters
    const Image& blurred(Slot& s, const Image& t, double sigma) {
        const Image* small = &t;
        int k = 0;
        while (sigma > 4 && min(t.w, t.h) >> k > 8) {  // large blurs are made at a fraction of the size, as in cpu.cpp
            const Image& half = scratch(s, (small->w + 1) / 2, (small->h + 1) / 2);
            step(s, RESIZE, numbers(s, {2}), half, whole(half), small);
            small = &half;
            sigma /= 2;
            k++;
        }
        const Image &a = scratch(s, small->w, small->h), &b = scratch(s, small->w, small->h);
        step(s, BLUR, numbers(s, {sigma, 1, 0}), a, whole(a), small);
        step(s, BLUR, numbers(s, {sigma, 0, 1}), b, whole(b), &a);
        if (!k)
            return b;
        const Image& full = scratch(s, t.w, t.h);
        step(s, RESIZE, numbers(s, {1. / (1 << k)}), full, whole(full), &b);
        return full;
    }

    const Image& filtered(Slot& s, const Image& first, const vector<Filt>& filters) {
        const Image* t = &first;
        for (const Filt& f : filters) {
            const double* v = f.v;
            if (f.k == 'b') {
                if (v[0] >= .15)
                    t = &blurred(s, *t, v[0]);
                continue;
            }
            const Image* b = f.k == 's' && v[2] > .15 ? &blurred(s, *t, v[2]) : t;
            const Image& o = scratch(s, t->w, t->h);
            if (f.k == 'm')
                step(s, MATRIX, numbers(s, {v[0], v[1], v[2], v[3], v[4], v[5], v[6], v[7], v[8], v[9], v[10], v[11]}),
                     o, whole(o), t);
            else if (f.k == 'o')
                step(s, SCALE, numbers(s, {v[0]}), o, whole(o), t);
            else {
                double Y, U, V;
                yuv(v[3], v[4], v[5], Y, U, V);
                step(s, SHADOW, numbers(s, {v[0], v[1], Y / 255, U / 255, V / 255, v[6]}), o, whole(o), t, b);
            }
            t = &o;
        }
        return *t;
    }

    // ------------------------------------------------------------ layers
    static Region boundsOf(const Mat& m, const double* r, Region R) {
        double a, b, c, d;
        bounds(m, r[0], r[1], r[2], r[3], a, b, c, d);
        auto z = [](double v) { return max(-1e6, min(1e6, v)); };
        return {max(R.x0, (int)floor(z(a)) - 1), max(R.y0, (int)floor(z(b)) - 1), min(R.x1, (int)ceil(z(c)) + 1),
                min(R.y1, (int)ceil(z(d)) + 1)};
    }

    // Page coordinates to 0..1 across a picture of w by h.
    static Mat across(const Mat& m, double w, double h) {
        return mul({{1 / w, 0, 0, 0, 1 / h, 0, 0, 0, 1}}, inv(m));
    }

    struct Paint {
        Mode mode = LAYER;
        Mat m{{1, 0, 0, 0, 1, 0, 0, 0, 1}};  // page to source
        const Image* source = 0;
        int level = 0, blend = 0;
        bool transparent = false;
        const Image* mask = 0;
        Mat maskM{};
    };

    // Draws one layer. R is the part of the page the target shows, and box the part the layer can touch.
    void paint(Slot& s, const Image& target, Region R, Region box, const Op& o, const Paint& p) {
        const size_t at = s.U.size();
        s.U.resize(at + 32 + 28 * o.c.size(), 0.f);
        auto set = [&](size_t i, double v) { s.U[at + i] = (float)v; };
        set(0, o.alpha);
        set(1, p.blend);
        set(2, (double)o.c.size());
        set(3, R.x0);
        set(4, R.y0);
        for (int i = 0; i < 9; i++)
            set(5 + i, p.m.m[i]);
        set(14, p.level);
        if (p.mode == BOX) {
            double Y, U, V;
            yuv(o.rgb[0], o.rgb[1], o.rgb[2], Y, U, V);
            set(15, Y / 255);
            set(16, U / 255);
            set(17, V / 255);
        }
        if (p.mask) {
            set(18, 1);
            for (int i = 0; i < 9; i++)
                set(19 + i, p.maskM.m[i]);
        }
        for (size_t i = 0; i < o.c.size(); i++) {
            const Clip& c = o.c[i];
            const size_t b = 32 + 28 * i;
            if (c.k == 'p') {
                set(b, 2);
                set(b + 1, (double)s.U.size());
                set(b + 2, (double)(c.p.size() / 2));
                for (size_t k = 0; k + 1 < c.p.size(); k += 2) {
                    double x, y;
                    c.m.at(c.p[k], c.p[k + 1], x, y);
                    s.U.push_back((float)x);
                    s.U.push_back((float)y);
                }
                continue;
            }
            box = boundsOf(c.m, c.r, box);
            const double edges[] = {c.r[0], c.r[1], c.r[0] + c.r[2], c.r[1] + c.r[3]};
            if (c.m.axis()) {
                for (int k = 0; k < 4; k++) {
                    double v = edges[k] * c.m.m[k & 1 ? 4 : 0] + c.m.m[k & 1 ? 5 : 2];
                    set(b + 4 + k, fabs(v - round(v)) < 2e-3 ? round(v) : v);
                    set(b + 8 + 2 * k, c.q[2 * k] * c.m.m[0]);
                    set(b + 9 + 2 * k, c.q[2 * k + 1] * c.m.m[4]);
                }
            } else {
                Mat n = inv(c.m);
                set(b, 1);
                for (int k = 0; k < 4; k++)
                    set(b + 4 + k, edges[k]);
                for (int k = 0; k < 8; k++)
                    set(b + 8 + k, c.q[k]);
                for (int k = 0; k < 9; k++)
                    set(b + 16 + k, n.m[k]);
            }
        }
        step(s, p.mode, (int)at, target, {box.x0 - R.x0, box.y0 - R.y0, box.x1 - R.x0, box.y1 - R.y0}, p.source, p.mask,
             p.transparent);
    }

    void drawPicture(Slot& s, const Image& T, Region R, const Op& o) {
        const Pic& pic = *S.pics[o.id];
        Mat m = o.m;
        int tx, ty;
        if (m.affine() && fabs(m.m[0] - 1) < 2e-5 && fabs(m.m[4] - 1) < 2e-5 && fabs(m.m[1]) < 2e-5 &&
            fabs(m.m[3]) < 2e-5 && ::whole(m.m[2], tx) && ::whole(m.m[5], ty))
            m = {{1, 0, (double)tx, 0, 1, (double)ty, 0, 0, 1}};
        const double r[] = {0, 0, (double)pic.w, (double)pic.h};
        Paint p;
        p.source = &picture(pic);
        p.m = across(m, pic.w, pic.h);
        p.level = min(p.source->levels - 1, levelFor(scaleOf(m, pic.w / 2., pic.h / 2.)));
        p.transparent = true;
        paint(s, T, R, boundsOf(m, r, R), o, p);
    }

    void drawFootage(Slot& s, const Image& T, Region R, const Op& o, const AVFrame* f) {
        const int rot = S.vids[o.id].rot;
        const Mat turn = rot == 90    ? Mat{{0, -1, 1, 1, 0, 0, 0, 0, 1}}
                         : rot == 180 ? Mat{{-1, 0, 1, 0, -1, 1, 0, 0, 1}}
                         : rot == 270 ? Mat{{0, 1, 0, -1, 0, 1, 0, 0, 1}}
                                      : Mat{{1, 0, 0, 0, 1, 0, 0, 0, 1}};
        const Mat m = mul(o.m, mul({{o.r[2], 0, o.r[0], 0, o.r[3], o.r[1], 0, 0, 1}}, turn));
        const double w = f->width, h = f->height;
        const int most = levels(f->width, f->height),
                  level = min(most - 1, levelFor(scaleOf(mul(m, {{1 / w, 0, 0, 0, 1 / h, 0, 0, 0, 1}}), w / 2, h / 2)));
        Paint p;
        p.source = &picture(s, f, S.vids[o.id], level + 1);
        p.m = inv(m);
        p.level = level;
        paint(s, T, R, boundsOf(o.m, o.r, R), o, p);
    }

    void drawBackdrop(Slot& s, const Image& T, Region R, const Op& o) {
        Region b = R;
        for (const Clip& c : o.c)
            if (c.k == 'r')
                b = boundsOf(c.m, c.r, b);
        b = {max(R.x0, b.x0 + 1), max(R.y0, b.y0 + 1), min(R.x1, b.x1 - 1), min(R.y1, b.y1 - 1)};
        if (b.empty())
            return;
        double sigma = 0;
        for (const Filt& f : o.f)
            if (f.k == 'b')
                sigma += f.v[0];
        const int margin = (int)ceil(3 * sigma), w = b.x1 - b.x0, h = b.y1 - b.y0;
        const Image& t = scratch(s, w + 2 * margin, h + 2 * margin);
        step(s, MIRROR,
             numbers(s, {(double)margin, (double)(b.x0 - R.x0), (double)(b.y0 - R.y0), (double)w, (double)h}), t,
             whole(t), &T);
        Paint p;
        p.source = &filtered(s, t, o.f);
        p.m = across({{1, 0, (double)(b.x0 - margin), 0, 1, (double)(b.y0 - margin), 0, 0, 1}}, t.w, t.h);
        paint(s, T, R, b, o, p);
    }

    void drawGroup(Slot& s, const Job& j, const Image& T, Region R, const Op& o) {
        const int margin = (int)ceil(filterPad(o.f));
        const Region b = opBounds(o.kids, {R.x0 - margin, R.y0 - margin, R.x1 + margin, R.y1 + margin});
        if (b.empty())
            return;
        const Region G{b.x0 - margin, b.y0 - margin, b.x1 + margin, b.y1 + margin};
        const Image& t = scratch(s, G.x1 - G.x0, G.y1 - G.y0);
        clear(s, t, {});
        draw(s, j, t, G, o.kids);
        Paint p;
        p.source = &filtered(s, t, o.f);
        p.m = across({{1, 0, (double)G.x0, 0, 1, (double)G.y0, 0, 0, 1}}, t.w, t.h);
        p.blend = blendId(o.blend) + 1;
        p.transparent = true;
        if (o.mask >= 0) {
            const Pic& m = *S.pics[o.mask];
            p.mask = &picture(m);
            p.maskM = across(o.mm, m.w, m.h);
        }
        paint(s, T, R, {max(R.x0, G.x0), max(R.y0, G.y0), min(R.x1, G.x1), min(R.y1, G.y1)}, o, p);
    }

    void draw(Slot& s, const Job& j, const Image& T, Region R, const vector<Op>& ops, size_t from = 0) {
        for (size_t i = from; i < ops.size(); i++) {
            const Op& o = ops[i];
            if (o.k == 'P')
                drawPicture(s, T, R, o);
            else if (o.k == 'B') {
                Paint p;
                p.mode = BOX;
                paint(s, T, R, boundsOf(o.m, o.r, R), o, p);
            } else if (o.k == 'V') {
                if (const AVFrame* f = foot(j, o))
                    drawFootage(s, T, R, o, f);
            } else if (o.k == 'D')
                drawBackdrop(s, T, R, o);
            else if (o.k == 'G')
                drawGroup(s, j, T, R, o);
        }
    }

    // Each use of a piece of footage is copied to the card on its own.
    static size_t footageIn(const Job& j, const vector<Op>& ops) {
        size_t n = 0;
        for (const Op& o : ops) {
            if (const AVFrame* f = o.k == 'V' ? foot(j, o) : 0)
                n += bytes(f);
            n += footageIn(j, o.kids);
        }
        return n;
    }

    Slot* newSlot() {
        Slot* s = new Slot;
        newCommands(s->commands, s->list, s->fence);
        s->numbers = newBuffer(NUMBERS * 4);
        s->footage = newBuffer(4096);
        s->result = newBuffer((size_t)((S.w + 7) & ~7) * S.h * 3 / 2, true);
        return s;
    }

    static int rank(VkPhysicalDeviceType t) {
        return t == VK_PHYSICAL_DEVICE_TYPE_DISCRETE_GPU     ? 3
               : t == VK_PHYSICAL_DEVICE_TYPE_INTEGRATED_GPU ? 2
               : t == VK_PHYSICAL_DEVICE_TYPE_CPU            ? 0
                                                             : 1;
    }

  public:
    Vulkan() {
        VkApplicationInfo app{VK_STRUCTURE_TYPE_APPLICATION_INFO, 0, "vilo-render", 1, 0, 0, VK_API_VERSION_1_1};
        VkInstanceCreateInfo ic{VK_STRUCTURE_TYPE_INSTANCE_CREATE_INFO, 0, 0, &app};
        ok(vkCreateInstance(&ic, 0, &instance), "starting");
        uint32_t n = 0;
        vkEnumeratePhysicalDevices(instance, &n, 0);
        vector<VkPhysicalDevice> cards(n);
        vkEnumeratePhysicalDevices(instance, &n, cards.data());
        int best = -1;
        for (VkPhysicalDevice c : cards) {
            VkPhysicalDeviceProperties p;
            vkGetPhysicalDeviceProperties(c, &p);
            uint32_t m = 0;
            vkGetPhysicalDeviceQueueFamilyProperties(c, &m, 0);
            vector<VkQueueFamilyProperties> q(m);
            vkGetPhysicalDeviceQueueFamilyProperties(c, &m, q.data());
            const VkQueueFlags need = VK_QUEUE_GRAPHICS_BIT | VK_QUEUE_COMPUTE_BIT;  // graphics is for making mips
            for (uint32_t i = 0; i < m; i++)
                if ((q[i].queueFlags & need) == need && rank(p.deviceType) > best) {
                    best = rank(p.deviceType);
                    card = c;
                    family = i;
                    about = p;
                }
        }
        if (!card)
            die("Vulkan: no graphics card was found");
        vkGetPhysicalDeviceMemoryProperties(card, &memories);
        const float one = 1;
        VkDeviceQueueCreateInfo qc{VK_STRUCTURE_TYPE_DEVICE_QUEUE_CREATE_INFO, 0, 0, family, 1, &one};
        VkDeviceCreateInfo dc{VK_STRUCTURE_TYPE_DEVICE_CREATE_INFO, 0, 0, 1, &qc};
        ok(vkCreateDevice(card, &dc, 0, &device), "opening the graphics card");
        vkGetDeviceQueue(device, family, 0, &queue);

        VkSamplerCreateInfo sc{VK_STRUCTURE_TYPE_SAMPLER_CREATE_INFO};
        sc.magFilter = sc.minFilter = VK_FILTER_LINEAR;
        sc.mipmapMode = VK_SAMPLER_MIPMAP_MODE_NEAREST;
        sc.maxLod = VK_LOD_CLAMP_NONE;
        sc.borderColor = VK_BORDER_COLOR_FLOAT_TRANSPARENT_BLACK;
        sc.addressModeU = sc.addressModeV = sc.addressModeW = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_BORDER;
        ok(vkCreateSampler(device, &sc, 0, &outside), "making a sampler");
        sc.addressModeU = sc.addressModeV = sc.addressModeW = VK_SAMPLER_ADDRESS_MODE_CLAMP_TO_EDGE;
        ok(vkCreateSampler(device, &sc, 0, &inside), "making a sampler");

        VkDescriptorSetLayoutBinding b[6];
        for (uint32_t i = 0; i < 6; i++)
            b[i] = {i,
                    i == 0  ? VK_DESCRIPTOR_TYPE_STORAGE_IMAGE
                    : i < 3 ? VK_DESCRIPTOR_TYPE_COMBINED_IMAGE_SAMPLER
                            : VK_DESCRIPTOR_TYPE_STORAGE_BUFFER,
                    1, VK_SHADER_STAGE_COMPUTE_BIT, 0};
        VkDescriptorSetLayoutCreateInfo lc{VK_STRUCTURE_TYPE_DESCRIPTOR_SET_LAYOUT_CREATE_INFO, 0, 0, 6, b};
        ok(vkCreateDescriptorSetLayout(device, &lc, 0, &shape), "making a layout");
        VkPushConstantRange pr{VK_SHADER_STAGE_COMPUTE_BIT, 0, 24};
        VkPipelineLayoutCreateInfo pl{VK_STRUCTURE_TYPE_PIPELINE_LAYOUT_CREATE_INFO, 0, 0, 1, &shape, 1, &pr};
        ok(vkCreatePipelineLayout(device, &pl, 0, &layout), "making a layout");
        VkShaderModuleCreateInfo mc{VK_STRUCTURE_TYPE_SHADER_MODULE_CREATE_INFO, 0, 0, sizeof vulkanShader,
                                    vulkanShader};
        VkShaderModule module;
        ok(vkCreateShaderModule(device, &mc, 0, &module), "loading the shader");
        VkComputePipelineCreateInfo pc{VK_STRUCTURE_TYPE_COMPUTE_PIPELINE_CREATE_INFO};
        pc.stage = {
            VK_STRUCTURE_TYPE_PIPELINE_SHADER_STAGE_CREATE_INFO, 0, 0, VK_SHADER_STAGE_COMPUTE_BIT, module, "main"};
        pc.layout = layout;
        ok(vkCreateComputePipelines(device, 0, 1, &pc, 0, &pipeline), "preparing the shader");
        vkDestroyShaderModule(device, module, 0);
        blank = newImage(1, 1);
        now([&](VkCommandBuffer list) { open(list, blank); });
    }

    const char* name() const {
        return about.deviceName;
    }

    bool software() const {
        return about.deviceType == VK_PHYSICAL_DEVICE_TYPE_CPU;
    }

    void forget(const Pic& p) {
        std::lock_guard<std::mutex> l(picturesLock);
        auto i = pictures.find(&p);
        if (i == pictures.end())
            return;
        drop(*i->second);
        pictures.erase(i);
    }

    AVFrame* compose(const Job& j, size_t from) {
        static thread_local Slot* own = 0;  // kept until the program ends
        if (!own)
            own = newSlot();
        Slot& s = *own;
        const size_t need = footageIn(j, j.f->ops);
        if (need > s.footage.size) {
            drop(s.footage);
            s.footage = newBuffer(need);
        }
        s.footageUsed = s.sets = 0;
        s.U.clear();
        for (VkDescriptorPool p : s.pools)
            ok(vkResetDescriptorPool(device, p, 0), "resetting descriptors");
        ok(vkResetCommandPool(device, s.commands, 0), "resetting a list");
        begin(s.list);

        const Image& T = scratch(s, S.w, S.h);
        double Y, U, V;
        yuv(S.bg[0], S.bg[1], S.bg[2], Y, U, V);
        clear(s, T, {{(float)(Y / 255), (float)(U / 255), (float)(V / 255), 1}});
        const Region page{0, 0, S.w, S.h};
        if (j.f->full >= 0) {
            Op o;
            o.k = 'P';
            o.id = j.f->full;
            o.m = {{1, 0, 0, 0, 1, 0, 0, 0, 1}};
            drawPicture(s, T, page, o);
        } else
            draw(s, j, T, page, j.f->ops, from);
        const int stride = (S.w + 7) & ~7;
        step(s, RESULT, numbers(s, {(double)stride, (double)S.h}), blank, {0, 0, stride / 8, S.h / 2}, &T);
        wait(s.list);
        if (s.U.size() > NUMBERS)
            die("Vulkan: this frame has too many details");
        memcpy(s.numbers.data, s.U.data(), s.U.size() * 4);
        send(s.list, s.fence);

        AVFrame* out = newFrame();
        const u8* from8 = s.result.data;
        for (int i = 0; i < 3; i++) {
            const int w = i ? S.w / 2 : S.w, h = i ? S.h / 2 : S.h, line = i ? stride / 2 : stride;
            for (int y = 0; y < h; y++)
                memcpy(out->data[i] + (size_t)y * out->linesize[i], from8 + (size_t)y * line, w);
            from8 += (size_t)line * h;
        }
        for (size_t i = s.free.size(); i-- > 0;)  // sizes that are no longer needed
            if (++s.free[i]->idle > 8) {
                drop(*s.free[i]);
                s.free.erase(s.free.begin() + i);
            }
        for (auto& t : s.used) {
            t->idle = 0;
            s.free.push_back(std::move(t));
        }
        s.used.clear();
        return out;
    }
};

static Vulkan* card = 0;
