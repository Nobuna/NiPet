'use strict';

/**
 * 图片渲染器
 * 支持三类素材：
 *   image    — 单张 PNG / WebP / JPG（呼吸 + 点击弹跳由程序补足动画感）
 *   gif      — 动图，浏览器原生播放，只叠加弹跳与缩放
 *   sequence — 序列帧文件夹（001.png, 002.png ...），按固定帧率循环
 */

const IMG_FPS = 12;

function clamp(v, a, b) {
  return Math.min(Math.max(v, a), b);
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('图片加载失败: ' + src));
    img.src = src;
  });
}

class ImagePet {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.dpr = window.devicePixelRatio || 1;
    this.w = 0;
    this.h = 0;

    this.frames = [];
    this.frameIndex = 0;
    this.frameClock = 0;
    this.isAnimated = false;

    this.t = 0;
    this.bounceY = 0;
    this.bounceV = 0;
    this.squash = 1;
    this.squashV = 0;
    this.bounds = { x: 0, y: 0, w: 0, h: 0 };
    this.imgW = 0;
    this.imgH = 0;
    this.ready = false;

    // GIF 需要留在文档里，否则浏览器可能不推进动画帧
    this.domImg = null;
  }

  async load(model) {
    this.ready = false;
    this.frames = [];
    this.frameIndex = 0;
    this.frameClock = 0;

    const api = window.petAPI;

    if (model.type === 'sequence') {
      const urls = model.frames.map((f) => api.assetUrl(f));
      this.frames = await Promise.all(urls.map(loadImage));
      this.isAnimated = true;
    } else {
      const url = api.assetUrl(model.file);
      const isGif = /\.gif$/i.test(model.file);
      if (isGif) {
        const img = await loadImage(url);
        this.domImg = img;
        img.style.cssText = 'position:fixed;left:-9999px;top:0;width:1px;height:1px;opacity:0;pointer-events:none;';
        document.body.appendChild(img);
        this.frames = [img];
        this.isAnimated = true;
      } else {
        this.frames = [await loadImage(url)];
        this.isAnimated = false;
      }
    }

    const first = this.frames[0];
    this.imgW = first.naturalWidth || first.width;
    this.imgH = first.naturalHeight || first.height;
    this.ready = true;
    this.layout();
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
    if (!this.ready || !this.w) return;
    const padBottom = this.h * 0.035;
    const usableH = this.h * 0.86;
    const usableW = this.w * 0.9;
    const s = Math.min(usableW / this.imgW, usableH / this.imgH);
    this.drawW = this.imgW * s;
    this.drawH = this.imgH * s;
    this.drawX = (this.w - this.drawW) / 2;
    this.drawY = this.h - padBottom - this.drawH;

    this.bounds = {
      x: this.drawX,
      y: this.drawY,
      w: this.drawW,
      h: this.drawH,
    };
  }

  react(kind = 'tap') {
    if (kind === 'tap') {
      this.bounceV = -7;
      this.squashV = -0.85;
    } else if (kind === 'surprise') {
      this.bounceV = -4;
      this.squashV = -0.45;
    }
  }

  update(dt) {
    this.t += dt;

    // 序列帧推进
    if (this.isAnimated && this.frames.length > 1) {
      this.frameClock += dt;
      const step = 1 / IMG_FPS;
      while (this.frameClock >= step) {
        this.frameClock -= step;
        this.frameIndex = (this.frameIndex + 1) % this.frames.length;
      }
    }

    // 弹跳
    this.bounceV += 62 * dt;
    this.bounceY += this.bounceV;
    if (this.bounceY >= 0) {
      if (this.bounceV > 3.2) {
        this.bounceY = 0;
        this.bounceV *= -0.32;
        this.squashV += 1.4;
      } else {
        this.bounceY = 0;
        this.bounceV = 0;
      }
    }

    // 挤压弹簧
    this.squashV += (1 - this.squash) * 210 * dt;
    this.squashV *= Math.pow(0.0025, dt);
    this.squash += this.squashV * dt;
    this.squash = clamp(this.squash, 0.72, 1.32);
  }

  draw() {
    const ctx = this.ctx;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, this.w, this.h);
    if (!this.ready || !this.drawW) return;

    const img = this.frames[this.isAnimated && this.frames.length > 1 ? this.frameIndex : 0];
    if (!img) return;

    // 静态图补一点呼吸感
    const breath = this.isAnimated ? 0 : Math.sin(this.t * 1.8) * 0.008;

    const cx = this.drawX + this.drawW / 2;
    const baseY = this.drawY + this.drawH + this.bounceY;
    const sy = this.squash * (1 + breath);
    const sx = (1 + (1 - this.squash) * 0.55) * (1 - breath * 0.5);

    ctx.save();
    ctx.translate(cx, baseY);
    ctx.scale(sx, sy);
    ctx.drawImage(img, -this.drawW / 2, -this.drawH, this.drawW, this.drawH);
    ctx.restore();
  }

  hitTest(x, y) {
    const b = this.bounds;
    // 图片模式用 bbox 收一点边，避免透明留白处也能点到
    const insetX = b.w * 0.04;
    const insetY = b.h * 0.04;
    return x >= b.x + insetX && x <= b.x + b.w - insetX &&
           y >= b.y + insetY && y <= b.y + b.h - insetY;
  }

  destroy() {
    if (this.domImg && this.domImg.parentNode) {
      this.domImg.parentNode.removeChild(this.domImg);
    }
    this.domImg = null;
    this.frames = [];
    this.ready = false;
  }
}

window.ImagePet = ImagePet;
