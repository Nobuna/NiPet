'use strict';

/**
 * 内置角色渲染器
 * 用 Canvas 2D 分层手绘一只橘猫，并程序化驱动动画：
 * 呼吸、眨眼、尾巴摆动、歪头、鼠标视线跟随、点击弹跳、睡觉。
 * 好处是零素材依赖 —— 用户没放任何模型时也能立刻看到一只活的桌宠。
 */

const DESIGN = { w: 260, h: 260, footY: 248, cx: 130 };

const C = {
  fur: '#F5B87C',
  furDark: '#E09A5B',
  furLight: '#FFD5AA',
  belly: '#FFF8EE',
  pink: '#F7A79E',
  pinkSoft: 'rgba(248, 152, 142, 0.40)',
  ink: '#3B2E27',
  line: 'rgba(196, 136, 86, 0.30)',
  ground: 'rgba(78, 56, 38, 0.15)',
};

function clamp(v, a, b) {
  return Math.min(Math.max(v, a), b);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function roundTriangle(ctx, p1, p2, p3, r) {
  ctx.beginPath();
  ctx.moveTo((p1[0] + p2[0]) / 2, (p1[1] + p2[1]) / 2);
  ctx.arcTo(p2[0], p2[1], p3[0], p3[1], r);
  ctx.arcTo(p3[0], p3[1], p1[0], p1[1], r);
  ctx.arcTo(p1[0], p1[1], p2[0], p2[1], r);
  ctx.closePath();
}

function ellipse(ctx, x, y, rx, ry, fill) {
  ctx.beginPath();
  ctx.ellipse(x, y, rx, ry, 0, 0, Math.PI * 2);
  ctx.fillStyle = fill;
  ctx.fill();
}

class CanvasPet {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.dpr = window.devicePixelRatio || 1;
    this.w = 0;
    this.h = 0;

    this.t = 0;
    this.bounds = { x: 0, y: 0, w: 0, h: 0 };

    // 动画状态
    this.blink = 1;          // 1 睁眼, 0 闭眼
    this.nextBlink = 1.5 + Math.random() * 3;
    this.blinkPhase = -1;    // -1 未在眨眼
    this.breath = 0;
    this.tailPhase = Math.random() * 6.28;
    this.headTilt = 0;
    this.headTiltTarget = 0;

    // 情绪与弹簧
    this.mood = 'idle';
    this.moodTimer = 0;
    // v2.11.0 番茄钟「陪坐」：常驻开关，不走 moodTimer（那玩意儿会自动回 idle）
    this.companion = false;
    this.bounceY = 0;
    this.bounceV = 0;
    this.squash = 1;         // 1 = 正常，<1 压扁，>1 拉长
    this.squashV = 0;
    this.excite = 0;

    // 待机随机小动作
    this.nextFidget = 4 + Math.random() * 6;
    this._timers = new Set();   // 歪头回调，换模型时要能清掉

    this.lastNow = 0;
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.w = rect.width;
    this.h = rect.height;
    this.canvas.width = Math.round(rect.width * this.dpr);
    this.canvas.height = Math.round(rect.height * this.dpr);
    this.layout();
  }

  layout() {
    // 角色在设计坐标里的真实占位：x 56~216（含尾巴），y 10~250（含耳尖）
    const CHAR_W = 168;
    const CHAR_H = 248;

    const s = Math.min((this.w * 0.94) / CHAR_W, (this.h * 0.86) / CHAR_H);
    this.scale = s;
    this.originX = this.w / 2 - DESIGN.cx * s;
    // 脚底落在窗口底部上方 3.5% 处
    this.footScreenY = this.h - this.h * 0.035;
    this.originY = this.footScreenY - DESIGN.footY * s;

    // 命中区域稍微收一点，避免空中乱飘的部分也能点到
    const pad = 4;
    this.bounds = {
      x: this.originX + (58 - pad) * s,
      y: this.originY + (12 - pad) * s,
      w: (212 - 58 + pad * 2) * s,
      h: (250 - 12 + pad) * s,
    };

    this._buildShadow();
  }

  /**
   * 预生成地面投影。
   * 投影本身是个模糊椭圆，用 `ctx.filter = 'blur(2px)'` 每帧现画的话，
   * canvas 滤镜会跟着帧率一起烧；尺寸只跟窗口有关，画一次贴图就够了。
   */
  _buildShadow() {
    const rx = 46 * this.scale;
    const ry = 9 * this.scale;
    if (!(rx > 0) || !(ry > 0)) {
      this.shadow = null;
      return;
    }

    const pad = Math.ceil(Math.max(rx, ry) * 0.4) + 8;   // 给模糊留够余量
    const w = Math.ceil(rx * 2 + pad * 2);
    const h = Math.ceil(ry * 2 + pad * 2);

    const cv = this.shadowCanvas || (this.shadowCanvas = document.createElement('canvas'));
    if (cv.width !== w || cv.height !== h) {
      cv.width = w;
      cv.height = h;
    }
    const c = cv.getContext('2d');
    c.clearRect(0, 0, w, h);
    c.filter = 'blur(2px)';
    c.beginPath();
    c.ellipse(w / 2, h / 2, rx, ry, 0, 0, Math.PI * 2);
    c.fillStyle = C.ground;
    c.fill();

    this.shadow = { canvas: cv, w, h };
  }

  /**
   * v2.11.0 番茄钟「轻量陪坐」：常驻姿态开关。
   *
   * ★ 不复用 react('sleep')：那是一次性 3.2 秒的情绪，moodTimer 一到就回 idle，
   *   而专注是 25 分钟。这里用独立布尔量，update() 里每帧保活。
   * ★ 关掉时顺手把待机小动作计时重置，免得攒了 25 分钟的负值一解除就立刻蹦一下。
   */
  setCompanion(active) {
    const on = !!active;
    if (this.companion === on) return;
    this.companion = on;
    if (on) {
      this.mood = 'companion';
      this.moodTimer = 0;
      this.excite = 0;
      this.headTiltTarget = 0;
      this.bounceV = 0;
      this.bounceY = 0;
      this.squashV = 0;
    } else {
      this.mood = 'idle';
      this.moodTimer = 0;
    }
    this.nextFidget = 3 + Math.random() * 5;
  }

  /** 点击反应 */
  react(kind = 'tap') {
    // 陪坐时保持安静：点一下只给个很轻的弹反馈，不换表情、不兴奋。
    if (this.companion) {
      if (kind === 'tap') { this.bounceV = -2.0; this.squashV = -0.22; }
      return;
    }
    if (kind === 'tap') {
      this.bounceV = -7.2;
      this.squashV = -0.9;
      this.mood = 'happy';
      this.moodTimer = 1.1;
      this.excite = 1;
      this.nextFidget = Math.max(this.nextFidget, 5);
    } else if (kind === 'sleep') {
      this.mood = 'sleepy';
      this.moodTimer = 3.2;
    } else if (kind === 'surprise') {
      this.mood = 'surprised';
      this.moodTimer = 0.9;
      this.bounceV = -4.5;
      this.squashV = -0.5;
    }
  }

  update(dt) {
    this.t += dt;

    // ---- 呼吸
    this.breath = Math.sin(this.t * 1.75);

    // ---- 眨眼
    this.nextBlink -= dt;
    if (this.blinkPhase < 0 && this.nextBlink <= 0) {
      this.blinkPhase = 0;
    }
    if (this.blinkPhase >= 0) {
      this.blinkPhase += dt;
      const d = 0.13;
      if (this.blinkPhase < d / 2) {
        this.blink = 1 - this.blinkPhase / (d / 2);
      } else if (this.blinkPhase < d) {
        this.blink = (this.blinkPhase - d / 2) / (d / 2);
      } else {
        this.blink = 1;
        this.blinkPhase = -1;
        // 偶尔连眨两下
        this.nextBlink = Math.random() < 0.22 ? 0.12 : 1.9 + Math.random() * 4.5;
      }
    }

    // ---- 尾巴
    this.tailPhase += dt * (2.1 + this.excite * 3.4);

    // ---- 歪头
    this.headTilt = lerp(this.headTilt, this.headTiltTarget, Math.min(1, dt * 5));

    // ---- 弹跳物理
    this.bounceV += 62 * dt;
    this.bounceY += this.bounceV;
    if (this.bounceY >= 0) {
      if (this.bounceV > 3.2) {
        this.bounceY = 0;
        this.bounceV *= -0.32;      // 落地小反弹
        this.squashV += 1.5;        // 压扁
      } else {
        this.bounceY = 0;
        this.bounceV = 0;
      }
    }

    // ---- 挤压弹簧（阻尼谐振）
    this.squashV += (1 - this.squash) * 210 * dt;
    this.squashV *= Math.pow(0.0025, dt);
    this.squash += this.squashV * dt;
    this.squash = clamp(this.squash, 0.7, 1.35);

    // ---- 情绪计时
    if (this.moodTimer > 0) {
      this.moodTimer -= dt;
      if (this.moodTimer <= 0) {
        // ★ v2.11.0：陪坐是常驻的，情绪计时到点也回到 companion 而不是 idle
        this.mood = this.companion ? 'companion' : 'idle';
        this.moodTimer = 0;
      }
    }
    this.excite = Math.max(0, this.excite - dt * 1.6);

    // ---- 待机随机小动作
    this.nextFidget -= dt;
    if (this.nextFidget <= 0 && this.mood === 'idle' && !this.companion) {
      const roll = Math.random();
      if (roll < 0.45) {
        this.headTiltTarget = (Math.random() - 0.5) * 0.26;
        const id = setTimeout(() => {
          this._timers.delete(id);
          this.headTiltTarget = 0;
        }, 900 + Math.random() * 1200);
        this._timers.add(id);
      } else if (roll < 0.7) {
        this.bounceV = -2.6;
        this.squashV = -0.35;
      } else if (roll < 0.86) {
        this.nextBlink = 0.02;
      } else {
        this.headTiltTarget = 0;
      }
      this.nextFidget = 5 + Math.random() * 7;
    }
  }

  draw() {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    if (!this.w || !this.h) return;

    const s = this.scale;

    // 地面投影（贴预生成的模糊图，bounceY 越大越大越淡）
    if (this.shadow) {
      const sh = this.shadow;
      const shadowScale = 1 + this.bounceY * 0.004;
      const dw = sh.w * shadowScale;
      const dh = sh.h * shadowScale;
      ctx.save();
      ctx.globalAlpha = clamp(1 - Math.abs(this.bounceY) / 60, 0.15, 0.9);
      ctx.drawImage(
        sh.canvas,
        this.originX + DESIGN.cx * s - dw / 2,
        this.originY + DESIGN.footY * s - dh / 2,
        dw, dh
      );
      ctx.restore();
    }

    ctx.save();
    // 设计坐标 → 屏幕
    ctx.translate(this.originX, this.originY + this.bounceY * s);
    ctx.scale(s, s);

    // 以脚底为轴做挤压：竖向按 squash，横向做体积补偿
    const sy = this.squash;
    const sx = 1 + (1 - sy) * 0.55;
    ctx.translate(DESIGN.cx, DESIGN.footY);
    ctx.scale(sx, sy);
    ctx.translate(-DESIGN.cx, -DESIGN.footY);

    this._drawTail(ctx);
    this._drawBody(ctx);
    this._drawPaws(ctx);
    this._drawHead(ctx);

    ctx.restore();
  }

  _drawTail(ctx) {
    const sway = Math.sin(this.tailPhase) * 0.5 + Math.sin(this.tailPhase * 0.6) * 0.3;
    const lift = this.excite * 10;
    ctx.save();
    ctx.strokeStyle = C.fur;
    ctx.lineWidth = 18;
    ctx.lineCap = 'round';
    ctx.beginPath();
    ctx.moveTo(170, 204);
    ctx.bezierCurveTo(
      212, 202 - lift * 0.3,
      232 + sway * 10, 166 - lift * 0.7,
      208 + sway * 16, 142 - lift
    );
    ctx.stroke();

    // 尾巴尖的浅色
    ctx.strokeStyle = C.furLight;
    ctx.lineWidth = 15;
    ctx.beginPath();
    ctx.moveTo(215 + sway * 8, 156 - lift * 0.7);
    ctx.bezierCurveTo(
      216 + sway * 10, 148 - lift * 0.85,
      211 + sway * 15, 143 - lift,
      208 + sway * 16, 142 - lift
    );
    ctx.stroke();
    ctx.restore();
  }

  _drawBody(ctx) {
    const b = this.breath;

    // 身体（上浅下深，带一点体积感）
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(DESIGN.cx, 190, 57 + b * 0.9, 57 - b * 1.2, 0, 0, Math.PI * 2);
    const bg = ctx.createLinearGradient(0, 134, 0, 247);
    bg.addColorStop(0, '#F9C892');
    bg.addColorStop(0.6, C.fur);
    bg.addColorStop(1, '#EDA25F');
    ctx.fillStyle = bg;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = C.line;
    ctx.stroke();
    ctx.restore();

    // 白肚皮
    ctx.save();
    ctx.beginPath();
    ctx.ellipse(DESIGN.cx, 202, 33, 34 - b * 0.6, 0, 0, Math.PI * 2);
    ctx.fillStyle = C.belly;
    ctx.fill();
    ctx.restore();
  }

  _drawPaws(ctx) {
    // 两只前爪分开摆在身体前方
    ellipse(ctx, 100, 232, 18, 12, C.belly);
    ellipse(ctx, 160, 232, 18, 12, C.belly);

    // 爪缝
    ctx.strokeStyle = 'rgba(206, 168, 128, 0.55)';
    ctx.lineWidth = 1.4;
    ctx.lineCap = 'round';
    for (const px of [94, 100, 106]) {
      ctx.beginPath();
      ctx.moveTo(px, 226);
      ctx.lineTo(px - 1, 233);
      ctx.stroke();
    }
    for (const px of [154, 160, 166]) {
      ctx.beginPath();
      ctx.moveTo(px, 226);
      ctx.lineTo(px + 1, 233);
      ctx.stroke();
    }
  }

  _drawHead(ctx) {
    const b = this.breath;
    ctx.save();
    // 以脖子为轴歪头
    ctx.translate(DESIGN.cx, 158);
    ctx.rotate(this.headTilt);
    ctx.translate(-DESIGN.cx, -158);

    const headY = 108 - b * 0.8;
    const r = 56;

    // 耳朵（先画，基部被头挡住）
    ctx.save();
    ctx.fillStyle = C.fur;
    ctx.strokeStyle = C.line;
    ctx.lineWidth = 2;
    ctx.lineJoin = 'round';
    const tiltL = this.headTilt * 16;
    roundTriangle(ctx, [82, 86], [74 + tiltL * 0.25, 16], [116, 56], 10);
    ctx.fill();
    ctx.stroke();
    roundTriangle(ctx, [178, 86], [186 - tiltL * 0.25, 16], [144, 56], 10);
    ctx.fill();
    ctx.stroke();

    // 内耳
    ctx.fillStyle = C.pink;
    roundTriangle(ctx, [90, 76], [84 + tiltL * 0.25, 34], [112, 58], 6);
    ctx.fill();
    roundTriangle(ctx, [170, 76], [176 - tiltL * 0.25, 34], [148, 58], 6);
    ctx.fill();
    ctx.restore();

    // 头（线性渐变 + 左上高光，代替原来那块生硬的斑）
    ctx.beginPath();
    ctx.ellipse(DESIGN.cx, headY, r + b * 0.5, r - b * 0.7, 0, 0, Math.PI * 2);
    const hg = ctx.createLinearGradient(0, headY - r, 0, headY + r);
    hg.addColorStop(0, '#FBCB96');
    hg.addColorStop(0.55, C.fur);
    hg.addColorStop(1, '#EDA45F');
    ctx.fillStyle = hg;
    ctx.fill();
    ctx.strokeStyle = C.line;
    ctx.lineWidth = 2;
    ctx.stroke();

    const hl = ctx.createRadialGradient(
      DESIGN.cx - 20, headY - 28, 3,
      DESIGN.cx - 20, headY - 28, 54
    );
    hl.addColorStop(0, 'rgba(255, 245, 230, 0.50)');
    hl.addColorStop(1, 'rgba(255, 245, 230, 0)');
    ctx.fillStyle = hl;
    ctx.fill();

    // 腮红
    ellipse(ctx, 92, headY + 22, 11, 7, C.pinkSoft);
    ellipse(ctx, 168, headY + 22, 11, 7, C.pinkSoft);

    // 眼睛
    const eyeY = headY + 2;
    if (this.mood === 'happy') {
      this._drawHappyEye(ctx, 108, eyeY);
      this._drawHappyEye(ctx, 152, eyeY);
    } else {
      const open = this.mood === 'sleepy'
        ? this.blink * 0.42
        : this.mood === 'surprised' ? 1
          // ★ v2.11.0 陪坐：半阖着眼安静坐着，比 sleepy 醒一点、比 idle 静一点
          : this.mood === 'companion' ? this.blink * 0.62 : this.blink;
      this._drawEye(ctx, 108, eyeY, open, this.mood === 'surprised' ? 1.18 : 1);
      this._drawEye(ctx, 152, eyeY, open, this.mood === 'surprised' ? 1.18 : 1);
    }

    // 鼻子
    ctx.beginPath();
    ctx.moveTo(DESIGN.cx, headY + 20);
    ctx.lineTo(DESIGN.cx - 5, headY + 14);
    ctx.quadraticCurveTo(DESIGN.cx, headY + 11, DESIGN.cx + 5, headY + 14);
    ctx.closePath();
    ctx.fillStyle = C.pink;
    ctx.fill();

    // 嘴
    ctx.strokeStyle = 'rgba(120, 78, 58, 0.75)';
    ctx.lineWidth = 1.8;
    ctx.lineCap = 'round';
    if (this.mood === 'happy') {
      ctx.beginPath();
      ctx.arc(DESIGN.cx, headY + 26, 8, 0.15 * Math.PI, 0.85 * Math.PI);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(DESIGN.cx, headY + 26, 8, 0, Math.PI);
      ctx.fillStyle = 'rgba(214, 108, 108, 0.85)';
      ctx.fill();
    } else if (this.mood === 'surprised') {
      ctx.beginPath();
      ctx.ellipse(DESIGN.cx, headY + 27, 4, 5, 0, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(190, 100, 100, 0.6)';
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.arc(DESIGN.cx - 5, headY + 22, 5, 0, Math.PI);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(DESIGN.cx + 5, headY + 22, 5, 0, Math.PI);
      ctx.stroke();
    }

    // 胡须
    ctx.strokeStyle = 'rgba(150, 110, 80, 0.35)';
    ctx.lineWidth = 1.3;
    for (const [y1, y2] of [[-4, -9], [2, 2], [8, 13]]) {
      ctx.beginPath();
      ctx.moveTo(78, headY + 16 + y1 * 0.4);
      ctx.quadraticCurveTo(58, headY + 12 + y2, 44, headY + 8 + y2);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(182, headY + 16 + y1 * 0.4);
      ctx.quadraticCurveTo(202, headY + 12 + y2, 216, headY + 8 + y2);
      ctx.stroke();
    }

    ctx.restore();
  }

  _drawEye(ctx, x, y, open, size) {
    ctx.save();
    ctx.translate(x, y);

    if (open < 0.16) {
      // 闭眼：向下的弧
      ctx.beginPath();
      ctx.arc(0, -3, 9, 0.18 * Math.PI, 0.82 * Math.PI);
      ctx.strokeStyle = C.ink;
      ctx.lineWidth = 2.6;
      ctx.lineCap = 'round';
      ctx.stroke();
    } else {
      ctx.scale(1, open);
      ctx.beginPath();
      ctx.ellipse(0, 0, 8.6 * size, 11 * size, 0, 0, Math.PI * 2);
      ctx.fillStyle = C.ink;
      ctx.fill();

      // 高光
      ctx.beginPath();
      ctx.ellipse(-3.1, -4.2, 3.1, 3.5, 0, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.94)';
      ctx.fill();
      ctx.beginPath();
      ctx.ellipse(2.6, 3.4, 1.5, 1.7, 0, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(255, 255, 255, 0.55)';
      ctx.fill();
    }
    ctx.restore();
  }

  _drawHappyEye(ctx, x, y) {
    ctx.save();
    ctx.translate(x, y);
    ctx.beginPath();
    ctx.arc(0, 4, 9, 1.12 * Math.PI, 1.88 * Math.PI);
    ctx.strokeStyle = C.ink;
    ctx.lineWidth = 3;
    ctx.lineCap = 'round';
    ctx.stroke();
    ctx.restore();
  }

  hitTest(x, y) {
    const b = this.bounds;
    return x >= b.x && x <= b.x + b.w && y >= b.y && y <= b.y + b.h;
  }

  destroy() {
    for (const id of this._timers) clearTimeout(id);
    this._timers.clear();
    this.shadow = null;
    this.shadowCanvas = null;
    this.scale = 0;
    this.w = 0;
    this.h = 0;
  }
}

window.CanvasPet = CanvasPet;
