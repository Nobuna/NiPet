'use strict';

/**
 * Spine 网格的 WebGL 光栅化器。
 *
 * ── 为什么必须另起一套，而不是继续修 Canvas2D ─────────────────────────────
 * Canvas2D 的官方 SkeletonRenderer 是"逐三角形 clip() + drawImage(整张图集)"。
 * 相邻三角形共享的那条边会被两边各画一次、每次覆盖率约 50%，画在透明画布上
 * alpha 合成是 a + a(1-a) = 0.75，于是 25% 的桌面从缝里透出来 —— 深色衣服上
 * 就是一张浅色网格。把裁剪多边形往外推能补上 alpha，但重叠带里的像素取的是
 * "三角形外"的外插纹理，颜色又会偏；不推是亮缝，推了是偏色，两头堵不住。
 *
 * 排除法做过的事（都有数据）：
 *   · 共边 UV 一致性检查：1014 条共边、最大偏差 0.000 纹素 → 不是网格数据问题
 *   · 贴图涂成纯色 → 细纹全部消失 → 不是覆盖率/合成问题，是纹理采样出的颜色
 *   · 超采样 2→4 倍、外扩 0→0.75 CSS px → 裙摆亮脊能量 27.5k→27.9k，基本不动
 *   · 图集透明区 RGB 为 (0,0,0) → 不是透明区泛白
 *
 * GPU 光栅化天然没有这个问题：像素中心只归属一个三角形，没有第二次混合、
 * 没有外插，共享边严丝合缝；轮廓的锯齿交给 MSAA（antialias:true）处理。
 * 顺带把超采样离屏画布也省了。
 *
 * ── 约定 ───────────────────────────────────────────────────────────────
 * 顶点布局与官方一致：每顶点 8 个 float —— x, y, r, g, b, a, u, v
 * （世界坐标，y 向上；颜色是**直通** alpha，由片段着色器乘上去）
 */

const SPINE_GL_VS = `
attribute vec2 a_pos;
attribute vec2 a_uv;
attribute vec4 a_col;
uniform vec2 u_res;    // CSS 像素尺寸
uniform vec4 u_mat;    // a, b, c, d
uniform vec2 u_off;    // e, f
varying vec2 v_uv;
varying vec4 v_col;
void main() {
  vec2 p = vec2(u_mat.x * a_pos.x + u_mat.z * a_pos.y + u_off.x,
                u_mat.y * a_pos.x + u_mat.w * a_pos.y + u_off.y);
  // CSS 像素（左上原点，y 向下）→ 裁剪空间
  gl_Position = vec4(p.x / u_res.x * 2.0 - 1.0, 1.0 - p.y / u_res.y * 2.0, 0.0, 1.0);
  v_uv = a_uv;
  v_col = a_col;
}`;

const SPINE_GL_FS = `
precision highp float;
uniform sampler2D u_tex;
uniform float u_pma;   // 1 = 图集已预乘 alpha
uniform float u_lod;   // mipmap LOD 偏置（负值更锐）
varying vec2 v_uv;
varying vec4 v_col;
void main() {
  vec4 t = texture2D(u_tex, v_uv, u_lod);
  vec3 rgb = u_pma > 0.5 ? t.rgb : t.rgb * t.a;
  // 输出预乘 alpha：rgb 再乘一次顶点色的 alpha
  gl_FragColor = vec4(rgb * v_col.rgb * v_col.a, t.a * v_col.a);
}`;

// 四边形（RegionAttachment）的三角形索引，与官方 QUAD_TRIANGLES 一致
const QUAD_TRIANGLES = [0, 1, 2, 2, 3, 0];

// mipmap LOD 偏置。0 是"物理正确但发虚"，太负会重新出现纹理噪点。
const LOD_BIAS = -0.75;

function compileShader(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh);
    gl.deleteShader(sh);
    throw new Error('着色器编译失败: ' + log);
  }
  return sh;
}

/**
 * 2D 仿射矩阵乘法（Canvas 记法 [a,b,c,d,e,f]，语义同 ctx.transform 的叠加）
 */
function mul2d(m1, m2) {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

class SpineGL {
  /**
   * @param {object} S spine 命名空间（4.1 / 4.3 都行，只用到公开的骨架类）
   */
  constructor(S) {
    this.S = S;
    this.ok = false;
    this.canvas = document.createElement('canvas');
    this.canvas.width = 1;
    this.canvas.height = 1;

    const opts = {
      alpha: true,
      premultipliedAlpha: true,
      // 轮廓的锯齿全靠它。MSAA 的采样点归属唯一，共享边不会被混合两次，
      // 这正是 Canvas2D 逐三角形裁剪做不到的 —— 同一件事交给硬件就没缝了。
      antialias: true,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: 'low-power',
      failIfMajorPerformanceCaveat: false,
    };

    const gl = this.canvas.getContext('webgl', opts) ||
               this.canvas.getContext('experimental-webgl', opts);
    if (!gl) return;
    this.gl = gl;

    try {
      const vs = compileShader(gl, gl.VERTEX_SHADER, SPINE_GL_VS);
      const fs = compileShader(gl, gl.FRAGMENT_SHADER, SPINE_GL_FS);
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      gl.deleteShader(vs);
      gl.deleteShader(fs);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        throw new Error('着色器链接失败: ' + gl.getProgramInfoLog(prog));
      }
      this.prog = prog;
      gl.useProgram(prog);

      this.aPos = gl.getAttribLocation(prog, 'a_pos');
      this.aUv = gl.getAttribLocation(prog, 'a_uv');
      this.aCol = gl.getAttribLocation(prog, 'a_col');
      this.uRes = gl.getUniformLocation(prog, 'u_res');
      this.uMat = gl.getUniformLocation(prog, 'u_mat');
      this.uOff = gl.getUniformLocation(prog, 'u_off');
      this.uTex = gl.getUniformLocation(prog, 'u_tex');
      this.uPma = gl.getUniformLocation(prog, 'u_pma');
      this.uLod = gl.getUniformLocation(prog, 'u_lod');

      this.vbo = gl.createBuffer();

      gl.disable(gl.DEPTH_TEST);
      gl.disable(gl.CULL_FACE);     // Spine 的三角形朝向不保证一致
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); // 预乘 alpha 的标准配方
      gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
      gl.activeTexture(gl.TEXTURE0);
      gl.uniform1i(this.uTex, 0);

      // 顶点数据在 CPU 侧按 8 float 展开后上传
      this.vdata = new Float32Array(8 * 1024);
      this.pageTex = new Map();  // page → { tex, pma }
      this.ok = true;
    } catch (err) {
      console.warn('[spine-gl] 初始化失败，回退 Canvas2D:', err.message);
      this.ok = false;
    }
  }

  setSize(cssW, cssH, dpr) {
    if (!this.ok) return;
    const w = Math.max(1, Math.round(cssW * dpr));
    const h = Math.max(1, Math.round(cssH * dpr));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
    this.cssW = cssW;
    this.cssH = cssH;
    this.gl.viewport(0, 0, this.canvas.width, this.canvas.height);
  }

  /**
   * 为图集页准备 GL 贴图。贴图是 ImageBitmap/canvas 时直接上传，
   * 预乘标记交给 u_pma，不做 CPU 端反预乘。
   */
  preparePage(page) {
    if (!this.ok || !page) return;
    if (this.pageTex.has(page)) return;
    const gl = this.gl;
    const image = page.texture && page.texture.getImage();
    if (!image) return;

    const tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
    // 缩小到一半以下时没有 mipmap 会闪成噪点；2048² 是 2 的幂，可以直接生成
    gl.generateMipmap(gl.TEXTURE_2D);

    this.pageTex.set(page, { tex, pma: !!page.pma });
  }

  dispose() {
    if (!this.gl) return;
    const gl = this.gl;
    for (const v of this.pageTex.values()) {
      if (v.tex) gl.deleteTexture(v.tex);
    }
    this.pageTex.clear();
    if (this.vbo) gl.deleteBuffer(this.vbo);
    if (this.prog) gl.deleteProgram(this.prog);
    this.vbo = null;
    this.prog = null;
    this.ok = false;

    // 换模型时一定要主动丢掉上下文：浏览器的活跃 WebGL 上下文有上限（约 16 个），
    // 光把引用置空要等 GC，连切十几次模型就会新建失败、整只宠物变空白。
    try {
      const ext = gl.getExtension('WEBGL_lose_context');
      if (ext) ext.loseContext();
    } catch {
      /* ignore */
    }
    this.canvas.width = 1;
    this.canvas.height = 1;
    this.gl = null;
  }

  /**
   * 画一帧。
   * @param {object} skeleton spine Skeleton（世界变换已更新）
   * @param {number[]} mat 世界坐标 → CSS 像素的仿射 [a,b,c,d,e,f]
   * @param {object} tint  骨架整体色（skeleton.color）
   */
  draw(skeleton, mat, tint) {
    if (!this.ok) return;
    const gl = this.gl;
    const S = this.S;
    const drawOrder = skeleton.drawOrder;
    const sr = tint.r, sg = tint.g, sb = tint.b, sa = tint.a;

    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);

    gl.useProgram(this.prog);
    gl.uniform2f(this.uRes, this.cssW || 1, this.cssH || 1);
    gl.uniform4f(this.uMat, mat[0], mat[1], mat[2], mat[3]);
    gl.uniform2f(this.uOff, mat[4], mat[5]);
    // 负偏置把采样往高分辨率层拉，抵消 mipmap 带来的发虚：
    // 角色按 3 倍缩小显示时三线性会取到 1~2 级 mip，整体糊一层。
    gl.uniform1f(this.uLod, LOD_BIAS);

    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.enableVertexAttribArray(this.aPos);
    gl.enableVertexAttribArray(this.aUv);
    gl.enableVertexAttribArray(this.aCol);
    const STRIDE = 8 * 4;
    gl.vertexAttribPointer(this.aPos, 2, gl.FLOAT, false, STRIDE, 0);
    gl.vertexAttribPointer(this.aCol, 4, gl.FLOAT, false, STRIDE, 2 * 4);
    gl.vertexAttribPointer(this.aUv, 2, gl.FLOAT, false, STRIDE, 6 * 4);

    let lastPage = null;
    for (let i = 0, n = drawOrder.length; i < n; i++) {
      const slot = drawOrder[i];
      if (!slot.bone.active) continue;
      const att = slot.getAttachment();
      if (!att) continue;

      let isRegion = false;
      let isMesh = false;
      if (S.RegionAttachment && att instanceof S.RegionAttachment) isRegion = true;
      else if (S.MeshAttachment && att instanceof S.MeshAttachment) isMesh = true;
      else continue;

      const region = att.region;
      if (!region) continue;
      const page = region.page;
      if (!page || !this.pageTex.has(page)) continue;
      const pt = this.pageTex.get(page);
      if (!pt.tex) continue;

      // 颜色：骨架 × 槽位 × 附件
      const sc = slot.color;
      const ac = att.color;
      const r = sr * sc.r * ac.r;
      const g = sg * sc.g * ac.g;
      const b = sb * sc.b * ac.b;
      const a = sa * sc.a * ac.a;
      if (a <= 0) continue;

      // 顶点数
      let vcount = 0;
      let indices;
      if (isRegion) {
        vcount = 4;
        indices = QUAD_TRIANGLES;
      } else {
        vcount = att.worldVerticesLength >> 1;
        indices = att.triangles;
      }
      if (vcount <= 0 || !indices || !indices.length) continue;

      // 世界坐标 + 颜色 + UV，按 8 float 排。自己算而不用 renderer 的
      // computeXxxVertices：那两个方法的参数签名在 4.1/4.3 之间变过，
      // attachment.computeWorldVertices 才是稳定 API。
      const need = vcount * 8;
      if (this.vdata.length < need) this.vdata = new Float32Array(need * 2);
      const v = this.vdata;
      if (isRegion) {
        att.computeWorldVertices(slot, v, 0, 8);
      } else {
        att.computeWorldVertices(slot, 0, vcount * 2, v, 0, 8);
      }
      const uvs = att.uvs;
      for (let k = 0; k < vcount; k++) {
        const o = k * 8;
        v[o + 2] = r;
        v[o + 3] = g;
        v[o + 4] = b;
        v[o + 5] = a;
        v[o + 6] = uvs[k * 2];
        v[o + 7] = uvs[k * 2 + 1];
      }

      // 按索引展开成三角形列表（三角形总数不大，省掉索引缓冲更简单）
      const triCount = indices.length / 3;
      const outCount = triCount * 3 * 8;
      if (this.vdata2 === undefined || this.vdata2.length < outCount) {
        this.vdata2 = new Float32Array(Math.max(outCount, 8 * 1024));
      }
      const out = this.vdata2;
      let w = 0;
      for (let t = 0; t < indices.length; t++) {
        const src = indices[t] * 8;
        out[w++] = v[src];
        out[w++] = v[src + 1];
        out[w++] = v[src + 2];
        out[w++] = v[src + 3];
        out[w++] = v[src + 4];
        out[w++] = v[src + 5];
        out[w++] = v[src + 6];
        out[w++] = v[src + 7];
      }

      if (page !== lastPage) {
        gl.bindTexture(gl.TEXTURE_2D, pt.tex);
        gl.uniform1f(this.uPma, pt.pma ? 1 : 0);
        lastPage = page;
      }
      gl.bufferData(gl.ARRAY_BUFFER, out.subarray(0, outCount), gl.DYNAMIC_DRAW);
      gl.drawArrays(gl.TRIANGLES, 0, triCount * 3);
    }
  }
}

window.SpineGL = SpineGL;
window.spineMul2d = mul2d;
