'use strict';

/**
 * Live2D 渲染器（Cubism 4 / Cubism 2）
 *
 * 依赖三样东西：
 *   pixi.js                 — 随项目安装
 *   pixi-live2d-display     — 随项目安装
 *   live2dcubismcore.min.js — Live2D 官方 SDK 里的文件，需要用户自己放进 vendor/
 *
 * Cubism Core 是 Live2D 的专有运行时，不允许随软件分发，所以这里做按需加载：
 * 文件存在就加载，不存在就给出明确提示，不影响其他两种模型正常工作。
 */

const LIB = {
  pixi: '../../node_modules/pixi.js/dist/browser/pixi.min.js',
  live2d4: '../../node_modules/pixi-live2d-display/dist/cubism4.min.js',
  live2d2: '../../node_modules/pixi-live2d-display/dist/cubism2.min.js',
};

const CORE_CANDIDATES = [
  '../../vendor/live2dcubismcore.min.js',
  '../../node_modules/live2dcubismcore/live2dcubismcore.min.js',
];

let libsPromise = null;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => resolve(true);
    s.onerror = () => reject(new Error('无法加载: ' + src));
    document.head.appendChild(s);
  });
}

async function tryLoadScript(src) {
  try {
    await loadScript(src);
    return true;
  } catch {
    return false;
  }
}

async function ensurePixi() {
  if (!window.PIXI) await loadScript(LIB.pixi);
}

async function ensureCubismCore() {
  if (window.Live2DCubismCore) return true;
  for (const p of CORE_CANDIDATES) {
    const ok = await tryLoadScript(p);
    if (ok && window.Live2DCubismCore) return true;
  }
  return false;
}

class Live2DPet {
  constructor(stage) {
    this.stage = stage;
    this.canvas = null;
    this.app = null;
    this.model = null;
    this.w = 0;
    this.h = 0;
    this.t = 0;
  }

  _ensureCanvas() {
    if (this.canvas && this.canvas.isConnected) return this.canvas;
    const c = document.createElement('canvas');
    c.className = 'layer';
    this.stage.insertBefore(c, this.stage.firstChild);
    this.canvas = c;
    return c;
  }

  async load(modelInfo) {
    await ensurePixi();

    const isCubism4 = modelInfo.runtime === 'cubism4';
    const coreOk = await ensureCubismCore();

    if (!coreOk) {
      throw new Error(
        'Live2D 运行时缺失\n\n' +
        '请下载 Live2D Cubism SDK for Web，把其中的\n' +
        'live2dcubismcore.min.js\n' +
        '放到项目的 vendor/ 目录下，然后重新选择该模型。'
      );
    }

    // 加载对应的 live2d 插件
    if (!window.PIXI.live2d) {
      await loadScript(isCubism4 ? LIB.live2d4 : LIB.live2d2);
    }
    if (!window.PIXI.live2d) {
      throw new Error('pixi-live2d-display 加载失败');
    }

    const canvas = this._ensureCanvas();
    const rect = canvas.getBoundingClientRect();
    this.w = rect.width || this.stage.clientWidth;
    this.h = rect.height || this.stage.clientHeight;

    const dpr = window.devicePixelRatio || 1;
    this.app = new PIXI.Application({
      view: canvas,
      width: this.w,
      height: this.h,
      backgroundAlpha: 0,
      antialias: true,
      resolution: dpr,
      autoDensity: true,
      autoStart: true,
      powerPreference: 'high-performance',
    });

    const url = window.petAPI.assetUrl(modelInfo.file);
    this.model = await PIXI.live2d.Live2DModel.from(url, {
      autoInteract: false,
      autoUpdate: true,
    });

    this.app.stage.addChild(this.model);
    this.model.interactive = false;

    this.fit();
    return true;
  }

  fit() {
    if (!this.model || !this.w) return;
    const mw = this.model.width || 1;
    const mh = this.model.height || 1;
    const padBottom = this.h * 0.035;
    const s = Math.min((this.w * 0.9) / mw, (this.h * 0.86) / mh);

    this.model.scale.set(s);
    this.model.x = (this.w - mw * s) / 2;
    this.model.y = this.h - padBottom - mh * s;

    this.bounds = {
      x: this.model.x,
      y: this.model.y,
      w: mw * s,
      h: mh * s,
    };
  }

  resize() {
    if (!this.canvas) return;
    const rect = this.canvas.getBoundingClientRect();
    this.w = rect.width;
    this.h = rect.height;
    if (this.app) this.app.renderer.resize(this.w, this.h);
    this.fit();
  }

  react(kind = 'tap') {
    if (!this.model) return;
    try {
      if (kind === 'tap') {
        const mm = this.model.internalModel.motionManager;
        const defs = (mm && mm.definitions) ? Object.keys(mm.definitions) : [];
        const want = ['TapBody', 'tap_body', 'Tap', 'tap', 'FlickUp', 'Flick'];
        const hit = want.find((g) => defs.includes(g));
        if (hit) {
          this.model.motion(hit);
        } else if (defs.length) {
          // 没有明确的点击动作就从非 idle 组里随便挑一个
          const idle = (mm.groups && mm.groups.idle) || 'Idle';
          const other = defs.find((g) => g !== idle);
          if (other) this.model.motion(other);
        }
        // 点了顺便换个表情，模型有的话
        const em = this.model.internalModel.motionManager.expressionManager;
        if (em && em.definitions && em.definitions.length) {
          const idx = Math.floor(Math.random() * em.definitions.length);
          this.model.expression(idx);
        }
      }
    } catch (err) {
      console.warn('[live2d] 动作播放失败:', err.message);
    }
  }

  update(dt) {
    this.t += dt;
    // 不做视线跟随。眨眼和待机动作由 PIXI ticker（autoUpdate）自己推进。
  }

  draw() {
    // 渲染由 PIXI 自己的 ticker 驱动，这里不用做事
  }

  hitTest(x, y) {
    const b = this.bounds;
    if (!b) return false;
    const insetX = b.w * 0.05;
    const insetY = b.h * 0.05;
    return x >= b.x + insetX && x <= b.x + b.w - insetX &&
           y >= b.y + insetY && y <= b.y + b.h - insetY;
  }

  destroy() {
    try {
      if (this.app) {
        this.app.destroy(true, { children: true, texture: false });
      }
    } catch {
      /* ignore */
    }
    // PIXI 的 destroy(removeView=true) 不一定会把 view 摘掉，
    // 留着的空 canvas 每切一次模型就多一张，这里显式收尾。
    try {
      if (this.canvas && this.canvas.parentNode) {
        this.canvas.parentNode.removeChild(this.canvas);
      }
    } catch {
      /* ignore */
    }
    this.app = null;
    this.model = null;
    this.canvas = null;
    this.bounds = null;
  }
}

window.Live2DPet = Live2DPet;
