'use strict';

/**
 * Spine 渲染器（同时支持 4.1 与 4.3 两套 runtime）
 *
 * 为什么需要两套：
 *   官方从 4.2 起改了二进制数据格式，4.3 的 runtime 读 4.1 的 .skel 会抛
 *   "Bone name must not be null" 这种完全看不出原因的错。所以按模型版本号挑 runtime。
 *
 * 为什么不能直接 <script> 加载：
 *   两个版本的 iife 都定义全局 `spine`，后加载的会覆盖前一个，
 *   已创建的 skeleton 实例和 runtime 类对不上就会崩。
 *   这里用 fetch 取源码 + new Function 包一层作用域，拿到各自独立的命名空间。
 *
 * 另外三个老坑：
 *  1. Spine 世界坐标 Y 向上、Canvas 向下，必须 scale(s, -s) 翻转，否则角色倒立。
 *  2. atlas 里的贴图名是相对 atlas 自身的，AssetManager 必须带 pathPrefix，
 *     否则贴图去项目根目录找，渲染成白块。
 *  3. atlas 头里的 `pma:true` 不能忽略：贴图 RGB 已经预乘过 alpha，
 *     而 Canvas2D 合成时会再乘一次，所有羽化边缘都会压成一圈深色硬边。
 *     见 toStraightAlpha()。
 */

const RUNTIME_PATHS = {
  '41': 'node_modules/spine-canvas-41/dist/iife/spine-canvas.min.js',
  '43': 'node_modules/@esotericsoftware/spine-canvas/dist/iife/spine-canvas.min.js',
};

const runtimeCache = new Map();

async function loadSpineRuntime(key) {
  const k = RUNTIME_PATHS[key] ? key : '43';
  if (runtimeCache.has(k)) return runtimeCache.get(k);

  const url = window.petAPI.assetUrl(RUNTIME_PATHS[k]);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Spine ${k} 运行时加载失败 (${res.status})`);
  const code = await res.text();

  // 包进函数作用域：iife 里的 `var spine` 变成局部变量，两个版本互不干扰
  const factory = new Function(`${code}\n;return spine;`);
  const ns = factory();
  if (!ns || !ns.SkeletonRenderer) throw new Error('Spine 运行时初始化失败');

  runtimeCache.set(k, ns);
  return ns;
}

function baseName(p) {
  return String(p).split('/').pop();
}

/**
 * 把预乘 alpha（PMA）的贴图还原成直通 alpha。
 *
 * 这批模型导出时开了预乘：半透明像素的 RGB 里已经乘过 alpha。
 * 比如嘴巴补丁的羽化边缘，alpha=78 的像素存的是 RGB≈74（而不是 240）。
 * atlas 文件头上写的就是 `pma:true`。
 *
 * 但 Canvas2D 不吃这一套：drawImage 一律按"直通 alpha"理解，合成时再乘一次 alpha。
 * 于是每个半透明像素都被压暗一遍，而且 alpha 越低压得越狠 ——
 * 所有羽化过渡（脸部补丁、嘴、镜框、发梢、腮红）都会浮出一圈深色硬边。
 * 用户看到的"嘴上、眼上一堆圈圈"就是这么来的，跟三角形接缝是两回事。
 *
 * 这里手动除回去。之后 drawImage 再乘的那一次正好还原成原图的预乘值，混合就对了。
 * 实测：做完这步，脸上一圈多余的轮廓完全消失，和模型自带的官方预览图一致。
 *
 * 只处理 0 < alpha < 255 的像素；全透明和全不透明的像素本来就没错，跳过省时间。
 */
function toStraightAlpha(bitmap) {
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0);

  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3];
    if (a === 0 || a === 255) continue;
    const k = 255 / a;
    // 反向乘回去可能略微超过 255（原图量化误差），夹一下
    d[i] = Math.min(255, d[i] * k);
    d[i + 1] = Math.min(255, d[i + 1] * k);
    d[i + 2] = Math.min(255, d[i + 2] * k);
  }
  ctx.putImageData(img, 0, 0);
  return canvas;
}

// 超采样倍率。
//
// 线条的成因：SkeletonRenderer.drawTriangles 是逐三角形 `clip()` + `drawImage()`，
// 相邻三角形共享的那条边会被两边各画一次，每次都只有约 50% 的覆盖率。
// 画在透明画布上时 alpha 合成是 a + a(1-a) = 0.75 而不是 1，
// 于是接缝处混进 25% 的背景色 —— 深色角色上就显成一张浅色网格。
//
// 真正的修法在下面的 makeRendererClass（让三角形重叠）；
// 超采样在这里负责收尾：把剩下的亚像素级不齐抹平，同时让轮廓更顺。
// 单靠超采样不够 —— 残留误差只按 1/倍率 线性下降，
// 以 4 倍渲染为收敛参考、按角色内部像素统计，2 倍时仍有 3.1% 的像素偏差超过 6 个亮度单位。
const SUPERSAMPLE = 2;
// 缓冲像素预算：窗口拉大或高 dpr 时自动降级倍率，别让一块离屏画布把帧率吃掉。
const SS_MAX_PIXELS = 4.2e6;

// 每个三角形的裁剪多边形往外推的距离（CSS 像素，与超采样倍率无关）。
//
// 为什么必须是 CSS 像素而不是缓冲像素：按缓冲像素给的话，倍率一变外扩量就跟着变，
// 2 倍和 4 倍渲染出来的角色轮廓粗细会差一倍，调倍率等于改画风。
// 按 CSS 像素折算，不管几倍超采样、什么 dpr，角色胖出来的都是这 0.45px。
//
// 0.45 这个值的依据：相邻两条裁剪边的抗锯齿渐变各占约 1 个设备像素、以边界为中心，
// 两边各外推 0.45 CSS 像素后，公共边两侧都会出现一条满覆盖的重叠带，
// 原来那条 alpha 只有 0.75 的缝就被整个盖住了。
const GROW_CSS = 0.45;

/**
 * 求顶点沿外法线方向膨胀后的坐标（标准斜接算法）。
 * a、b 是同一三角形的另外两个顶点。
 *
 * 位移量 = d / sin(θ/2)：夹角越尖，顶点要沿角平分线走得越远，
 * 才能让两条边都恰好外移 d。尖角处 sin 趋于 0 会飞出天际，所以封个顶。
 */
function pushOut(px, py, ax, ay, bx, by, d) {
  let ux = ax - px, uy = ay - py;
  let vx = bx - px, vy = by - py;
  const ul = Math.hypot(ux, uy) || 1;
  const vl = Math.hypot(vx, vy) || 1;
  ux /= ul; uy /= ul;
  vx /= vl; vy /= vl;

  // 三角形是凸的，两条邻边方向之和必定指向内部，取反即外侧
  const sx = ux + vx, sy = uy + vy;
  const sl = Math.hypot(sx, sy);
  if (sl < 1e-6) return [px, py];          // 退化三角形，别动

  const sep = Math.hypot(ux - vx, uy - vy); // = 2·sin(θ/2)
  const miter = sep > 0.2 ? 2 / sep : 10;   // 1/sin(θ/2)，尖角封顶 10
  const k = (-d * Math.min(miter, 10)) / sl;
  return [px + sx * k, py + sy * k];
}

/**
 * 包装 SkeletonRenderer，只改 drawTriangle。
 *
 * 原实现逐三角形 clip 后整张贴图画一遍。相邻三角形共享的边被各自抗锯齿裁剪一次，
 * 覆盖率各约 50%，叠起来 alpha 只有 0.75，于是背景从缝里透出来 25% —— 就是那张网格。
 *
 * 修法：a..f 纹理映射矩阵照旧用**原始**顶点算，一行都不改；
 * 只把送去 clip() 的多边形往外推 GROW_CSS。
 * 这跟之前失败过的"移动顶点"是两回事：那版把顶点挪了，a..f 跟着变，UV 就漂了。
 *
 * 两个版本的 runtime 这段算法逐字相同（4.3 只多了 width-1 和除零保护），
 * 所以一份覆写能同时覆盖 4.1 和 4.3，uvInset 用来对齐那 1 像素的差别。
 */
function makeRendererClass(S) {
  return class SeamFreeRenderer extends S.SkeletonRenderer {
    constructor(ctx) {
      super(ctx);
      this.grow = 0;      // 世界单位，绘制前由 SpinePet 按当前缩放换算
      this.uvInset = 0;   // 4.3 用 width-1，4.1 用 width
    }

    drawTriangle(img, x0, y0, u0, v0, x1, y1, u1, v1, x2, y2, u2, v2) {
      const ctx = this.ctx;
      const tw = img.width - this.uvInset;
      const th = img.height - this.uvInset;

      const tu0 = u0 * tw, tv0 = v0 * th;
      const tu1 = u1 * tw, tv1 = v1 * th;
      const tu2 = u2 * tw, tv2 = v2 * th;

      const ex1 = x1 - x0, ey1 = y1 - y0;
      const ex2 = x2 - x0, ey2 = y2 - y0;
      const du1 = tu1 - tu0, dv1 = tv1 - tv0;
      const du2 = tu2 - tu0, dv2 = tv2 - tv0;

      const det0 = du1 * dv2 - du2 * dv1;
      if (!det0) return;
      const det = 1 / det0;

      const a = (dv2 * ex1 - dv1 * ex2) * det;
      const b = (dv2 * ey1 - dv1 * ey2) * det;
      const c = (du1 * ex2 - du2 * ex1) * det;
      const d = (du1 * ey2 - du2 * ey1) * det;
      const e = x0 - a * tu0 - c * tv0;
      const f = y0 - b * tu0 - d * tv0;

      let p0x = x0, p0y = y0, p1x = x1, p1y = y1, p2x = x2, p2y = y2;
      const g = this.grow;
      if (g > 0) {
        [p0x, p0y] = pushOut(x0, y0, x1, y1, x2, y2, g);
        [p1x, p1y] = pushOut(x1, y1, x0, y0, x2, y2, g);
        [p2x, p2y] = pushOut(x2, y2, x0, y0, x1, y1, g);
      }

      ctx.beginPath();
      ctx.moveTo(p0x, p0y);
      ctx.lineTo(p1x, p1y);
      ctx.lineTo(p2x, p2y);
      ctx.closePath();
      ctx.save();
      ctx.transform(a, b, c, d, e, f);
      ctx.clip();
      ctx.drawImage(img, 0, 0);
      ctx.restore();
    }
  };
}

class SpinePet {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.dpr = window.devicePixelRatio || 1;
    this.w = 0;
    this.h = 0;
    this.t = 0;

    this.S = null;              // 当前使用的 spine 命名空间
    this.renderer = null;
    this.skeleton = null;
    this.state = null;
    this.skeletonData = null;
    this.animations = [];
    this.bounds = null;

    // 贴图资源：换模型时必须主动放掉。一张 2048² 的贴图就是 16MB，
    // 只把引用置空的话要等 GC，来回切几次模型内存就顶上去了。
    this.atlas = null;
    this.textures = [];

    this.buffer = null;         // 超采样离屏画布
    this.bctx = null;
    this.ss = 1;                // 当前生效的超采样倍率

    this.glr = null;            // WebGL 光栅化器
    this.useGL = false;
  }

  async load(modelInfo) {
    const runtimeKey = modelInfo.runtime || '43';
    const S = await loadSpineRuntime(runtimeKey);
    this.S = S;

    // WebGL 光栅化：逐三角形裁剪在 Canvas2D 上必然留下共享边的缝，
    // 详见 spineGL.js 顶部的推导。初始化失败就回退到原来的 Canvas2D 路径。
    this.glr = (!window.__noGL && window.SpineGL) ? new window.SpineGL(S) : null;
    this.useGL = !!(this.glr && this.glr.ok);
    if (this.glr && !this.glr.ok) {
      this.glr = null;
      this.useGL = false;
    }

    const dir = modelInfo.dir.split('/').map(encodeURIComponent).join('/');
    const prefix = `pet://local/${dir}/`;

    const atlasFile = baseName(modelInfo.atlas);
    const dataFile = baseName(modelInfo.file);

    // ---- 1. 贴图集 + 贴图
    // 这里没有用 spine 的 AssetManager：它内部用 `new Image()` 并设 crossOrigin="anonymous"，
    // 在 file:// 页面加载 pet:// 资源时这层 CORS 握手不可靠，失败后还会被静默吞掉，
    // 表现就是"模型加载成功但画面全空"。改用 fetch + createImageBitmap，行为和错误都清晰。
    const atlasRes = await fetch(prefix + atlasFile);
    if (!atlasRes.ok) throw new Error(`atlas 加载失败 (${atlasRes.status}): ${atlasFile}`);
    const atlas = new S.TextureAtlas(await atlasRes.text());
    this.atlas = atlas;

    for (const page of atlas.pages) {
      const imgRes = await fetch(prefix + page.name);
      if (!imgRes.ok) throw new Error(`贴图加载失败 (${imgRes.status}): ${page.name}`);
      const blob = await imgRes.blob();
      const bitmap = await createImageBitmap(blob, { premultiplyAlpha: 'none' });
      // atlas 头里写了 pma:true 才需要反预乘；普通贴图原样用，别改它的颜色。
      // 走 WebGL 时不用反预乘 —— 着色器按预乘采样，反而少了一趟全图 getImageData。
      const image = (page.pma && !this.useGL) ? toStraightAlpha(bitmap) : bitmap;
      const texture = new S.CanvasTexture(image);
      this.textures.push(texture);
      page.setTexture(texture);
      if (this.useGL) this.glr.preparePage(page);
      if (image !== bitmap) bitmap.close();
    }

    // ---- 2. 骨架数据
    const dataRes = await fetch(prefix + dataFile);
    if (!dataRes.ok) throw new Error(`骨架数据加载失败 (${dataRes.status}): ${dataFile}`);
    const data = modelInfo.binary
      ? new Uint8Array(await dataRes.arrayBuffer())
      : await dataRes.text();

    const atlasLoader = new S.AtlasAttachmentLoader(atlas);
    const reader = modelInfo.binary
      ? new S.SkeletonBinary(atlasLoader)
      : new S.SkeletonJson(atlasLoader);

    this.skeletonData = reader.readSkeletonData(data);
    this.skeleton = new S.Skeleton(this.skeletonData);

    const stateData = new S.AnimationStateData(this.skeletonData);
    stateData.defaultMix = 0.22;
    this.state = new S.AnimationState(stateData);

    this.animations = (this.skeletonData.animations || []).map((a) => a.name);

    // 摆放默认姿势后再量尺寸
    this.skeleton.setToSetupPose();
    this.skeleton.updateWorldTransform();

    const offset = new S.Vector2();
    const size = new S.Vector2();
    this.skeleton.getBounds(offset, size, []);
    this.offset = offset;
    this.size = { x: size.x || 1, y: size.y || 1 };

    // 兜底路径才需要离屏缓冲和 Canvas2D 渲染器；WebGL 走的是直出。
    if (!this.useGL) {
      // 先把离屏缓冲建好再创建渲染器：渲染器构造时就把 ctx 存下了，
      // 后面 resize() 改的是 buffer.width/height，context 对象本身不变，引用一直有效。
      this._syncBuffer();
      const RendererClass = makeRendererClass(S);
      this.renderer = new RendererClass(this.bctx);
      // 必须开三角形渲染：默认的 drawImages 只画 RegionAttachment，
      // 带网格变形（MeshAttachment）的角色会被整片跳过，表现为"加载成功但画面全空"。
      this.renderer.triangleRendering = true;
      // 4.3 的 drawTriangle 用 img.width-1 算 UV 基准，4.1 用 img.width。
      // 差 1 个纹素在 1024 的图集上约等于半个屏幕像素，不跟着走的话
      // 相邻三角形各自的纹理会在公共边上错开半像素，等于白改。
      this.renderer.uvInset = (RUNTIME_PATHS[modelInfo.runtime] ? modelInfo.runtime : '43') === '43' ? 1 : 0;
    }

    this._playIdle();
    this.resize();
    return true;
  }

  _pickIdle() {
    const names = this.animations;
    if (!names.length) return null;
    const prefer = [/^idle$/i, /idle/i, /^wait$/i, /stand/i, /breath/i, /loop/i];
    for (const re of prefer) {
      const hit = names.find((n) => re.test(n));
      if (hit) return hit;
    }
    return names[0];
  }

  _playIdle() {
    const idle = this._pickIdle();
    if (!idle || !this.state) return;
    this.state.setAnimation(0, idle, true);
  }

  /**
   * 按当前尺寸重建离屏缓冲。
   * ss 会按像素预算收敛：窗口放大到 200% 再配上 1.5 的 dpr，2 倍缓冲能到 8M 像素，
   * 每帧 clear + 降采样那样就太重了，所以宁可让倍率退到 1.5 也不能卡。
   */
  _syncBuffer() {
    const dpr = this.dpr || 1;
    const w = this.w || 1;
    const h = this.h || 1;

    let ss = SUPERSAMPLE;
    while (ss > 1 && w * dpr * ss * h * dpr * ss > SS_MAX_PIXELS) {
      ss = Math.max(1, Math.round((ss - 0.25) * 4) / 4);
      if (ss === 1) break;
    }
    this.ss = ss;

    if (!this.buffer) {
      this.buffer = document.createElement('canvas');
      this.bctx = this.buffer.getContext('2d');
    }

    const bw = Math.max(1, Math.round(w * dpr * ss));
    const bh = Math.max(1, Math.round(h * dpr * ss));
    if (this.buffer.width !== bw || this.buffer.height !== bh) {
      this.buffer.width = bw;
      this.buffer.height = bh;
    }
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.w = rect.width;
    this.h = rect.height;
    this.canvas.width = Math.round(rect.width * this.dpr);
    this.canvas.height = Math.round(rect.height * this.dpr);
    if (this.useGL) this.glr.setSize(this.w, this.h, this.dpr);
    else this._syncBuffer();
    this.layout();
  }

  layout() {
    if (!this.size || !this.w) return;
    const padBottom = this.h * 0.04;
    const s = Math.min((this.w * 0.84) / this.size.x, (this.h * 0.82) / this.size.y);
    this.scaleFactor = s;
    this.footY = this.h - padBottom;

    // 屏幕包围盒（Y 翻转后）
    const bw = this.size.x * s;
    const bh = this.size.y * s;
    this.bounds = {
      x: (this.w - bw) / 2 - bw * 0.02,
      y: this.footY - bh,
      w: bw,
      h: bh,
    };
  }

  react(kind = 'tap') {
    if (!this.state || !this.animations.length) return;

    const idle = this._pickIdle();
    const pool = this.animations.filter((n) => n !== idle);
    if (!pool.length) {
      this.state.setAnimation(1, this.animations[0], false);
      this.state.addEmptyAnimation(1, 0.2, 0);
      return;
    }

    const prefer = kind === 'tap'
      ? [/tap/i, /click/i, /jump/i, /happy/i, /wave/i, /attack/i, /fun/i]
      : [/surprise/i, /idle/i];

    let pick = null;
    for (const re of prefer) {
      pick = pool.find((n) => re.test(n));
      if (pick) break;
    }
    if (!pick) pick = pool[Math.floor(Math.random() * pool.length)];

    // 放在 1 号轨道，播完自动回到 0 号轨道的循环动画
    this.state.setAnimation(1, pick, false);
    this.state.addEmptyAnimation(1, 0.25, 0);
  }

  update(dt) {
    this.t += dt;
    if (!this.state || !this.skeleton) return;

    this.state.update(dt);
    this.state.apply(this.skeleton);
    this.skeleton.updateWorldTransform();

    // 整体轻微左右摇摆，给点活气（纯待机动作，不跟鼠标）
    this.sway = Math.sin(this.t * 1.2) * 0.006;
  }

  draw() {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    if (!this.skeleton || !this.scaleFactor) return;

    const s = this.scaleFactor;
    const cx = this.offset.x + this.size.x / 2;
    const sway = this.sway || 0;

    // ---- WebGL 直出：像素中心唯一归属，共享边没有二次混合
    if (this.useGL) {
      const c = Math.cos(sway), sn = Math.sin(sway);
      const mat = window.spineMul2d(
        [1, 0, 0, 1, this.w / 2, this.footY],
        window.spineMul2d(
          [c, sn, -sn, c, 0, 0],
          window.spineMul2d([s, 0, 0, -s, 0, 0], [1, 0, 0, 1, -cx, -this.offset.y])
        )
      );
      this.glr.draw(this.skeleton, mat, this.skeleton.color);
      // GL 画布是 dpr 倍大小，这里按 CSS 尺寸贴回来，正好 1:1 不重采样
      ctx.drawImage(this.glr.canvas, 0, 0, this.w, this.h);
      return;
    }

    if (!this.renderer) return;

    const buf = this.buffer;
    const bctx = this.bctx;
    const k = this.dpr * (this.ss || 1);

    // 1) 先画进超采样缓冲
    bctx.setTransform(1, 0, 0, 1, 0, 0);
    bctx.clearRect(0, 0, buf.width, buf.height);
    bctx.setTransform(k, 0, 0, k, 0, 0);

    bctx.save();
    // 脚底锚点 + Y 轴翻转
    bctx.translate(this.w / 2, this.footY);
    bctx.rotate(this.sway || 0);
    bctx.scale(s, -s);
    bctx.translate(-cx, -this.offset.y);
    // 裁剪多边形往外推的量要按世界单位给：三角形的顶点是世界坐标，
    // 到屏幕 CSS 像素之间只隔着一层 |s|。
    this.renderer.grow = GROW_CSS / (Math.abs(s) || 1);
    this.renderer.draw(this.skeleton);
    bctx.restore();

    // 2) 整体缩回可见画布。接缝那半个像素的 alpha 残缺在 2:1 降采样里被摊平。
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(buf, 0, 0, buf.width, buf.height, 0, 0, this.w, this.h);
  }

  hitTest(x, y) {
    const b = this.bounds;
    if (!b) return false;
    const insetX = b.w * 0.05;
    const insetY = b.h * 0.04;
    return x >= b.x + insetX && x <= b.x + b.w - insetX &&
           y >= b.y + insetY && y <= b.y + b.h - insetY;
  }

  destroy() {
    this.skeleton = null;
    this.state = null;
    this.renderer = null;
    this.skeletonData = null;
    this.bounds = null;

    if (this.glr) {
      try {
        this.glr.dispose();
      } catch {
        /* ignore */
      }
      this.glr = null;
      this.useGL = false;
    }

    // 贴图：先让 runtime 自己清，再把底下的 canvas / ImageBitmap 弄小。
    // ImageBitmap 不 close、canvas 不缩成 0，内存会一直挂到 GC 高兴为止。
    for (const tex of this.textures) {
      try {
        const img = tex.getImage && tex.getImage();
        if (img) {
          if (typeof img.close === 'function') img.close();
          else if ('width' in img && 'height' in img) {
            img.width = 0;
            img.height = 0;
          }
        }
        if (tex.dispose) tex.dispose();
      } catch {
        /* 单个贴图清不掉不影响整体 */
      }
    }
    this.textures = [];

    try {
      if (this.atlas && this.atlas.dispose) this.atlas.dispose();
    } catch {
      /* ignore */
    }
    this.atlas = null;

    // 超采样缓冲是按尺寸开的，一千万像素量级，换模型时主动放掉别等 GC
    if (this.buffer) {
      this.buffer.width = 0;
      this.buffer.height = 0;
    }
    this.buffer = null;
    this.bctx = null;
  }
}

window.SpinePet = SpinePet;
