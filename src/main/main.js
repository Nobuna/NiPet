'use strict';

const {
  app, BrowserWindow, ipcMain, screen, Menu, Tray,
  nativeImage, net, protocol, shell, dialog, globalShortcut,
} = require('electron');
const path = require('path');
const fs = require('fs');
const readline = require('readline');
const { spawn } = require('child_process');
const { pathToFileURL } = require('url');

const configStore = require('./config');
const { scanAll } = require('./modelScanner');

const ROOT = path.join(__dirname, '..', '..');
const ASSETS_DIR = path.join(ROOT, 'assets');

/**
 * 自检配置还原（v2.11.0）。
 *
 * ★ 为什么要有这一层：自检收尾早期走的是 `configStore.save(backup)`，
 *   而 backup 是 `load()` 跟 DEFAULTS 合并过的产物。每往 DEFAULTS 里加一个新键，
 *   跑一次自检就往用户配置里多写一个键 —— 这次加四个 pomo*，跑完全套自检
 *   用户配置里就凭空多出四行；更糟的是有些自检根本不还原，直接改 scale / quietUntil。
 *   hotkeycheck 早就改成「按原文写回」了（见那段的注释）。
 *
 * ★ v2.11.0 最终做法：**所有一次性 CLI 模式在进程 exit 时统一按原始字节写回**
 *   （见文件末尾 RESTORE_CONFIG_ON_EXIT 那段）。remindcheck / todocheck /
 *   calmcheck 里仍各留一次显式调用作双保险，重复写同一份内容无害。
 *
 * ★ 抓的时机是 createWindow() 一开头：任何自检都还在 setTimeout 里没动手。
 *   写回按原始字节，一个字不改；文件本来不存在就删掉，不凭空造一份。
 *   ★ rawConfigCaptured 守卫：万一某个模式在 createWindow() 之前就退出了，
 *     此时 rawConfigAtBoot 还是 null，绝不能把用户的配置当成「本来不存在」删掉。
 */
let rawConfigAtBoot = null;
let rawConfigCaptured = false;
function captureRawConfig() {
  rawConfigCaptured = true;
  try { rawConfigAtBoot = fs.readFileSync(configStore.configPath(), 'utf8'); }
  catch { rawConfigAtBoot = null; }
}
function restoreRawConfig() {
  if (!rawConfigCaptured) return;
  try {
    const p = configStore.configPath();
    if (rawConfigAtBoot === null) fs.rmSync(p, { force: true });
    else fs.writeFileSync(p, rawConfigAtBoot, 'utf8');
  } catch (err) {
    console.log('[config] 自检还原失败: ' + err.message);
  }
}

/**
 * 配置目录钉死成 `desktop-pet`。
 *
 * ★ 为什么非钉不可：安装版的产品名叫「桌宠」，而 `userData` 默认跟着
 *   `app.getName()` 走 —— 不钉的话，配置文件会跑到 `%APPDATA%\桌宠\`，
 *   和源码版用的 `%APPDATA%\desktop-pet\` **不是同一个目录**。
 *   结果就是：从源码版换成安装版，之前选好的模型、锁定的位置、
 *   提醒时间、热键全部「凭空消失」，用户只会觉得「新版本把设置弄丢了」。
 *
 * ★ 必须在 app ready 之前设，而且要把目录先建出来 ——
 *   有些情况下 Electron 不会替你建，写配置时才炸。
 */
(function pinUserData() {
  try {
    const dir = path.join(app.getPath('appData'), 'desktop-pet');
    fs.mkdirSync(dir, { recursive: true });
    app.setPath('userData', dir);
  } catch (err) {
    console.error('[init] 固定配置目录失败，将退回默认位置:', err.message);
  }
})();

/**
 * 调试产物（截图、快照）写到哪儿。
 *
 * ★ 打包之后 ROOT 在 **asar 归档里**，那是只读的 ——
 *   `--shotodo` / `--selftest` 这类开关直接往里写会 EPERM。
 *   装在安装目录里的时候还好，装到 Program Files 就彻底写不了。
 *   所以打包版一律落到 userData/debug。
 */
function debugDir() {
  const dir = app.isPackaged ? path.join(app.getPath('userData'), 'debug') : ROOT;
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* 建不了就让它后面自己报错，别在这儿吞掉流程 */
  }
  return dir;
}

/**
 * 「可写的那一层」在哪儿。
 *
 * ★ 打包之后 `ROOT` 指向 **app.asar 里面**，那是只读的。凡是用户要往里
 *   丢东西的地方（models/、vendor/），都必须落到 **exe 旁边**。
 *   开发时这两层是同一个目录，所以不用分叉。
 */
function appRoot() {
  return app.isPackaged ? path.dirname(process.execPath) : ROOT;
}

/**
 * 模型文件夹在哪。
 *
 * ★ 为什么不写死 `ROOT/models`：打包成安装版之后 ROOT 在 **asar 归档里面** ——
 *   那东西是只读的，用户没法往里面丢模型，`readdir` 也拿不到后加的文件。
 *   所以安装版默认用 **exe 旁边那个 models/**，并且允许在设置里指到别处
 *   （`config.modelsDir`）—— 已经有一大堆模型躺在老文件夹里的人不用复制 585MB。
 */
function modelsDir() {
  const cfg = configStore.load();
  const custom = typeof cfg.modelsDir === 'string' ? cfg.modelsDir.trim() : '';
  if (custom) return custom;
  return path.join(appRoot(), 'models');
}

/**
 * 把一个"可能在 asar 里"的路径改写成 unpacked 里的真实路径。
 *
 * ★ 为什么非有不可：`child_process.spawn` 交给 **外部程序** 的路径
 *   （powershell.exe 的 `-File`）是操作系统去打开的，操作系统不认识
 *   app.asar 这种归档文件 —— 会直接报「找不到了」。所以这些文件必须在
 *   `asarUnpack` 名单里，路径也要换成 `app.asar.unpacked`。
 */
function unpackedPath(p) {
  return p.replace(/app\.asar([\\/])/, 'app.asar.unpacked$1');
}

/**
 * 模型路径的基准目录。
 *
 * 扫描出来的 `file` / `dir` 一律相对**这个目录**写成 `models/...`，
 * 渲染端拼成 `pet://local/models/...`，协议那头再把 `models/` 换成真实的模型根。
 *
 * ★ 为什么不直接存绝对路径：模型 id 是 `spine:spine/xxx/x.skel` 这种写法，
 *   就存在用户的 config 里。存绝对路径的话，**换一次模型文件夹位置，
 *   配置里那条选择就全废了**（而且用户根本不知道发生了什么）。
 */
function modelsBase() {
  return path.dirname(modelsDir());
}

/**
 * 跑的是哪个版本。
 *
 * ★ 这行是吃过亏的：用户报「整点一直不提醒」，查下来是**进程从昨天的旧版本
 *   一直跑到现在没重启** —— 后来改的通知窗压根没加载。代码改对了不等于
 *   用户手上跑的是新代码，所以版本必须**看得见**（托盘提示 / 菜单 / 日志）。
 */
// ---------------------------------------------------------------- 日期时钟胶囊（v2.12.0）
/** 模板长度上限：挡住手滑粘进来的一整篇文章，也免得胶囊撑成一条横幅 */
const CLOCK_TPL_MAX = 120;
const CLOCK_DEFAULT_TPL = '{yyyy}年{M}月{d}日 {周} {HH}:{mm}:{ss}';

/** 模板白名单收敛：非字符串 / 超长 / 全空白一律回默认 */
function clockTemplate() {
  const raw = configStore.load().clockPillTemplate;
  if (typeof raw !== 'string') return CLOCK_DEFAULT_TPL;
  const t = raw.trim();
  if (!t || t.length > CLOCK_TPL_MAX) return CLOCK_DEFAULT_TPL;
  return t;
}

/** 用户可调项的白名单收敛，面板和自检都读这一份，别各写一套 */
function clockLook() {
  const c = configStore.load();
  const clamp = (v, lo, hi, dflt) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
  };
  return {
    opacity: clamp(c.clockPillOpacity, 0, 100, 88),
    fontSize: clamp(c.clockPillFontSize, 10, 40, 15),
    color: /^#[0-9a-fA-F]{6}$/.test(c.clockPillColor) ? c.clockPillColor : '#eef4fb',
  };
}

/** 现在这一刻该显示什么。未知占位符原样保留，不炸、不吞字。 */
function clockText(template, d = new Date()) {
  const tpl = typeof template === 'string' && template.trim() ? template : CLOCK_DEFAULT_TPL;
  const p = (n) => String(n).padStart(2, '0');
  const h24 = d.getHours();
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  const map = {
    '{yyyy}': String(d.getFullYear()),
    '{yy}': String(d.getFullYear() % 100).padStart(2, '0'),
    '{M}': String(d.getMonth() + 1),
    '{MM}': p(d.getMonth() + 1),
    '{d}': String(d.getDate()),
    '{dd}': p(d.getDate()),
    '{周}': '日一二三四五六'[d.getDay()] === undefined
      ? '' : '周' + '日一二三四五六'[d.getDay()],
    '{H}': String(h24),
    '{HH}': p(h24),
    '{h}': String(h12),
    '{hh}': p(h12),
    '{m}': String(d.getMinutes()),
    '{mm}': p(d.getMinutes()),
    '{s}': String(d.getSeconds()),
    '{ss}': p(d.getSeconds()),
    '{ampm}': h24 < 12 ? '上午' : '下午',
  };
  return tpl.replace(/\{[^{}]+\}/g, (m) => (Object.prototype.hasOwnProperty.call(map, m) ? map[m] : m));
}

// ---- 窗口实例（单例）----
const CLOCK_W = 320;
const CLOCK_H = 44;
let clockPillWin = null;
let clockReady = false;
let clockMouseIgnored = false;   // 主进程侧的穿透标记，自检读它（Electron 没有 getter）
let clockDragging = false;
let clockDragTimer = null;
let clockGrab = { x: 0, y: 0 };

function clockSavedPos() {
  const p = configStore.load().clockPillPos;
  if (!p || !Number.isFinite(p.cx) || !Number.isFinite(p.cy)) return null;
  return { cx: p.cx, cy: p.cy };
}

/**
 * 第一次摆哪儿：独立挂件，默认贴主屏右上角（不是桌宠头顶）。
 * 已有存档且还落在某块屏里就照存档摆。
 */
function clockInitialPos(w) {
  const saved = clockSavedPos();
  if (saved) {
    const x = snapCoord(saved.cx - w / 2);
    const y = snapCoord(saved.cy - CLOCK_H / 2);
    if (pillOnSomeDisplay(x, y, w, CLOCK_H)) return { x, y };
  }
  const d = screen.getPrimaryDisplay().bounds;
  return { x: snapCoord(d.x + d.width - w - 24), y: snapCoord(d.y + 24) };
}

function clockPayload() {
  const look = clockLook();
  return {
    text: clockText(clockTemplate()),
    opacity: look.opacity,
    fontSize: look.fontSize,
    color: look.color,
  };
}

function pushClockState() {
  if (!winAlive(clockPillWin)) return;
  safeSend(clockPillWin, 'pet:clock-state', clockPayload());
}

/** 没有就建。完全独立常驻：桌宠隐藏、全屏都不关它。 */
function ensureClockPill() {
  if (clockPillWin && !clockPillWin.isDestroyed()) return clockPillWin;
  const pos = clockInitialPos(CLOCK_W);
  const w = new BrowserWindow({
    width: CLOCK_W,
    height: CLOCK_H,
    x: pos.x,
    y: pos.y,
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,              // 位置由主进程算（用户拖动走 startClockDrag）
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    focusable: false,            // 桌面挂件，不抢输入焦点
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  clockPillWin = w;
  clockReady = false;
  w.setAlwaysOnTop(true, 'screen-saver');
  w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  applyAppIcon(w);
  w.loadFile(path.join(__dirname, 'clock-pill.html'));

  w.webContents.on('did-finish-load', () => {
    clockReady = true;
    pushClockState();
    applyClockMouse();
    if (!w.isVisible()) w.showInactive();
  });
  // Windows 的 foreground lock 会静默吞掉置顶声明：每拍读回来验，真的置顶才收手
  for (const ms of [50, 150, 350, 700, 1200, 2000, 3200]) {
    setTimeout(() => {
      if (!winAlive(clockPillWin)) return;
      try {
        if (!clockPillWin.isAlwaysOnTop()) clockPillWin.setAlwaysOnTop(true, 'screen-saver');
      } catch { /* 窗口正在销毁 */ }
    }, ms);
  }
  return w;
}

function destroyClockPill() {
  stopClockDrag(false);
  if (clockPillWin && !clockPillWin.isDestroyed()) clockPillWin.destroy();
  clockPillWin = null;
  clockReady = false;
}

/** 每秒走一次：开关开着就建 / 推新内容，关了就拆。跟提醒 tick 各管各的。 */
function clockTick() {
  const on = configStore.load().clockPillEnabled === true;
  if (!on) {
    if (clockPillWin) destroyClockPill();
    return;
  }
  if (!clockPillWin || clockPillWin.isDestroyed()) {
    ensureClockPill();
  } else {
    pushClockState();
    applyClockMouse();
  }
}

/** 页面量完真实尺寸报上来；宽高跟着字号走，中心点保持不动 */
function resizeClockPill(size) {
  const w = clockPillWin;
  if (!winAlive(w) || !size) return;
  const width = Math.max(80, Math.round(Number(size.width) || CLOCK_W));
  const height = Math.max(40, Math.round(Number(size.height) || CLOCK_H));
  const b = w.getBounds();
  if (b.width === width && b.height === height) return;
  // 锁定时**左上角纹丝不动**：字号变了只往右 / 往下长，不悄悄挪中心点。
  // 未锁定时维持原来的"中心点不动"，视觉上更稳。
  const locked = configStore.load().clockPillLocked === true;
  const nx = locked ? b.x : snapCoord(b.x + b.width / 2 - width / 2);
  const ny = locked ? b.y : snapCoord(b.y + b.height / 2 - height / 2);
  w.setBounds({ x: nx, y: ny, width, height });
}

/** 锁定 = 鼠标穿透：下方窗口该点的都能点到，胶囊只负责显示。 */
function applyClockMouse() {
  const w = clockPillWin;
  if (!winAlive(w)) return;
  const locked = configStore.load().clockPillLocked === true;
  clockMouseIgnored = locked;
  try {
    w.setIgnoreMouseEvents(locked, { forward: true });
  } catch { /* 窗口正在销毁，无所谓 */ }
  // 胶囊光标也跟着变：锁着时是默认箭头，解锁才是 move
  safeSend(w, 'pet:clock-locked', { locked });
}

function startClockDrag() {
  const w = clockPillWin;
  if (!winAlive(w) || clockDragging) return;
  // 锁定后不许拖：连拖动状态都不要进，免得松手时又把旧位置写回去
  if (configStore.load().clockPillLocked === true) return;
  const p = screen.getCursorScreenPoint();
  const b = w.getBounds();
  clockGrab = { x: p.x - b.x, y: p.y - b.y };
  clockDragging = true;
  const step = () => {
    if (!clockDragging || !winAlive(clockPillWin)) return;
    const q = screen.getCursorScreenPoint();
    clockPillWin.setPosition(snapCoord(q.x - clockGrab.x), snapCoord(q.y - clockGrab.y));
    clockDragTimer = setTimeout(step, 16);
  };
  clockDragTimer = setTimeout(step, 16);
}

function stopClockDrag(save) {
  clockDragging = false;
  if (clockDragTimer) clearTimeout(clockDragTimer);
  clockDragTimer = null;
  if (save && winAlive(clockPillWin)) {
    const b = clockPillWin.getBounds();
    configStore.save({
      clockPillPos: {
        cx: Math.round(b.x + b.width / 2),
        cy: Math.round(b.y + b.height / 2),
      },
    });
  }
}

const APP_VERSION = (() => {
  try {
    return require(path.join(ROOT, 'package.json')).version || '?';
  } catch {
    return '?';
  }
})();

let win = null;
let tray = null;
let dragTimer = null;
let ignoreMouseState = false;
let quitting = false;
/** 有多少个窗口成功挂上了应用图标（自检要看这个 —— 只验"文件存在"等于没验） */
let iconAppliedCount = 0;

// ---------------------------------------------------------------- 窗口尺寸守卫
/**
 * 为什么要专门守尺寸？
 *
 * 本机实测（Windows，屏幕缩放 125%，透明无边框窗口）：有两类操作会让系统
 * 顺手把窗口尺寸也改掉 ——
 *   1) setPosition 移动窗口：每拖一轮高度 +16px，而且不封顶，
 *      连拖几轮能从 464 涨到 584；
 *   2) setIgnoreMouseEvents 切换鼠标穿透：每次 ±2px。
 * 渲染层是按窗口大小缩放角色的，所以用户看到的现象就是"一拖就变大"。
 *
 * 试过但都没用的办法：resizable:false、去掉 transparent、去掉 alwaysOnTop、
 * useContentSize、setContentBounds 显式带宽高 —— 全都照样漂。
 * 所以不跟它讲道理：记住"期望尺寸"，一旦被改就按回去。
 */
let desiredSize = null;   // 最近一次"我们认可"的窗口尺寸
let sizeGuardBusy = false;
let dragFreezeSize = false;   // 拖拽期间锁死窗口尺寸（见 startDrag）
let dragSizeMin = null;        // 拖拽过程中尺寸的极值，用来验证"没抖过"
let dragSizeMax = null;
const SIZE_DBG = process.argv.includes('--dragcheck') || process.argv.includes('--size-dbg');

/**
 * ★ 窗口"还活着吗"的**唯一**判据。
 *
 * 为什么不直接用 `win.isDestroyed()`：
 *
 *   Electron 的销毁是**分阶段**的。窗口收到 close、webContents 开始拆除，
 *   但原生窗口对象还没真正释放 —— 这段时间里 `win.isDestroyed()` **仍然返回 false**，
 *   而访问 `win.webContents` 会抛 `TypeError: Object has been destroyed`。
 *
 *   也就是说 `isDestroyed()` 返回 false **不等于** `webContents` 还能用。
 *   拿它当守卫，恰恰在"窗口正在被销毁"这个最需要守卫的时刻失效了。
 *
 *   而这个窗口期恰好是定时器回调最容易撞上的 —— 比如用户正要点掉面板，
 *   那个 50ms 的光标轮询正好这一拍跑到。
 *
 * 所以这里的判据是：**试着碰一下 webContents，碰得到就是活的**。
 * 整个访问包在 try/catch 里，销毁中的窗口一律当"没了"处理。
 *
 * @param {Electron.BrowserWindow|null} w
 * @returns {Electron.WebContents|null} 活的 webContents，拿不到就 null
 */
function liveWebContents(w) {
  if (!w) return null;
  try {
    if (w.isDestroyed()) return null;
    const wc = w.webContents;          // ← 销毁中的窗口在这里抛
    if (!wc || wc.isDestroyed()) return null;
    return wc;
  } catch {
    return null;                        // 已经销毁了
  }
}

/**
 * 窗口还能用吗？（比 liveWebContents 更宽松 —— 只要窗口对象本身没销毁）
 *
 * 同样要包 try/catch：销毁中的窗口连 `isDestroyed()` 都可能抛。
 */
function winAlive(w) {
  if (!w) return false;
  try {
    return !w.isDestroyed();
  } catch {
    return false;
  }
}

/**
 * 安全地给某个窗口的渲染进程发消息。窗口没了就当没发过。
 *
 * 所有 `win.webContents.send(...)` 都该走这个 ——
 * 直接调的话，撞上销毁窗口就是一次 uncaughtException，
 * 而 Electron 会把它变成一个**没法关的系统级红叉弹窗**，直接挡住桌宠。
 */
// ★ v2.10.0 起用 rest 参数：绝大多数调用还是「一个 payload」，
//   但试听那条要顺手带一个 { preview: true } 标记过去。
//   写成 ...args 对老调用零影响，wc.send(channel, ...args) 展开后跟原来一模一样。
function safeSend(w, channel, ...args) {
  const wc = liveWebContents(w);
  if (!wc) return false;
  try {
    wc.send(channel, ...args);
    return true;
  } catch {
    return false;                       // 发的那一刻刚好销毁了
  }
}

/**
 * 安全地在某个窗口的渲染进程里跑一段 JS，返回它的值。
 *
 * ★ 为什么需要它：
 *   `executeJavaScript` 有两种失败方式，两种都很常见：
 *     ① 同步抛 —— 窗口正在销毁，`wc` 已经不是活的了；
 *     ② **返回 rejected promise** —— 渲染帧在请求完成前就被销毁了，
 *        错误是 `Render frame was disposed before the request completed`。
 *   ② 最阴险：`await` 写在 `setTimeout(async () => …)` 里时，
 *   一次 reject 会顺着 async 函数往上冒 —— 自检那套 `app.exit()` 就在
 *   函数末尾，一旦中间断了，**退出那行永远不执行**，进程就一直挂着，
 *   看起来像"卡住了"。
 *
 * 所以：所有自检里的 `await wc.executeJavaScript(...)` 都得走这个。
 */
async function safeExec(wc, code, fallback = null) {
  if (!wc) return fallback;
  try {
    if (wc.isDestroyed()) return fallback;
    const v = await wc.executeJavaScript(code);
    return v === undefined ? fallback : v;
  } catch {
    return fallback;                    // 窗口没了 / 渲染帧被销毁
  }
}

/**
 * 窗口版的 safeExec —— 直接吃窗口对象，内部自己取 webContents。
 */
async function safeExecWin(w, code, fallback = null) {
  const wc = liveWebContents(w);
  if (!wc) return fallback;
  return safeExec(wc, code, fallback);
}

// --------------------------------------------------- 外观（v2.9.5 起，v2.9.6 双维度）
/**
 * 外观拆成两个**正交**维度，CSS 里分别是 html[data-theme] 和 html[data-surface]：
 *   theme   —— 强调色 amber / blue / teal / violet（v2.9.5，只换 --accent 一组）
 *   surface —— 材质 dark / acrylic / glass（v2.9.6，换表面 / 正文 / 描边 / 圆角）
 * 3 × 4 = 12 种自由组合。dark 就是 :root 的原值，老用户升级后外观不变。
 *
 * ★ 为什么是「白名单 + 回退」：配置文件是用户能直接编辑的 JSON，
 *   写个拼错的值不该让六个窗口落到一个没人定义过 CSS 变体的状态 ——
 *   那样界面会悄悄掉回 :root，用户只会觉得「切换没生效」。
 */
const PET_THEMES = ['amber', 'blue', 'teal', 'violet'];
const SURFACES = ['dark', 'acrylic', 'glass'];

function currentAppearance() {
  let cfg = {};
  try { cfg = configStore.load(); } catch { /* 读不到就用默认值 */ }
  return {
    theme: PET_THEMES.includes(cfg.theme) ? cfg.theme : 'amber',
    surface: SURFACES.includes(cfg.surface) ? cfg.surface : 'dark',
  };
}
// 这两个便捷函数留给 settingsState() 和一批自检，省得处处解构
function currentTheme() { return currentAppearance().theme; }
function currentSurface() { return currentAppearance().surface; }

/**
 * 把当前外观推给**每一个**窗口，不只主窗和设置面板。
 *
 * ★ 不能只搭 broadcast() 的 pet:config-changed 顺风车：待办 / 提醒 /
 *   通知 / 倒计时胶囊平时根本不收那条消息，少了这一句它们还停在旧外观。
 *   外观是全局的，得走一次全窗广播。
 */
function broadcastAppearance() {
  const look = currentAppearance();
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed()) safeSend(w, 'pet:appearance-changed', look);
  }
}

// ★ 这条同步通道必须注册在**模块顶层**：preload 会在页面加载前 sendSync 拿初值，
//   放到 registerIpc()（app.whenReady 里）就晚了，窗口可能已经建好。
//   handler 里无论如何都写 returnValue，绝不让渲染进程卡在同步等待上。
ipcMain.on('pet:appearance-get-sync', (e) => {
  e.returnValue = currentAppearance();
});

/**
 * 主进程里"未捕获异常"的累计次数。
 *
 * 那个红叉框是 Electron 弹的**未捕获异常**对话框 —— 也就是说，
 * 只要这个数涨了，就说明**已经弹过框了**（被下面的兜底吃掉，但框已经出现）。
 *
 * 自检（`--remindcheck` ⑭ 段）用它来验竞态压测：跑完一堆
 * "窗口刚创建就被销毁"的动作之后，这个数必须还是 0。
 *
 * 比"没看到弹窗"可靠得多 —— 弹窗是系统级的，测试环境里不一定看得见，
 * 但异常一定从这里过。
 */
let crashCount = 0;
let crashSample = '';

/**
 * 把尺寸吸附到"物理像素正好是整数"的 DIP 值。
 *
 * 这一步是整个守卫能不能生效的关键。125% 缩放下 1 DIP = 1.25 物理像素，
 * 387 DIP 对应 483.75 像素，系统取整成 484，再换回 DIP 就是 387.2 —— 于是
 * setSize(387) 的结果永远是 388，纠正动作白做，漂移一轮轮攒起来。
 * 换成 388（=485/1.25）就整除，尺寸能稳稳停住。
 */
function snapToPhysical(value) {
  if (!win || win.isDestroyed()) return value;
  let k = 1;
  try {
    k = screen.getDisplayMatching(win.getBounds()).scaleFactor || 1;
  } catch {
    /* 拿不到就用 1，不影响功能 */
  }
  return snapSizeToGrid(value, k);
}

/**
 * 把一个 DIP 坐标吸附到"物理像素正好是整数"的格子上。
 *
 * 这是解决拖拽抖动的关键一环。
 *
 * Electron 在 Windows 上算窗口矩形用的是
 *   left  = floor(x * scale)
 *   right = ceil((x + w) * scale)
 * 位置一旦不在物理像素格子上，右边就会比"位置 + 宽"多出不到 1 个物理像素，
 * 窗口尺寸每帧抖 1px —— 每一帧都是一次 resize，渲染层跟着重排版，角色就抖。
 * 把位置吸附到网格上，两条边都落在整数物理像素上，尺寸就分毫不差。
 */
function snapCoordToGrid(value, scale) {
  if (!(scale > 0)) return value;
  return Math.round(value * scale) / scale;
}

/**
 * 把一个 DIP 尺寸吸附到"物理像素正好是整数"的格子上。
 *
 * 注意 Electron 在 Windows 上这套坐标有两层：
 *   setBounds 写的是**客户区**尺寸，getSize 读回来的是**外框**尺寸（多一圈边框）。
 *   所以"读回来再写回去"是个正反馈 —— 每次都把尺寸放大一点（实测每秒长 60px）。
 *   结论：拖拽期间尺寸必须写**固定值**，不能读回来再写。
 */
function snapSizeToGrid(value, scale) {
  if (!(scale > 0)) return value;
  let best = value;
  let bestErr = Infinity;
  // 从最靠近原值的偏移往外找；误差相同就取离原值更近的，别平白把窗口挪几像素。
  for (let i = 0; i <= 4; i++) {
    for (const d of (i === 0 ? [0] : [-i, i])) {
      const v = value + d;
      if (v < 100) continue;
      const err = Math.abs(v * scale - Math.round(v * scale));
      if (err < bestErr - 1e-9) {
        bestErr = err;
        best = v;
        if (err < 1e-9) return best;   // 正好整除，不用再往远处找
      }
    }
  }
  return best;
}

/** 把当前实际尺寸（吸附后）记为期望值 */
function rememberSize() {
  if (!win || win.isDestroyed()) return;
  const [w, h] = win.getSize();
  desiredSize = { w: snapToPhysical(w), h: snapToPhysical(h) };
  if (SIZE_DBG) console.log(`[size] remember ${w}x${h} → 期望 ${desiredSize.w}x${desiredSize.h}`);
  // 实际值和吸附值不一致时先对齐一次，不然后面每次纠正都会被取整打回
  if (desiredSize.w !== w || desiredSize.h !== h) restoreSize();
}

/** 尺寸被系统改了？按回期望值 */
let sizeRetryAfter = 0;
const SIZE_TOLERANCE = 2;   // 1～2px 的取整抖动不管，硬刚反而按不回去

function restoreSize() {
  if (!desiredSize || sizeGuardBusy || !winAlive(win)) return;
  // 拖拽期间冻结尺寸：写尺寸就会产生 resize 事件，渲染层跟着重排版 → 抖动。
  // 尺寸的事留到松手后再一次性按回去（stopDrag → restoreSoon）。
  if (dragFreezeSize) return;

  try {
    const [w, h] = win.getSize();
    const dw = Math.abs(w - desiredSize.w);
    const dh = Math.abs(h - desiredSize.h);
    if (dw <= SIZE_TOLERANCE && dh <= SIZE_TOLERANCE) return;
    if (Date.now() < sizeRetryAfter) return;

    if (SIZE_DBG) console.log(`[size] restore ${w}x${h} → ${desiredSize.w}x${desiredSize.h}`);
    sizeGuardBusy = true;
    try {
      win.setSize(desiredSize.w, desiredSize.h);
      // 有时候系统就是不认这个尺寸（比如差 1px 时它有自己的取整逻辑），
      // 那就别每 16ms 打一次，歇一会儿再试，省得白烧 CPU。
      const [nw, nh] = win.getSize();
      sizeRetryAfter = (nw === w && nh === h) ? Date.now() + 400 : 0;
      // setSize 同样会动 z 序。拖拽时每 tick 都调一遍太浪费，交给 stopDrag 收尾；
      // 其它时候（切换穿透、缩放）就地补一次，否则任务栏会盖上来。
      if (!dragTimer) raiseTop();
    } finally {
      sizeGuardBusy = false;
    }
  } catch (err) {
    // 窗口正在被销毁 —— 尺寸纠正不上了就算了。
    // ★ 这里**必须**吞掉：restoreSize 是被 setTimeout 调的，
    //   定时器回调里抛异常 = uncaughtException = Electron 弹一个没法关的红叉框。
    console.warn('[size] 尺寸纠正失败:', err.message);
  }
}

/**
 * 做一件可能触发尺寸漂移的事，然后把尺寸按回去。
 * 漂移是异步落地的（消息队列里晚半拍），所以要多补几次。
 */
function restoreSoon() {
  restoreSize();
  for (const d of [40, 120, 300]) setTimeout(restoreSize, d);
}

// ---------------------------------------------------------------- 自定义协议
// 把本地文件通过 pet:// 暴露给渲染进程，解决 file:// 页面读模型被 CORS 拦的问题
protocol.registerSchemesAsPrivileged([{
  scheme: 'pet',
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true,
  },
}]);

const MIME = {
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.moc3': 'application/octet-stream',
  '.skel': 'application/octet-stream',
  '.atlas': 'text/plain; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
};

function registerProtocol() {
  protocol.handle('pet', async (request) => {
    try {
      const u = new URL(request.url);
      // pet://local/<相对路径>
      const relPath = decodeURIComponent(u.pathname).replace(/^\/+/, '');
      // 三套基准，别混：
      //   models/  → 真实模型根（安装版在 exe 旁边、或者用户自己指的位置）
      //   vendor/  → exe 旁边的 vendor（用户要往里丢 Cubism Core）
      //   其余     → 应用目录（assets / src，打包后在 asar 里，只读但能读）
      let base = ROOT;
      if (relPath === 'models' || relPath.startsWith('models/')) base = modelsBase();
      else if (relPath === 'vendor' || relPath.startsWith('vendor/')) base = appRoot();
      const abs = path.resolve(base, relPath);

      // 越界保护：只允许读取这个基准目录内的文件
      if (!abs.startsWith(base)) {
        return new Response('forbidden', { status: 403 });
      }

      const data = await fs.promises.readFile(abs);
      const type = MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream';
      return new Response(data, {
        status: 200,
        headers: {
          'Content-Type': type,
          'Content-Length': String(data.length),
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-cache',
        },
      });
    } catch (err) {
      if (err.code === 'ENOENT') return new Response('not found', { status: 404 });
      console.error('[protocol] 读取失败:', err.message);
      return new Response('error', { status: 500 });
    }
  });
}

// ---------------------------------------------------------------- 窗口
function defaultPosition(size) {
  const wa = screen.getPrimaryDisplay().workArea;
  return {
    x: Math.round(wa.x + wa.width - size.width - 48),
    y: Math.round(wa.y + wa.height - size.height + 6),
  };
}

/**
 * 把窗口尺寸限制在屏幕工作区内。
 * 窗口比屏幕还大时 Windows 会自己缩，setSize 也就不听使唤了，
 * 尺寸守卫会一直空转。所以宁可把尺寸压住，角色照样按窗口自适应。
 */
function clampToWorkArea(width, height, point) {
  const d = point
    ? screen.getDisplayNearestPoint(point)
    : screen.getPrimaryDisplay();
  const wa = d.workArea;
  return {
    width: Math.max(120, Math.min(Math.round(width), wa.width)),
    height: Math.max(120, Math.min(Math.round(height), wa.height)),
  };
}

/**
 * 记住的位置还够不够"看得见"？
 * 换了显示器、拔了副屏之后，旧坐标可能整个落在屏幕外，桌宠就再也找不回来了。
 * 至少要有 80x40 的可见区域，否则退回默认位置。
 */
function hasEnoughOnScreen(pos, size) {
  if (!pos || typeof pos.x !== 'number' || typeof pos.y !== 'number') return false;
  return screen.getAllDisplays().some((d) => {
    const wa = d.workArea;
    const ix = Math.min(pos.x + size.width, wa.x + wa.width) - Math.max(pos.x, wa.x);
    const iy = Math.min(pos.y + size.height, wa.y + wa.height) - Math.max(pos.y, wa.y);
    return ix >= 80 && iy >= 40;
  });
}

function createWindow() {
  captureRawConfig();   // ★ v2.11.0：自检收尾要按原文写回 config.json
  const cfg = configStore.load();
  const size = clampToWorkArea(
    (cfg.windowSize || { width: 380, height: 460 }).width,
    (cfg.windowSize || { width: 380, height: 460 }).height
  );
  const pos = hasEnoughOnScreen(cfg.windowPos, size)
    ? cfg.windowPos
    : defaultPosition(size);

  win = new BrowserWindow({
    width: size.width,
    height: size.height,
    x: pos.x,
    y: pos.y,
    transparent: true,
    frame: false,
    // 必须是 true：Windows 上 resizable:false 会让 setSize 完全失效，
    // 无级缩放根本调不动窗口。无边框窗口用户本来也拖不了边缘，放开无副作用。
    resizable: true,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: !!cfg.alwaysOnTop,
    backgroundColor: '#00000000',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      webgl: true,
    },
  });

  win.setAlwaysOnTop(!!cfg.alwaysOnTop, 'screen-saver');
  // 桌宠不在任务栏留条目，但 Alt+Tab / 任务管理器里还是会露面 —— 图标要挂上
  applyAppIcon(win);
  if (typeof cfg.opacity === 'number') win.setOpacity(cfg.opacity);

  const lfQuery = {};
  for (const a of process.argv) {
    const m = /^--q-(\w+)=(.+)$/.exec(a);
    if (m) lfQuery[m[1]] = m[2];
  }
  win.loadFile(path.join(ROOT, 'src', 'renderer', 'index.html'),
    Object.keys(lfQuery).length ? { query: lfQuery } : undefined);

  // 记下"出厂尺寸"当作期望值。注意要读实际值：请求 951x1151 时
  // Windows 会按工作区高度裁一下，两者并不相等。
  rememberSize();

  // 透明窗口的 ready-to-show 不一定触发，三条路径兜底，先到先得
  //
  // ★ reveal 是被 setTimeout 调的（100ms / 1500ms 两条兜底路径），
  //   定时器回调里抛异常 = uncaughtException = Electron 弹一个**关不掉**的红叉框，
  //   直接把桌宠挡在后面 —— 用户看到的正是这个。
  //   而 `win.isDestroyed()` 在窗口"正在被销毁"的那段时间**仍然返回 false**，
  //   紧接着的 showInactive() / setAlwaysOnTop() 就会抛 "Object has been destroyed"。
  //   所以这里只能靠 try/catch 兜，不能靠 isDestroyed 判断。
  let shown = false;
  const reveal = () => {
    if (shown || !winAlive(win)) return;
    shown = true;
    try {
      win.showInactive(); // 不抢焦点
      // show 之后必须重申一次：Windows 上先设 topmost 再 show 有时会被丢掉
      win.setAlwaysOnTop(!!configStore.load().alwaysOnTop, 'screen-saver');
      raiseTop();
      const d = screen.getPrimaryDisplay();
      if (process.argv.includes('--dev')) {
        console.log('[window] bounds=', JSON.stringify(win.getBounds()),
          'scale=', d.scaleFactor, 'workArea=', JSON.stringify(d.workArea));
      }
    } catch (err) {
      // 窗口正在被销毁 —— 露不出来就算了，绝不能往上抛
      console.warn('[window] reveal 失败（窗口可能正在销毁）:', err.message);
    }
  };
  win.once('ready-to-show', reveal);
  win.webContents.once('did-finish-load', () => setTimeout(reveal, 100));
  // ★ v2.10.0：首帧之后把已设好的自定义音频推给常驻窗口解码缓存。
  //   晚了不要紧（期间到点会先走内置音），但不能不推 —— 不推就永远放不出自定义音。
  win.webContents.once('did-finish-load', () => setTimeout(pushSfxSounds, 120));
  // ★ v2.11.0：窗口重载（崩溃恢复 / 手动刷新）时把陪坐状态重新压一次，
  //   否则番茄钟还在跑，桌宠却已经回到蹦跶 + 自言自语了。
  win.webContents.once('did-finish-load', () => setTimeout(pushCompanion, 140));
  setTimeout(reveal, 1500);

  // 任务栏、其他置顶窗口都可能把桌宠挤下去。事件驱动是主力（点击 / 拖完 / 切换穿透
  // 都会立刻重申），这个定时器只是兜底：万一有我们没预料到的路径动了 z 序，
  // 最多 3 秒也会被抬回来。原来设的是 20 秒，用户点一下它能在任务栏后面待很久。
  const topKeeper = setInterval(() => raiseTop(), 3000);
  win.on('closed', () => clearInterval(topKeeper));

  // 被点击（获得焦点）、重新显示都是在跟任务栏抢 z 序的时机。
  // 注意不要挂在 blur 上：右键菜单一弹窗口就失焦，那样会把窗口顶到自己的菜单上面。
  win.on('focus', () => raiseTop());

  // 拖拽时如果系统偷偷改了尺寸，记一笔。
  //
  // 这里**不**就地按回去 —— 按回去就要写尺寸，一写就又是一次 resize，
  // 渲染层跟着重排版，抓在手里就是抖。尺寸统一留到松手后一次性纠正。
  // 拖拽期间渲染层是冻结的（见 pet:dragging），这几个 resize 事件不会引起重排。
  let resizeEvents = 0;   // 窗口尺寸被改的次数：拖拽时这个数会飙到每秒 60 次 → 角色抖
  win.on('resize', () => {
    resizeEvents++;
    if (process.argv.includes('--size-dbg')) {
      const [w, h] = win.getSize();
      console.log(`[size] resize 事件 ${w}x${h} dragging=${!!dragTimer} ` +
        `desired=${desiredSize ? desiredSize.w + 'x' + desiredSize.h : 'null'}`);
    }
  });

  // 藏起来就通知渲染进程停帧。桌宠是常驻后台的，不停的话
  // （webPreferences 里关了 backgroundThrottling）会一直 60fps 空转。
  const sendPaused = (p) => {
    safeSend(win, 'pet:paused', p);
  };
  win.on('hide', () => sendPaused(true));
  win.on('show', () => {
    sendPaused(false);
    raiseTop();
  });

  // 调试：打印显示器布局（多屏下坐标可能是负的，吸附/钳制都依赖这个）
  if (process.argv.includes('--displays')) {
    const all = screen.getAllDisplays();
    const primary = screen.getPrimaryDisplay();
    console.log('[displays] 共 ' + all.length + ' 块，主屏 id=' + primary.id);
    for (const d of all) {
      console.log('[displays] id=' + d.id +
        ' bounds=' + d.bounds.x + ',' + d.bounds.y + ' ' + d.bounds.width + 'x' + d.bounds.height +
        ' workArea=' + d.workArea.x + ',' + d.workArea.y + ' ' + d.workArea.width + 'x' + d.workArea.height +
        ' scale=' + d.scaleFactor +
        (d.id === primary.id ? ' [主]' : ''));
    }
    const b = win.getBounds();
    console.log('[displays] 窗口 bounds=' + b.x + ',' + b.y + ' ' + b.width + 'x' + b.height +
      ' → getDisplayMatching=' + screen.getDisplayMatching(b).id);
    app.exit(0);
  }

  // 调试：把整棵菜单树打印出来。
  // 菜单类的问题（"点不了""勾不上"）光看代码看不出来，对着这份树逐条核对最省事。
  if (process.argv.includes('--menudump')) {
    setTimeout(() => {
      const line = (item, depth) => {
        const pad = '  '.repeat(depth);
        const mark = item.type === 'separator' ? '---'
          : (item.type === 'radio' ? '(•)' : (item.type === 'checkbox' ? (item.checked ? '[✓]' : '[ ]') : ''));
        console.log(`[menudump] ${pad}${mark} ${item.label}` +
          (item.enabled === false ? '  (置灰)' : ''));
        if (item.submenu) item.submenu.items.forEach((it) => line(it, depth + 1));
      };
      buildMenu().items.forEach((it) => line(it, 0));
      app.exit(0);
    }, 1500);
  }

  // 调试：确认隐藏时渲染循环真的停了，再显示时能接回来
  if (process.argv.includes('--pausetest')) {
    const readPaused = () => win.webContents.executeJavaScript('!!window.__petPaused')
      .catch(() => 'n/a');
    setTimeout(async () => {
      const before = await readPaused();
      win.hide();
      await new Promise((r) => setTimeout(r, 600));
      const hidden = await readPaused();
      win.showInactive();
      await new Promise((r) => setTimeout(r, 600));
      const shown = await readPaused();
      console.log(`[pausetest] 正常=${before} 隐藏后=${hidden} 恢复后=${shown} ` +
        (hidden === true && shown === false ? '✓' : '✗'));
      app.exit(0);
    }, 2800);
  }

  win.on('close', () => {
    if (!quitting) {
      // 正常来说桌宠没有关闭按钮，走到这里就是托盘退出
      quitting = true;
      app.quit();
    }
  });

  win.on('closed', () => {
    win = null;
    if (hoverTimer) {
      clearInterval(hoverTimer);
      hoverTimer = null;
    }
  });
  startHoverWatcher();

  // 开发模式打开 devtools
  if (process.argv.includes('--devtools')) {
    win.webContents.openDevTools({ mode: 'detach' });
  }

  // 把渲染进程的报错转发到终端，方便排查
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) console.log('[renderer]', message);
  });

  // 调试：验证 Ctrl+滚轮无级缩放是否真的改变了窗口尺寸
  if (process.argv.includes('--scaletest')) {
    setTimeout(async () => {
      // ★ 自检不许污染用户设置：滚轮走的是真实 applyScale()，220ms 后会
      //   saveConfig 把 scale 落盘。跑完必须**按原文写回**，否则测一次
      //   桌宠就悄悄变了大小（settingcheck 早就是这么做的）。
      const cfgPath = configStore.configPath();
      let rawCfg = null;
      try { rawCfg = fs.readFileSync(cfgPath, 'utf8'); } catch { /* 没有就跳过 */ }
      const restoreCfg = () => {
        if (rawCfg === null) return;
        try { fs.writeFileSync(cfgPath, rawCfg); } catch { /* 写不了就算了 */ }
      };

      const before = win.getBounds();
      console.log('[scale] 初始 ' + before.width + 'x' + before.height);
      // ★ v2.9.3：缩放不该再碰气泡（原来会弹一个会乱晃的百分比气泡）。
      //   验的是**真实 DOM 文本**，不是"源码里有没有那个函数"。
      const readBubble = () => win.webContents.executeJavaScript(
        '(() => { const e = document.getElementById("bubble");'
        + ' return e ? e.textContent : null; })()'
      ).catch(() => null);
      const bubbleBefore = await readBubble();

      const cx = Math.round(before.width / 2);
      const cy = Math.round(before.height * 0.7);

      // ★ v2.9.5：自检不许依赖用户当前停在哪一档。
      //   本机实测用户把桌宠停在上限 2.5 倍 —— 再往上滚一格也不会变大，
      //   不是缩放坏了，是没地方可涨。两个方向都试一遍：常规方向滚完尺寸
      //   没动就反向再滚一轮，只要有一轮真的变了就算通过。
      //   （反向那轮只在第一轮**没变**时才跑，此时窗口尺寸没变，cx/cy 仍有效。）
      const burst = (deltaY) => new Promise((resolve) => {
        const b0 = win.getBounds();
        let i = 0;
        const timer = setInterval(() => {
          win.webContents.sendInputEvent({
            type: 'mouseWheel',
            x: cx,
            y: cy,
            deltaX: 0,
            deltaY,
            modifiers: ['control'],
            canScroll: true,
          });
          if (++i >= 4) {
            clearInterval(timer);
            setTimeout(() => resolve({ b0, b1: win.getBounds() }), 800);
          }
        }, 150);
      });

      let r = await burst(120);
      const firstMoved = r.b1.width !== r.b0.width || r.b1.height !== r.b0.height;
      if (!firstMoved) r = await burst(-120);
      const after = r.b1;
      const grew = after.width > r.b0.width && after.height > r.b0.height;
      const shrank = after.width < r.b0.width && after.height < r.b0.height;
      const moved = grew || shrank;
      console.log(`[scale] ${moved ? '✓' : '✗'} 窗口真的跟着滚轮缩放了 — ` +
        r.b0.width + 'x' + r.b0.height + ' → ' + after.width + 'x' + after.height +
        '  scale=' + configStore.load().scale);

      const bubbleAfter = await readBubble();
      const isPct = /^\d+%$/.test(String(bubbleAfter || '').trim());
      const untouched = bubbleAfter === bubbleBefore;
      console.log(`[scale] ${!isPct && untouched ? '✓' : '✗'} 缩放没有弹百分比气泡、也没改气泡内容 — ` +
        `前=${JSON.stringify(bubbleBefore)} 后=${JSON.stringify(bubbleAfter)}`);
      restoreCfg();
      app.exit(moved && !isPct && untouched ? 0 : 1);
    }, 3200);
  }

  // 调试：验证"拖拽时窗口尺寸不许变"。
  // 用合成光标驱动真实的 startDrag() 轮询循环，不依赖物理鼠标。
  if (process.argv.includes('--dragcheck')) {
    setTimeout(() => {
      const [w0, h0] = win.getSize();
      let t = 0;

      try {
        const orig = screen.getCursorScreenPoint;
        screen.getCursorScreenPoint = () => {
          const p = orig.call(screen);
          return { x: p.x + t * 6, y: p.y + t * 3 };
        };
      } catch (err) {
        console.log('[dragcheck] 无法替换光标接口: ' + err.message);
        app.exit(1);
        return;
      }

      console.log('[dragcheck] 起始尺寸 ' + w0 + 'x' + h0);

      // 拖 N 轮，每轮停手后等 500ms 让延时纠正落地再量
      let round = 0;
      const results = [];
      const resizeCounts = [];
      const relayoutCounts = [];
      const sizeRanges = [];   // 每轮拖拽过程中尺寸的极值：抖动的直接证据

      const runRound = async () => {
        round++;
        if (round > 6) {
          const bad = results.filter(Boolean).length;
          console.log('[dragcheck] 6 轮结果: ' + results
            .map((ok, i) => `第${i + 1}轮 ${ok ? '✓' : '✗'}`).join(' '));
          console.log(`[dragcheck] 最终尺寸 ${win.getSize().join('x')} 期望 ` +
            `${desiredSize.w}x${desiredSize.h} ` +
            (bad === results.length ? '全程稳定 ✓' : `✗ ${results.length - bad} 轮漂移`));
          // 抖动指标：每轮拖拽 1.6 秒（约 100 帧）。
          //   resize  = 窗口尺寸被改动的次数
          //   relayout= 渲染层因此重新排版的次数 —— **这个才是肉眼看到的抖动**，
          //            每帧一次的话就是每秒抖 60 次
          //   尺寸极值 = 拖拽过程中窗口宽高的波动范围，理想值是 0
          const sum = (a) => a.reduce((x, y) => x + y, 0);
          console.log(`[dragcheck] 每轮 resize 次数 ${resizeCounts.join('/')} 合计 ${sum(resizeCounts)}`);
          console.log(`[dragcheck] 每轮重排次数 ${relayoutCounts.join('/')} 合计 ${sum(relayoutCounts)} ` +
            (sum(relayoutCounts) <= 6 ? '（不抖 ✓）' : '（会抖 ✗）'));
          // 尺寸极值：拖拽过程中窗口宽高的波动范围。
          //   ≤2px 是正常的取整噪声（客户区/外框差一圈边框）；
          //   一旦超过 4px 就是"误差在累积"（窗口越拖越大），那是另一个 bug。
          const maxRange = sizeRanges.reduce((m, s) => {
            const [dw, dh] = s.split('x').map(Number);
            return Math.max(m, dw, dh);
          }, 0);
          console.log(`[dragcheck] 每轮拖拽中尺寸波动 ${sizeRanges.join(' ')} ` +
            `最大 ${maxRange}px ` +
            (maxRange <= 2 ? '（尺寸稳定 ✓）' : '（尺寸在累积 ✗）'));
          app.exit(0);
          return;
        }

        t = 0;
        const sign = round % 2 === 0 ? -1 : 1;
        const ticker = setInterval(() => { t += sign; }, 16);
        const resizeBefore = resizeEvents;
        const relayoutBefore = await win.webContents
          .executeJavaScript('window.__relayoutCount || 0').catch(() => 0);
        startDrag();

        setTimeout(async () => {
          clearInterval(ticker);
          stopDrag(false);
          resizeCounts.push(resizeEvents - resizeBefore);
          // 记录拖拽过程中窗口尺寸的波动范围
          if (dragSizeMin && dragSizeMax) {
            const dw = dragSizeMax.w - dragSizeMin.w;
            const dh = dragSizeMax.h - dragSizeMin.h;
            sizeRanges.push(`${dw}x${dh}`);
          } else {
            sizeRanges.push('0x0');
          }
          await new Promise((r) => setTimeout(r, 500));
          const relayouts = await win.webContents
            .executeJavaScript('window.__relayoutCount || 0').catch(() => relayoutBefore);
          relayoutCounts.push(relayouts - relayoutBefore);
          const [w, h] = win.getSize();
          const ok = Math.abs(w - desiredSize.w) <= SIZE_TOLERANCE &&
            Math.abs(h - desiredSize.h) <= SIZE_TOLERANCE;
          results.push(ok);
          console.log(`[dragcheck] 第 ${round} 轮后 ${w}x${h} ` +
            (ok ? '✓' : `✗ 偏差 ${w - desiredSize.w}x${h - desiredSize.h}`));
          runRound();
        }, 1600);
      };

      runRound();
    }, 2800);
  }

  // 调试：验证"真实鼠标拖拽"路径下渲染层确实冻结了。
  //
  // --dragcheck 走的是主进程 startDrag()，本条走的是**渲染层自己的 mousemove**
  // → api.dragStart() 这条链，也就是用户真实操作的那条。两条都得不抖才算修好。
  //
  // 注入的鼠标事件不会移动系统光标，所以主进程的拖拽轮询读到的是一个不动的光标，
  // 窗口原地不动 —— 但拖拽循环照样在跑，setBounds 照样每 16ms 调一次，
  // resize 事件照样在发。这正是要验的场景：resize 事件在飞，重排必须是 0。
  if (process.argv.includes('--mousedragcheck')) {
    setTimeout(async () => {
      const js = (code) => win.webContents.executeJavaScript(code).catch(() => null);
      const b = hitbox || { x: 60, y: 60, w: 260, h: 390 };
      const x0 = Math.round(b.x + b.w / 2);
      const y0 = Math.round(b.y + b.h * 0.32);

      const relayoutBefore = (await js('window.__relayoutCount || 0')) || 0;
      const resizeBefore = resizeEvents;

      // ① 移到角色身上并按下
      win.webContents.sendInputEvent({ type: 'mouseMove', x: x0, y: y0 });
      win.webContents.sendInputEvent({ type: 'mouseDown', x: x0, y: y0, button: 'left', clickCount: 1 });
      await new Promise((r) => setTimeout(r, 120));

      // ② 移动超过 4px 阈值 → 渲染层进入拖拽态、主进程开始拖拽轮询
      win.webContents.sendInputEvent({ type: 'mouseMove', x: x0 + 60, y: y0 + 40 });
      await new Promise((r) => setTimeout(r, 1200));

      const dragging = await js('window.__dragging === true');
      const relayoutDuring = (await js('window.__relayoutCount || 0')) || 0;
      const resizeDuring = resizeEvents - resizeBefore;

      // ③ 松手 → 退出拖拽态
      win.webContents.sendInputEvent({ type: 'mouseUp', x: x0 + 60, y: y0 + 40, button: 'left', clickCount: 1 });
      await new Promise((r) => setTimeout(r, 800));

      const draggingAfter = await js('window.__dragging === true');
      const relayoutAfter = (await js('window.__relayoutCount || 0')) || 0;

      const ok1 = dragging === true;
      const ok2 = (relayoutDuring - relayoutBefore) <= 2;
      const ok3 = draggingAfter === false;
      const ok4 = (relayoutAfter - relayoutDuring) <= 3;   // 解冻时重排一次是正常的

      console.log(`[mousedragcheck] 拖拽中渲染层已冻结? ${ok1 ? '✓' : '✗'} (window.__dragging=${dragging})`);
      console.log(`[mousedragcheck] 拖拽中 resize 事件 ${resizeDuring} 次（躲不掉，正常）`);
      console.log(`[mousedragcheck] 拖拽中重排 ${relayoutDuring - relayoutBefore} 次 ` +
        `${ok2 ? '✓' : '✗（这就是抖动）'}`);
      console.log(`[mousedragcheck] 松手后已解冻? ${ok3 ? '✓' : '✗'} (window.__dragging=${draggingAfter})`);
      console.log(`[mousedragcheck] 松手后重排 ${relayoutAfter - relayoutDuring} 次（解冻那一次，正常）`);
      const pass = ok1 && ok2 && ok3 && ok4;
      console.log(`[mousedragcheck] 结果: ${pass ? '通过 ✓' : '不通过 ✗'}`);
      app.exit(pass ? 0 : 1);
    }, 3000);
  }

  // 调试：验证「整点报时 + 定时提醒」整条链路。
  //
  // 覆盖五件事：
  //   ① 整点报时的时段判定（纯函数，直接喂小时/分钟）
  //   ② 同一小时只报一次（去重键）
  //   ③ 定时提醒到点 → **通知窗**真的弹出来 → 从队列里移除
  //   ④ 勿扰期间到点先押着，不静默了再补报
  //   ⑤ 通知窗的位置锁在主屏幕中间偏上、点一下就关掉
  // 跑完把配置原样还原。
  if (process.argv.includes('--remindcheck')) {
    setTimeout(async () => {
      const backup = { ...configStore.load() };
      const js = (code) => win.webContents.executeJavaScript(code).catch(() => null);
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      let pass = 0;
      let fail = 0;
      const check = (name, ok, detail = '') => {
        console.log(`[remindcheck] ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
        ok ? pass++ : fail++;
      };

      // ★ 看门狗：自检最多跑 4 分钟，超时直接退出。
      //   没有它的话，一次没被接住的 reject 就会让整个自检函数中断，
      //   末尾那行 app.exit() 永远执行不到 —— 进程就这么挂着，
      //   看起来像"卡住了"，实际上早就不干了。
      const watchdog = setTimeout(() => {
        console.log('[remindcheck] ✗ 自检超时（4 分钟），强制退出');
        app.exit(2);
      }, 4 * 60 * 1000);

      try {

        // 先等窗口真的可见。窗口还没 show 的时候，桌宠自己那套还没起来，
        // 测出来的东西不完整 —— 这个坑踩过一次。
        //
        // ★ 等 8 秒（原来 5 秒）。机器上同时还跑着用户的桌宠实例、
        //   又连着跑了好几轮自检时，窗口起来会明显变慢 ——
        //   5 秒偶尔不够，后面整段断言就全塌了（看起来像"功能坏了"，
        //   其实是窗口没起来）。多等几秒比误判一次划算。
        for (let i = 0; i < 80 && (!win || !win.isVisible()); i++) await sleep(100);
        check('桌宠窗口可见', !!(win && win.isVisible()),
          win ? `窗口在但 isVisible()=false（可能被全屏让位藏了）` : '窗口压根没创建');

        // ★ 测提醒的时候把"全屏让位"关掉。
        //
        // 之前偶发失败过一次（"到点没出声"），根因就在这儿：测试跑的时候，
        // 屏幕上正好有个全屏窗口（全屏视频、演示、别人开着的游戏），
        // 全屏检测就把桌宠藏了 → 窗口不可见 → 提醒按设计"押后"不播 → 测试误判。
        //
        // 现在提醒走的是**独立的通知窗**，桌宠藏不藏着它都弹得出来，这条已经不影响了；
        // 但还是把检测停掉，免得测试期间桌宠忽隐忽现干扰别的断言。测完原样恢复。
        const fsBackup = configStore.load().hideOnFullscreen !== false;
        stopFullscreenWatch();
        configStore.save({ hideOnFullscreen: false });

        // ★ v2.9.5：自检不许依赖用户当前把桌宠摆成了什么样。
        //   本机实测用户把桌宠调到 2.5 倍（952×1104）又停在屏幕上沿：
        //   窗口比工作区还高，胶囊「贴桌宠头顶」在物理上没地方放，
        //   会被 clamp 到屏幕底部；再往下拖 24px 也出不了屏。
        //   那两条断言看着像功能坏了，其实只是没地方可放。
        //   这里临时收敛到 1 倍并摆回屏幕中间，跑完由 restoreConfig() 还原。
        const originWinBounds = win.getBounds();
        configStore.save({ scale: 1 });
        broadcast();
        await sleep(450);
        try {
          const wa = screen.getDisplayNearestPoint({
            x: Math.round(originWinBounds.x + originWinBounds.width / 2),
            y: Math.round(originWinBounds.y + originWinBounds.height / 2),
          }).workArea;
          const b = win.getBounds();
          win.setPosition(
            Math.round(wa.x + (wa.width - b.width) / 2),
            Math.round(wa.y + (wa.height - b.height) / 2));
        } catch { /* 挪不动就算了，断言照常跑 */ }
        await sleep(250);

        // ① 时段判定
        configStore.save({ hourlyEnabled: true, hourlyChime: 'work' });
        check('工作时间：9 点整要报', shouldReportHour(9, 0) === true);
        check('工作时间：16 点整要报', shouldReportHour(16, 0) === true);
        check('工作时间：17 点整不报', shouldReportHour(17, 0) === false);
        check('工作时间：8 点整不报', shouldReportHour(8, 0) === false);
        check('非整点不报', shouldReportHour(10, 30) === false);
        configStore.save({ hourlyEnabled: false });
        check('开关关掉后一律不报', shouldReportHour(9, 0) === false);
        configStore.save({ hourlyEnabled: true, hourlyChime: 'all' });
        check('全天：0 点整要报', shouldReportHour(0, 0) === true);
        check('全天：23 点整要报', shouldReportHour(23, 0) === true);
        configStore.save({ hourlyChime: 'evening' });
        check('晚间：17 点整要报', shouldReportHour(17, 0) === true);
        check('晚间：16 点整不报', shouldReportHour(16, 0) === false);

        // ② 去重键：同一小时算同一个，跨小时算新的
        const k1 = hourKey(new Date(2026, 0, 1, 9, 0));
        const k2 = hourKey(new Date(2026, 0, 1, 9, 59));
        const k3 = hourKey(new Date(2026, 0, 1, 10, 0));
        check('同一小时只报一次', k1 === k2 && k1 !== k3, `${k1} / ${k2} / ${k3}`);

        // 等通知窗把内容显示出来。
        // 不能死等固定毫秒数 —— 通知窗是异步创建的（要加载页面），机器慢一点就赶不上。
        const waitNotice = async (timeoutMs = 8000) => {
          const t0 = Date.now();
          let st = null;
          while (Date.now() - t0 < timeoutMs) {
            st = await noticeState();
            if (st && st.text) break;
            await sleep(150);
          }
          return st;
        };

        // ③ 到点触发 → 通知窗显示那句话 → 出队
        configStore.save({
          hourlyEnabled: false, hourlyChime: 'work',
          quietMode: 'off', quietUntil: 0, reminders: [],
        });
        clearNotices();
        await sleep(200);
        addReminderAt(Date.now() + 1200, '测试提醒到了');
        check('提醒进了队列', reminderList().length === 1);
        const notice1 = await waitNotice();
        check('到点会真的弹通知', !!notice1 && notice1.text === '测试提醒到了',
          JSON.stringify(notice1));
        check('说完就从队列里移除', reminderList().length === 0,
          `队列剩 ${reminderList().length} 条`);

        // ③-b 通知窗的位置必须**锁在主屏幕中间偏上**，不跟着桌宠跑
        //
        // ★ 断言按**实际宽度**算居中，而不是按"请求宽度"：
        //   Windows 会把无边框窗口的尺寸微调几个像素（请求 660 实得 663/665），
        //   照请求宽度断言会误报"没居中"。
        const nb = noticeBoundsNow();
        const pd = screen.getPrimaryDisplay().bounds;
        const wantY = Math.round(pd.y + (pd.height - NOTICE_H) * NOTICE_TOP_RATIO);
        const wantX = nb ? Math.round(pd.x + (pd.width - nb.width) / 2) : 0;
        check('通知窗锁在主屏幕中间偏上',
          !!nb && nb.x === wantX && Math.abs(nb.y - wantY) <= 1,
          `bounds=${JSON.stringify(nb)} 期望 x=${wantX} y=${wantY}`);

        // ③-b-2 通知窗得是**胶囊**：圆角半径 = 高度的一半（拉满就是药丸）
        const nShape = await noticeShape();
        const nRadius = nShape ? parseFloat(nShape.radius) : 0;
        check('通知窗是胶囊形（圆角=高度一半）',
          !!nShape && nRadius >= nShape.h / 2 - 1,
          `radius=${nShape ? nShape.radius : 'n/a'} 高度=${nShape ? nShape.h : 'n/a'}`);

        // ③-b-3 Windows 会按**物理像素网格**摆窗口：坐标不在网格上、或者尺寸的
        //     物理宽高不是偶数时，它会把窗口撑大几像素（实测请求 640×72 @y=259
        //     → 实得 640×76）。两个弹窗只要有一个被撑大，就对不齐了。
        //     所以这里直接验"实得尺寸 == 请求尺寸"。
        check('通知窗尺寸跟请求的一模一样（没被 Windows 撑大）',
          !!nb && nb.width === snapSize(NOTICE_W) && nb.height === snapSize(NOTICE_H),
          `实得 ${nb ? nb.width + 'x' + nb.height : 'n/a'} 期望 ${snapSize(NOTICE_W)}x${snapSize(NOTICE_H)}`);

        // ③-b-4 通知窗的高度要**正好贴着文字** —— 字被裁掉 = 提醒看漏了
        check('通知窗高度跟文字行数对得上',
          !!nShape && nShape.lines >= 1
            && Math.abs(nShape.h - (NOTICE_H + (nShape.lines - 1) * NOTICE_LINE_H)) <= 2,
          `行数=${nShape ? nShape.lines : 'n/a'} 高度=${nShape ? nShape.h : 'n/a'}` +
          ` 期望=${NOTICE_H + ((nShape && nShape.lines) ? nShape.lines - 1 : 0) * NOTICE_LINE_H}`);

        // ③-c **点一下通知窗就关掉** —— 用户明确要的手感
        if (noticeWin && !noticeWin.isDestroyed()) {
          noticeWin.webContents.sendInputEvent({
            type: 'mouseDown', x: Math.round(NOTICE_W / 2), y: Math.round(NOTICE_H / 2),
            button: 'left', clickCount: 1,
          });
          noticeWin.webContents.sendInputEvent({
            type: 'mouseUp', x: Math.round(NOTICE_W / 2), y: Math.round(NOTICE_H / 2),
            button: 'left', clickCount: 1,
          });
          await sleep(700);
          check('点一下通知窗就关掉了', !noticeWin || noticeWin.isDestroyed(),
            `还在=${!!(noticeWin && !noticeWin.isDestroyed())}`);
        } else {
          check('点一下通知窗就关掉了', false, '通知窗不在');
        }

        // ④ 勿扰期间到点：押着不丢；不静默了再补报
        clearNotices();
        configStore.save({ quietMode: 'temp', quietUntil: Date.now() + 60000, reminders: [] });
        addReminderAt(Date.now() + 1200, '勿扰中的提醒');
        await sleep(2800);
        check('勿扰期间到点先押着，不丢', reminderList().length === 1,
          `队列剩 ${reminderList().length} 条`);
        const duringState = await noticeState();
        const duringText = duringState && duringState.text ? duringState.text : '';
        check('勿扰期间确实没出声', duringText !== '勿扰中的提醒',
          `通知窗="${duringText}"`);
        configStore.save({ quietMode: 'off' });
        const notice2 = await waitNotice();
        check('不静默了之后补报', !!notice2 && notice2.text === '勿扰中的提醒',
          JSON.stringify(notice2));
        check('补报后出队', reminderList().length === 0);

        // ⑤ 菜单结构（v2.8.0 改版）
        //
        // ★ v2.8.0 把「更多设置」整棵子树搬进了设置面板，一级菜单只剩 7 项。
        //   v2.11.0 加的番茄钟是**动作**（开始/暂停），不是配置项，所以放在一级，
        //   契约从 7 项改成 8 项 —— 但「配置项一个都不留在一级」这条没变。
        //   所以这里断言的**契约变了**：不再验"菜单里有整点报时"，
        //   而是验"菜单只留动作、配置项都归设置面板管"。
        //   这段一改，顺带消掉了一整类老 bug —— 见下面的说明。
        configStore.save({ hourlyEnabled: true, hourlyChime: 'work' });
        const menu = buildMenu();
        const top = menu.items.filter((i) => i.type !== 'separator').map((i) => i.label);
        check('一级菜单 8 项（v2.11.0 加了番茄钟），不再有「更多设置」',
          top.length === 8 && !top.includes('更多设置'), top.join(' | '));
        check('「番茄钟」是一级动作项，文案带开始/暂停/继续',
          top.some((l) => /^(开始|暂停|继续)番茄钟/.test(l)), top.join(' | '));
        check('「定时提醒」还在菜单里（每天都要用的动作）',
          top.includes('定时提醒'), top.join(' | '));
        check('「打开待办面板」还在菜单里（最常用的入口）',
          top.some((l) => l.startsWith('打开待办面板')), top.join(' | '));
        check('「设置…」是菜单里的入口', top.includes('设置…'), top.join(' | '));
        check('菜单里不再有「全屏检测诊断」',
          !top.some((l) => l.includes('诊断')));

        // 配置项搬进面板之后，"界面跟系统真实状态一致"改在 settingsState() 上验
        const st0 = settingsState();
        check('「开机启动」的开关跟系统真实状态一致',
          st0.launchAtLogin === launchAtLoginNow(),
          `面板=${st0.launchAtLogin} 系统=${launchAtLoginNow()}`);
        check('整点报时的开关/时段出现在面板状态里',
          st0.hourlyEnabled === true && st0.hourlyChime === 'work',
          `${st0.hourlyEnabled} / ${st0.hourlyChime}`);
        check('勿扰的当前档位出现在面板状态里', st0.quietMode === 'off', st0.quietMode);

        // ⑤-b 开关和时段改了，配置必须真的动
        //
        // ★ 老版本这块有"坑一/坑二"：Windows 原生菜单点中 checkbox 时，
        //   Electron 会**先把 item.checked 翻过来再抛 click**，
        //   而代码里主动调 click() 又不会翻 —— 同一个 click 有两种语义，
        //   于是"点了跟没点一样"。
        //   面板给的是**明确的值**（true / false），歧义从根上没有了。
        //   这段保留下来是防回归：别哪天又把 setter 改成"自己读旧值再取反"。
        setSetting('hourlyEnabled', false);
        check('关掉整点报时能真的关掉', configStore.load().hourlyEnabled === false,
          `hourlyEnabled=${configStore.load().hourlyEnabled}`);
        setSetting('hourlyEnabled', true);
        check('再开回来', configStore.load().hourlyEnabled === true,
          `hourlyEnabled=${configStore.load().hourlyEnabled}`);
        setSetting('hourlyChime', 'evening');
        check('切时段能真的切过去', configStore.load().hourlyChime === 'evening',
          `hourlyChime=${configStore.load().hourlyChime}`);
        check('切完之后面板状态跟着变', settingsState().hourlyChime === 'evening',
          settingsState().hourlyChime);

        // ⑤-c 勿扰四档在面板里是**分段选择**，互斥由 DOM 保证
        //
        // ★ 老版本这块验的是"四个 radio 在原上菜单里必须连续排" ——
        //   因为 Windows 的 radio 互斥只在连续段内生效，中间插个分隔线
        //   就会同时亮两个勾，看着像开关坏了。
        //   换成 HTML 的分段控件之后，这个坑**从根上消失**，连带三条断言一起删掉。
        for (const m of ['work', 'night', 'off']) {
          setSetting('quietMode', m);
          check(`勿扰能切到「${m}」`, (configStore.load().quietMode || 'off') === m,
            `quietMode=${configStore.load().quietMode}`);
        }
        check('勿扰切完之后面板状态跟着变', settingsState().quietMode === 'off',
          settingsState().quietMode);

        // ⑥ 整点报时的真实链路：把 tick 的时钟拨到整点
        //     （先暂停真实 tick，免得测试正好撞上真实的整点，多报一次）
        configStore.save({
          hourlyEnabled: true, hourlyChime: 'work',
          quietMode: 'off', quietUntil: 0, reminders: [],
        });
        reminderTickEnabled = false;
        clearNotices();
        await sleep(200);
        const shownBefore = noticeShownCount;
        const fake = new Date();
        fake.setHours(10, 0, 5, 0);      // 假想的"今天 10 点整"
        lastHourlyKey = '';
        reminderTick(fake.getTime());
        const notice3 = await waitNotice();
        check('整点真的会报时', noticeShownCount === shownBefore + 1,
          `弹出 ${shownBefore} → ${noticeShownCount}`);
        // 报时文案是从 6 条里随机挑的（"十点整"/"十点了"/"报时：十点整"……），
        // 所以只能验"这个小时"在不在，不能验整句话。
        check('报的是那个小时',
          !!notice3 && notice3.text.includes(CN_HOUR[10] + '点'),
          JSON.stringify(notice3));

        // 同一小时里 tick 再跑十几次，不该重复报
        for (let i = 0; i < 12; i++) reminderTick(fake.getTime() + i * 1000);
        await sleep(300);
        check('同一小时不会重复报', noticeShownCount === shownBefore + 1,
          `弹出 ${shownBefore + 1} → ${noticeShownCount}`);

        // 时段外的整点不报（17 点不在工作时间档里）
        const fake17 = new Date();
        fake17.setHours(17, 0, 5, 0);
        lastHourlyKey = '';
        reminderTick(fake17.getTime());
        await sleep(300);
        check('时段外的整点不报', noticeShownCount === shownBefore + 1,
          `弹出 ${shownBefore + 1} → ${noticeShownCount}`);

        // ⑥-b **气泡关着的时候，整点报时照样要弹通知**。
        //
        // 有人的配置就是"气泡关掉、不自言自语"（嫌啰嗦）。
        // 要是报时也跟着哑掉，那个开关打开着也等于没开 ——
        // 到了点一点动静都没有，看着就是"开关点不了"。
        //
        // 通知窗是独立窗口，本来就跟气泡开关没关系 —— 这条就是守住这个性质。
        //
        // 放在最后做：这条要换小时（用 11 点），别把上面"同一小时不重复报"的
        // 去重键搞乱了。
        clearNotices();
        configStore.save({ bubbleEnabled: false });
        broadcast();
        await sleep(300);
        const shownBefore2 = noticeShownCount;
        const fake11 = new Date();
        fake11.setHours(11, 0, 5, 0);
        lastHourlyKey = '';
        reminderTick(fake11.getTime());
        const notice4 = await waitNotice();
        check('气泡关着时整点报时照样弹通知',
          noticeShownCount === shownBefore2 + 1 && !!notice4 && notice4.text.includes(CN_HOUR[11] + '点'),
          `弹出 ${shownBefore2} → ${noticeShownCount} 内容=${JSON.stringify(notice4)}`);
        configStore.save({ bubbleEnabled: true });
        broadcast();
        await sleep(200);
        reminderTickEnabled = true;
        clearNotices();

        // ⑦ 自定义提醒的小窗口能开
        openReminderDialog();
        await sleep(900);
        check('「自定义提醒」窗口能打开',
          !!(reminderDialog && !reminderDialog.isDestroyed()));

        // ⑦-b 它也必须是**胶囊**，而且**跟通知窗待在同一位置**（同一个顶边）
        const dShape = await reminderDialogState();
        const dRadius = dShape ? parseFloat(dShape.radius) : 0;
        check('「自定义提醒」窗口是胶囊形（圆角=高度一半）',
          !!dShape && dRadius >= dShape.h / 2 - 1,
          `radius=${dShape ? dShape.radius : 'n/a'} 高度=${dShape ? dShape.h : 'n/a'}`);

        const db = reminderDialogBoundsNow();
        const wantDX = db ? Math.round(pd.x + (pd.width - db.width) / 2) : 0;
        check('「自定义提醒」窗口跟通知窗在同一个位置',
          !!db && db.x === wantDX && Math.abs(db.y - wantY) <= 1,
          `bounds=${JSON.stringify(db)} 期望 x=${wantDX} y=${wantY}`);

        // ⑦-b-2 两个弹窗**同宽** —— 位置统一不能只是"顶边对齐"，左右也得是一对。
        //
        // ★ v2.0 起不再强求**同高**：「自定义提醒」多了一排重复选项（72 → 96）。
        //   它是一张表单，不是一句话的通知；宽度对上、顶边对齐，看着还是一对东西。
        //   真正要在意的是"多出来的那一排有没有被窗口裁掉"—— 见下面 ⑦-b-4。
        check('两个弹窗同宽',
          !!nb && !!db && Math.abs(nb.width - db.width) <= 1,
          `通知窗 ${nb ? nb.width + 'x' + nb.height : 'n/a'} / 提醒窗 ${db ? db.width + 'x' + db.height : 'n/a'}`);

        // ⑦-b-3 提醒窗的尺寸也得跟请求的一模一样（没被 Windows 撑大）
        check('「自定义提醒」窗口尺寸跟请求的一模一样',
          !!db && db.width === snapSize(DIALOG_W) && db.height === snapSize(DIALOG_H),
          `实得 ${db ? db.width + 'x' + db.height : 'n/a'} 期望 ${snapSize(DIALOG_W)}x${snapSize(DIALOG_H)}`);

        // ⑦-b-4 多出来那排重复选项**得装得下**。
        //        这个窗口 resizable:false，排不下就是排不下 —— 不会自己长高，
        //        只会在底下被裁掉半排按钮。所以量一次真实 DOM 位置，不靠看截图。
        const dFit = await reminderDialog.webContents
          .executeJavaScript('window.__dlgFit ? window.__dlgFit() : null')
          .catch(() => null);
        check('「重复」那一排在窗内没被裁',
          !!dFit && dFit.spare >= 0 && dFit.scrollH <= dFit.innerH,
          JSON.stringify(dFit));

        const dChips = await reminderDialog.webContents
          .executeJavaScript('document.querySelectorAll(".chip[data-kind]").length')
          .catch(() => 0);
        check('重复档位是六档（不重复/每天/工作日/每周/每月/每隔）',
          dChips === 6, `数到 ${dChips} 个`);

        // ⑦-c 输入框也是胶囊（圆角拉满），不然跟外框不是一个语言
        const dRadius2 = await reminderDialog.webContents
          .executeJavaScript('getComputedStyle(document.getElementById("minutes")).borderTopLeftRadius')
          .catch(() => '0px');
        check('倒计时输入框也是胶囊', parseFloat(dRadius2) >= 15,
          `radius=${dRadius2}`);

        // ⑦-d 它**不挂在桌宠下面** —— 挂着的话用户一拖桌宠，这个窗就跟着跑了，
        //     两个弹窗就对不齐，位置统一就白说了。
        check('「自定义提醒」窗口不挂在桌宠下面',
          reminderDialog && reminderDialog.getParentWindow() === null,
          `parent=${reminderDialog && reminderDialog.getParentWindow()
            ? '有' : '无'}`);

        // ⑦-e 键盘能操作：分钟数输入框是**自动聚焦 + 全选**的，
        //     用户一打开就能直接敲数字改时间。
        const dFocus = await reminderDialog.webContents
          .executeJavaScript('(() => ({ id: document.activeElement && document.activeElement.id, '
            + 'sel: document.activeElement && document.activeElement.value }))()')
          .catch(() => null);
        check('打开就聚焦到分钟数输入框',
          !!dFocus && dFocus.id === 'minutes',
          `activeElement=${dFocus ? dFocus.id : 'n/a'}`);

        // ⑦-f 走一遍完整流程：改数字 → 改文案 → 按确定 → 提醒真的进了队列。
        //     光看代码对不上没用，得真的点一遍。
        configStore.save({ reminders: [] });
        await safeExecWin(reminderDialog, `(() => {
          const m = document.getElementById('minutes');
          const t = document.getElementById('text');
          m.value = '42';
          t.value = '四十二分钟到了';
          document.getElementById('ok').click();
          return true;
        })()`);
        await sleep(700);
        const rlist = reminderList();
        check('填完点确定，提醒真的进了队列',
          rlist.length === 1 && rlist[0].text === '四十二分钟到了',
          `队列=${JSON.stringify(rlist)}`);
        check('点确定后窗口自己关了',
          !reminderDialog || reminderDialog.isDestroyed(),
          `还在=${!!(reminderDialog && !reminderDialog.isDestroyed())}`);

        // ⑦-f-2 「好，X 分钟后提醒你」得走**通知窗（胶囊）**，
        //        不能塞进桌宠窗口里的状态回执 —— 回执跟着桌宠跑，
        //        桌宠被拖到哪个角落用户就可能在哪个角落错过它。
        const confState = await noticeState();
        check('设置提醒后，确认提示弹在通知窗（胶囊）里',
          !!confState && String(confState.text || '').includes('分钟后提醒你'),
          `通知窗内容=${confState ? JSON.stringify(confState.text) : 'n/a'}`);
        const lastToast = win && !win.isDestroyed()
          ? await safeExecWin(win, 'window.__lastToast || ""', '')
          : '';
        check('确认提示不再走桌宠窗口里的状态回执',
          !String(lastToast).includes('分钟后提醒你'),
          `lastToast=${JSON.stringify(lastToast)}`);
        clearNotices();
        await sleep(200);

        // ⑦-g Esc = 取消，不该留下任何提醒
        configStore.save({ reminders: [] });
        openReminderDialog();
        await sleep(800);
        if (reminderDialog && !reminderDialog.isDestroyed()) {
          await safeExecWin(reminderDialog, 
            'document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })), true');
          await sleep(600);
        }
        check('Esc 取消后不留下提醒',
          reminderList().length === 0,
          `队列剩 ${reminderList().length} 条`);

        if (reminderDialog && !reminderDialog.isDestroyed()) reminderDialog.destroy();
        await sleep(300);

        // ⑧ 倒计时小胶囊：**一条提醒一颗** --------------------------------
        //
        // ★ pillPos 要一起清掉。
        //   胶囊的设计是"第一次露面钉在桌宠头顶，之后**跟桌宠各走各的**"
        //   （用户明确要求的：桌宠拖动时小胶囊不要跟着动）。
        //   所以只要配置里留着上次的 pillPos，胶囊就会老老实实待在老位置，
        //   下面那条"贴在桌宠头顶"的断言必然挂 —— 而且跟这版代码对不对没关系。
        //   上一轮自检要是被强杀（Ctrl+C / 超时），就会留下这种陈年存档。
        configStore.save({ reminders: [], pillPos: null });
        updateTimerPill();
        await sleep(300);
        check('没有提醒时一颗胶囊都不挂',
          pillCount() === 0,
          `挂着 ${pillCount()} 颗`);

        addReminderAt(Date.now() + 5 * 60 * 1000, '五分钟喝水');
        // ★ 轮询等胶囊内容到位，别死等固定时长。
        //   内容是异步送进去的（等页面脚本挂上 IPC 监听才发），快机器上 1 秒够、
        //   慢机器上不够 —— 死等会判出**假失败**，还会掩盖真正的 bug。
        const pShape = await waitPillReady(0);
        const pb = pillsNow()[0] || null;
        check('设了提醒后桌宠头顶出现小胶囊', !!pb,
          `bounds=${JSON.stringify(pb)}`);

        check('小胶囊是胶囊形（圆角=高度一半）',
          !!pShape && parseFloat(pShape.radius) >= pShape.h / 2 - 1,
          `radius=${pShape ? pShape.radius : 'n/a'} 高度=${pShape ? pShape.h : 'n/a'}`);

        // 位置：桌宠**正上方**、水平居中对齐（第一次出现时的落脚点）
        if (pb && win && !win.isDestroyed()) {
          const wb = win.getBounds();
          const wantPX = Math.round(wb.x + (wb.width - pb.width) / 2);
          check('小胶囊在桌宠正上方且水平居中',
            Math.abs(pb.x - wantPX) <= 4 && pb.y + pb.height <= wb.y,
            `胶囊 x=${pb.x} y=${pb.y} / 桌宠 x=${wb.x} y=${wb.y} 期望 x=${wantPX}`);
        } else {
          check('小胶囊在桌宠正上方且水平居中', false, '拿不到窗口 bounds');
        }

        check('小胶囊里显示着倒计时',
          !!pShape && /^\d+:\d{2}$/.test(pShape.time),
          `time=${pShape ? pShape.time : 'n/a'}`);
        check('小胶囊里显示着提醒语',
          !!pShape && pShape.text === '五分钟喝水',
          `text=${pShape ? pShape.text : 'n/a'}`);

        // ★ 多条提醒 = 多颗胶囊（用户正是提的这个：以前只有一个 + `+N`）
        addReminderAt(Date.now() + 9 * 60 * 1000, '第二条');
        addReminderAt(Date.now() + 13 * 60 * 1000, '第三条');
        // 同样轮询等三颗都亮起来（逐颗等，避免只等到最后一颗）
        await waitPillReady(0);
        await waitPillReady(1);
        await waitPillReady(2);
        const many = pillsNow();
        check('三条提醒 = 三颗小胶囊', many.length === 3, `挂着 ${many.length} 颗`);

        // 互不重叠：一颗盖住另一颗 = 又是"只能看到一个"
        let overlap = null;
        for (let i = 0; i < many.length; i++) {
          for (let j = i + 1; j < many.length; j++) {
            const a = many[i];
            const c = many[j];
            const ox = Math.min(a.x + a.width, c.x + c.width) - Math.max(a.x, c.x);
            const oy = Math.min(a.y + a.height, c.y + c.height) - Math.max(a.y, c.y);
            if (ox > 0 && oy > 0) overlap = `#${i} 与 #${j} 重叠 ${ox}x${oy}px`;
          }
        }
        check('多颗胶囊互不重叠', !overlap,
          overlap || many.map((m) => `${m.x},${m.y}`).join(' | '));

        check('胶囊从上到下按到期时间排',
          many.length === 3 && many[0].y < many[1].y && many[1].y < many[2].y,
          many.map((m) => m.y).join(' < '));

        const s0 = await pillShapeAt(0);
        const s1 = await pillShapeAt(1);
        const s2 = await pillShapeAt(2);
        check('每颗胶囊显示各自的提醒语',
          !!s0 && !!s1 && !!s2
            && s0.text === '五分钟喝水' && s1.text === '第二条' && s2.text === '第三条',
          `${s0 && s0.text} / ${s1 && s1.text} / ${s2 && s2.text}`);
        check('每颗胶囊显示各自的倒计时（不是同一个）',
          !!s0 && !!s1 && !!s2 && s0.time !== s1.time && s1.time !== s2.time,
          `${s0 && s0.time} / ${s1 && s1.time} / ${s2 && s2.time}`);

        // ★ 右键 = 只关这一颗胶囊，**不取消提醒**
        const targetId = many[1].id;
        const targetRec = pillWins.get(targetId);
        if (targetRec && targetRec.win && !targetRec.win.isDestroyed()) {
          targetRec.win.webContents.sendInputEvent({ type: 'mouseDown', button: 'right', x: 60, y: 20, clickCount: 1 });
          targetRec.win.webContents.sendInputEvent({ type: 'mouseUp', button: 'right', x: 60, y: 20, clickCount: 1 });
        }
        await sleep(900);
        check('右键只关掉被点的那一颗胶囊',
          pillCount() === 2 && !pillsNow().some((p) => p.id === targetId),
          `还剩 ${pillCount()} 颗；目标还在=${pillsNow().some((p) => p.id === targetId)}`);
        check('右键关胶囊**不会**取消那条提醒',
          reminderList().length === 3 && reminderList().some((r) => r.id === targetId),
          `队列剩 ${reminderList().length} 条，目标还在=${reminderList().some((r) => r.id === targetId)}`);

        // 关掉的那颗不许下一 tick 又冒出来（关了又回来 = 关不掉）
        updateTimerPill();
        await sleep(700);
        check('关掉的胶囊下一 tick 不会自己冒出来',
          pillCount() === 2,
          `挂着 ${pillCount()} 颗`);

        // 提醒到点/被取消之后，胶囊跟着走 —— 这里直接清空队列验一遍
        configStore.save({ reminders: [] });
        updateTimerPill();
        await sleep(600);
        check('提醒清空后胶囊全收掉',
          pillCount() === 0,
          `挂着 ${pillCount()} 颗`);

        // ⑧-b 全屏让位：桌宠藏了，倒计时胶囊**照样挂**（v2.7.2）----------
        //
        // ★ 用户原话：「全屏时胶囊也别藏，整点通知也是，别藏」。
        //   原来 `updateTimerPill()` 第一行是 `if (!win.isVisible()) 全收掉`，
        //   全屏看视频 / 开会时倒计时直接消失 —— 而那时恰恰最想知道还剩几分钟。
        //
        //   两种"桌宠看不见"必须分开：
        //     `fsHidden`   全屏让位 → 胶囊留
        //     `userHidden` 用户自己从托盘/热键藏的 → 连胶囊一起收
        //   （后者是"这一整套我都不想看"，留一颗飘在空处更怪）
        {
          configStore.save({ reminders: [], pillPos: null });
          addReminderAt(Date.now() + 6 * 60 * 1000, '全屏也看得见');
          await sleep(1100);
          check('（准备）胶囊挂上了', pillCount() === 1, `挂着 ${pillCount()} 颗`);

          const prepRec = pillWins.get(pillOrder[0]);
          check('胶囊自己是置顶的（不然全屏应用一盖就没了）',
            !!prepRec && winAlive(prepRec.win) && prepRec.win.isAlwaysOnTop(),
            prepRec && winAlive(prepRec.win)
              ? `isAlwaysOnTop=${prepRec.win.isAlwaysOnTop()}` : '窗口没了');

          const wasVisibleBefore = win.isVisible();
          // 摆好"全屏让位"这个现场：状态标记 + 窗口真的藏起来
          fsHidden = true;
          userHidden = false;
          try { win.hide(); } catch { /* 窗口正在被销毁 */ }
          await sleep(150);
          updateTimerPill();
          await sleep(350);
          check('全屏让位把桌宠藏起来时，胶囊照样挂着',
            pillCount() === 1, `挂着 ${pillCount()} 颗`);

          // 顺手验一下"桌宠藏着的时候，整点通知还弹不弹" ——
          // 用户把这两件事放在一句话里提的，那就一起验。
          clearNotices();
          await sleep(120);
          const hourlyOk = showNotice({ kind: 'hourly', text: '全屏里的整点' });
          await sleep(700);
          const hourlyView = await noticeState();
          check('桌宠被藏起来时，整点通知照样弹得出来',
            hourlyOk === true && !!hourlyView && hourlyView.text === '全屏里的整点',
            `返回 ${hourlyOk} / 通知窗内容 ${hourlyView && hourlyView.text}`);
          check('而且通知窗是**真的可见**（不只是建了个窗）',
            !!noticeWin && !noticeWin.isDestroyed() && noticeWin.isVisible(),
            noticeWin && !noticeWin.isDestroyed()
              ? `isVisible=${noticeWin.isVisible()}` : '窗口没了');
          clearNotices();
          await sleep(250);

          // 手动藏 → 连胶囊一起收（保持原来的行为）
          fsHidden = false;
          userHidden = true;
          updateTimerPill();
          await sleep(350);
          check('手动藏桌宠时胶囊跟着一起收（跟全屏让位不是一回事）',
            pillCount() === 0, `挂着 ${pillCount()} 颗`);

          // 还原现场
          userHidden = false;
          fsHidden = false;
          if (wasVisibleBefore) { try { win.showInactive(); } catch { } }
          await sleep(250);
          updateTimerPill();
          await sleep(500);
          check('（还原）桌宠回来后胶囊又挂上了', pillCount() === 1, `挂着 ${pillCount()} 颗`);
          configStore.save({ reminders: [] });
          updateTimerPill();
          await sleep(400);
          check('（还原）提醒清了胶囊收干净', pillCount() === 0, `挂着 ${pillCount()} 颗`);
        }

        // ⑨ 宽度跟着内容走 ---------------------------------------------------
        configStore.save({ reminders: [], pillPos: null });
        addReminderAt(Date.now() + 5 * 60 * 1000, '短');
        await sleep(1100);
        const pw1 = pillsNow()[0] || null;

        configStore.save({ reminders: [] });
        addReminderAt(Date.now() + 5 * 60 * 1000, '这是一条很长很长的提醒文案用来测宽度自适应');
        await sleep(1100);
        const pw2 = pillsNow()[0] || null;
        check('小胶囊宽度跟着内容走（文案长就更宽）',
          !!pw1 && !!pw2 && pw2.width > pw1.width + 40,
          `短=${pw1 && pw1.width} / 长=${pw2 && pw2.width}`);
        // 宽度必须是 8 的倍数：否则 Windows 按物理像素取整会把窗口撑大 3~4px，右边多一条空边
        check('小胶囊宽度落在 8 的倍数上（不会被 Windows 撑大）',
          !!pw2 && pw2.width % 8 === 0,
          `width=${pw2 && pw2.width}`);

        // ⑩ 拖动：位置记成**绝对坐标**，而且**跟桌宠完全独立** --------------
        configStore.save({ pillPos: null, reminders: [] });
        addReminderAt(Date.now() + 5 * 60 * 1000, '拖我看');
        await sleep(1100);
        const pd0 = pillsNow()[0] || null;
        const pd0Rec = pd0 ? pillWins.get(pd0.id) : null;
        if (pd0 && pd0Rec && pd0Rec.win && !pd0Rec.win.isDestroyed()) {
          // 第一次露面就该把位置定下来了（贴桌宠头顶放的，然后记成绝对坐标）
          const firstSaved = configStore.load().pillPos;
          check('小胶囊首次出现就把位置定下来了（记成绝对坐标）',
            !!firstSaved && Number.isFinite(firstSaved.cx) && Number.isFinite(firstSaved.cy),
            `pillPos=${JSON.stringify(firstSaved)}`);

          pillDragging = true;                        // 假装"正在拖"
          // +32 而不是 +30：真实拖动每 16ms 都过一遍 snapCoord，落点必在 DPI 网格上；
          // 这里也得落在网格上，否则是测试自己造了个真实场景不会出现的非网格位置。
          pd0Rec.win.setPosition(pd0.x - 120, pd0.y + 32);
          stopPillDrag(true);                         // 松手
          const saved = configStore.load().pillPos;
          check('拖完之后记住的是绝对坐标（中心点）',
            !!saved && Math.abs(saved.cx - (pd0.x - 120 + pd0.width / 2)) <= 2,
            `pillPos=${JSON.stringify(saved)} 期望 cx≈${pd0.x - 120 + pd0.width / 2}`);
          // 位置落在网格外时 Windows 会把窗口高度撑大（40→42），松手时要自己掰回来
          const pbRel = pillsNow()[0] || null;
          check('松手后小胶囊高度还是 40（没被 Windows 撑大）',
            !!pbRel && pbRel.height === 40,
            `height=${pbRel && pbRel.height}`);

          // ★ 桌宠挪位置，胶囊**原地不动** —— 两个是独立的东西
          if (win && !win.isDestroyed()) {
            const pbBefore = pillsNow()[0] || null;
            const wb2 = win.getBounds();
            win.setPosition(wb2.x - 80, wb2.y - 60);
            await sleep(1300);                        // 等下一轮 tick
            const pbAfter = pillsNow()[0] || null;
            check('桌宠移动时小胶囊原地不动（两个独立）',
              !!pbBefore && !!pbAfter
                && Math.abs(pbAfter.x - pbBefore.x) <= 2
                && Math.abs(pbAfter.y - pbBefore.y) <= 2,
              `桌宠挪了 (-80,-60)，胶囊 ${pbBefore ? pbBefore.x + ',' + pbBefore.y : 'n/a'}`
                + ` → ${pbAfter ? pbAfter.x + ',' + pbAfter.y : 'n/a'}`);
            win.setPosition(wb2.x, wb2.y);
            await sleep(1300);
          } else {
            check('桌宠移动时小胶囊原地不动（两个独立）', false, '拿不到桌宠窗口');
          }
        } else {
          check('小胶囊首次出现就把位置定下来了（记成绝对坐标）', false, '拿不到小胶囊');
          check('拖完之后记住的是绝对坐标（中心点）', false, '拿不到小胶囊');
          check('松手后小胶囊高度还是 40（没被 Windows 撑大）', false, '拿不到小胶囊');
          check('桌宠移动时小胶囊原地不动（两个独立）', false, '拿不到小胶囊');
        }

        // ★ 整摞一起动：拖第 2 颗，三颗都按同一个位移走
        //   用桩替换 getCursorScreenPoint 喂光标 —— 真实拖动就是每 16ms 读它。
        addReminderAt(Date.now() + 9 * 60 * 1000, '第二颗');
        addReminderAt(Date.now() + 13 * 60 * 1000, '第三颗');
        await sleep(1500);
        const grp0 = pillsNow();
        if (grp0.length === 3) {
          const leadRow = grp0[1];
          const origCursor = screen.getCursorScreenPoint;
          let fake = { x: leadRow.x + 20, y: leadRow.y + 20 };
          screen.getCursorScreenPoint = () => fake;
          startPillDrag(leadRow.id);
          await sleep(120);
          fake = { x: leadRow.x + 20 + 40, y: leadRow.y + 20 + 24 };   // 往右下挪 (40,24)
          await sleep(320);
          stopPillDrag(true);
          screen.getCursorScreenPoint = origCursor;
          await sleep(400);
          const grp1 = pillsNow();
          // 相对间距不变 = 整摞刚性平移，没有哪一颗掉队
          const rel0 = grp0.map((p) => `${p.x - grp0[0].x},${p.y - grp0[0].y}`).join('|');
          const rel1 = grp1.map((p) => `${p.x - grp1[0].x},${p.y - grp1[0].y}`).join('|');
          const moved = grp1.length === 3 && grp1[0].x - grp0[0].x === 40 && grp1[0].y - grp0[0].y === 24;
          check('拖任意一颗，整摞一起平移（间距不变）',
            moved && rel0 === rel1,
            `位移=${grp1.length === 3 ? (grp1[0].x - grp0[0].x) + ',' + (grp1[0].y - grp0[0].y) : 'n/a'}`
              + ` 间距 ${rel0} → ${rel1}`);
        } else {
          check('拖任意一颗，整摞一起平移（间距不变）', false, `只挂着 ${grp0.length} 颗`);
        }

        // ⑪ 真实注入一次按下/松开，确认拖动链路是通的
        //    （渲染层 pointerdown → IPC → 主进程开始按光标轮询），
        //    只测内部函数不算数 —— 中间隔着 IPC 和 DOM 事件两层。
        const liveRow = pillsNow()[0];
        const liveRec = liveRow ? pillWins.get(liveRow.id) : null;
        if (liveRec && liveRec.win && !liveRec.win.isDestroyed()) {
          liveRec.win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', x: 30, y: 20, clickCount: 1 });
          await sleep(400);
          check('按住小胶囊会进入拖动状态', pillDragging === true, `dragging=${pillDragging}`);
          liveRec.win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', x: 30, y: 20, clickCount: 1 });
          await sleep(400);
          check('松手会退出拖动状态', pillDragging === false, `dragging=${pillDragging}`);
        } else {
          check('按住小胶囊会进入拖动状态', false, '拿不到小胶囊');
          check('松手会退出拖动状态', false, '拿不到小胶囊');
        }

        // ⑫ 重复提醒 + 过期合并（v2.0） --------------------------------
        //
        // 这两件事都系在时间上，所以照样不碰真实时钟：
        // 推算用纯函数直接喂时间戳，到点用 reminderTick(假 now)。
        pillDragging = false;
        if (pillDragTimer) { clearInterval(pillDragTimer); pillDragTimer = null; }
        // 整点报时关掉：这一段的假时钟是"现在 + N 分钟"，万一撞上 :00 就会多出一条报时，
        // 把"合并之后不排队"那几条断言搞脏
        configStore.save({ reminders: [], pillPos: null, hourlyEnabled: false });
        reminderTickEnabled = false;
        await sleep(400);

        // ⑫-1 时刻解析：9 / 930 / 9:30 都得认，乱写的得挡回去
        check('时刻解析：9 → 09:00',
          JSON.stringify(parseClock('9')) === '{"h":9,"m":0}', JSON.stringify(parseClock('9')));
        check('时刻解析：930 → 09:30',
          JSON.stringify(parseClock('930')) === '{"h":9,"m":30}', JSON.stringify(parseClock('930')));
        check('时刻解析：9:30 → 09:30',
          JSON.stringify(parseClock('9:30')) === '{"h":9,"m":30}', JSON.stringify(parseClock('9:30')));
        check('时刻解析：24 点不算数', parseClock('24:00') === null);
        check('时刻解析：乱写的不算数',
          parseClock('abc') === null && parseClock('12:70') === null && parseClock('') === null);

        // ⑫-2 下一次该什么时候 —— 四种重复规则各来一遍。
        //      日期不写死"某年某月某日是周几"，而是在代码里找一个周一当天锚点：
        //      写死的日期一改年份就悄悄错了，而错的方向恰好是"看起来还挺合理"。
        const monday = (() => {
          const d = new Date(2026, 4, 4, 9, 0, 0, 0);
          while (d.getDay() !== 1) d.setDate(d.getDate() + 1);
          return d;
        })();
        const monMs = monday.getTime();
        const dayMs = 24 * 3600 * 1000;

        check('每天：今天这个点还没到，就是今天',
          nextRepeatAt({ at: monMs, repeat: { kind: 'daily' } }, monMs - 3600e3) === monMs);

        const dDaily = nextRepeatAt({ at: monMs, repeat: { kind: 'daily' } }, monMs + 1000);
        check('每天：今天这个点过了，顺延到明天同一时刻',
          dDaily === monMs + dayMs, new Date(dDaily).toString());

        // 周五 9 点过 1 秒 → 下一个工作日是周一
        const friMs = monMs + 4 * dayMs;
        const dWeek = new Date(nextRepeatAt({ at: friMs, repeat: { kind: 'weekdays' } }, friMs + 1000));
        check('工作日：周五过了就跳到下周一（周末不响）',
          dWeek.getDay() === 1 && Math.round((dWeek.getTime() - friMs) / dayMs) === 3,
          dWeek.toString());

        const dWed = new Date(nextRepeatAt({ at: monMs, repeat: { kind: 'weekly', days: [1, 3] } }, monMs + 1000));
        check('每周一、周三：周一过了就到周三',
          dWed.getDay() === 3 && Math.round((dWed.getTime() - monMs) / dayMs) === 2,
          dWed.toString());

        const m15 = new Date(2026, 4, 15, 9, 0, 0, 0);
        const dMon = new Date(nextRepeatAt({ at: m15.getTime(), repeat: { kind: 'monthly', days: [15] } },
          m15.getTime() + 1000));
        check('每月 15 号：15 号过了就到下月 15 号',
          dMon.getDate() === 15 && dMon.getMonth() === 5,
          dMon.toString());

        check('重复的说法：每天 09:30',
          repeatLabel({ kind: 'daily' }, { h: 9, m: 30 }) === '每天 09:30',
          repeatLabel({ kind: 'daily' }, { h: 9, m: 30 }));
        check('重复的说法：每周一、周五 09:00',
          repeatLabel({ kind: 'weekly', days: [5, 1] }, { h: 9, m: 0 }) === '每周一、周五 09:00',
          repeatLabel({ kind: 'weekly', days: [5, 1] }, { h: 9, m: 0 }));

        // ⑫-3 **过期合并**：关机一夜回来攒了三条，只能弹一条摘要。
        //      早先是 for 循环一条一条弹，每条占通知窗 15 秒 —— 三条就是 45 秒。
        clearNotices();
        await sleep(200);
        const nowM = Date.now();
        addReminderAt(nowM - 3 * 3600e3, '过期的喝水');
        addReminderAt(nowM - 2 * 3600e3, '过期的开会');
        addReminderAt(nowM - 60e3, '过期的交报告');
        const beforeM = noticeShownCount;
        reminderTick(nowM);
        const mergedNotice = await waitNotice();
        check('多条过期合并成一条',
          noticeShownCount === beforeM + 1 && !!mergedNotice,
          `弹出 ${beforeM} → ${noticeShownCount}`);
        check('摘要说清了几条、还带着前几条文案',
          !!mergedNotice && mergedNotice.text.includes('3 条提醒到点了')
            && mergedNotice.text.includes('过期的喝水'),
          mergedNotice ? mergedNotice.text : 'n/a');
        check('合并之后不排队（不用干等 45 秒）',
          noticeQueue.length === 0, `还排着 ${noticeQueue.length} 条`);
        check('合并摘要一次把三条都收了',
          reminderList().length === 0, `队列剩 ${reminderList().length} 条`);
        check('合并摘要右端提示改成「全部知道了」',
          !!mergedNotice && mergedNotice.hint === '全部知道了',
          mergedNotice ? mergedNotice.hint : 'n/a');

        // ⑫-4 重复提醒到点：弹出来，但**不出队**，而是把 at 推到下一次
        clearNotices();
        await sleep(200);
        const nowR = Date.now();
        configStore.save({
          reminders: [{
            id: 'rrep1', at: nowR - 5000, text: '每天喝水', repeat: { kind: 'daily' },
          }],
        });
        updateTimerPill();
        await sleep(500);
        check('重复提醒不占小胶囊（一个"每天 9 点"要顶 20 小时）',
          pillCount() === 0, `挂着 ${pillCount()} 颗`);

        const beforeR = noticeShownCount;
        reminderTick(nowR);
        const repNotice = await waitNotice();
        check('重复提醒到点照样弹',
          noticeShownCount === beforeR + 1 && !!repNotice && repNotice.text === '每天喝水',
          repNotice ? repNotice.text : 'n/a');

        const afterRep = reminderList();
        check('重复提醒说完**不出队**',
          afterRep.length === 1 && afterRep[0].id === 'rrep1', JSON.stringify(afterRep));

        const prevAt = new Date(nowR - 5000);
        const nextAt = afterRep[0] ? new Date(afterRep[0].at) : new Date(0);
        check('重复提醒推进到明天的同一时刻',
          !!afterRep[0] && nextAt.getTime() > nowR
            && nextAt.getHours() === prevAt.getHours()
            && nextAt.getMinutes() === prevAt.getMinutes(),
          `${prevAt.toLocaleString()} → ${nextAt.toLocaleString()}`);

        // ⑫-4-b 「每隔 N 分钟，共 M 次」：按步长推进、次数用完自己出队、
        //        而且**要占小胶囊**（它跟"每天 9 点"不是一类东西：
        //        一个是短倒计时，一个是能顶 20 小时的常驻牌子）
        const t0 = new Date(2026, 4, 4, 9, 0, 0, 0).getTime();
        const evRule = { kind: 'every', everyMin: 30, times: 3 };

        check('每隔：下一次就是按步长往后一格',
          nextRepeatAt({ at: t0, repeat: evRule }, t0 + 1000) === t0 + 30 * 60000,
          new Date(nextRepeatAt({ at: t0, repeat: evRule }, t0 + 1000)).toLocaleString());

        // 休眠错过了 2.5 轮：只补一个"下一次"（绝不连发），并且保持 30 分钟对齐 ——
        // 不能因为多睡了 7 分钟就把节奏漂成 :07 起算
        const missedAt = nextRepeatAt({ at: t0, repeat: evRule }, t0 + 150 * 60000);
        check('每隔：错过好几轮也只排下一次，且保持对齐',
          missedAt === t0 + 180 * 60000, new Date(missedAt).toLocaleString());

        check('每隔的说法：每 2 小时一次，共 3 次',
          repeatLabel({ kind: 'every', everyMin: 120, times: 3 }, null) === '每 2 小时一次，共 3 次',
          repeatLabel({ kind: 'every', everyMin: 120, times: 3 }, null));
        check('每隔：次数留空 = 不限次数',
          repeatLabel({ kind: 'every', everyMin: 45, times: 0 }, null) === '每 45 分钟一次',
          repeatLabel({ kind: 'every', everyMin: 45, times: 0 }, null));

        clearNotices();
        await sleep(200);
        configStore.save({
          reminders: [{
            id: 'rev0', at: Date.now() + 20 * 60000, text: '起来走动', repeat: evRule,
          }],
        });
        updateTimerPill();
        await sleep(600);
        check('循环提醒**要**挂小胶囊（它就是个短倒计时）',
          pillCount() === 1, `挂着 ${pillCount()} 颗`);

        // 真跑三轮：times=3，第三次响完必须自己消失
        configStore.save({
          reminders: [{
            id: 'rev1', at: Date.now() - 1000, text: '起来走动', repeat: evRule,
          }],
        });
        updateTimerPill();
        const rounds = [];
        let evFirstNotice = null;
        for (let i = 0; i < 3; i++) {
          clearNotices();                              // 每轮先清，读到的才是这一轮的
          await sleep(150);
          reminderTick(Date.now() + i * 31 * 60000);   // 每轮往后挪 31 分钟，正好跨过这一轮
          await sleep(250);
          if (i === 0) evFirstNotice = await waitNotice();
          const cur = reminderList()[0];
          rounds.push(cur ? `${cur.firedCount}/${cur.repeat.times}` : '出队');
        }
        check('循环提醒的弹窗带着"第几次"',
          !!evFirstNotice && evFirstNotice.text === '起来走动（第 1/3 次）',
          evFirstNotice ? evFirstNotice.text : 'n/a');
        check('循环提醒的进度记在 firedCount 上（1/3 → 2/3 → 出队）',
          rounds.join('|') === '1/3|2/3|出队', rounds.join(' → '));
        check('循环提醒次数用完就自己出队',
          reminderList().length === 0, `队列剩 ${reminderList().length} 条`);
        updateTimerPill();
        await sleep(400);
        check('循环提醒出队后小胶囊跟着消失',
          pillCount() === 0, `还挂着 ${pillCount()} 颗`);

        // ⑫-5 从窗口里真的设一条「每天」——
        //      纯函数对不算数：中间隔着 DOM 事件、IPC、还有 normalizeClock
        clearNotices();
        configStore.save({ reminders: [] });
        await sleep(200);
        openReminderDialog();
        await sleep(900);
        if (reminderDialog && !reminderDialog.isDestroyed()) {
          await safeExecWin(reminderDialog, `(() => {
            document.querySelector('.chip[data-kind="daily"]').click();
            document.getElementById('clock').value = '07:30';
            document.getElementById('text').value = '每天七点半';
            document.getElementById('ok').click();
            return true;
          })()`);
          await sleep(700);
        }
        const repItem = reminderList()[0] || null;
        check('窗口里能设「每天」重复提醒',
          !!repItem && !!repItem.repeat && repItem.repeat.kind === 'daily',
          JSON.stringify(repItem));
        const repDate = repItem ? new Date(repItem.at) : null;
        check('重复提醒落在 07:30，而且是在未来',
          !!repDate && repDate.getHours() === 7 && repDate.getMinutes() === 30
            && repItem.at > Date.now(),
          repDate ? repDate.toLocaleString() : 'n/a');
        check('设完重复提醒窗口自己关了',
          !reminderDialog || reminderDialog.isDestroyed(),
          `还在=${!!(reminderDialog && !reminderDialog.isDestroyed())}`);

        // ⑫-6 「每周」得真的能挑星期几（一~日七个圆片，默认选中今天）
        clearNotices();
        configStore.save({ reminders: [] });
        await sleep(200);
        openReminderDialog();
        await sleep(900);
        if (reminderDialog && !reminderDialog.isDestroyed()) {
          const dayChips = await reminderDialog.webContents
            .executeJavaScript(`(() => {
              document.querySelector('.chip[data-kind="weekly"]').click();
              return document.querySelectorAll('.chip.day').length;
            })()`)
            .catch(() => 0);
          check('选「每周」会出一~日七个圆片', dayChips === 7, `数到 ${dayChips} 个`);
          const wState = await reminderDialogState();
          check('「每周」默认已经选中今天',
            !!wState && wState.kind === 'weekly' && wState.days.length === 1
              && wState.days[0] === new Date().getDay(),
            wState ? JSON.stringify(wState.days) : 'n/a');
          await safeExecWin(reminderDialog, 
            'document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })), true');
          await sleep(500);
        } else {
          check('选「每周」会出一~日七个圆片', false, '窗口没开起来');
          check('「每周」默认已经选中今天', false, '窗口没开起来');
        }
        check('Esc 之后没留下重复提醒',
          reminderList().length === 0, `队列剩 ${reminderList().length} 条`);
        if (reminderDialog && !reminderDialog.isDestroyed()) reminderDialog.destroy();
        await sleep(300);

        // ⑫-7 从窗口设一条「每隔 30 分钟，共 3 次」——
        //      这一档跟另外五档都不一样：填的是**分钟数**、起点是"从现在开始"，
        //      不是"今天几点"。最容易写出"看着像对"的错，所以走一遍真链路。
        clearNotices();
        configStore.save({ reminders: [] });
        await sleep(200);
        openReminderDialog();
        await sleep(900);
        if (reminderDialog && !reminderDialog.isDestroyed()) {
          await safeExecWin(reminderDialog, `(() => {
            document.querySelector('.chip[data-kind="every"]').click();
            const m = document.getElementById('everyMin');
            m.value = '30';
            m.dispatchEvent(new Event('input', { bubbles: true }));
            const t = document.getElementById('times');
            t.value = '3';
            t.dispatchEvent(new Event('input', { bubbles: true }));
            document.getElementById('text').value = '起来走动';
            document.getElementById('ok').click();
            return true;
          })()`);
          await sleep(700);
        }
        const evItem = reminderList()[0] || null;
        check('窗口里能设「每隔 N 分钟，共 M 次」',
          !!evItem && !!evItem.repeat && evItem.repeat.kind === 'every'
            && evItem.repeat.everyMin === 30 && evItem.repeat.times === 3,
          JSON.stringify(evItem));
        const evDelay = evItem ? Math.round((evItem.at - Date.now()) / 60000) : -1;
        check('「每隔」的第一次是"从现在起 N 分钟后"，不是今天某个整点',
          evDelay >= 29 && evDelay <= 30, `还有 ${evDelay} 分钟`);

        // 主进程那道安检：间隔填 0 得挡回去，次数 0 得当成"不限"
        check('每隔：间隔填 0 会被挡回去', normalizeRepeat({ kind: 'every', everyMin: 0 }) === null);
        check('每隔：次数 0 就是不限次数',
          JSON.stringify(normalizeRepeat({ kind: 'every', everyMin: 45, times: 0 }))
            === '{"kind":"every","everyMin":45,"times":0}',
          JSON.stringify(normalizeRepeat({ kind: 'every', everyMin: 45, times: 0 })));
        check('窗口设完之后自己关了',
          !reminderDialog || reminderDialog.isDestroyed(),
          `还在=${!!(reminderDialog && !reminderDialog.isDestroyed())}`);
        reminderTickEnabled = true;

        // ⑫-8 「不重复」的两种填法（v2.2.0）：按分钟 ⇄ 按实际到点时刻 -----------
        //
        // 用户要的是「不重复这里，显示一下实际的到点时间，比如 10 分钟后 9:00，
        // 并且可以选择设置前面的分钟数还是后面的实际时间」。
        // 所以这一档有两种填法，界面上要能来回切，数据层也要分得出是哪种。
        {
          // 这一段会往队列里塞好几条提醒 —— 别让真实 tick 撞上把它们弹走
          reminderTickEnabled = false;
          clearNotices();
          // ① 纯函数：钟点 → 落在今天还是明天
          //    把"现在"钉死，断言才确定（不然半夜跑测试会飘）
          const anchor = new Date(2026, 0, 15, 10, 0, 0, 0).getTime();  // 2026-01-15 10:00
          const laterToday = nextOnceClockAt('14:30', anchor);
          const lt = new Date(laterToday);
          check('按时刻设：今天还没到的钟点落在今天',
            laterToday && lt.getFullYear() === 2026 && lt.getMonth() === 0
            && lt.getDate() === 15 && lt.getHours() === 14 && lt.getMinutes() === 30,
            laterToday ? lt.toLocaleString() : 'n/a');
          const alreadyGone = nextOnceClockAt('08:00', anchor);
          const ag = new Date(alreadyGone);
          check('按时刻设：今天已经过的钟点顺延到明天',
            alreadyGone && ag.getFullYear() === 2026 && ag.getMonth() === 0
            && ag.getDate() === 16 && ag.getHours() === 8 && ag.getMinutes() === 0,
            alreadyGone ? ag.toLocaleString() : 'n/a');
          check('按时刻设：看不懂的钟点返回 null', nextOnceClockAt('abc') === null);

          // ② 数据层：按时刻建的那条要记 onceClock，且不带 repeat
          //    （repeat 为空 = 只响一次；「每天 09:00」才是 repeat）
          configStore.save({ reminders: [] });
          await sleep(200);
          const clockItem = addReminderAtClock('14:30', '按时刻设的');
          clearNotices();   // addReminderAtClock 会回一句"好，14:30 提醒你一次"，收掉
          await sleep(200);
          check('按时刻设的提醒记下了 onceClock',
            !!clockItem && clockItem.onceClock === '14:30', JSON.stringify(clockItem));
          check('按时刻设的提醒不是重复提醒（没有 repeat）',
            !!clockItem && !clockItem.repeat, JSON.stringify(clockItem && clockItem.repeat));
          check('按时刻设的提醒落在 14:30',
            !!clockItem && new Date(clockItem.at).getHours() === 14
            && new Date(clockItem.at).getMinutes() === 30,
            clockItem ? new Date(clockItem.at).toLocaleString() : 'n/a');
          check('菜单里念的是"几点到"而不是"还有几分钟"',
            clockItem ? /到点$/.test(reminderWhenLabel(clockItem)) : false,
            clockItem ? reminderWhenLabel(clockItem) : 'n/a');

          // ③ 界面层：分钟模式要显示"实际几点到"
          configStore.save({ reminders: [] });
          await sleep(200);
          openReminderDialog();
          await sleep(900);
          if (reminderDialog && !reminderDialog.isDestroyed()) {
            await safeExecWin(reminderDialog, `(() => {
              const m = document.getElementById('minutes');
              m.value = '30';
              m.dispatchEvent(new Event('input', { bubbles: true }));
              return true;
            })()`);
            await sleep(250);
            const mState = await reminderDialogState();
            check('分钟模式下显示"实际几点到"',
              !!mState && /^→ \d{2}:\d{2}$/.test(mState.atText || ''), mState ? mState.atText : 'n/a');
            check('分钟模式下显示的是分钟框，不是时刻框',
              !!mState && mState.onceMode === 'min' && mState.minutesHidden === false
              && mState.clockHidden === true, JSON.stringify(mState && mState.atText));
            check('分钟模式下单位写的是"分钟后"',
              !!mState && mState.unitText === '分钟后', mState ? mState.unitText : 'n/a');

            // ④ 点「分钟后」→ 切成按时刻：分钟框藏起来，时刻框出来，标签变"定时"
            await safeExecWin(reminderDialog, 
              'document.getElementById("unit").click(), true');
            await sleep(300);
            const cState = await reminderDialogState();
            check('点「分钟后」能切成按时刻填法',
              !!cState && cState.onceMode === 'clock', cState ? cState.onceMode : 'n/a');
            check('切成按时刻后分钟框藏起来、时刻框出来',
              !!cState && cState.minutesHidden === true && cState.clockHidden === false,
              JSON.stringify(cState && { m: cState.minutesHidden, c: cState.clockHidden }));
            check('切成按时刻后单位写的是"到点"',
              !!cState && cState.unitText === '到点', cState ? cState.unitText : 'n/a');
            check('按时刻模式下显示"今天到点 / 明天到点"',
              !!cState && /^→ (今天|明天)到点$/.test(cState.atText || ''), cState ? cState.atText : 'n/a');
            check('按时刻模式下左上角标签变成"定时"',
              !!cState && cState.kindText === '定时', cState ? cState.kindText : 'n/a');

            // ⑤ 再点「到点」→ 切回分钟填法
            await safeExecWin(reminderDialog, 
              'document.getElementById("unit").click(), true');
            await sleep(300);
            const backState = await reminderDialogState();
            check('点「到点」能切回按分钟填法',
              !!backState && backState.onceMode === 'min' && backState.minutesHidden === false,
              JSON.stringify(backState && backState.onceMode));

            // ⑥ 从窗口按时刻提交一条 → 主进程算出今天/明天的那个点
            await safeExecWin(reminderDialog, `(() => {
              document.getElementById('unit').click();
              const c = document.getElementById('clock');
              c.value = '14:30';
              c.dispatchEvent(new Event('input', { bubbles: true }));
              document.getElementById('text').value = '窗口按时刻设的';
              document.getElementById('ok').click();
              return true;
            })()`);
            await sleep(700);
            const winItem = reminderList()[0] || null;
            clearNotices();   // 提交后主进程回一句"好，14:30 提醒你一次"，收掉
            await sleep(150);
            check('从窗口按时刻提交能存下 onceClock',
              !!winItem && winItem.onceClock === '14:30', JSON.stringify(winItem));
            check('从窗口按时刻提交的文字也存下来了',
              !!winItem && winItem.text === '窗口按时刻设的', JSON.stringify(winItem && winItem.text));

            // ⑦ 编辑一条按时刻设的 → 应该切回"按时刻"那种填法（不是"还有 N 分钟"）
            if (reminderDialog && !reminderDialog.isDestroyed()) reminderDialog.destroy();
            await sleep(300);
            openReminderDialog(winItem);
            await sleep(900);
            const editState = await reminderDialogState();
            check('编辑按时刻设的提醒会自动切回按时刻填法',
              !!editState && editState.onceMode === 'clock', editState ? editState.onceMode : 'n/a');
            check('编辑时回填的是当初那个钟点',
              !!editState && editState.clock === '14:30', editState ? editState.clock : 'n/a');
            check('编辑按时刻设的提醒不会多出 repeat',
              !!winItem && !winItem.repeat, JSON.stringify(winItem && winItem.repeat));

            await safeExecWin(reminderDialog, 
              'document.getElementById("cancel").click(), true');
            await sleep(400);
          } else {
            check('分钟模式下显示"实际几点到"', false, '窗口没开起来');
            check('点「分钟后」能切成按时刻填法', false, '窗口没开起来');
            check('从窗口按时刻提交能存下 onceClock', false, '窗口没开起来');
            check('编辑按时刻设的提醒会自动切回按时刻填法', false, '窗口没开起来');
          }

          // ⑧ 编辑一条"多少分钟后"的 → 不该多出 onceClock
          configStore.save({ reminders: [] });
          await sleep(200);
          const minItem = addReminderAt(Date.now() + 30 * 60000, '按分钟设的');
          openReminderDialog(minItem);
          await sleep(900);
          const minEditState = await reminderDialogState();
          check('编辑按分钟设的提醒还是按分钟填法',
            !!minEditState && minEditState.onceMode === 'min', minEditState ? minEditState.onceMode : 'n/a');
          check('编辑按分钟设的提醒会显示"还有多少分钟"',
            !!minEditState && /^→ \d{2}:\d{2}$/.test(minEditState.atText || ''),
            minEditState ? minEditState.atText : 'n/a');
          if (reminderDialog && !reminderDialog.isDestroyed()) {
            await safeExecWin(reminderDialog, 
              'document.getElementById("cancel").click(), true');
            await sleep(400);
          }

          // ⑨ 改成"到点"之后 onceClock 要写上，改回"多少分钟后"要抹掉
          //    （这个字段是"当初怎么填的"，留着会让下次编辑切错模式）
          const flipItem = addReminderAt(Date.now() + 30 * 60000, '来回改的那条');
          updateReminderAt(flipItem.id, Date.now() + 60 * 60000, '来回改的那条', null, '16:45');
          const afterClock = reminderList().find((r) => r.id === flipItem.id);
          check('改成"到点"后 onceClock 写上了',
            !!afterClock && afterClock.onceClock === '16:45', JSON.stringify(afterClock));
          updateReminderAt(flipItem.id, Date.now() + 20 * 60000, '来回改的那条', null, null);
          const afterMin = reminderList().find((r) => r.id === flipItem.id);
          check('改回"多少分钟后"后 onceClock 抹掉了',
            !!afterMin && !afterMin.onceClock, JSON.stringify(afterMin));

          configStore.save({ reminders: [] });
          await sleep(200);
          reminderTickEnabled = true;
        }

        // ⑬ 稍后再说（Snooze）----------------------------------------------
        //
        // 通知窗整块是"点哪儿都关"，往里塞一个按钮很容易被 document 上那个
        // 点击处理器抢走 —— 所以这里注入**真实点击**（.click() 走完整的冒泡链路），
        // 只调主进程函数是验不到这一层的。
        clearNotices();
        configStore.save({ reminders: [] });
        reminderTickEnabled = false;
        await sleep(300);

        addReminderAt(Date.now() - 1000, '开会了');
        reminderTick(Date.now());
        const snoozeNotice = await waitNotice();
        check('到点提醒弹出来了（准备测稍后再说）',
          !!snoozeNotice && snoozeNotice.text === '开会了',
          snoozeNotice ? snoozeNotice.text : 'n/a');

        const sShape = await noticeShape();
        check('到点提醒的通知窗上有「10 分钟后」',
          !!sShape && sShape.canSnooze === true, JSON.stringify(sShape));
        check('多了一颗按钮，文字没被挤到裁掉',
          !!sShape && sShape.padTop >= -1 && sShape.padBottom >= -1,
          sShape ? `padTop=${sShape.padTop} padBottom=${sShape.padBottom}` : 'n/a');

        const sBefore = reminderList().length;
        await safeExecWin(noticeWin, 
          'document.getElementById("snooze").click(), true');
        await sleep(700);
        const snoozed = reminderList();
        check('点「10 分钟后」真的排了一条新的（原条已经出队，只能是新建的）',
          sBefore === 0 && snoozed.length === 1 && snoozed[0].text === '开会了',
          JSON.stringify(snoozed));
        const snoozeDelay = snoozed[0]
          ? Math.round((snoozed[0].at - Date.now()) / 60000) : -1;
        check('「稍后」就是 10 分钟后',
          snoozeDelay >= 9 && snoozeDelay <= 10, `还有 ${snoozeDelay} 分钟`);
        check('点了按钮**不会**顺手把窗关掉当没发生（左侧冒泡被拦住）',
          snoozed.length === 1, `队列 ${snoozed.length} 条`);
        const snoozeToast = await waitNotice();
        check('点完给一句回执',
          !!snoozeToast && snoozeToast.text.includes('10 分钟后再提醒你一次'),
          snoozeToast ? snoozeToast.text : 'n/a');

        // 反面：点胶囊空白处**只**关闭，不该偷偷排一条
        clearNotices();
        configStore.save({ reminders: [] });   // 把上一步 snooze 出来的那条清掉，别混进来
        await sleep(200);
        addReminderAt(Date.now() - 1000, '喝水');
        reminderTick(Date.now());
        await waitNotice();
        const blankBefore = reminderList().length;
        await safeExecWin(noticeWin, 
          'document.getElementById("text").click(), true');
        await sleep(500);
        check('点胶囊空白处仍然只是关闭，不会偷偷排一条',
          blankBefore === 0 && reminderList().length === 0,
          `${blankBefore} → ${reminderList().length} 条`);

        // 整点报时不该有这颗按钮
        clearNotices();
        await sleep(200);
        configStore.save({
          hourlyEnabled: true, hourlyChime: 'work', quietMode: 'off', quietUntil: 0, reminders: [],
        });
        const fakeH = new Date();
        fakeH.setHours(10, 0, 5, 0);
        lastHourlyKey = '';
        reminderTick(fakeH.getTime());
        await waitNotice();
        const hShape = await noticeShape();
        check('整点报时没有「10 分钟后」（推迟报时没意义）',
          !!hShape && hShape.canSnooze === false, JSON.stringify(hShape));
        configStore.save({ hourlyEnabled: false });
        clearNotices();
        reminderTickEnabled = true;

        // 收拾干净，别把测试留下的位置带到下一轮
        pillDragging = false;
        if (pillDragTimer) { clearInterval(pillDragTimer); pillDragTimer = null; }
        configStore.save({ reminders: [], pillPos: null });
        await sleep(600);

        // 恢复现场
        // ★ 放在最后（⑬⑭⑮ 三段跑完之后）再还原 —— 那三段会开窗、销毁窗，
        //   走真实代码路径，万一动了配置（面板位置之类）也能一并还原回去。
        const restoreConfig = () => {
          configStore.save({
            // ★ v2.9.5：开头把 scale 临时收敛到 1 倍、窗口摆回中间，
            //   收尾必须原样还回去，不然自检一次就把用户的桌宠悄悄缩小了。
            scale: typeof backup.scale === 'number' ? backup.scale : 1,
            windowPos: backup.windowPos || null,
            hourlyEnabled: backup.hourlyEnabled !== false,
            hourlyChime: backup.hourlyChime || 'work',
            quietMode: backup.quietMode || 'off',
            quietUntil: backup.quietUntil || 0,
            reminders: Array.isArray(backup.reminders) ? backup.reminders : [],
            pillPos: backup.pillPos || null,
            hideOnFullscreen: fsBackup,
            // ★ muted 也要还原 —— ⑯ 那段音效自检会把它改成 true 再改回来，
            //   万一中途抛异常，用户配置里的静音开关就留在错的状态了。
            muted: backup.muted === true,
            // 同理：首次询问的标记也别留在自检改过的状态
            sfxIntroDone: backup.sfxIntroDone === true,
          });
          if (fsBackup) startFullscreenWatch();
          refreshTrayMenu();
          // 静音状态变了要广播 —— 渲染层那份得跟着变回去
          broadcast();
        };
        restoreConfig();

        // ⑭ 图标资源（v2.0.3 重做）：托盘图标以前写死缩到 18px 被系统再缩一次，
        // 现在按 DPI 一次缩到位，这里把「文件在、尺寸对、能加载」钉住
        //
        // ★ v2.4.2：以前这里只验"文件存在"，于是 `icon.ico` / `icon.png`
        //   在目录里躺了几个版本都没人用 —— 没有任何窗口设过 `icon`，
        //   换 logo 换了半天界面上哪儿都看不见。现在补上"真的挂上了"的断言。
        {
          const trayPath = path.join(ASSETS_DIR, 'tray.png');
          const iconPath = path.join(ASSETS_DIR, 'icon.png');
          const icoPath = path.join(ASSETS_DIR, 'icon.ico');
          check('托盘图标存在', fs.existsSync(trayPath), trayPath);
          check('窗口图标存在', fs.existsSync(iconPath), iconPath);
          check('ico 存在', fs.existsSync(icoPath), icoPath);

          const tImg = nativeImage.createFromPath(trayPath);
          const tSize = tImg.getSize();
          check('托盘图标是 64×64 主图（给 DPI 缩放留余量）',
            tSize.width === 64 && tSize.height === 64, JSON.stringify(tSize));

          const px = trayPixelSize();
          const sf = screen.getPrimaryDisplay().scaleFactor || 1;
          check('托盘像素尺寸跟 DPI 走（16×scaleFactor）',
            px === Math.max(16, Math.min(32, Math.round(16 * sf))),
            `scaleFactor=${sf} → ${px}px`);

          const shown = tImg.resize({ width: px, height: px, quality: 'best' });
          const shownSize = shown.getSize();
          check('托盘图标能缩到目标尺寸且不为空',
            !shown.isEmpty() && shownSize.width === px && shownSize.height === px,
            JSON.stringify(shownSize));

          // 图标是圆角方形（透明圆角），四角必须基本透明；中间必须不透明。
          //
          // ★ 判据不能用 `=== 0`：圆角是抗锯齿画出来的，
          //   缩到 20px 之后角上会残留一两点 alpha（实测 A=1）。
          //   这里要确认的是"不是一张实心方块"，不是"像素精确等于 0"。
          const bmp = shown.toBitmap(); // BGRA
          const alphaAt = (x, y) => bmp[(y * shownSize.width + x) * 4 + 3];
          check('托盘图标四角透明（不是一张实心方块）',
            alphaAt(0, 0) <= 16 && alphaAt(px - 1, 0) <= 16
            && alphaAt(0, px - 1) <= 16 && alphaAt(px - 1, px - 1) <= 16,
            `四角 A=${alphaAt(0, 0)}/${alphaAt(px - 1, 0)}/${alphaAt(0, px - 1)}/${alphaAt(px - 1, px - 1)}`);
          const cx = Math.floor(px / 2);
          check('托盘图标中间不透明（主体在正中）',
            alphaAt(cx, Math.floor(px * 0.75)) > 200,
            `中下 A=${alphaAt(cx, Math.floor(px * 0.75))}`);

          // ---- 应用图标（v2.4.2）：能加载、真的挂到窗口上 ----
          const appImg = appIcon();
          const appSize = appImg.isEmpty() ? { width: 0, height: 0 } : appImg.getSize();
          check('应用图标能加载出来（不是空图）',
            !appImg.isEmpty(), JSON.stringify(appSize));
          check('应用图标有足够的像素（≥256，高分屏不糊）',
            appSize.width >= 256 && appSize.height >= 256, JSON.stringify(appSize));

          // ★ 这条才是重点：光"文件存在 + 能加载"不够，
          //   得确认真的有窗口挂上了它 —— 不然还是老样子，换了跟没换一样。
          check('应用图标真的挂到了窗口上（至少一个）',
            iconAppliedCount >= 1, `已挂 ${iconAppliedCount} 个窗口`);

          // 桌宠窗口在，就顺手验它：图标挂的是同一张图（尺寸对得上）
          check('桌宠窗口也挂了图标', winAlive(win),
            winAlive(win) ? `窗口在，累计 ${iconAppliedCount} 个窗口挂了图标` : '桌宠窗口不在');
        }

        // ★ ⑬ 「窗口没了不许抛异常」—— 红叉框的根因防线
        //
        // 这个坑的机制：Electron 的销毁是**分阶段**的 —— 窗口开始拆的时候
        // `isDestroyed()` 仍然返回 false，但 `win.webContents` 已经会抛
        // "Object has been destroyed"。老代码拿 isDestroyed 当守卫，
        // 恰恰在**最需要守卫**的那一刻失效 → 定时器回调里抛 →
        // uncaughtException → Electron 弹一个**没法关**的系统级红叉框，
        // 直接把桌宠挡在后面（用户报的就是这个）。
        //
        // 所以这里测的不是"窗口还在不在"，而是**守卫本身管不管用**。
        {
          check('liveWebContents(null) 返回 null', liveWebContents(null) === null);
          check('winAlive(null) 返回 false', winAlive(null) === false);
          check('safeSend(null, …) 返回 false', safeSend(null, 'x', 1) === false);

          // 造一个真窗口：活着的时候守卫生效，销毁之后守卫也生效
          const tmp = new BrowserWindow({
            width: 200, height: 120, show: false, skipTaskbar: true,
          });
          let buildThrew = null;
          try {
            tmp.loadURL('data:text/html,<title>probe</title>');
          } catch (err) {
            buildThrew = err;
          }
          check('临时窗口建起来了', buildThrew === null && winAlive(tmp),
            buildThrew ? buildThrew.message : '');

          // 活着的窗口：safeSend 应该发得出去
          check('窗口活着时 safeSend 发得出去', safeSend(tmp, 'pet:probe', { n: 1 }) === true);

          // 销毁之后：三个守卫都不能抛
          let destroyThrew = null;
          try {
            tmp.destroy();
          } catch (err) {
            destroyThrew = err;
          }
          check('销毁动作本身没抛异常', destroyThrew === null,
            destroyThrew ? destroyThrew.message : '');

          let guardThrew = null;
          try {
            check('窗口销毁后 liveWebContents 返回 null', liveWebContents(tmp) === null);
            check('窗口销毁后 winAlive 返回 false', winAlive(tmp) === false);
            check('窗口销毁后 safeSend 返回 false（而不是抛异常）',
              safeSend(tmp, 'x', 1) === false);
          } catch (err) {
            guardThrew = err;
          }
          check('窗口销毁后守卫生效，没抛异常', guardThrew === null,
            guardThrew ? guardThrew.message : '');

          // ★ 复刻用户报的现场：定时器回调里碰一个已经销毁的窗口
          let timerThrew = null;
          await new Promise((r) => {
            setTimeout(() => {
              try {
                safeSend(tmp, 'pet:probe', { n: 2 });
                liveWebContents(tmp);
                winAlive(tmp);
              } catch (err) {
                timerThrew = err;
              }
              r();
            }, 60);
          });
          check('定时器回调里碰销毁的窗口不会抛（红叉框的现场）', timerThrew === null,
            timerThrew ? timerThrew.message : '');

          // 兜底本身得在 —— 否则上面那些"不抛"全靠运气
          check('装了 uncaughtException 兜底（红叉框的最后一道防线）',
            process.listenerCount('uncaughtException') > 0);
          check('装了 unhandledRejection 兜底（同一现象的第二条来路）',
            process.listenerCount('unhandledRejection') > 0);
        }

        // ★ ⑭ 把用户报的现场**原样复刻一遍** ----------------------------
        //
        // 上面 ⑬ 验的是"守卫本身管不管用"；这一段验的是
        // "那个具体的错误真的会发生，而守卫真的挡住了它"。
        //
        // 没有这一段的话，"守卫是对的"只是一句推断 ——
        // 万一 Electron 换了版本、行为变了、或者老代码那条路本来就不抛，
        // 我们会以为自己修好了，其实压根没碰到那个错。
        {
          // ---- 复刻 A：destroy 之后裸访问 webContents ----
          const w3 = new BrowserWindow({ show: false, frame: false, width: 200, height: 120 });
          w3.destroy();
          let rawErr = null;
          try {
            w3.webContents.send('pet:probe', { n: 1 });
          } catch (err) {
            rawErr = err;
          }
          check('复刻A：窗口销毁后裸访问 webContents 真的会抛「Object has been destroyed」',
            !!rawErr && /destroy/i.test(String(rawErr.message)),
            rawErr ? `${rawErr.name}: ${rawErr.message}` : '没抛（说明 Electron 行为变了）');

          // 同一个窗口，走守卫 —— 必须不抛
          let guardedThrew = null;
          let guardedRet = null;
          try {
            guardedRet = safeSend(w3, 'pet:probe', { n: 2 });
          } catch (err) {
            guardedThrew = err;
          }
          check('复刻A：同一个场景下守卫版不抛异常', guardedThrew === null,
            guardedThrew ? guardedThrew.message : '');

          // ---- 复刻 B：回调排在"销毁"之后触发 ----
          // nextNotice() 里 show 就是这个形状：它是 did-finish-load 的异步回调，
          // 跑的时候窗口可能已经被销毁了。
          // 这里让"销毁"排在"访问"**前面**注册 —— 事件触发时先销毁，
          // 后注册的那个回调再跑，就撞上了"窗口已经没了"。
          const w4 = new BrowserWindow({ show: false, frame: false, width: 200, height: 120 });
          let raceErr = null;
          let raceGuarded = null;
          let raceGuardThrew = null;
          w4.webContents.once('did-finish-load', () => {
            try { w4.destroy(); } catch { }
          });
          w4.webContents.once('did-finish-load', () => {
            try {
              w4.webContents.send('pet:probe', { n: 3 });
            } catch (err) {
              raceErr = err;
            }
            try {
              raceGuarded = safeSend(w4, 'pet:probe', { n: 4 });
            } catch (err) {
              raceGuardThrew = err;
            }
          });
          w4.loadFile(path.join(ROOT, 'src', 'main', 'notice.html'));
          // 等事件真的触发（不能死等固定毫秒数 —— 机器慢一点就赶不上）
          for (let i = 0; i < 60 && raceErr === null && raceGuarded === null; i++) await sleep(50);
          check('复刻B：回调撞上已销毁的窗口时，裸访问会抛', !!raceErr,
            raceErr ? `${raceErr.name}: ${raceErr.message}` : '没抛');
          check('复刻B：同一场景守卫版不抛、且返回 false', raceGuardThrew === null && raceGuarded === false,
            raceGuardThrew ? raceGuardThrew.message : `返回 ${raceGuarded}`);
        }

        // ★ ⑮ 竞态压测：真刀真枪开窗就拆，跑完异常数必须还是 0 --------
        {
          const before = crashCount;
          // 场景 A：通知窗。showNotice 会异步建窗并挂 did-finish-load 回调，
          // 那之后立刻 clearNotices() 把窗拆了 —— 回调落地时窗口已经没了。
          for (let i = 0; i < 6; i++) {
            showNotice({ kind: 'info', text: '竞态测试 ' + i });
            await sleep(5 + i * 8);
            clearNotices();
            await sleep(40);
          }
          // 场景 B：待办面板。开出来立刻关 —— ready-to-show / move 回调会撞上销毁。
          for (let i = 0; i < 4; i++) {
            openTodoPanel();
            await sleep(5 + i * 8);
            closeTodoPanel();
            await sleep(40);
          }
          // 场景 C：自定义提醒窗口。同样开出来立刻拆。
          for (let i = 0; i < 4; i++) {
            openReminderDialog(null);
            await sleep(5 + i * 8);
            if (winAlive(reminderDialog)) {
              try { reminderDialog.destroy(); } catch { }
            }
            await sleep(40);
          }
          await sleep(600);
          check('竞态压测：14 轮「开出来立刻销毁」没有触发任何未捕获异常',
            crashCount === before,
            crashCount > before ? `炸了 ${crashCount - before} 次：${crashSample}` : '0 次');
        }

        // ★ ⑯ 提示音效 ---------------------------------------------------
        //
        // 这一段验的是**端到端**：主进程派发 → 桌宠窗口收到 → 真的合成出声。
        // 光验"主进程调了 playSfx()"是不够的 —— 那只能证明代码被执行了，
        // 证明不了音频设备真的动。所以判据落在**渲染层的播放计数**上。
        {
          // 读渲染层音效引擎的状态
          const sfx = async () => await safeExecWin(win,
            'window.sfx ? window.sfx.state() : null', null);

          // ★ 先确保不是静音状态 —— 用户配置里可能已经关了
          const mutedBefore = !!configStore.load().muted;
          configStore.save({ muted: false });
          // 广播给渲染层，让它把 muted 同步过去
          broadcast();
          await sleep(200);

          const s0 = await sfx();
          check('音效引擎加载了（window.sfx 在）', !!s0,
            s0 ? '' : 'window.sfx 是空的');
          check('音效引擎认得三种音效',
            !!s0 && s0.voices && s0.voices.length === 3
              && s0.voices.indexOf('reminder') >= 0
              && s0.voices.indexOf('done') >= 0
              && s0.voices.indexOf('hourly') >= 0,
            s0 ? s0.voices.join(',') : 'n/a');

          // 三种音效的音高必须**真的不一样** ——
          // 音高一样的话用户闭着眼分不出"提醒到点"和"待办完成"，
          // 那做两个音效就是白做。
          if (s0) {
            const rem = s0.reminder[0];
            const don = s0.done[0];
            const hou = s0.hourly[0];
            check('提醒音和完成音音高不同',
              rem !== don,
              `reminder=${rem}Hz done=${don}Hz`);
            check('整点报时音跟提醒音音高不同',
              rem !== hou,
              `reminder=${rem}Hz hourly=${hou}Hz`);
            // 整点报时应该比提醒音**低** —— 它是背景事件，不该抢注意力
            check('整点报时音比提醒音低（不抢注意力）',
              hou < rem,
              `hourly=${hou}Hz < reminder=${rem}Hz`);

            // ★ 音高关系必须**精确**，不能只看"高低"。
            //   第一版把半音偏移量写错了：注释写着 A5=880Hz，
            //   偏移量却是 2，实际发出来是 587Hz（D5）——
            //   代码注释开始骗人，人也听不出自己写的是什么。
            //   这两条把"注释里说的音名"和"实际频率"钉在一起。
            const eq = (f, target) => Math.abs(f - target) < 0.5;
            check('提醒音是 A5（880Hz）',
              eq(rem, 880),
              `${rem.toFixed(1)}Hz`);
            check('完成音是 C6（1046Hz）',
              eq(don, 1046.5),
              `${don.toFixed(1)}Hz`);
            check('整点报时音正好比提醒音低八度（784Hz）',
              eq(hou, 784),
              `${hou.toFixed(1)}Hz`);
          }

          // ★ 真的播一次：主进程派发 → 渲染层计数 +1
          const cnt0 = s0 ? s0.playCount : 0;
          playSfx('reminder');
          await sleep(300);
          const s1 = await sfx();
          check('派发音效后渲染层真的播放了（计数 +1）',
            !!s1 && s1.playCount === cnt0 + 1,
            `播放前 ${cnt0} → 播放后 ${s1 ? s1.playCount : 'n/a'}`);
          check('播的是刚才派发的那一种',
            !!s1 && s1.lastPlayed === 'reminder',
            `lastPlayed=${s1 ? s1.lastPlayed : 'n/a'}`);

          // AudioContext 必须是 running —— suspended 的话声音发不出来
          check('AudioContext 处于 running（声音真的发得出去）',
            !!s1 && s1.ctxState === 'running',
            `ctxState=${s1 ? s1.ctxState : 'n/a'}`);

          // ★ 静音时必须**一次都不播**。
          //   这条最要紧 —— 静音开关是用户唯一能主动关掉它的手段，
          //   关了还响就是功能坏了。
          const cntBeforeMute = s1 ? s1.playCount : 0;
          configStore.save({ muted: true });
          broadcast();
          await sleep(200);
          const mutedSfx = await sfx();
          check('静音状态同步到渲染层了',
            !!mutedSfx && mutedSfx.muted === true,
            `muted=${mutedSfx ? mutedSfx.muted : 'n/a'}`);
          check('静音时调 playSfx 返回 false（没派发出去）',
            playSfx('reminder') === false,
            '返回值不是 false');
          const cntAfterMute = mutedSfx ? mutedSfx.playCount : 0;
          check('静音期间播放计数一次都没涨',
            cntAfterMute === cntBeforeMute,
            `静音前 ${cntBeforeMute} → 静音后 ${cntAfterMute}`);

          // ★ 取消静音之后**必须还能再响**。
          //   这条验的是一个具体的坑：静音时我们 suspend 了 AudioContext，
          //   如果取消静音时不 resume 回来，用户就是"关掉再打开还是没声音"。
          configStore.save({ muted: false });
          broadcast();
          await sleep(300);
          const s2 = await sfx();
          check('取消静音后 AudioContext 回到 running',
            !!s2 && s2.ctxState === 'running',
            `ctxState=${s2 ? s2.ctxState : 'n/a'}`);
          const cnt2 = s2 ? s2.playCount : 0;
          playSfx('done');
          await sleep(300);
          const s3 = await sfx();
          check('取消静音之后音效又能响了',
            !!s3 && s3.playCount === cnt2 + 1,
            `播放前 ${cnt2} → 播放后 ${s3 ? s3.playCount : 'n/a'}`);
          check('完成音派发的是 done',
            !!s3 && s3.lastPlayed === 'done',
            `lastPlayed=${s3 ? s3.lastPlayed : 'n/a'}`);

          // ★★ 端到端：真的删一条待办，音效必须**自动**响。
          //   上面那些都是直接调 playSfx() —— 只证明"这函数能出声"，
          //   证明不了"用户划掉一条待办时会响"。
          //   这才是用户真正会遇到的那条路径。
          {
            const savedRem2 = configStore.load().reminders;
            addReminderAt(Date.now() + 30 * 60000, '音效探针那条');
            await sleep(200);
            const sBefore = await sfx();
            const cntReal0 = sBefore ? sBefore.playCount : 0;

            // 走真实路径：面板里点「删掉」发的是 pet:todo-delete，
            // 这里直接触发同一个处理器（而不是调 completeTodo），
            // 这样验的是**完整链路**，包含"删了才响"这个先后关系。
            const target = reminderList().find((r) => r.text === '音效探针那条');
            check('音效探针那条真的进了队列', !!target,
              `队列里有 ${reminderList().length} 条`);
            if (target && target.id) {
              todoDeleteHandler(target.id);
            }
            await sleep(300);
            const sReal = await sfx();
            check('删掉一条待办会自动响完成音',
              !!sReal && sReal.playCount === cntReal0 + 1 && sReal.lastPlayed === 'done',
              `播放前 ${cntReal0} → 播放后 ${sReal ? sReal.playCount : 'n/a'}`
              + ` lastPlayed=${sReal ? sReal.lastPlayed : 'n/a'}`);
            check('删完之后那条待办真的没了',
              !reminderList().some((r) => r.text === '音效探针那条'),
              `队列剩 ${reminderList().length} 条`);
            configStore.save({ reminders: savedRem2 });
            await sleep(150);
          }

          // ★ 勿扰期间一律不响。
          //   勿扰的语义是"别吵我" —— 音效也算吵。
          //   ★ 用 `temp` 模式（到 quietUntil 为止）而不是 `work`/`night`：
          //   那两档是**按时钟**判定的（09:00-18:00 / 22:00-08:00），
          //   在深夜跑自检时 `work` 根本不生效 —— 断言会误判成"勿扰没挡住"。
          //   `temp` 给一个未来的截止时间，什么时候跑都确定成立。
          const quietBackup = configStore.load().quietMode;
          const quietUntilBackup = configStore.load().quietUntil;
          configStore.save({ quietMode: 'temp', quietUntil: Date.now() + 60000 });
          const sQuiet0 = await sfx();
          const cntQuiet = sQuiet0 ? sQuiet0.playCount : 0;
          const quietRet = playSfx('reminder');
          check('勿扰期间不派发音效', quietRet === false,
            `返回值=${quietRet}`);
          const s4 = await sfx();
          check('勿扰期间播放计数没涨',
            !!s4 && s4.playCount === cntQuiet,
            `勿扰前 ${cntQuiet} → 勿扰中 ${s4 ? s4.playCount : 'n/a'}`);
          configStore.save({ quietMode: quietBackup, quietUntil: quietUntilBackup });

          // ★★ 端到端：提醒真的到点，音效必须**自动**响。
          //   这是用户最常遇到的那条路径 —— 设了个提醒，到点"叮—咚"。
          //   走的是 fireDueReminders()，跟真实到点完全同一条路。
          {
            const savedRem3 = configStore.load().reminders;
            const sPre = await sfx();
            const cntDue0 = sPre ? sPre.playCount : 0;
            // 造一条"已经到点"的提醒，然后手动跑一次到点处理
            addReminderAt(Date.now() - 1000, '到点音效探针');
            const dueList = reminderList().filter((r) => (r.at || 0) <= Date.now());
            const fired = fireDueReminders(dueList, Date.now());
            await sleep(300);
            const sDue = await sfx();
            check('提醒到点会自动响提醒音',
              fired && !!sDue && sDue.playCount === cntDue0 + 1 && sDue.lastPlayed === 'reminder',
              `fired=${fired} 播放前 ${cntDue0} → 播放后 ${sDue ? sDue.playCount : 'n/a'}`
              + ` lastPlayed=${sDue ? sDue.lastPlayed : 'n/a'}`);
            configStore.save({ reminders: savedRem3 });
            await sleep(150);
          }

          // ★ 主进程侧的派发计数也要对 ——
          //   渲染层计数对了但主进程没记，说明两边的记账脱节了。
          const ms = sfxState();
          check('主进程记下了派发次数',
            ms && ms.sfxPlayCount > 0,
            `sfxPlayCount=${ms ? ms.sfxPlayCount : 'n/a'}`);
          check('主进程记得最后派发的是哪一种',
            !!ms && (ms.lastSfxName === 'reminder' || ms.lastSfxName === 'done'
              || ms.lastSfxName === 'hourly'),
            `lastSfxName=${ms ? ms.lastSfxName : 'n/a'}`);

          // 把静音状态还原成用户原来的样子
          configStore.save({ muted: mutedBefore });
          broadcast();
          await sleep(150);
        }

        // ★ 首次询问的逻辑（只做一次那个）
        {
          const introBackup = configStore.load().sfxIntroDone;
          // 情况一：还没问过 → 应该问，并且把标记置上
          configStore.save({ sfxIntroDone: false, muted: false });
          // silent=true：只走逻辑，不真的说话出声（也不排那个 2.2 秒的定时器）
          const asked = maybeSfxIntro(true);
          check('音效首次询问：没问过时会问一次', asked === true,
            `返回 ${asked}`);
          check('音效首次询问：问过就把标记记上了',
            configStore.load().sfxIntroDone === true,
            `sfxIntroDone=${configStore.load().sfxIntroDone}`);
          // 情况二：已经问过了 → 不该再问
          const asked2 = maybeSfxIntro(true);
          check('音效首次询问：问过之后不再问', asked2 === false,
            `返回 ${asked2}`);
          // 情况三：用户已经把音效关了 → 也不该问（别啰嗦）
          configStore.save({ sfxIntroDone: false, muted: true });
          const asked3 = maybeSfxIntro(true);
          check('音效首次询问：用户已关音效就不问',
            asked3 === false && configStore.load().sfxIntroDone === true,
            `返回 ${asked3} sfxIntroDone=${configStore.load().sfxIntroDone}`);
          // 还原
          configStore.save({ sfxIntroDone: introBackup });
          broadcast();
          await sleep(150);
        }

        // ★ ⑬⑭⑮ 那三段会真的开窗、销毁窗 —— 走的是真实代码路径，
        //   走完再把配置还原一次（上面已经还原过一次，这里是收尾）。
        restoreConfig();
      } catch (err) {
        // ★ 自检中途抛了异常 —— 必须接住，不能让它冒到外面去。
        //   冒出去的话：末尾的 app.exit() 跑不到 → 进程挂着不退，
        //   看起来像"卡住了"，实际上早就不干活了（这个坑踩过一次）。
        fail++;
        console.log(`[remindcheck] ✗ 自检中断：${err && err.message ? err.message : err}`);
        try { petLog('[remindcheck] 自检中断: ' + (err && err.stack ? err.stack : err)); } catch { }
      } finally {
        clearTimeout(watchdog);
        try { restoreConfig(); } catch { }
      }

      // ★ v2.11.0：restoreConfig() 走的是 save(load() 的快照)，会把 DEFAULTS
      //   里新增的键一起写进用户配置。最后再按启动时的原始字节写回一次。
      restoreRawConfig();
      console.log(`[remindcheck] 结果: ${pass} 过 / ${fail} 不过 ` + (fail === 0 ? '✓' : '✗'));
      app.exit(fail === 0 ? 0 : 1);
    }, 2800);
  }

  // 调试：--sfxcheck 单独验音效。
  //
  // ★ 为什么单独一个入口，不塞进 remindcheck：
  //   这个检查要用 **OfflineAudioContext** 把音效渲染成波形 ——
  //   不依赖声卡，能**客观**证明"真的有声音输出"，
  //   而不只是"代码调了 play()"。渲染比较重（每段要渲 2 秒音频），
  //   塞进 remindcheck 会把那个已经很长的自检拖得更长。
  //
  // 判据：波形峰值不为 0、能数出几个音、时长对得上、音高对得上。
  if (process.argv.includes('--sfxcheck')) {
    setTimeout(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      let pass = 0;
      let fail = 0;
      const check = (name, ok, detail = '') => {
        console.log(`[sfxcheck] ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
        ok ? pass++ : fail++;
      };

      // 等桌宠窗口真的起来了（渲染层要加载 sfx.js）
      for (let i = 0; i < 50 && (!win || !win.isVisible()); i++) await sleep(100);
      await sleep(600);

      const SR = 48000;

      /**
       * 在渲染进程里用 OfflineAudioContext 渲染一段音效，
       * 返回采样数组。跟 sfx.js 用的是**同一份音符表**（window.sfx.VOICES）。
       */
      const render = async (name) => {
        return await safeExecWin(win, `(async () => {
          const SFX = window.sfx;
          if (!SFX) return { err: 'window.sfx 不存在' };
          const voices = SFX.VOICES[${JSON.stringify(name)}];
          if (!voices) return { err: '没有这个音效' };
          const oc = new OfflineAudioContext(1, ${SR * 2}, ${SR});
          for (const [f, at, dur, vol] of voices) {
            const osc = oc.createOscillator();
            osc.type = 'triangle';
            osc.frequency.setValueAtTime(f, at);
            const gain = oc.createGain();
            gain.gain.setValueAtTime(0.0001, at);
            gain.gain.exponentialRampToValueAtTime(vol, at + 0.012);
            gain.gain.exponentialRampToValueAtTime(0.0001, at + dur);
            const lp = oc.createBiquadFilter();
            lp.type = 'lowpass';
            lp.frequency.setValueAtTime(Math.min(8000, f * 6), at);
            lp.Q.setValueAtTime(0.7, at);
            osc.connect(gain); gain.connect(lp); lp.connect(oc.destination);
            osc.start(at); osc.stop(at + dur + 0.05);
          }
          const buf = await oc.startRendering();
          const ch = buf.getChannelData(0);
          // 只回传前 1.2 秒 —— 音效最长不到 0.6 秒，够用了
          const n = Math.min(ch.length, ${SR * 1.2});
          let peak = 0, sum = 0, nonzero = 0;
          for (let i = 0; i < n; i++) {
            const a = Math.abs(ch[i]);
            if (a > peak) peak = a;
            sum += ch[i] * ch[i];
            if (a > 0.0001) nonzero++;
          }
          // 数有声的片段：按 5ms 窗算 RMS，超阈值算一段
          const win = Math.floor(${SR} * 0.005);
          const env = [];
          for (let i = 0; i + win <= n; i += win) {
            let s2 = 0;
            for (let j = i; j < i + win; j++) s2 += ch[j] * ch[j];
            env.push(Math.sqrt(s2 / win));
          }
          const th = 0.01;
          const segs = [];
          let st = null;
          for (let i = 0; i < env.length; i++) {
            if (env[i] > th && st === null) st = i;
            else if (env[i] <= th && st !== null) {
              if ((i - st) * 0.005 > 0.02) segs.push([st * 0.005, i * 0.005]);
              st = null;
            }
          }
          if (st !== null) segs.push([st * 0.005, env.length * 0.005]);
          return {
            peak, rms: Math.sqrt(sum / n), nonzero, n,
            segs,
            voices: voices.map((v) => ({ f: v[0], at: v[1], dur: v[2] })),
          };
        })()`, null);
      };

      const results = {};
      for (const name of ['reminder', 'done', 'hourly']) {
        const r = await render(name);
        results[name] = r;
        if (!r || r.err) {
          check(`渲染 ${name}`, false, r ? r.err : '没拿到结果');
          continue;
        }
        check(`渲染 ${name} 出了波形`, r.nonzero > 100,
          `非零采样 ${r.nonzero}/${r.n}`);
        check(`${name} 的峰值不为 0（真的有声音）`, r.peak > 0.05,
          `峰值=${r.peak.toFixed(4)}`);
        check(`${name} 的 RMS 不为 0（不是只响了一瞬）`, r.rms > 0.005,
          `RMS=${r.rms.toFixed(5)}`);
      }

      // ★ 段数 = 音的个数。reminder/done 是双音，hourly 是单音。
      //   段数不对说明包络写坏了（比如两个音叠在一起变成一段）。
      if (results.reminder && !results.reminder.err) {
        check('提醒音是**两段**（叮—咚）',
          results.reminder.segs.length === 2,
          `数到 ${results.reminder.segs.length} 段：`
          + JSON.stringify(results.reminder.segs.map((s) => s.map((v) => +v.toFixed(3)))));
        check('提醒音两段之间有间隔（不是连成一片）',
          results.reminder.segs.length === 2
            && results.reminder.segs[1][0] - results.reminder.segs[0][1] > 0.03,
          results.reminder.segs.length === 2
            ? `间隔 ${((results.reminder.segs[1][0] - results.reminder.segs[0][1]) * 1000).toFixed(0)}ms`
            : 'n/a');
      }
      if (results.done && !results.done.err) {
        check('完成音是**两段**（叮—叮）',
          results.done.segs.length === 2,
          `数到 ${results.done.segs.length} 段`);
      }
      if (results.hourly && !results.hourly.err) {
        check('整点报时音是**一段**（单音）',
          results.hourly.segs.length === 1,
          `数到 ${results.hourly.segs.length} 段`);
        // ★ 时长要按**音符表里声明的时长**比，不是按 RMS 阈值切出来的段长。
        //   RMS 阈值会把余韵切掉：hourly 声明 550ms，但 RMS 掉到 0.01 以下
        //   只有 190ms —— 声音其实还在（0.008 一路拖到 380ms），
        //   只是"低于听阈"。用段长比长短，比出来的是阈值不是音乐。
        const durOf = (r) => {
          if (!r || r.err || !r.voices || !r.voices.length) return 0;
          const last = r.voices[r.voices.length - 1];
          return last.at + last.dur;
        };
        const hourlyDur = durOf(results.hourly);
        const remDur = durOf(results.reminder);
        check('整点报时音比提醒音**长**（拖得住，像敲钟）',
          hourlyDur > remDur,
          `hourly ${(hourlyDur * 1000).toFixed(0)}ms vs reminder ${(remDur * 1000).toFixed(0)}ms`);
        check('完成音比提醒音**短**（脆，不拖沓）',
          durOf(results.done) < remDur,
          `done ${(durOf(results.done) * 1000).toFixed(0)}ms vs reminder ${(remDur * 1000).toFixed(0)}ms`);
      }

      // ★ 音高必须精确 —— 注释里写的音名要和实际频率对得上。
      //   第一版就栽在这儿：注释写着 A5=880Hz，半音偏移量却是 2，
      //   实际发出来 587Hz（D5），代码注释开始骗人。
      if (results.reminder && !results.reminder.err) {
        const f0 = results.reminder.voices[0].f;
        const f1 = results.reminder.voices[1].f;
        check('提醒音第一个音是 A5（880Hz）',
          Math.abs(f0 - 880) < 0.5, `${f0.toFixed(1)}Hz`);
        check('提醒音第二个音是 D6（1175Hz）',
          Math.abs(f1 - 1174.66) < 0.5, `${f1.toFixed(1)}Hz`);
      }
      if (results.done && !results.done.err) {
        const f0 = results.done.voices[0].f;
        check('完成音是 C6（1046Hz）',
          Math.abs(f0 - 1046.5) < 0.5, `${f0.toFixed(1)}Hz`);
      }
      if (results.hourly && !results.hourly.err) {
        const f0 = results.hourly.voices[0].f;
        check('整点报时音是 G5（784Hz，正好比 A5 低八度）',
          Math.abs(f0 - 783.99) < 0.5, `${f0.toFixed(1)}Hz`);
      }

      // ------------------------------------------------ v2.10.0 自定义提示音
      /**
       * ★ 为什么在自检里现造 WAV：不能要求用户机器上有某个音频素材，
       *   也不能让自检依赖系统文件。44 字节 PCM 头 + 正弦采样，主进程拼完
       *   base64 推给渲染层，走的是跟真实导入**完全同一条** decodeAudioData 路径。
       */
      const makeWav = (seconds, freq) => {
        const sr = 44100;
        const n = Math.floor(sr * seconds);
        const buf = Buffer.alloc(44 + n * 2);
        buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4);
        buf.write('WAVE', 8); buf.write('fmt ', 12);
        buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
        buf.writeUInt16LE(1, 22); buf.writeUInt32LE(sr, 24);
        buf.writeUInt32LE(sr * 2, 28); buf.writeUInt16LE(2, 32);
        buf.writeUInt16LE(16, 34); buf.write('data', 36);
        buf.writeUInt32LE(n * 2, 40);
        for (let i = 0; i < n; i++) {
          const v = Math.sin(2 * Math.PI * freq * i / sr) * 0.3;
          buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
        }
        return buf.toString('base64');
      };
      const beep = makeWav(1.5, 440);
      const tone = makeWav(1.5, 660);
      const sfxExec = (code, fb = null) => safeExecWin(win, code, fb);
      const sfxState = () => sfxExec('window.sfx ? window.sfx.state() : null', null);

      check('自检造出了合法的 WAV 字节（不是空串）', beep.length > 1000,
        `${beep.length} 字符 base64`);

      // ① 解码：只设 reminder，另两个留空
      const oneSound = { reminder: { name: 'beep.wav', data: beep }, done: null, hourly: null };
      const dec = await sfxExec(`(async () => {
        window.sfx._reset();
        const n = await window.sfx.setSounds(${JSON.stringify(oneSound)});
        const s = window.sfx.state();
        return { n, custom: s.custom, names: s.customNames };
      })()`, null);
      check('自定义音频解码成 1 段', dec && dec.n === 1,
        dec ? `n=${dec.n}` : '没拿到结果');
      check('只有设了的 reminder 进缓存（另两个不串味）',
        dec && dec.custom.length === 1 && dec.custom[0] === 'reminder',
        dec ? JSON.stringify(dec.custom) : 'n/a');
      check('缓存里记住了真实文件名',
        dec && dec.names.reminder === 'beep.wav');

      // ② 播放：必须真的走 AudioBufferSourceNode，而不是悄悄退回合成音
      const played = await sfxExec(`(() => {
        const before = window.sfx.state().playCount;
        const ok = window.sfx.play('reminder');
        const s = window.sfx.state();
        return { ok, before, after: s.playCount, kind: s.lastSourceKind,
                 active: s.activeCount, ctx: s.ctxState };
      })()`, null);
      check('自定义音频真的发出去了（不是被静音挡掉）',
        played && played.ok === true);
      check('走的是 buffer 分支而不是内置合成音',
        played && played.kind === 'custom', played ? played.kind : 'n/a');
      check('播放计数 +1', played && played.after === played.before + 1);
      check('AudioBufferSourceNode 正在发声', played && played.active >= 1);
      check('正式 AudioContext 已就绪（离线解码的 buffer 跨 context 能播）',
        played && played.ctx === 'running', played ? played.ctx : 'n/a');

      // ③ 音量：正常值 / 越界 / 非法值
      const vol = await sfxExec(`(() => {
        window.sfx.setVolume(0.25); const a = window.sfx.state().volume;
        window.sfx.setVolume(3);    const b = window.sfx.state().volume;
        window.sfx.setVolume(-1);   const c = window.sfx.state().volume;
        window.sfx.setVolume('x');  const d = window.sfx.state().volume;
        window.sfx.setVolume(1);
        return { a, b, c, d, back: window.sfx.state().volume };
      })()`, null);
      check('音量设 0.25 生效', vol && Math.abs(vol.a - 0.25) < 1e-6);
      check('音量超过 1 收敛成 1', vol && vol.b === 1);
      check('音量小于 0 收敛成 0', vol && vol.c === 0);
      check('非法音量收敛成默认 1', vol && vol.d === 1);
      check('音量还原成 1', vol && vol.back === 1);

      // ④ 停止：一整首歌也得有出路
      const stopped = await sfxExec(`(() => {
        const r = window.sfx.stop();
        return { r, active: window.sfx.state().activeCount };
      })()`, null);
      check('stop() 掐掉了正在发声的节点',
        stopped && stopped.r === true && stopped.active === 0);

      // ⑤ 坏文件：绝不能出现「设过自定义却一声不响」
      const broken = { reminder: { name: 'broken.wav', data: 'bm90LWFuLWF1ZGlv' },
                       done: null, hourly: null };
      const bad = await sfxExec(`(async () => {
        const n = await window.sfx.setSounds(${JSON.stringify(broken)});
        window.sfx._reset();
        const ok = window.sfx.play('reminder');
        const s = window.sfx.state();
        return { n, custom: s.custom, kind: s.lastSourceKind, ok };
      })()`, null);
      check('坏音频解码失败不会污染缓存',
        bad && bad.n === 0 && bad.custom.length === 0);
      check('坏音频自动回落内置合成音（而不是一声不响）',
        bad && bad.ok === true && bad.kind === 'synth',
        bad ? `${bad.ok}/${bad.kind}` : 'n/a');

      // ⑥ 三个事件各自独立，清一个不牵连另外两个
      const three = {
        reminder: { name: 'a.wav', data: beep },
        done: { name: 'b.wav', data: tone },
        hourly: { name: 'c.wav', data: beep },
      };
      const two = { ...three, done: null };
      const multi = await sfxExec(`(async () => {
        await window.sfx.setSounds(${JSON.stringify(three)});
        const s1 = window.sfx.state();
        await window.sfx.setSounds(${JSON.stringify(two)});
        const s2 = window.sfx.state();
        return { all: s1.custom, names: s1.customNames, after: s2.custom };
      })()`, null);
      check('三个事件能各自挂不同音频', multi && multi.all.length === 3);
      check('三个文件名各自独立（没串成同一个）',
        multi && multi.names.done === 'b.wav' && multi.names.hourly === 'c.wav');
      check('只清掉 done 不影响另外两个',
        multi && multi.after.length === 2 && !multi.after.includes('done'));

      // ⑦ 静音试听：普通播放被挡，试听仍出声，且不叫醒主 ctx
      const silent = await sfxExec(`(() => {
        window.sfx._reset();
        window.sfx.setMuted(true);
        const plain = window.sfx.play('reminder');
        const preview = window.sfx.play('reminder', { preview: true });
        const s = window.sfx.state();
        const out = { plain, preview, kind: s.lastSourceKind,
                      pc: s.previewCtxState, active: s.activeCount };
        window.sfx.stop();
        out.pcAfter = window.sfx.state().previewCtxState;
        window.sfx.setMuted(false);
        return out;
      })()`, null);
      check('静音时普通播放被挡住', silent && silent.plain === false);
      check('静音时点「试听」仍然出声（绕过静音）', silent && silent.preview === true);
      check('静音试听用的是独立临时 context（没叫醒主 ctx）',
        silent && silent.pc === 'running', silent ? silent.pc : 'n/a');
      check('stop() 把临时 context 放掉了', silent && silent.pcAfter === 'none');

      // ⑧ 端到端闭环：磁盘 → base64 → IPC → 渲染层解码。
      //   前面 ① 验的是渲染层**自己**调 setSounds()，这里走的是启动时 /
      //   导入后主进程真正调的那条 pushSfxSounds()，把中间那段 IPC 也覆盖掉。
      //   ★ 配置按原文还原，临时 WAV 必删，绝不给用户留垃圾。
      const cfgPathE2E = configStore.configPath();
      let rawCfgE2E = null;
      try { rawCfgE2E = fs.readFileSync(cfgPathE2E, 'utf8'); } catch { }
      const e2eName = '__sfxcheck_e2e.wav';
      const e2ePath = path.join(soundsDir(), e2eName);
      try {
        fs.mkdirSync(soundsDir(), { recursive: true });
        fs.writeFileSync(e2ePath, Buffer.from(beep, 'base64'));
        configStore.save({
          sfxCustom: { reminder: e2eName, done: null, hourly: null },
        });
        const pushed = pushSfxSounds();
        await sleep(700);                        // 等 decodeAudioData 解完
        const sE = await sfxState();
        check('主进程把音频字节推给渲染层成功', pushed === true);
        check('渲染层真的解出了自定义音，并记住落盘文件名',
          sE && sE.custom.includes('reminder') && sE.customNames.reminder === e2eName,
          sE ? JSON.stringify(sE.custom) : 'n/a');

        // 文件被用户挪走 / 删掉：状态要如实说 missing，播放要自动回落内置音
        fs.rmSync(e2ePath, { force: true });
        pushSfxSounds();
        await sleep(400);
        const sF = await sfxState();
        check('文件丢了 → 状态是 missing，缓存被清掉',
          sfxStatus().reminder === 'missing' && sF && !sF.custom.includes('reminder'));
        const fb = await sfxExec(`(() => {
          window.sfx._reset();
          const ok = window.sfx.play('reminder');
          return { ok, kind: window.sfx.state().lastSourceKind };
        })()`, null);
        check('文件丢了 → 自动回落内置合成音（绝不一声不响）',
          fb && fb.ok === true && fb.kind === 'synth',
          fb ? `${fb.ok}/${fb.kind}` : 'n/a');
      } catch (err) {
        check('端到端推送没有抛异常', false, err.message);
      } finally {
        try { fs.rmSync(e2ePath, { force: true }); } catch { }
        if (rawCfgE2E !== null) {
          try { fs.writeFileSync(cfgPathE2E, rawCfgE2E, 'utf8'); } catch { }
        }
      }

      // ⑨ 收尾：别把自检状态留在常驻窗口里
      await sfxExec(`(async () => {
        await window.sfx.setSounds({});
        window.sfx.setVolume(1); window.sfx.setMuted(false);
        window.sfx.stop(); window.sfx._reset();
        return true;
      })()`, null);
      const clean = await sfxState();
      check('收尾还原成「全内置音 + 音量 1 + 未静音」',
        clean && clean.custom.length === 0 && clean.volume === 1
          && clean.muted === false);

      console.log(`[sfxcheck] 结果: ${pass} 过 / ${fail} 不过 ` + (fail === 0 ? '✓' : '✗'));
      app.exit(fail === 0 ? 0 : 1);
    }, 2800);
  }

  // 调试：--modelcheck 单独验「模型怎么命名、怎么分组」。
  //
  // ★ 为什么单独一个入口：
  //   这是纯扫描逻辑，不开窗、不碰 IPC，几毫秒就跑完。
  //   塞进 remindcheck（要开十几次窗口、跑四分钟）完全不成比例。
  //
  // 验的是用户真正关心的那件事：**菜单里显示的是文件夹名，不是那串代码文件名**。
  if (process.argv.includes('--modelcheck')) {
    setTimeout(() => {
      let pass = 0;
      let fail = 0;
      const check = (name, ok, detail = '') => {
        console.log(`[modelcheck] ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
        ok ? pass++ : fail++;
      };

      const models = scanAll(modelsDir(), modelsBase());
      const spine = models.filter((m) => m.type === 'spine');

      // ★ v2.9.3：安装包**故意不含模型**（585MB 第三方素材），刚装好就是零模型。
      //   原来这里会白报两条红（"扫到了 spine 模型" / "分组数少于模型总数"），
      //   看着像打包坏了，其实前提就不成立。打包版 + 零模型 → 整组断言 N/A。
      //   ★ 只在打包版放行：源码版零模型仍然要红，不然 models/ 真被清空了没人知道。
      //   用户在设置里把 modelsDir 指到有模型的目录后，这里照常全验（12/0）。
      if (app.isPackaged && spine.length === 0) {
        console.log('[modelcheck] ⚠ 安装版默认零模型（模型不进包）：模型相关断言 N/A');
        console.log('[modelcheck] 结果: 跳过（零模型）✓');
        app.exit(0);
        return;
      }

      check('扫到了 spine 模型', spine.length > 0, `${spine.length} 个`);
      check('每个 spine 模型都有 character（角色文件夹名）',
        spine.every((m) => typeof m.character === 'string' && m.character.length > 0),
        spine.filter((m) => !m.character).map((m) => m.id).slice(0, 3).join(' , ') || '全都有');
      check('每个 spine 模型都有 displayName',
        spine.every((m) => typeof m.displayName === 'string' && m.displayName.length > 0));

      // ★ 核心断言：显示名里**不该出现文件基名**，只该出现文件夹名。
      //   文件名是导出的代码名（c170_04_00、skeleton 之类），
      //   出现就说明还在拿文件名当标题 —— 用户就看不到真实角色名。
      const leak = spine.filter((m) => {
        const base = String(m.name || '');
        // 主体模型：文件夹名和文件基名经常前缀相同（c010 vs c010_00），
        // 这种情况 displayName 等于文件夹名是**对的**，不算泄漏。
        if (m.displayName === m.character) return false;
        return base && m.displayName.includes(base);
      });
      check('显示名里没有混进文件基名', leak.length === 0,
        leak.map((m) => `${m.displayName} ← ${m.name}`).slice(0, 3).join(' , ') || '干净');

      // displayName 必须由「角色文件夹名」打头
      const notFolder = spine.filter((m) => !m.displayName.startsWith(m.character));
      check('显示名都以角色文件夹名打头', notFolder.length === 0,
        notFolder.map((m) => `${m.displayName} ≠ ${m.character}`).slice(0, 3).join(' , ') || '全对');

      // 变体名去掉了角色前缀（`c010_cover_00` 不该显示成 `c010 cover 00` 里带角色名）
      const dupPrefix = spine.filter((m) => m.variant
        && m.variant.toLowerCase().startsWith(String(m.character).toLowerCase()));
      check('变体名里不再重复角色名', dupPrefix.length === 0,
        dupPrefix.map((m) => m.variant).slice(0, 3).join(' , ') || '干净');

      // 分组：同一角色的模型必须共享同一个 character 值
      const byChar = new Map();
      for (const m of spine) {
        if (!byChar.has(m.character)) byChar.set(m.character, []);
        byChar.get(m.character).push(m);
      }
      check('角色分组数少于模型总数（说明确实合到一起了）',
        byChar.size < spine.length, `${byChar.size} 个角色 / ${spine.length} 个模型`);

      // 每个角色组里，主体模型（variant 为空）最多一个 —— 不然"（主体）"会撞名
      const multiMain = [...byChar.entries()].filter(
        ([, arr]) => arr.filter((m) => !m.variant).length > 1);
      check('每个角色最多一个「主体」模型', multiMain.length === 0,
        multiMain.map(([k, arr]) => `${k}:${arr.filter((m) => !m.variant).length}`).slice(0, 3).join(' , ') || '全都不超过一个');

      // ---- 改名之后能不能把选择接回来 ----
      // 拿真实扫描结果造一个"文件夹改过名"的 id：把角色那一段换掉。
      const sample = spine.find((m) => m.variant) || spine[0];
      if (sample) {
        const parts = sample.id.replace(/^spine:/, '').split('/');
        parts[1] = '改过名字的角色';
        const staleTail = spineIdTail('spine:' + parts.join('/'));
        check('尾巴算法不受角色文件夹名影响',
          staleTail === spineIdTail(sample.id) && !!staleTail,
          `${staleTail} vs ${spineIdTail(sample.id)}`);

        const hits = spine.filter((m) => spineIdTail(m.id) === staleTail);
        check('改名后按尾巴能唯一定位到原来那个模型',
          hits.length === 1 && hits[0].id === sample.id,
          `命中 ${hits.length} 个`);

        // 配不上的时候不许乱改 —— 猜错比不猜更糟
        const bogus = 'spine:spine/某个角色/根本不存在的文件.skel';
        const bogusHits = spine.filter((m) => spineIdTail(m.id) === spineIdTail(bogus));
        check('尾巴配不上时不会有「唯一命中」（不该乱改选择）',
          bogusHits.length !== 1, `命中 ${bogusHits.length} 个`);
      }

      // 主体模型的 id 尾巴就是文件基名，也要能接上
      const mainModel = spine.find((m) => !m.variant);
      if (mainModel) {
        check('主体模型的尾巴能在改名后唯一命中',
          spine.filter((m) => spineIdTail(m.id) === spineIdTail(mainModel.id)).length === 1,
          spineIdTail(mainModel.id));
      }

      console.log(`[modelcheck] 结果: ${pass} 过 / ${fail} 不过 ` + (fail === 0 ? '✓' : '✗'));
      app.exit(fail === 0 ? 0 : 1);
    }, 800);
  }

  // 调试：全局热键。
  //
  // 要验的是三件事，缺一件就等于没做：
  //   ① 真注册上了（`globalShortcut.isRegistered`，不是"我调过 register"）
  //   ② 按下去真管事（走的是 runHotkey 那条真路径，不是直接改配置）
  //   ③ 撞车能被看出来（拿同一个键再注册一次，系统必须拒绝 —— 证明
  //      applyHotkeys 判的是 register 的返回值，而不是想当然）
  if (process.argv.includes('--hotkeycheck')) {
    setTimeout(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      // ★ 恢复现场用**原始字节**，不用 configStore.save(backup)。
      //   原因：backup 是 `load()` 的产物，而 load() 已经跟 DEFAULTS 合并过了 ——
      //   写回去等于把一份默认值"实体化"进用户的 config.json。
      //   这个自检第一版就是这么把旧默认键 Ctrl+Alt+P 永久写进用户配置的
      //   （而那个键当时正被别的软件占着，用户开机就撞车）。
      const cfgPath = path.join(app.getPath('userData'), 'config.json');
      const rawCfg = fs.existsSync(cfgPath) ? fs.readFileSync(cfgPath, 'utf8') : null;
      let pass = 0;
      let fail = 0;
      const check = (name, ok, detail = '') => {
        console.log(`[hotkeycheck] ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
        ok ? pass++ : fail++;
      };

      const watchdog = setTimeout(() => {
        console.log('[hotkeycheck] ✗ 自检超时（2 分钟），强制退出');
        app.exit(2);
      }, 2 * 60 * 1000);

      try {
        // ① 注册
        const r1 = applyHotkeys();
        check('三条热键全部注册成功',
          HOTKEY_KEYS.every((k) => r1.state[k] === 'ok'), JSON.stringify(r1.state));

        const map = hotkeyMap();
        check('系统那边查得到这三个组合键',
          HOTKEY_KEYS.every((k) => globalShortcut.isRegistered(map[k])), JSON.stringify(map));
        check('热键标签是「Ctrl+Alt+X」这种给人看的写法',
          hotkeyLabel('toggle') === 'Ctrl+Alt+D', hotkeyLabel('toggle'));

        // ② 按下去真管事 —— 走 runHotkey，不直接改配置
        if (!win.isVisible()) win.showInactive();
        await sleep(250);
        runHotkey('toggle');
        await sleep(350);
        check('按「藏 / 显示」能把桌宠藏起来', !win.isVisible(), `可见=${win.isVisible()}`);
        runHotkey('toggle');
        await sleep(450);
        check('再按一次能叫回来', win.isVisible(), `可见=${win.isVisible()}`);

        const ct0 = configStore.load().clickThrough;
        runHotkey('passThrough');
        await sleep(250);
        const ct1 = configStore.load().clickThrough;
        check('按「切换点击穿透」真的翻了配置', ct1 !== ct0, `${ct0} → ${ct1}`);
        check('窗口的穿透状态跟着翻了（真去调了 setIgnoreMouse）',
          ignoreMouseState === ct1, `ignoreMouse=${ignoreMouseState} clickThrough=${ct1}`);
        runHotkey('passThrough');
        await sleep(250);
        check('再按一次能关回去',
          configStore.load().clickThrough === ct0, `现在 ${configStore.load().clickThrough}`);

        const n0 = reminderList().length;
        configStore.save({ hotkeyRemindMin: 7 });
        runHotkey('remind5');
        await sleep(200);
        const n1 = reminderList().length;
        check('按「N 分钟后提醒」真的往队列里加了一条', n1 === n0 + 1, `${n0} → ${n1}`);
        const want = Date.now() + 7 * 60000;
        const hit = reminderList().find((r) => Math.abs((r.at || 0) - want) < 5000);
        check('加的那条是 7 分钟后（分钟数读的是配置）',
          !!hit, hit ? `还有 ${Math.round((hit.at - Date.now()) / 60000)} 分钟` : '没找到合适的那条');
        if (hit) cancelReminder(hit.id);

        // ③ 撞车要看得出来
        const again = globalShortcut.register(map.toggle, () => {});
        check('同一个组合键重复注册会被系统拒（证明冲突检测判的是返回值）',
          again === false, `register 返回 ${again}`);
        if (again) { try { globalShortcut.unregister(map.toggle); } catch { /* ignore */ } }

        // ⑦ 总开关
        configStore.save({ hotkeysEnabled: false });
        const r2 = applyHotkeys();
        check('关掉总开关之后三条都不再注册',
          HOTKEY_KEYS.every((k) => r2.state[k] === 'off')
          && !globalShortcut.isRegistered(map.toggle),
          JSON.stringify(r2.state));

        // ⑧ 换预设（撞车时的应急出口）
        configStore.save({ hotkeysEnabled: true, hotkeys: { ...HOTKEY_PRESETS[0] } });
        applyHotkeys();
        const preset = cycleHotkeyPreset();
        await sleep(200);
        check('「换下一组热键」真的换了一组',
          preset.toggle !== HOTKEY_PRESETS[0].toggle,
          `${HOTKEY_PRESETS[0].toggle} → ${preset.toggle}`);
        check('换完之后新的三条也注册上了',
          HOTKEY_KEYS.every((k) => hotkeyState[k] === 'ok'), JSON.stringify(hotkeyState));

        // ⑨ 「按什么键」现在归设置面板显示（v2.8.0）
        //
        // ★ 老版本验的是菜单里那三条的文字。菜单里已经不显示热键了 ——
        //   面板那三行显示的是同一份数据（hotkeyMap + hotkeyState），
        //   而且比菜单多一个好处：冲突时能挂红字说明，不用挤在一行标签里。
        const st9 = settingsState();
        const hkOk = HOTKEY_KEYS.every((k) => String(st9.hotkeys[k] || '').length > 0);
        check('面板拿得到三条热键的按键写法', hkOk, JSON.stringify(st9.hotkeys));
        check('面板拿得到三条热键的注册状态',
          HOTKEY_KEYS.every((k) => st9.hotkeyState[k] === 'ok'),
          JSON.stringify(st9.hotkeyState));
        check('面板把「N 分钟后提醒」里的 N 也带上了',
          st9.hotkeyRemindMin >= 1, `N=${st9.hotkeyRemindMin}`);
        // 关闭总开关之后，状态必须变成 off —— 不能还写着 ok 骗人
        // （这一步会改配置，所以下面要还原）
        setSetting('hotkeysEnabled', false);
        await sleep(150);
        check('关掉全局热键之后，三条状态都变成 off',
          HOTKEY_KEYS.every((k) => settingsState().hotkeyState[k] === 'off'),
          JSON.stringify(settingsState().hotkeyState));
        setSetting('hotkeysEnabled', true);
        await sleep(200);
        check('再打开之后三条又能注册上',
          HOTKEY_KEYS.every((k) => hotkeyState[k] === 'ok'), JSON.stringify(hotkeyState));
      } catch (err) {
        console.log('[hotkeycheck] ✗ 自检中断：' + (err && err.message ? err.message : err));
        fail++;
      } finally {
        clearTimeout(watchdog);
        try {
          if (rawCfg !== null) fs.writeFileSync(cfgPath, rawCfg, 'utf8');
          else fs.rmSync(cfgPath, { force: true });
        } catch { /* 收尾失败不影响结论 */ }
        console.log(`[hotkeycheck] 结果: ${pass} 过 / ${fail} 不过 ` + (fail === 0 ? '✓' : '✗'));
        app.exit(fail === 0 ? 0 : 1);
      }
    }, 2200);
  }

  // 调试：待办面板。
  //
  // 断言分两层：
  //   · 数据层 —— 队列里的东西改了没有（configStore.load().reminders）
  //   · 视觉层 —— **面板上真的少了那一行没有**（window.__todoState()）
  // 只看数据层会漏掉"删了但没重绘"这类问题（saveReminders 忘了 pushTodo 就是这样），
  // 所以两边都要看。
  if (process.argv.includes('--todocheck')) {
    setTimeout(async () => {
      const backup = { ...configStore.load() };
      const js = (code) => win.webContents.executeJavaScript(code).catch(() => null);
      // ★ 面板和「自定义提醒」是两个独立窗口，注入脚本必须打到各自身上。
      //   全用 js() 的话代码会跑在桌宠窗口里 —— querySelector 全 null，
      //   表现出来就是"点了没反应"，很容易误判成功能坏了。
      const pjs = (code) => (todoPanel && !todoPanel.isDestroyed())
        ? todoPanel.webContents.executeJavaScript(code).catch(() => null) : null;
      const djs = (code) => (reminderDialog && !reminderDialog.isDestroyed())
        ? reminderDialog.webContents.executeJavaScript(code).catch(() => null) : null;
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      let pass = 0;
      let fail = 0;
      const check = (name, ok, detail = '') => {
        console.log(`[todocheck] ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
        ok ? pass++ : fail++;
      };

      // ★ 看门狗：自检最多跑 3 分钟，超时直接退出（原因同 remindcheck）。
      const watchdog = setTimeout(() => {
        console.log('[todocheck] ✗ 自检超时（3 分钟），强制退出');
        app.exit(2);
      }, 3 * 60 * 1000);

      try {

        // ★ 这里**不**断言"桌宠窗口可见" ——
        //   todocheck 全程只操作面板，一根手指都没碰过桌宠。
        //   之前在这儿照抄了 remindcheck 的那条，桌宠万一被全屏检测藏起来了
        //   （测试机上正好开着个全屏窗）就误报失败 —— 测的东西跟结果没关系。
        //   面板自己的可见性在下面第一条里验。

        // 测面板期间把时钟停掉：到点会弹通知窗、把队列里的东西推走，断言就不干净了
        const tickBackup = reminderTickEnabled;
        reminderTickEnabled = false;
        stopFullscreenWatch();
        // ★ v2.9.3：起始状态必须归零，不能假设用户没锁过面板。
        //   `todoPanel.on('move')` 在 todoLocked===true 时直接 return ——
        //   不吸附、不记位置。而后面一整段（挪位置 / 锁定 / 解锁 / 贴边吸附）
        //   全建立在"能拖动、能记位置"之上，锁着跑会一次红十几个，
        //   看上去像吸附和锁定全坏了，其实只是测试起点不对。
        //   跑完由 backup 还原回用户原本的 true/false，不动用户设置。
        configStore.save({
          hourlyEnabled: false, hideOnFullscreen: false, reminders: [],
          todoLocked: false, todoSnap: true,
        });

        /** 等面板进入某个状态（面板是异步加载的，不能死等毫秒数） */
        const waitTodo = async (pred, timeoutMs = 8000) => {
          const t0 = Date.now();
          let v = null;
          while (Date.now() - t0 < timeoutMs) {
            v = await todoPanelView();
            if (v && pred(v)) return v;
            await sleep(120);
          }
          return v;
        };
        const waitDlg = async (pred, timeoutMs = 8000) => {
          const t0 = Date.now();
          let v = null;
          while (Date.now() - t0 < timeoutMs) {
            v = await reminderDialogState();
            if (v && pred(v)) return v;
            await sleep(120);
          }
          return v;
        };
        /**
         * 等红点菜单进入某个状态。
         *
         * ★ 原来是「点一下 → sleep(150) → 读」。慢一点就假失败：
         *   机器上跑着 152 个模型的扫描、还开着别的 Electron 时，
         *   150ms 根本不够渲染层把菜单挂上去，断言就报
         *   「菜单挂的是那一行」失败 —— 明明功能是好的。
         *   改成轮询，跟 waitTodo / waitPillReady 同一个思路。
         */
        const waitMenu = async (pred, timeoutMs = 3000) => {
          const t0 = Date.now();
          let v = null;
          while (Date.now() - t0 < timeoutMs) {
            v = await todoPanelView();
            if (v && v.menu && pred(v.menu, v)) return v;
            await sleep(100);
          }
          return v;
        };

        /**
         * 在**一次**渲染层执行里把菜单开出来（已经开着就不动）。
         *
         * ★ 为什么非要在一次执行里做完「开菜单 → 点菜单项」：
         *   `pjs` 每一次都是一个 IPC 往返。分两次写，中间那一小段里主进程的
         *   `pushTodo`（每 5 秒一次）可能刚好推进一份新队列，渲染层重建行、
         *   菜单被连带收掉。这时再点 `#menu button[data-act=…]` 就是**空点**：
         *   `menuFor` 已经清空，菜单处理函数第一行 `if (!id) return` 直接返回 ——
         *   表现出来像"点了没反应"，断言就会假失败。
         *   连续写在同一个脚本里，渲染层是单线程的，中间插不进任何东西。
         *
         * 返回 'ok' / 'no-row'（那行不在了）/ 'no-open'（没开成）
         */
        const openMenuFor = (id) => pjs(`(() => {
          const row = document.querySelector('.row[data-id="${id}"]');
          if (!row) return 'no-row';
          const menu = document.getElementById('menu');
          if (!menu.hidden && menu.dataset.for === '${id}') return 'ok';
          const more = row.querySelector('.more');
          if (!more) return 'no-row';
          more.click();
          return menu.hidden ? 'no-open' : 'ok';
        })()`);

        /** 一次执行里完成「开菜单 → 点某一项」，返回 'ok' / 'no-row' / 'no-open' / 'no-btn' */
        const menuAct = (id, act) => pjs(`(() => {
          const row = document.querySelector('.row[data-id="${id}"]');
          if (!row) return 'no-row';
          const menu = document.getElementById('menu');
          if (menu.hidden || menu.dataset.for !== '${id}') {
            const more = row.querySelector('.more');
            if (!more) return 'no-row';
            more.click();
          }
          if (menu.hidden) return 'no-open';
          const btn = menu.querySelector('button[data-act="${act}"]');
          if (!btn) return 'no-btn';
          btn.click();
          return 'ok';
        })()`);

        // ① 面板能开、空队列显示空状态
        openTodoPanel();
        const emptyView = await waitTodo((v) => v.count === 0 && v.empty === true);
        check('面板打开了，空队列显示空状态',
          !!emptyView && emptyView.count === 0 && emptyView.empty === true,
          emptyView ? `count=${emptyView.count} empty=${emptyView.empty}` : '没等到面板');
        check('空的时候不显示「清空全部」', !!emptyView && emptyView.clearShown === false);
        check('面板窗口本身是可见的',
          !!(todoPanel && !todoPanel.isDestroyed() && todoPanel.isVisible()));

        // ② 加三条：一次性 30 分钟后 / 每天某个时刻 / 每 30 分钟共 5 次
        const now = Date.now();
        const once = addReminderAt(now + 30 * 60000, '喝水');
        const soonItem = addReminderAt(now + 5 * 60000, '马上开会');
        const dailyItem = addReminderAt(now + 100 * 60000, '交日报', { kind: 'daily' });
        const everyItem = addReminderAt(now + 45 * 60000, '起来走动',
          { kind: 'every', everyMin: 30, times: 5 });

        const v3 = await waitTodo((v) => v.count === 4);
        check('四条都上了面板', !!v3 && v3.count === 4, v3 ? `${v3.count} 行` : '没等到');
        check('计数字跟行数一致',
          !!v3 && v3.countText === String(v3.count), v3 ? `countText=${v3.countText}` : '');

        // 排序：面板必须按时间升序（最上面就是最近的那条）
        const ats = reminderList().map((r) => r.at);
        const sorted = ats.slice().sort((a, b) => a - b);
        check('面板按时间升序（最紧急的在最上面）',
          JSON.stringify(ats) === JSON.stringify(sorted), ats.join(' / '));

        if (v3) {
          const byId = new Map(v3.rows.map((r) => [r.id, r]));
          check('一次性的标签是「一次」',
            byId.get(once.id) && byId.get(once.id).badge === '一次',
            byId.get(once.id) ? byId.get(once.id).badge : '没这行');
          check('「每天」的标签是「每天」',
            byId.get(dailyItem.id) && byId.get(dailyItem.id).badge === '每天',
            byId.get(dailyItem.id) ? byId.get(dailyItem.id).badge : '没这行');
          check('「每隔」的标签是「循环」',
            byId.get(everyItem.id) && byId.get(everyItem.id).badge === '循环',
            byId.get(everyItem.id) ? byId.get(everyItem.id).badge : '没这行');
          check('五分钟内的那条被标成「快到了」',
            byId.get(soonItem.id) && byId.get(soonItem.id).soon === true,
            byId.get(soonItem.id) ? String(byId.get(soonItem.id).soon) : '没这行');
          check('半小时后的那条不算「快到了」',
            byId.get(once.id) && byId.get(once.id).soon === false,
            byId.get(once.id) ? String(byId.get(once.id).soon) : '没这行');
          check('重复项的第二行同时写着规则和还有多久',
            !!(byId.get(dailyItem.id) && /每天 \d{2}:\d{2} · 还有/.test(byId.get(dailyItem.id).when)),
            byId.get(dailyItem.id) ? byId.get(dailyItem.id).when : '没这行');
          check('「每隔」那行带着第几次',
            !!(byId.get(everyItem.id) && /第 1\/5 次/.test(byId.get(everyItem.id).when)),
            byId.get(everyItem.id) ? byId.get(everyItem.id).when : '没这行');
          check('有内容时「清空全部」露出来', v3.clearShown === true);
          check('每行只有一颗红点（原来两颗按钮占掉 86px）',
            v3.rows.every((r) => r.moreCount === 1),
            v3.rows.map((r) => r.moreCount).join('/'));

          // 横向溢出要在**有条目的时候**量 —— 空列表时 .list 是 hidden，
          // scrollWidth/clientWidth 都是 0，那种"0 <= 0"的断言等于没测。
          const fit = await pjs(`(() => {
            const l = document.getElementById('list');
            const rows = [...document.querySelectorAll('.row')];
            return {
              listOverflowX: l.scrollWidth - l.clientWidth,
              rowOverflow: Math.max(0, ...rows.map(r => r.scrollWidth - r.clientWidth)),
              cardW: Math.round(document.getElementById('card').getBoundingClientRect().width),
              rowW: rows.length ? Math.round(rows[0].getBoundingClientRect().width) : 0,
            };
          })()`);
          check('面板里没有横向溢出（两行字 + 两个按钮都装得下）',
            !!fit && fit.listOverflowX <= 0 && fit.rowOverflow <= 0, JSON.stringify(fit));
        }

        // ③ 点红点 → 菜单 → 「删掉」。走真实点击：红点上的 stopPropagation
        //    和菜单的捕获阶段拦截都只有过一遍冒泡才验得到
        await openMenuFor(once.id);
        const menu1 = await waitMenu((m) => m.open === true && m.forId === once.id);
        check('点红点弹出菜单，里面是「改时间 / 删掉」',
          !!menu1 && menu1.menu.open === true
          && menu1.menu.items.join('/') === '改时间/删掉',
          menu1 ? JSON.stringify(menu1.menu.items) : '');
        check('菜单挂的是那一行', !!menu1 && menu1.menu.forId === once.id,
          menu1 ? String(menu1.menu.forId) : '');
        check('菜单整个待在窗口里（没被裁出去）', !!menu1 && menu1.menu.inWindow === true,
          menu1 && menu1.menu.rect ? JSON.stringify(menu1.menu.rect) : '');

        // 再点一下红点收起来。
        // ★ 两下必须写在同一个脚本里：分两次发的话，中间主进程可能推来新队列把行重建掉，
        //   第二下点到的已经是新节点，"收起来"就成了"再开一次"。
        const toggled = await pjs(`(() => {
          const row = document.querySelector('.row[data-id="${once.id}"]');
          if (!row) return { err: 'no-row' };
          const menu = document.getElementById('menu');
          const more = row.querySelector('.more');
          if (menu.hidden) more.click();          // 先确保是开着的，不然谈不上"收"
          const wasOpen = !menu.hidden;
          more.click();                           // 第二下：同一个红点，应该收起
          return { wasOpen, stillOpen: !menu.hidden };
        })()`);
        check('再点一下红点把菜单收起来',
          !!toggled && toggled.wasOpen === true && toggled.stillOpen === false,
          toggled ? JSON.stringify(toggled) : '');

        // 点别处：只收菜单，**不能**顺手跳进编辑窗（捕获阶段那一下拦截）
        //
        // ★ 这条以前是「pjs 开菜单 → pjs 点 .txt → 看有没有弹窗」，中间隔一次 IPC 往返。
        //   万一那段空隙里列表被重建、菜单自己收了，点 .txt 打开编辑窗是**正确行为**，
        //   断言却报"拦截失效" —— 假失败。现在开菜单和点击放在同一个脚本里。
        //   判据也换了两条更直接的：① 在行上挂探针，点击要是真穿透了它就会响；
        //   ② 比编辑窗**打开次数**，而不是比"此刻有没有窗"（后者会被上一步留下的窗污染）。
        check('（准备）动手之前没有遗留的编辑窗',
          !reminderDialog || reminderDialog.isDestroyed(),
          reminderDialog ? '上一步就开着' : '');
        const opensBefore = reminderDialogOpens;
        const guard = await pjs(`(() => {
          const row = document.querySelector('.row[data-id="${once.id}"]');
          if (!row) return { err: 'no-row' };
          const menu = document.getElementById('menu');
          if (menu.hidden) row.querySelector('.more').click();
          const before = !menu.hidden && menu.dataset.for === '${once.id}';
          let reached = false;
          const probe = () => { reached = true; };
          row.addEventListener('click', probe);
          row.querySelector('.txt').click();
          row.removeEventListener('click', probe);
          return { before, reached, after: !menu.hidden };
        })()`);
        check('（准备）动手那一刻菜单是开着的（不然这条测的就不是拦截）',
          !!guard && guard.before === true, guard ? JSON.stringify(guard) : '');
        await sleep(250);            // 给"跳编辑窗"留出真正的反应时间
        check('点别处把菜单收掉', !!guard && guard.after === false);
        check('点别处不会顺手跳进编辑窗',
          !!guard && guard.reached === false && reminderDialogOpens === opensBefore,
          guard ? `点击穿透到行=${guard.reached} / 新开窗 ${reminderDialogOpens - opensBefore} 个` : '');

        const delAct = await menuAct(once.id, 'del');
        check('（准备）菜单里点得到「删掉」', delAct === 'ok', String(delAct));
        const vDel = await waitTodo((v) => v.count === 3);
        check('点「删」之后面板少一行', !!vDel && vDel.count === 3, vDel ? `${vDel.count} 行` : '');
        check('点「删」之后队列里也真的没了',
          !reminderList().some((r) => r.id === once.id),
          `队列剩 ${reminderList().length} 条`);
        check('删的是那一条，别的都还在',
          reminderList().length === 3 && reminderList().every((r) => r.id !== once.id));

        // ④ 点「改时间」——应该转给「自定义提醒」窗口，并且把那条回填进去
        const editAct = await menuAct(dailyItem.id, 'edit');
        check('（准备）菜单里点得到「改时间」', editAct === 'ok', String(editAct));
        const dlg1 = await waitDlg((v) => v.editId === dailyItem.id);
        check('点「改」打开了编辑窗，回填的是那一条',
          !!dlg1 && dlg1.editId === dailyItem.id, dlg1 ? `editId=${dlg1.editId}` : '没等到');
        check('回填的档位是「每天」', !!dlg1 && dlg1.kind === 'daily', dlg1 ? dlg1.kind : '');
        check('回填了原文案', !!dlg1 && dlg1.text === '交日报', dlg1 ? dlg1.text : '');
        check('按钮变成「保存」', !!dlg1 && dlg1.okText === '保存', dlg1 ? dlg1.okText : '');
        {
          const d = new Date(dailyItem.at);
          const want = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
          check('回填的时刻是从 at 上读出来的', !!dlg1 && dlg1.clock === want,
            dlg1 ? `${dlg1.clock} vs ${want}` : '');
        }

        // ⑤ 改成 21:30 每天，点确定
        await djs(`(() => {
          const c = document.getElementById('clock');
          c.value = '21:30';
          c.dispatchEvent(new Event('input'));
          document.getElementById('ok').click();
          return true;
        })()`);
        await sleep(700);
        const changed = reminderList().find((r) => r.id === dailyItem.id);
        check('改完之后还是同一条（id 没变、条数没变）',
          !!changed && reminderList().length === 3,
          `找到=${!!changed} 队列 ${reminderList().length} 条`);
        check('时间真的改成了 21:30',
          !!changed && new Date(changed.at).getHours() === 21 && new Date(changed.at).getMinutes() === 30,
          changed ? new Date(changed.at).toLocaleString('zh-CN') : '没这条');
        check('改成明天（不是今天已经过去的 21:30，也不是凭空加一天）',
          !!changed && changed.at > Date.now(),
          changed ? `还有 ${Math.round((changed.at - Date.now()) / 3600000)} 小时` : '');
        check('编辑窗关掉了', !reminderDialog || reminderDialog.isDestroyed());
        {
          const v4 = await waitTodo((v) => v.count === 3);
          check('面板跟着更新了（不用重开）', !!v4 && v4.count === 3, v4 ? `${v4.count} 行` : '');
        }

        // ⑥ 编辑一次性提醒：上面那格填"还剩多少分钟"
        const once2 = addReminderAt(Date.now() + 42 * 60000, '打个电话');
        await waitTodo((v) => v.count === 4);
        const edit2Act = await menuAct(once2.id, 'edit');
        check('（准备）一次性那条的「改时间」点得到', edit2Act === 'ok', String(edit2Act));
        const dlg2 = await waitDlg((v) => v.editId === once2.id);
        check('编辑一次性提醒时填的是剩余分钟数',
          !!dlg2 && Math.abs(Number(dlg2.minutes) - 42) <= 1, dlg2 ? dlg2.minutes : '');
        check('编辑一次性提醒时档位是「倒计时」', !!dlg2 && dlg2.kind === 'once', dlg2 ? dlg2.kind : '');

        // 改成 90 分钟后
        await djs(`(() => {
          const m = document.getElementById('minutes');
          m.value = '90';
          document.getElementById('ok').click();
          return true;
        })()`);
        await sleep(700);
        const changed2 = reminderList().find((r) => r.id === once2.id);
        check('改成 90 分钟后 at 往后挪了、id 没变',
          !!changed2 && changed2.at > Date.now() + 88 * 60000,
          changed2 ? `还有 ${Math.round((changed2.at - Date.now()) / 60000)} 分钟` : '没这条');

        // ⑦ 新增那条路：editId 必须是空的，按钮是「确定」（别把上一次的编辑态带进来）
        openReminderDialog(null);
        const dlg3 = await waitDlg((v) => v.editId === '');
        check('点「新增」进来是新建态（editId 为空）', !!dlg3 && dlg3.editId === '',
          dlg3 ? `editId="${dlg3.editId}"` : '没等到');
        check('新增时按钮是「确定」', !!dlg3 && dlg3.okText === '确定', dlg3 ? dlg3.okText : '');
        await djs(`document.getElementById('cancel').click()`);
        await sleep(400);

        // ⑦-2 滚轮改时间（v2.8.1）
        //
        // 用户原话：「加上设置提醒的时候滚轮设置时间，在小时上滚轮设置小时，
        // 在分钟上滚轮设置分钟」。
        // ★ 验的是**半个框**这件事：同一个 09:00 框，指针在左半滚只动小时、
        //   右半滚只动分钟。这条只能靠给事件喂不同的 clientX 来验 ——
        //   所以 __dlgWheel 才要区分 'hour' / 'minute'。
        openReminderDialog(null);
        const dlgW = await waitDlg((v) => v.editId === '');
        check('（准备）滚轮用例的窗口开出来了', !!dlgW, dlgW ? '' : '没等到');
        // 切到「每天」—— 这时候时刻框才是可见的（倒计时那档显示的是分钟框）
        await djs(`document.querySelector('[data-kind="daily"]').click()`);
        await sleep(300);
        const wheel = (where, times, up) => djs(
          `window.__dlgWheel(${JSON.stringify(where)}, ${times == null ? 1 : times}, ` +
          `${up === false ? 'false' : 'true'})`);
        const setClockTxt = (v) => djs(
          `(() => { const c = document.getElementById('clock'); c.value = ${JSON.stringify(v)};`
          + ' c.dispatchEvent(new Event("input")); return c.value; })()');

        await setClockTxt('09:00');
        let w1 = await wheel('hour', 1, true);
        check('左半边往上滚一格 → 小时 +1，分钟不动',
          !!w1 && w1.clock === '10:00', w1 ? w1.clock : '没拿到');

        await setClockTxt('09:00');
        let w2 = await wheel('minute', 1, true);
        check('右半边往上滚一格 → 分钟 +1，小时不动',
          !!w2 && w2.clock === '09:01', w2 ? w2.clock : '没拿到');

        w2 = await wheel('minute', 1, false);
        check('右半边往下滚 → 分钟 -1，跨过 00 会往回借一小时',
          !!w2 && w2.clock === '09:00', w2 ? w2.clock : '没拿到');
        await setClockTxt('09:00');
        w2 = await wheel('minute', 1, false);
        check('09:00 往下滚一格 → 08:59（不是 09:-1）',
          !!w2 && w2.clock === '08:59', w2 ? w2.clock : '没拿到');

        await setClockTxt('23:59');
        let w3 = await wheel('minute', 1, true);
        check('23:59 往上滚 → 00:00（分钟进位带着小时一起转天）',
          !!w3 && w3.clock === '00:00', w3 ? w3.clock : '没拿到');

        await setClockTxt('23:00');
        w3 = await wheel('hour', 1, true);
        check('小时滚到 23 再往上 → 绕回 00（不会出现 24 点）',
          !!w3 && w3.clock === '00:00', w3 ? w3.clock : '没拿到');

        w3 = await wheel('hour', 1, false);
        check('小时在 00 往下 → 绕回 23',
          !!w3 && w3.clock === '23:00', w3 ? w3.clock : '没拿到');

        // 连滚要加速：一下一下滚 12 次，必须比"12 分钟"走得多
        await setClockTxt('09:00');
        const wFast = await wheel('minute', 12, true);
        const fastMin = wFast && /^\d\d:(\d\d)$/.exec(wFast.clock)
          ? Number(wFast.clock.slice(0, 2)) * 60 + Number(wFast.clock.slice(3, 5)) : 0;
        check('连着滚 12 下比 12 分钟走得远（连滚有加速）',
          fastMin > 9 * 60 + 12, wFast ? `${wFast.clock}（走了 ${fastMin - 540} 分钟）` : '没拿到');

        // 手打到一半的 "9:3" 也能滚 —— 滚之前会先规范化
        await setClockTxt('9:3');
        const wHalf = await wheel('hour', 1, true);
        check('半截的「9:3」滚一下先被规范成 09:03 再加一小时',
          !!wHalf && wHalf.clock === '10:03', wHalf ? wHalf.clock : '没拿到');

        const wPrev = await wheel('minute', 1, true);
        check('滚轮事件被拦下来了（不会带着整个窗口一起滚）',
          !!wPrev && wPrev.prevented === true,
          wPrev ? `defaultPrevented=${wPrev.prevented}` : '没拿到');

        // 滚完之后「→ 几点到」那句要跟着变（不是只在框里改数字）
        const atAfterWheel = await djs(`document.getElementById('at').textContent`);
        check('滚轮改完，「→ 几点到」那句跟着更新了',
          typeof atAfterWheel === 'string' && atAfterWheel.indexOf('→') === 0
          && atAfterWheel.indexOf('写成') < 0,
          String(atAfterWheel));

        // 「N 分钟后」那格：滚轮改分钟，下界夹在 1
        await djs(`document.querySelector('[data-kind="once"]').click()`);
        await sleep(300);
        await djs(`(() => { const m = document.getElementById('minutes'); m.value = '15';`
          + ' m.dispatchEvent(new Event("input")); return true; })()');
        const wM1 = await wheel('minutes', 1, true);
        check('「N 分钟后」往上滚 → 16', !!wM1 && Number(wM1.minutes) === 16,
          wM1 ? wM1.minutes : '没拿到');
        const wM2 = await wheel('minutes', 40, false);
        check('一直往下滚会停在 1 分钟（不会掉到 0 或负数）',
          !!wM2 && Number(wM2.minutes) === 1, wM2 ? wM2.minutes : '没拿到');

        // 「每隔」那两个数字格也能滚
        await djs(`document.querySelector('[data-kind="every"]').click()`);
        await sleep(300);
        const everyBefore = await djs(`document.getElementById('everyMin').value`);
        await djs(`(() => {
          const el = document.getElementById('everyMin');
          el.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true, cancelable: true }));
          return el.value;
        })()`);
        const everyAfter = await djs(`document.getElementById('everyMin').value`);
        check('「每隔 N 分钟」那格滚轮也能加',
          Number(everyAfter) === Number(everyBefore) + 1,
          `${everyBefore} → ${everyAfter}`);

        await djs(`document.getElementById('cancel').click()`);
        await sleep(400);

        // ⑧ 清空全部：先点一次是"确认态"，再点才真清
        await pjs(`document.getElementById('clear').click()`);
        await sleep(120);
        const armed = await pjs(`document.getElementById('clear').textContent`);
        check('「清空全部」第一下只是变成确认态',
          armed === '真的要清空？' && reminderList().length > 0, `${armed} / 队列 ${reminderList().length} 条`);
        await pjs(`document.getElementById('clear').click()`);
        const vEmpty = await waitTodo((v) => v.count === 0);
        check('第二下才真的清空', reminderList().length === 0, `队列 ${reminderList().length} 条`);
        check('清空后面板回到空状态',
          !!vEmpty && vEmpty.count === 0 && vEmpty.empty === true,
          vEmpty ? `count=${vEmpty.count} empty=${vEmpty.empty}` : '');

        // ⑨ 菜单翻转：只有列表**满了**才谈得上翻转 ——
        //    4 行的时候最后一行下方还有空，本来就该往下弹。
        //
        // ★ v2.9.3：别写死「塞 12 条」。面板高度是用户能拖的（默认 664，
        //   也可能被拉到 899），12 条在 664 高时刚好溢出，899 高时还差一截 ——
        //   于是「菜单往上翻」测的其实是一个没溢出的列表，前提根本不成立，
        //   连着两条假红。按渲染层量到的真实 scrollH/clientH 补塞到溢出为止。
        {
          const fillers = [];
          let overflow = false;
          for (let round = 0; round < 6 && !overflow; round++) {
            for (let i = 0; i < 12; i++) {
              const n = fillers.length;
              fillers.push(addReminderAt(Date.now() + (60 + n) * 60000, `凑数 ${n}`));
            }
            const v = await waitTodo((x) => x.count === fillers.length, 10000);
            overflow = !!v && v.listScrollH > v.listClientH + 10;
          }
          // ★ 先把滚到底的位置落定，再开菜单：列表一滚，菜单会自己收掉（怕指错行），
          //   所以"设 scrollTop"和"开菜单"之间必须隔开，不能挤在一起。
          await pjs(`(() => { const l = document.getElementById('list'); l.scrollTop = l.scrollHeight; return true; })()`);
          await sleep(220);

          const last = reminderList().slice().sort((a, b) => a.at - b.at).pop();
          await openMenuFor(last.id);
          const vm = await waitMenu((m) => m.open === true && m.forId === last.id);
          const lastRow = vm && vm.rows.find((r) => r.id === last.id);
          check('列表滚到底时，最后一行的菜单往上翻（不然掉出窗口）',
            !!vm && vm.menu.open === true && vm.menu.inWindow === true
            && vm.menu.anchorTop > 0 && vm.menu.rect.bottom <= vm.menu.anchorTop,
            vm && vm.menu.rect
              ? `menu.bottom=${vm.menu.rect.bottom} 红点 top=${vm.menu.anchorTop}`
                + ` 行 top=${lastRow ? lastRow.top : '?'}` : '');
          check('滚到底时列表确实溢出了（这条测试才有意义）',
            !!vm && vm.listScrollH > vm.listClientH + 10,
            vm ? `scrollH=${vm.listScrollH} clientH=${vm.listClientH}` : '');

          await pjs(`document.getElementById('list').click()`);
          await sleep(120);
          for (const f of fillers) cancelReminder(f.id);
          await waitTodo((v) => v.count === 0);
          check('凑数的清掉之后又回到空状态', reminderList().length === 0);
        }

        // ⑩ 面板自己的三个开关：置顶 / 锁定位置 / 位置记忆（v2.3.0）------------
        //
        // 这三个是**面板自己**的，跟桌宠那套（alwaysOnTop / locked / windowPos）
        // 完全分开 —— 桌宠常驻屏上是全局策略，面板是临时叫出来看一眼的，
        // "想让它浮在最上面"和"别让它跑了"得能各管各的。
        {
          const origFlags = {
            alwaysOnTop: configStore.load().todoAlwaysOnTop,
            locked: configStore.load().todoLocked,
            pos: configStore.load().todoPos,
            snap: configStore.load().todoSnap,
          };

          // ★ 前置条件：⑩-a～⑩-f 测的都是"位置原样记住"，跟贴边吸附无关。
          //   用户可能自己在菜单里关掉了吸附，也可能默认开着 ——
          //   不摆平这个开关，下面几条就在测"用户设置"而不是"位置记忆"。
          //   （`--calmcheck` 里已经因为这个毛病红过三条，见那条教训。）
          //   ⑩-g 会自己打开它，专门测吸附。
          configStore.save({ todoSnap: false });

          // ⑩-a 位置记忆：挪到一个显眼的地方 → 关掉 → 再打开，得还在那儿
          //
          // ★ 目标位置要**保证还在屏上**，不能拿「当前位置减一点」推。
          //   面板起点可能在副屏（甚至副屏最左边），减完就跑到屏幕外了 ——
          //   那时"记住位置"和"位置失效要兜底"两条规则会打架，
          //   断言就变成在测"到底哪条赢"，而不是在测位置记忆。
          //   这里改成算一个**落在主屏工作区里**的点：行为是确定的。
          const firstBounds = todoPanel.getBounds();
          const pw = snapSize(TODO_W);
          const ph = snapSize(TODO_H);
          const pwa = screen.getPrimaryDisplay().workArea;
          const movedTo = {
            x: snapCoord(Math.max(pwa.x + 40, Math.min(firstBounds.x - 220, pwa.x + pwa.width - pw - 40))),
            y: snapCoord(Math.max(pwa.y + 40, Math.min(firstBounds.y - 160, pwa.y + pwa.height - ph - 40))),
          };
          todoPanel.setPosition(movedTo.x, movedTo.y);
          await sleep(700);          // 等防抖落盘
          const savedPos = configStore.load().todoPos;
          check('面板挪动之后位置记下来了',
            !!savedPos && savedPos.x === movedTo.x && savedPos.y === movedTo.y,
            JSON.stringify(savedPos));

          closeTodoPanel();
          await sleep(400);
          check('面板关掉了', !todoPanel || todoPanel.isDestroyed());

          openTodoPanel();
          await waitTodo((v) => v.count === 0);
          const reopened = todoPanel.getBounds();
          check('重新打开还在上次关闭的位置',
            reopened.x === movedTo.x && reopened.y === movedTo.y,
            `开在 ${reopened.x},${reopened.y} 期望 ${movedTo.x},${movedTo.y}`);

          // ⑩-b 置顶开关：点一下，配置翻面，窗口的置顶状态跟着变
          const topBefore = configStore.load().todoAlwaysOnTop !== false;
          await pjs(`document.getElementById('btnTop').click()`);
          await sleep(400);
          const topAfter = configStore.load().todoAlwaysOnTop !== false;
          check('点「置顶」能把面板的置顶开关翻过来',
            topAfter === !topBefore, `${topBefore} → ${topAfter}`);
          // ★ 400ms 是猜的 —— 机器忙的时候这个 IPC 回来晚一点，断言就假红
          //   （实测跑过一次 isAlwaysOnTop=false 配置=true，重跑三轮全绿）。
          //   改成轮询到两边一致，最多等 2 秒；等不到才是真的没应用上。
          {
            const t0 = Date.now();
            while (winAlive(todoPanel) && todoPanel.isAlwaysOnTop() !== topAfter
              && Date.now() - t0 < 2000) {
              await sleep(100);
            }
          }
          check('置顶开关翻过来之后窗口真的跟着变了',
            winAlive(todoPanel) && todoPanel.isAlwaysOnTop() === topAfter,
            `isAlwaysOnTop=${winAlive(todoPanel) ? todoPanel.isAlwaysOnTop() : '窗口没了'} 配置=${topAfter}`);
          // 面板的置顶跟桌宠的是两回事 —— 翻面板不能碰到桌宠
          check('面板的置顶开关跟桌宠的互不影响',
            configStore.load().alwaysOnTop === backup.alwaysOnTop,
            `桌宠 alwaysOnTop=${configStore.load().alwaysOnTop}`);

          // 按钮的高亮状态要跟着配置走（不然看上去像没生效）
          const flagView = await todoPanelView();
          check('头部那颗按钮的高亮跟配置一致',
            !!flagView && flagView.flags.topOn === topAfter,
            flagView ? `topOn=${flagView.flags.topOn} 配置=${topAfter}` : '没读到');

          // 翻回去，别把现场留在"不置顶"
          await pjs(`document.getElementById('btnTop').click()`);
          await sleep(400);
          check('再点一次能翻回来',
            (configStore.load().todoAlwaysOnTop !== false) === topBefore);

          // ⑩-c 锁定位置：锁上之后头部不再是拖拽区
          await pjs(`document.getElementById('btnLock').click()`);
          await sleep(400);
          const lockedNow = configStore.load().todoLocked === true;
          check('点「锁定」能把位置锁上', lockedNow);
          const lockView = await todoPanelView();
          check('锁上之后头部标了 locked',
            !!lockView && lockView.flags.locked === true && lockView.flags.headLocked === true,
            lockView ? JSON.stringify(lockView.flags) : '没读到');
          check('锁上之后头部不再是拖拽区（不然拖了没反应像卡了）',
            !!lockView && lockView.flags.headDrag !== 'drag',
            lockView ? `headDrag="${lockView.flags.headDrag}"` : '没读到');
          check('头部那四颗方块都在（置顶/锁定/回中央/关闭）',
            !!flagView && flagView.toolBtns === 4, flagView ? `${flagView.toolBtns} 颗` : '没读到');

          // ★ v2.3.2：方块化的结构
          //   四颗纯色方块、内部没有图形、归拢成一组，新增在它们左边
          const headBtns = (flagView && flagView.headBtns) || [];
          check('头部按钮从左到右是「新增 → 置顶 → 锁定 → 回中央 → 关闭」',
            headBtns.map((b) => b.id).join(',') === 'add,btnTop,btnLock,btnCenter,close',
            headBtns.map((b) => b.id || b.cls).join(','));
          check('四颗方块内部没有图形了（纯色块）',
            headBtns.filter((b) => b.cls.indexOf('toolbtn') >= 0)
              .every((b) => b.text === '' && (b.before === 'none' || b.before === '')
                && (b.after === 'none' || b.after === '')),
            JSON.stringify(headBtns.filter((b) => b.cls.indexOf('toolbtn') >= 0)
              .map((b) => ({ id: b.id, text: b.text, before: b.before, after: b.after }))));
          check('四颗方块是方的（宽高一致、且不是圆）',
            headBtns.filter((b) => b.cls.indexOf('toolbtn') >= 0)
              .every((b) => b.w === b.h && b.w > 0),
            JSON.stringify(headBtns.filter((b) => b.cls.indexOf('toolbtn') >= 0)
              .map((b) => `${b.id}:${b.w}x${b.h}`)));
          const hl = flagView && flagView.headLayout;
          check('新增在方块组的左边',
            !!hl && hl.addRight <= hl.groupLeft + 1,
            hl ? `新增右边缘 ${hl.addRight} / 组左边缘 ${hl.groupLeft}` : '没读到');
          check('四颗方块挨在一起（间距很小）',
            !!hl && hl.sqGap >= 0 && hl.sqGap <= 6,
            hl ? `间距 ${hl.sqGap}px` : '没读到');
          check('关闭那颗是红的',
            !!hl && /242,\s*85,\s*90/.test(hl.sqColors[3] || ''),
            hl ? `颜色 ${JSON.stringify(hl.sqColors)}` : '没读到');
          // 动作类（回中央 / 关闭）是点一下就完事，没有开/关 → 必须常驻亮色。
          // 暗着会看着像被禁用了。开关类（置顶 / 锁定）关着才是暗的、开着是亮的。
          const alphaOf = (c) => {
            const m = /rgba?\([^)]*?[, ]\s*([\d.]+)\s*\)/.exec(c || '');
            return m ? parseFloat(m[1]) : -1;
          };
          const alphas = hl ? hl.sqColors.map(alphaOf) : [];
          const bright = (i) => alphas[i] >= 0.8;
          check('动作类（回中央/关闭）常驻亮色，亮得像能用',
            alphas.length === 4 && bright(2) && bright(3),
            `亮度 ${JSON.stringify(alphas)}`);
          check('开关类的亮度跟着开关状态走（关=暗，开=亮）',
            alphas.length === 4
            && bright(0) === !!flagView.flags.topOn
            && bright(1) === !!flagView.flags.lockOn,
            `亮度 ${JSON.stringify(alphas)} topOn=${flagView.flags.topOn} lockOn=${flagView.flags.lockOn}`);

          // ⑩-d 锁着的时候**不该**再记位置
          const lockedPosBefore = configStore.load().todoPos;
          todoPanel.setPosition(movedTo.x - 120, movedTo.y - 90);
          await sleep(700);
          const lockedPosAfter = configStore.load().todoPos;
          check('锁着的时候挪位置不会被记下来',
            JSON.stringify(lockedPosBefore) === JSON.stringify(lockedPosAfter),
            `${JSON.stringify(lockedPosBefore)} → ${JSON.stringify(lockedPosAfter)}`);

          // 解锁
          await pjs(`document.getElementById('btnLock').click()`);
          await sleep(400);
          check('再点一次能解锁', configStore.load().todoLocked !== true);

          // ⑩-e 位置跑到屏幕外了（换分辨率 / 拔了副屏）→ 要能自己回来，不能开在虚空里
          //
          // ★ 顺序很要紧：先把面板**关掉**，再写屏外坐标。
          //   关窗那一刻 `closed` 回调会把面板的真实位置写回 config ——
          //   如果先写 -9999 再关，这个 -9999 会被真实坐标覆盖掉，
          //   于是「跑到屏幕外」这个场景压根没被触发，
          //   测的其实是「面板还在屏上时该不该留在原地」（答案当然是不该动）。
          //   这个坑踩过一次：面板停在副屏上时断言就误报失败。
          closeTodoPanel();
          await sleep(400);
          configStore.save({ todoPos: { x: -9999, y: -9999 } });
          openTodoPanel();
          await waitTodo((v) => v.count === 0);
          const backBounds = todoPanel.getBounds();
          const wa = screen.getPrimaryDisplay().workArea;
          const onScreen = backBounds.x >= wa.x - 5 && backBounds.y >= wa.y - 5
            && backBounds.x + backBounds.width <= wa.x + wa.width + 5
            && backBounds.y + backBounds.height <= wa.y + wa.height + 5;
          check('老位置跑到屏幕外时会自己回到主屏中央',
            onScreen, `开在 ${backBounds.x},${backBounds.y} 主屏 ${wa.x},${wa.y}`);
          check('回到主屏中央之后位置也更新了',
            !!configStore.load().todoPos
            && configStore.load().todoPos.x === backBounds.x
            && configStore.load().todoPos.y === backBounds.y,
            JSON.stringify(configStore.load().todoPos));

          // ⑩-e-2 兜底之后要**记住**新位置 —— 不然 config 里还躺着那个
          //   跑到屏幕外的坐标，下次打开又要重新兜底一次，
          //   用户会看到面板先在虚空里闪一下再跳回来。
          check('兜底回主屏之后不会再退回屏外坐标',
            !(configStore.load().todoPos
              && (configStore.load().todoPos.x === -9999 || configStore.load().todoPos.y === -9999)),
            JSON.stringify(configStore.load().todoPos));

          // 还原现场
          configStore.save({
            todoAlwaysOnTop: origFlags.alwaysOnTop,
            todoLocked: origFlags.locked,
            todoPos: origFlags.pos,
            todoSnap: origFlags.snap,
          });

          // ⑩-f 菜单层级（v2.8.0 改版）
          //
          //   老版本的契约是「待办面板是二级菜单、跟定时提醒平级」——
          //   那是在「更多设置」还存在的年代。v2.8.0 把整棵子树搬进设置面板，
          //   所以契约变成了：**打开待办面板提到一级**，面板那几个开关归设置面板。
          //
          //   用 menuTree() 把层级拍平来断言，不靠肉眼看原生菜单。
          const tree = menuTree();
          const inReminder = tree.filter((t) => t.indexOf('定时提醒 > ') === 0);
          check('「打开待办面板」不在「定时提醒」里面',
            inReminder.length > 0 && !inReminder.some((t) => t.indexOf('打开待办面板') >= 0),
            inReminder.join(' | '));
          check('「打开待办面板」已经是**一级**菜单项',
            tree.some((t) => t.indexOf('打开待办面板') === 0),
            tree.filter((t) => t.indexOf('待办面板') >= 0).join(' | '));
          // ★ v2.11.0：一级从 7 项变 8 项（多了「开始番茄钟」那条）。
          //   数量写死是契约的一部分 —— 少一项说明入口丢了，多一项说明
          //   又把配置塞回菜单了，两种情况都要能在这里被抓住。
          check('「定时提醒」也是一级菜单项（两个平级）',
            tree.indexOf('定时提醒') >= 0
            // 分隔线在 menuTree 里是空字符串，得滤掉再数
            && tree.filter((t) => t.indexOf('>') < 0 && t.trim()).length === 8,
            '一级：' + tree.filter((t) => t.indexOf('>') < 0 && t.trim()).join(' | '));
          check('番茄钟是一级动作项（不是二级子菜单，也不带实时秒）',
            tree.some((t) => /^(开始|暂停|继续)番茄钟/.test(t))
            && !tree.some((t) => /番茄钟 > /.test(t))
            && !/\d{1,2}:\d{2}/.test(tree.filter((t) => /番茄钟/.test(t)).join(' | ')),
            tree.filter((t) => /番茄钟/.test(t)).join(' | '));
          // 面板那几个开关现在归设置面板 —— 菜单里**不该**再有
          check('面板那几个开关从菜单里搬走了（现在在设置面板）',
            !tree.some((t) => t.indexOf('面板始终置顶') >= 0 || t.indexOf('锁定面板位置') >= 0
              || t.indexOf('贴边吸附') >= 0),
            tree.filter((t) => t.indexOf('面板') >= 0).join(' | '));
          // 但状态还得有人在管：settingsState() 必须拿得到这三项
          const stTodo = settingsState();
          check('设置面板拿得到面板的三个开关',
            typeof stTodo.todoAlwaysOnTop === 'boolean'
            && typeof stTodo.todoLocked === 'boolean'
            && typeof stTodo.todoSnap === 'boolean',
            `${stTodo.todoAlwaysOnTop}/${stTodo.todoLocked}/${stTodo.todoSnap}`);

          // 有待办时菜单标题会变成「打开待办面板（N 条）」——
          // 所以上面那些断言必须用前缀匹配，不能全等。
          // 这条探针就是把这个前提验出来，免得以后有人改成全等又埋个雷。
          const savedRem = configStore.load().reminders;
          configStore.save({
            reminders: [{ id: 'menuProbe', at: Date.now() + 60000, text: '探针' }],
          });
          const tree2 = menuTree();
          const todoEntry2 = tree2.find((t) => t.indexOf('打开待办面板') === 0);
          check('有待办时菜单标题上带条数',
            !!todoEntry2 && todoEntry2.indexOf('1 条') >= 0,
            todoEntry2 || '没找到');
          check('带条数的时候也还是一级项（前缀匹配，不是全等）',
            !!todoEntry2 && todoEntry2 !== '打开待办面板'
            && todoEntry2.indexOf('打开待办面板') === 0,
            todoEntry2 || '没找到');
          configStore.save({ reminders: savedRem });

          // ⑩-g 贴边吸附（v2.7.0）--------------------------------------------
          //
          // ★ 只给**面板**吸，桌宠不吸。用户原话：
          //   「桌宠不要贴边吸附，把待办清单做成贴边吸附」。
          //   桌宠那边 `startDrag()` 是明确的"不做任何边界钳制"（能整个拖出屏幕外），
          //   这一段一个字都不许碰它 —— 最后一条断言就是守着这个界限的。
          {
            const petBeforeSnap = winAlive(win) ? win.getPosition() : null;

            const swa = screen.getPrimaryDisplay().workArea;
            // 尺寸用**窗口真实值**（`getBounds().width/height`），不用 `TODO_W/H` 常量
            const pb = todoPanel.getBounds();
            const spw = pb.width;
            const sph = pb.height;
            // 这四条是**算术上的**贴边坐标，跟 `snapTodoBounds()` 用同一套算法 ——
            // 只用来算"请求放哪儿"，不用来当期望值（原因见下面量基准那一段）
            const L = snapCoord(swa.x);
            const R = snapCoord(swa.x + swa.width - spw);
            const T = snapCoord(swa.y);
            const B = snapCoord(swa.y + swa.height - sph);
            const midX = snapCoord(swa.x + Math.round((swa.width - spw) / 2));
            const midY = snapCoord(swa.y + Math.round((swa.height - sph) / 2));

            // 挪到指定位置，然后**等** —— 400ms 防抖 + 吸附那一跳
            const put = async (x, y, wait = 800) => {
              todoPanel.setPosition(x, y);
              await sleep(wait);
              return todoPanel.getBounds();
            };

            // ★ 先量出"这台机器上贴死到底是哪一像素"，别拿算术值当期望。
            //   踩过：`setPosition(1608)` 读回来是 **1604** —— Windows 对无边框
            //   窗口按不可见边框自己微调了几像素。这个偏移随 DPI 缩放变，
            //   写死 1608 的话换台机器就假红，而且红得让人以为吸附坏了。
            //   量的时候显式关掉吸附，量到的是"摆哪儿就停哪儿"的真实落点。
            //
            //   注意请求值用 L/R/T/B（算术值）而不是量出来的值：
            //   量出来的 flushR 本身已经离边 4px，再减 6 就超出 12 的阈值了，
            //   于是"该吸的没吸"，测出来的是假的。
            configStore.save({ todoSnap: false });
            const flushL = (await put(L, midY, 500)).x;
            const flushR = (await put(R, midY, 500)).x;
            const flushT = (await put(midX, T, 500)).y;
            const flushB = (await put(midX, B, 500)).y;
            configStore.save({ todoSnap: true });

            // ★ 请求值离边 **8px**：既在 12 的阈值内（该吸），又是 DPI 网格步长（4）的倍数。
//   不落在网格上会出事：`setPosition(1598)` 让 Windows 把窗口**撑大 4px**
//   （440→444），下一轮吸附就按 444 算，一路差 4 —— 这次三条断言假红就是这么来的。
//   生产路径不会踩到：`snapTodoBounds()` 的返回值都过了一遍 `snapCoord`。
            const nearLeft = await put(L + 8, midY);
            check('离左边 8px 停手 → 贴上左边',
              nearLeft.x === flushL, `停在 ${nearLeft.x}，贴死是 ${flushL}`);

            const nearRight = await put(R - 8, midY);
            check('离右边 8px 停手 → 贴上右边',
              nearRight.x === flushR, `停在 ${nearRight.x}，贴死是 ${flushR}`);

            const nearTop = await put(midX, T + 8);
            check('离上边 8px 停手 → 贴上上边',
              nearTop.y === flushT, `停在 ${nearTop.y}，贴死是 ${flushT}`);

            const nearBottom = await put(midX, B - 8);
            check('离下边 8px 停手 → 贴上下边',
              nearBottom.y === flushB, `停在 ${nearBottom.y}，贴死是 ${flushB}`);

            // 角落：两条边都近，要**同时**吸两条 —— 只吸一条的话
            // 面板会斜着吊在角上，比不吸还难看
            const nearCorner = await put(L + 8, B - 8);
            check('拖到左下角会同时吸两条边',
              nearCorner.x === flushL && nearCorner.y === flushB,
              `停在 ${nearCorner.x},${nearCorner.y}，期望 ${flushL},${flushB}`);

            // 这一条专盯"落盘的是吸附**之后**的坐标"。
            // 写反了（先存后吸）在界面上几乎看不出来 —— 下次打开会先停在原处、
            // 过 400ms 再跳一下，用户只会觉得"面板打开时抖了一下"。
            const cornerPos = configStore.load().todoPos;
            check('记进配置的是吸完之后的坐标（不是吸之前那个）',
              !!cornerPos && cornerPos.x === nearCorner.x && cornerPos.y === nearCorner.y,
              `配置 ${JSON.stringify(cornerPos)}，窗口在 ${nearCorner.x},${nearCorner.y}`);

            // 离得远就别动 —— 吸附不是"自动归位"，别把人放下的东西又挪走
            const farX = snapCoord(Math.max(swa.x + 80, midX - 60));
            const farY = snapCoord(Math.max(swa.y + 80, midY - 60));
            const far = await put(farX, farY);
            check('离边还远就不吸（吸附不能变成"自动归位"）',
              far.x === farX && far.y === farY,
              `停在 ${far.x},${far.y}，期望 ${farX},${farY}`);

            // ★ 纯函数级再验一遍"没贴上就别动" —— 窗口级那两条只能验"大致没变"，
            //   而 v2.7.0 的毛病是**偷偷取整 1~3px**：位置确实"大致没变"，
            //   但用户看到的是每次停手面板都跳一下，日志还写着「贴边吸附（）」。
            //   探针故意挑不在网格上的坐标（+2），一取整就会被抓出来。
            {
              const oddX = midX + 2;
              const oddY = midY + 2;
              const probe = snapTodoBounds(oddX, oddY, spw, sph);
              check('离边很远时 snapTodoBounds 原样返回（不许顺手取整）',
                probe.x === oddX && probe.y === oddY && probe.edges === '',
                JSON.stringify(probe));

              const snappedProbe = snapTodoBounds(L + 2, oddY, spw, sph);
              check('真贴上边之后坐标落在 DPI 网格上（不然窗口会被撑大）',
                snappedProbe.edges.indexOf('left') >= 0
                && snappedProbe.x === snapCoord(snappedProbe.x)
                && snappedProbe.y === snapCoord(snappedProbe.y),
                `${JSON.stringify(snappedProbe)} 步长 ${dpiGridStep()}`);
            }

            // ★ 吸完的位置必须**落盘**，而且落的是吸附**之后**的坐标。
            //   落成吸附前的坐标，下次打开会先停在原处、过 400ms 再跳一下 ——
            //   用户看到的就是"面板打开时会抖一下"。
            const snappedPos = configStore.load().todoPos;
            check('吸完的位置记进了配置（下次打开直接就是贴边的）',
              !!snappedPos && snappedPos.x === far.x && snappedPos.y === far.y,
              JSON.stringify(snappedPos));

            // 关掉开关就真的不吸 —— 有人（比如想留条缝看后面的东西）就想要那样
            configStore.save({ todoSnap: false });
            const offReq = L + 8;
            const offLeft = await put(offReq, midY);
            check('关掉「贴边吸附」之后，离边 8px 也老老实实停在原地',
              offLeft.x !== flushL && Math.abs(offLeft.x - offReq) <= 4,
              `停在 ${offLeft.x}，请求 ${offReq}，贴死是 ${flushL}`);
            configStore.save({ todoSnap: true });

            // ★ 吸附本身绝不能把面板撑大。
            //   这就是这次踩的坑：坐标不在 DPI 网格上 → Windows 把窗口从 440 撑到 444，
            //   而且**不会自己缩回来**，吸几次窄一次就胖一圈，越用越大。
            //   `snapTodoBounds()` 的返回值都过 `snapCoord` 就是为了这个。
            const afterSize = todoPanel.getBounds();
            check('吸来吸去，面板尺寸一点没变（不会被撑大）',
              afterSize.width === pb.width && afterSize.height === pb.height,
              `${afterSize.width}×${afterSize.height}，开头是 ${pb.width}×${pb.height}`);

            // 吸附闹了这一阵，别把桌宠也带跑了 ——
            // 桌宠的位置是它自己的，面板怎么吸都不该碰它一根毫毛
            const petAfterSnap = winAlive(win) ? win.getPosition() : null;
            check('面板吸附不会顺手挪动桌宠',
              !!petBeforeSnap && !!petAfterSnap
              && petAfterSnap[0] === petBeforeSnap[0] && petAfterSnap[1] === petBeforeSnap[1],
              petAfterSnap
                ? `桌宠 ${petAfterSnap.join(',')}，之前 ${petBeforeSnap ? petBeforeSnap.join(',') : '没读到'}`
                : '桌宠没了');
          }

          // ⑩-h 面板尺寸可拖（v2.7.3）----------------------------------------
          //
          // ★ 拖把手这条路要动真光标。自检不能去动用户的鼠标（打断人家干活，
          //   而且光标一动断言就飘），所以 `startTodoResize()` 收一个可选的光标源，
          //   这里塞一个假的进去 —— 走的还是生产代码那条路，
          //   连"每 16ms 采一次光标"的节奏都一样，只是"光标在哪儿"由我们说了算。
          {
            const sc0 = screen.getPrimaryDisplay().scaleFactor;
            const stepS = dpiSizeStep(sc0);
            const wa0 = screen.getPrimaryDisplay().workArea;
            // ★ 这里**不能**用 ⑩-g 里那两个 `midX/midY` —— 它们是那个块的局部变量。
            const cx = snapCoord(wa0.x + Math.round((wa0.width - snapSize(TODO_W, sc0)) / 2));
            const cy = snapCoord(wa0.y + Math.round((wa0.height - snapSize(TODO_H, sc0)) / 2));

            // ★ 先把面板挪回主屏中间，后面所有坐标都按主屏算。
            //   贴着边改尺寸的话，"变大时左上角往回让"会让期望值算不准。
            configStore.save({ todoSize: null, todoSnap: false });
            todoPanel.setBounds({
              x: cx, y: cy,
              width: snapSize(TODO_W, sc0), height: snapSize(TODO_H, sc0),
            });
            await sleep(800);   // 等 resized 那个 400ms 防抖跑完，别跟后面的断言抢
            const baseB = todoPanel.getBounds();
            check('面板真的被摆到默认大小了（后面好算增量）',
              Math.abs(baseB.width - snapSize(TODO_W, sc0)) <= stepS
              && Math.abs(baseB.height - snapSize(TODO_H, sc0)) <= stepS,
              `${baseB.width}×${baseB.height}`);

            // ① 窗口得声明成"可调整大小"。
            //    ★ 这条不是形式主义：`resizable: false` 时 Windows 会**直接忽略**
            //      setBounds 里的宽高（位置照改、尺寸纹丝不动），表现就是"拖了没反应"。
            check('面板窗口声明为可调整大小（不然 setBounds 的宽高会被忽略）',
              todoPanel.isResizable() === true, `isResizable()=${todoPanel.isResizable()}`);

            // ② 没调过尺寸 → 默认值
            configStore.save({ todoSize: null });
            const defSize = todoPanelSize();
            check('没调过尺寸就用默认 440×560',
              defSize.w === snapSize(TODO_W, sc0) && defSize.h === snapSize(TODO_H, sc0),
              `${defSize.w}×${defSize.h}`);

            // ③ 存的尺寸超出工作区 → 夹回来（不夹的话底栏跑到屏幕外，「清空全部」点不着）
            const lim0 = todoSizeLimits(wa0);
            configStore.save({ todoSize: { w: 9999, h: 9999 } });
            const bigSize = todoPanelSize();
            check('配置里存了个 9999 的尺寸，读回来会被夹到工作区以内',
              bigSize.w <= lim0.maxW + stepS && bigSize.h <= lim0.maxH + stepS,
              `${bigSize.w}×${bigSize.h}，上限 ${lim0.maxW}×${lim0.maxH}`);

            // ④ 存的尺寸比下限还小 → 抬到下限
            configStore.save({ todoSize: { w: 100, h: 100 } });
            const tinySize = todoPanelSize();
            check('配置里存了个比下限还小的尺寸，读回来会抬到最小值',
              tinySize.w === snapSize(TODO_MIN_W, sc0) && tinySize.h === snapSize(TODO_MIN_H, sc0),
              `${tinySize.w}×${tinySize.h}，下限 ${TODO_MIN_W}×${TODO_MIN_H}`);

            // ⑤ 真拖一把：假光标从 (0,0) 走到 (160,120)
            configStore.save({ todoSize: null });
            let fake = { x: 0, y: 0 };
            const started = startTodoResize(() => fake);
            check('按下把手会起一个轮询（每 16ms 采一次光标）',
              started === true && !!todoResizeTimer);

            fake = { x: 160, y: 120 };
            await sleep(260);
            const grew = todoPanel.getBounds();
            const wantW = snapSize(baseB.width + 160, sc0);
            const wantH = snapSize(baseB.height + 120, sc0);
            check('往右下拖，面板真的变大了',
              grew.width > baseB.width + 100 && grew.height > baseB.height + 60,
              `${grew.width}×${grew.height}，原来 ${baseB.width}×${baseB.height}`);
            check('拖大的量跟鼠标走的一样（取整误差不超过一格）',
              Math.abs(grew.width - wantW) <= stepS && Math.abs(grew.height - wantH) <= stepS,
              `${grew.width}×${grew.height}，期望约 ${wantW}×${wantH}`);

            // ⑥ 拖到屏幕外 → 尺寸夹住，左上角往回让（不让的话右/下边看不见）
            fake = { x: 100000, y: 100000 };
            await sleep(260);
            const maxB = todoPanel.getBounds();
            check('拖到屏幕外面也不会超出工作区',
              maxB.x + maxB.width <= wa0.x + wa0.width + stepS
              && maxB.y + maxB.height <= wa0.y + wa0.height + stepS,
              `${maxB.x},${maxB.y} ${maxB.width}×${maxB.height}，`
              + `工作区 ${wa0.width}×${wa0.height}`);
            check('拖到超出的时候把左上角往回让了（面板没被顶到屏幕外）',
              maxB.x >= wa0.x - stepS && maxB.y >= wa0.y - stepS,
              `${maxB.x},${maxB.y}`);

            // ⑦ 往回拖到底 → 停在最小值，不会缩成一个点
            fake = { x: -100000, y: -100000 };
            await sleep(260);
            const minB = todoPanel.getBounds();
            check('往回拖到底就停在最小值（再小就点不着按钮了）',
              Math.abs(minB.width - snapSize(TODO_MIN_W, sc0)) <= stepS
              && Math.abs(minB.height - snapSize(TODO_MIN_H, sc0)) <= stepS,
              `${minB.width}×${minB.height}，下限 ${TODO_MIN_W}×${TODO_MIN_H}`);

            // ⑧ 松手 → 轮询停掉、尺寸落盘
            stopTodoResize(true);
            check('松手之后轮询停掉了（不留一个定时器空转）',
              !todoResizeTimer && !todoResizeStart);
            await sleep(150);
            const afterB = todoPanel.getBounds();
            const savedSize = configStore.load().todoSize;
            check('松手之后尺寸记进了配置',
              !!savedSize && savedSize.w === afterB.width && savedSize.h === afterB.height,
              `配置 ${JSON.stringify(savedSize)}，窗口 ${afterB.width}×${afterB.height}`);

            // ⑨ 关掉再开 → 还是那个尺寸（这才是用户要的"记住"）
            const keepW = afterB.width;
            const keepH = afterB.height;
            closeTodoPanel();
            await sleep(400);
            openTodoPanel();
            const reView = await waitTodo((v) => !!v);
            await sleep(500);
            const reB = (todoPanel && !todoPanel.isDestroyed()) ? todoPanel.getBounds() : null;
            check('关掉再打开，尺寸还是上次拖的那个',
              !!reB && reB.width === keepW && reB.height === keepH,
              reB ? `${reB.width}×${reB.height}，期望 ${keepW}×${keepH}`
                : `面板没开出来（view=${reView ? 'ok' : 'null'}）`);

            // ⑩ 退路：调过尺寸才可点，点了回到默认，然后自己又变回置灰
            //
            //   v2.8.0 起这条入口在**设置面板**里（菜单不再放配置项），
            //   所以这里验的是「面板拿到的状态」—— DOM 上那颗按钮的
            //   disabled 状态由 --settingcheck 负责验。
            const stSize1 = settingsState();
            check('调过尺寸之后，设置面板认为「可以恢复默认」',
              stSize1.todoSize !== null && stSize1.todoSize.w === keepW,
              JSON.stringify(stSize1.todoSize));

            resetTodoSize();
            await sleep(500);
            const resetB = todoPanel.getBounds();
            check('「恢复默认大小」把面板改回 440×560',
              Math.abs(resetB.width - snapSize(TODO_W, sc0)) <= stepS
              && Math.abs(resetB.height - snapSize(TODO_H, sc0)) <= stepS,
              `${resetB.width}×${resetB.height}`);
            check('恢复之后配置里的尺寸清掉了（下次打开也是默认大小）',
              configStore.load().todoSize === null,
              JSON.stringify(configStore.load().todoSize));
            const stSize2 = settingsState();
            check('没调过尺寸时，「恢复默认大小」在面板里是置灰的依据',
              stSize2.todoSize === null,
              JSON.stringify(stSize2.todoSize));

            configStore.save({ todoSnap: true });
          }
        }

        // 收尾
        closeTodoPanel();
        await sleep(300);
        check('面板关掉了', !todoPanel || todoPanel.isDestroyed());

        // ★ 面板那几项要**在关窗之后**再还原一次。
        //   原因：`closed` 回调里会拿窗口的实时位置落盘（那是给正常关窗用的），
        //   而自检最后一步 `closeTodoPanel()` 正好会触发它 ——
        //   先还原、后关窗，还原就被这次落盘覆盖掉了，
        //   用户下次打开面板会停在自检摆弄过的位置上。
        //   （实测过一次：跑完 todocheck，config 里的 todoPos 变成 0,272。）
        configStore.save({
          hourlyEnabled: backup.hourlyEnabled !== false,
          hideOnFullscreen: backup.hideOnFullscreen !== false,
          reminders: Array.isArray(backup.reminders) ? backup.reminders : [],
          // 用开头就抓好的 `backup`（那个是自检**动手之前**的快照），
          // 不是 ⑩ 块里的 `origFlags` —— 那个在块作用域里，这里够不着。
          todoAlwaysOnTop: backup.todoAlwaysOnTop,
          todoLocked: backup.todoLocked,
          todoPos: backup.todoPos,
          todoSnap: backup.todoSnap,
          // 尺寸也是自检动过的东西（⑩-h），不还原的话用户下次打开面板
          // 会停在自检摆弄出来的 360×320 上
          todoSize: backup.todoSize === undefined ? null : backup.todoSize,
        });
        reminderTickEnabled = tickBackup;
        if (backup.hideOnFullscreen !== false) startFullscreenWatch();
        refreshTrayMenu();
      } catch (err) {
        // ★ 同 remindcheck：接住，别让它冒出去把 app.exit() 带走。
        fail++;
        console.log(`[todocheck] ✗ 自检中断：${err && err.message ? err.message : err}`);
        try { petLog('[todocheck] 自检中断: ' + (err && err.stack ? err.stack : err)); } catch { }
      } finally {
        clearTimeout(watchdog);
        try {
          configStore.save({
            hourlyEnabled: backup.hourlyEnabled !== false,
            hideOnFullscreen: backup.hideOnFullscreen !== false,
            reminders: Array.isArray(backup.reminders) ? backup.reminders : [],
            // 面板那几项也带上 —— 自检**中途崩了**的时候，这是唯一的还原点
            todoAlwaysOnTop: backup.todoAlwaysOnTop,
            todoLocked: backup.todoLocked,
            todoPos: backup.todoPos,
            todoSnap: backup.todoSnap,
            todoSize: backup.todoSize === undefined ? null : backup.todoSize,
          });
          reminderTickEnabled = tickBackup;
          if (backup.hideOnFullscreen !== false) startFullscreenWatch();
          refreshTrayMenu();
        } catch { }
      }

      // ★ v2.11.0：finally 里的 save() 会把 DEFAULTS 新键写进用户配置，
      //   按启动时的原始字节写回，保证跑完自检配置一个字都没变。
      restoreRawConfig();
      console.log(`[todocheck] 结果: ${pass} 过 / ${fail} 不过 ` + (fail === 0 ? '✓' : '✗'));
      app.exit(fail === 0 ? 0 : 1);
    }, 2800);
  }

  // 调试：验证"锁定位置"确实拦住了拖拽。
  // 前后各拖一轮：锁着那轮窗口必须一动不动，解锁那轮必须动。
  if (process.argv.includes('--lockcheck')) {
    setTimeout(() => {
      const origLocked = !!configStore.load().locked;
      let t = 0;

      try {
        const orig = screen.getCursorScreenPoint;
        screen.getCursorScreenPoint = () => {
          const p = orig.call(screen);
          return { x: p.x + t * 40, y: p.y + t * 40 };
        };
      } catch (err) {
        console.log('[lockcheck] 无法替换光标接口: ' + err.message);
        app.exit(1);
        return;
      }

      const dragOnce = (label) => new Promise((resolve) => {
        const from = win.getPosition();
        t = 0;
        const ticker = setInterval(() => { t += 1; }, 16);
        startDrag();
        setTimeout(() => {
          clearInterval(ticker);
          stopDrag(false);
          const to = win.getPosition();
          const moved = to[0] !== from[0] || to[1] !== from[1];
          console.log(`[lockcheck] ${label}: ${from.join(',')} → ${to.join(',')} ` +
            (moved ? '动了' : '没动'));
          resolve(moved);
        }, 900);
      });

      (async () => {
        configStore.save({ locked: true });
        await new Promise((r) => setTimeout(r, 80));
        const movedWhenLocked = await dragOnce('锁定后拖动');

        configStore.save({ locked: false });
        await new Promise((r) => setTimeout(r, 80));
        const movedWhenFree = await dragOnce('解锁后拖动');

        configStore.save({ locked: origLocked });

        const ok = !movedWhenLocked && movedWhenFree;
        console.log('[lockcheck] 结果: ' +
          (ok ? '锁定生效 ✓' : '✗ 锁定没起作用'));
        app.exit(ok ? 0 : 1);
      })();
    }, 2800);
  }

  // 调试：验证「开机启动」真的写进了系统 —— 这是唯一一个会影响注册表的开关，
  // 所以必须真的开一次、读回来、再关掉，跑完还原成原来的状态。
  if (process.argv.includes('--logincheck')) {
    setTimeout(() => {
      const before = launchAtLoginNow();
      const onOk = setLaunchAtLogin(true);
      const onNow = launchAtLoginNow();
      let items = [];
      try {
        items = (app.getLoginItemSettings(loginItemOpts()).launchItems || [])
          .filter((x) => /desk-?pet/i.test(x.name + x.path));
      } catch {
        /* 读不到就算了 */
      }
      const offOk = setLaunchAtLogin(false);
      const offNow = launchAtLoginNow();
      setLaunchAtLogin(before);          // 还原，别把用户的机器留在测试状态
      const after = launchAtLoginNow();

      console.log(`[logincheck] 原始=${before} → 打开=${onOk}/${onNow} → 关闭=${offOk}/${offNow} → 还原=${after}`);
      console.log('[logincheck] 注册项: ' + (items.length
        ? items.map((x) => `${x.name} | ${x.path} ${(x.args || []).join(' ')}`).join(' ; ')
        : '（读不到，非致命）'));
      const pass = onOk && onNow && offOk && !offNow && after === before;
      console.log('[logincheck] 结果: ' + (pass ? '通过 ✓' : '✗ 不通过'));
      app.exit(pass ? 0 : 1);
    }, 1500);
  }

  // 调试：验证菜单结构，以及「随机切换」接好了、能换掉、且不会抽到当前那个。
  if (process.argv.includes('--randomcheck')) {
    setTimeout(() => {
      const models = scanAll(modelsDir(), modelsBase());
      const before = configStore.load().model;
      console.log(`[randomcheck] 模型 ${models.length} 个，当前 ${before}`);

      const menu = buildMenu();
      const top = menu.items.filter((i) => i.type !== 'separator');
      const item = top.find((i) => /^随机切换/.test(i.label));
      if (!item) {
        console.log('[randomcheck] ✗ 一级菜单里找不到「随机切换」');
        app.exit(1);
        return;
      }
      console.log('[randomcheck] 一级菜单: ' + top.map((i) => i.label).join(' | '));
      console.log(`[randomcheck] 一级是 8 项? ${top.length === 8 ? '✓' : '✗ ' + top.length + ' 项'}`);
      console.log(`[randomcheck] 顶部「桌宠」标题条? ${top.some((i) => i.label === '桌宠') ? '✗ 还在' : '已去掉 ✓'}`);

      // ★ v2.8.0：「更多设置 → 换个形象」这棵子树搬进设置面板了，
      //   所以这里不再从菜单里读模型清单，改成读**面板会拿到的那份数据** ——
      //   那才是用户真正看到的清单。顺带守住"清单里不能重复"这条。
      const stModels = settingsState().models;
      const dupIds = stModels.map((m) => m.id).filter((id, i, a) => a.indexOf(id) !== i);
      console.log(`[randomcheck] 面板清单 ${stModels.length} 个，重复 id ${dupIds.length} 个`);
      console.log(`[randomcheck] 清单去重? ${dupIds.length ? '✗ ' + dupIds.join(',') : '✓'}`);
      console.log(`[randomcheck] 清单里没有「随机切换」这类动作项? ${
        stModels.some((m) => /随机切换/.test(m.label || '')) ? '✗ 有' : '✓'}`);

      const stillInTop = top.some((i) => /换个形象/.test(i.label || ''));
      console.log(`[randomcheck] 一级菜单里还有「换个形象」? ${stillInTop ? '✗ 有' : '没有 ✓'}`);
      console.log(`[randomcheck] 「${item.label}」 enabled=${item.enabled}`);
      // ★ v2.9.3：零模型时标签是「随机切换（models/ 里还没有模型）」，
      //   括号里是**提示**不是总数。整组已标 N/A，就别再打一条自相矛盾的 ✗。
      const zeroPackaged = app.isPackaged && !models.length;
      const noCount = zeroPackaged || !/[（(]/.test(item.label);
      console.log(`[randomcheck] 标签不带总数? ${
        zeroPackaged ? '✓（零模型提示，N/A）'
          : noCount ? '✓' : '✗ 还带括号 ' + item.label}`);

      // 纯函数层面：抽 200 次，看分布、看会不会抽到自己
      const seen = new Set();
      let hitCurrent = 0;
      for (let i = 0; i < 200; i++) {
        const p = pickRandomModel(models, before);
        if (!p) continue;
        if (models.length > 1 && p.id === before) hitCurrent++;
        seen.add(p.id);
      }
      console.log(`[randomcheck] 200 抽覆盖 ${seen.size} 个不同模型，` +
        `撞当前的 ${hitCurrent} 次`);

      // 端到端：直接触发菜单项的 click，看配置真的变了没有
      try {
        item.click(item);
      } catch (err) {
        console.log('[randomcheck] ✗ 触发菜单项出错: ' + err.message);
      }

      setTimeout(() => {
        const after = configStore.load().model;
        const switched = after !== before;
        console.log(`[randomcheck] 点击后 ${after} ` + (switched ? '已切换' : '没变'));

        // ★ v2.9.3：安装版零模型时原来直接 `models[0].id` —— 抛
        //   `TypeError: reading 'id'`，被全局异常兜底吞掉后 app.exit() 永远不执行，
        //   自检就**挂死**了（真装验证时卡了 10 分钟）。
        //   零模型 + 打包版 → 菜单/清单断言已验完，随机切换这组标 N/A 正常退出；
        //   零模型 + 源码版 → 明确报红退出，绝不静默跳过。
        if (!models.length) {
          if (app.isPackaged) {
            console.log('[randomcheck] ⚠ 安装版默认零模型：随机切换相关断言 N/A，菜单/清单断言已验完');
            console.log('[randomcheck] 结果: 跳过（零模型）✓');
          } else {
            console.log('[randomcheck] ✗ 源码版零模型：models/ 里一个模型都没有，没法验随机切换');
            console.log('[randomcheck] 结果: ✗ 有问题');
          }
          randomPending = false;
          randomTried.clear();
          app.exit(app.isPackaged ? 0 : 1);
          return;
        }

        // 随机撞上坏模型时应当自动跳下一个。
        // 直接同步抛一个"加载失败"事件，避开渲染进程真实加载的时序，结果可复现。
        const stuck = models[0].id;
        selectModel(stuck, { random: true });
        ipcMain.emit('pet:model-result', {}, { id: stuck, ok: false, error: '模拟失败' });
        const rescued = configStore.load().model;
        const retried = rescued !== stuck;
        console.log(`[randomcheck] 模拟坏模型 ${stuck}`);
        console.log(`[randomcheck] 自动重试后 ${rescued} ` +
          (retried ? '已跳过 ✓' : '✗ 没跳'));

        randomPending = false;
        randomTried.clear();
        configStore.save({ model: before });

        const ok = item.enabled && switched && hitCurrent === 0 && seen.size > 1 && retried;
        console.log('[randomcheck] 结果: ' + (ok ? '随机切换生效 ✓' : '✗ 有问题'));
        app.exit(ok ? 0 : 1);
      }, 1200);
    }, 2500);
  }

  // 调试：--settingcheck 单独验「设置面板」（v2.8.0）。
  //
  // ★ 这一套的重点不是"控件画出来了没有"，而是**两个入口说一样的话**：
  //   同一个配置，走菜单改和走面板改，最后落到 config 和真实窗口状态上
  //   必须完全一致。
  //
  // ★ 所以每一段都做**双验**：既看 config 落没落，也看真实窗口/系统状态变没变
  //   （`win.isAlwaysOnTop()` / `win.getOpacity()`）。
  //   只验 config 是不够的 —— setter 写了配置却忘了调副作用时，config 会是对的，
  //   而桌面上一动不动。那正是用户最受不了的"勾上了但没反应"。
  //
  // ★ 也不能读"主进程以为的状态"：`__settingsState()` 读的是面板里**真实 DOM**
  //   （aria-checked / 分段高亮 / 按钮 disabled）。主进程以为画对了没有意义。
  if (process.argv.includes('--settingcheck')) {
    setTimeout(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      let pass = 0;
      let fail = 0;
      const check = (name, ok, detail = '') => {
        console.log(`[settingcheck] ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
        ok ? pass++ : fail++;
      };

      // 整份配置原文存下来，最后**按原文写回**。
      // ★ 不逐字段还原：面板能改 20 项，漏还原一项就是把用户的设置改掉了，
      //   而这种"测试污染"事后极难查（表现是"桌宠怎么突然变小了"）。
      const cfgPath = configStore.configPath();
      let rawCfg = null;
      try { rawCfg = fs.readFileSync(cfgPath, 'utf8'); } catch { rawCfg = null; }
      const cfg = () => configStore.load();
      const orig = cfg();

      const dom = () => safeExecWin(settingsWin,
        'window.__settingsState ? window.__settingsState() : null', null);
      const run = (code, fb = false) => safeExecWin(settingsWin, code, fb);
      const click = (sel) => run(
        `(() => { const e = document.querySelector(${JSON.stringify(sel)});`
        + ' if (!e) return false; e.click(); return true; })()');
      const setSearch = (v) => run(
        `(() => { const e = document.getElementById('modelSearch'); if (!e) return false;`
        + ` e.value = ${JSON.stringify(v)}; e.dispatchEvent(new Event('input')); return true; })()`);

      // ① 开窗
      closeSettings();
      await sleep(250);
      openSettings();
      for (let i = 0; i < 60 && !(settingsWin && settingsWin.isVisible()); i++) await sleep(100);
      await sleep(600);

      const opened = !!settingsWin && settingsWin.isVisible();
      check('设置面板开起来了', opened);
      if (!opened) {
        console.log('[settingcheck] 面板没开出来，后面的都不验了');
        console.log(`[settingcheck] 结果: ${pass} 过 / ${fail} 不过 ✗`);
        app.exit(1);
        return;
      }

      const b = settingsWin.getBounds();
      check('宽高正好 560×664（落在 DPI 尺寸网格上，系统不会偷偷撑大）',
        b.width === SETTINGS_W && b.height === SETTINGS_H, `${b.width}×${b.height}`);
      // ★ Windows 偶尔会在 show 前后静默吞掉 SetWindowPos（openSettings 里
      //   那段注释讲的就是它）。面板自己在 'show' 事件里排了一串递减密度的
      //   重试，直到读回来真的置顶才收手，所以别拿开窗那一瞬间的读数当结论 ——
      //   给最多 3 秒等它落地（覆盖 foreground lock 的尾巴，正常情况第一拍就过）。
      //   真丢了就还是会红，不会把功能问题盖过去。
      let onTop = false;
      for (let i = 0; i < 75 && !onTop; i++) {
        onTop = settingsWin.isAlwaysOnTop() === true;
        if (!onTop) await sleep(100);
      }
      check('面板自己是置顶的（不然会被它要调的桌宠盖住）', onTop,
        '读回=' + onTop + '（等待窗口放宽到 7.5s，覆盖更长的 foreground lock）');
      check('不让拖大小 / 不最大化（固定版式，一变形就挤成一团）',
        settingsWin.isResizable() === false && settingsWin.isMaximizable() === false);

      // ② 结构：五组 + 13 开关 + 清单默认收起
      const d0 = await dom();
      check('渲染层拿到了状态（不是一块白板）', !!d0,
        d0 ? '' : '__settingsState() 返回 null，说明 settingsRequest 没回');

      const SW_KEYS = [
        'alwaysOnTop', 'locked', 'clickThrough', 'bubbleEnabled', 'idleTalk',
        'sfxEnabled', 'hideOnFullscreen', 'hourlyEnabled',
        'todoAlwaysOnTop', 'todoLocked', 'todoSnap',
        'launchAtLogin', 'hotkeysEnabled',
      ];
      if (d0) {
        const want = ['形象', '行为', '不挡事', '待办面板', '系统'];
        check('五个分组标题按顺序都在（单页分组滚动）',
          JSON.stringify(d0.groups) === JSON.stringify(want), JSON.stringify(d0.groups));

        const missing = SW_KEYS.filter((k) => typeof d0[k] !== 'boolean');
        check(`${SW_KEYS.length} 个开关都画出来了，而且都有真假值`,
          missing.length === 0,
          missing.length ? '缺：' + missing.join(',') : '全在');

        check('模型清单默认是收起的（不占位置）',
          d0.modelsOpen === false && d0.modelCount === 0,
          `modelsOpen=${d0.modelsOpen} 行数=${d0.modelCount}`);
      }

      // ③ 画出来的值必须跟 config 一致
      const s0 = settingsState();
      if (d0) {
        const bad = SW_KEYS.filter((k) => d0[k] !== s0[k]);
        check('每个开关画出来的值都跟 config 一致',
          bad.length === 0, bad.length ? '不一致：' + bad.join(',') : `${SW_KEYS.length} 项全对`);

        // ★ 反向字段：config 里存 `muted`，界面说「音效开/关」。
        //   转换只该做一次（在 setSfxEnabled 里）—— 多翻一次就是"关着却显示开"。
        check('音效开关是「正着说」的（config 里存的是反向的 muted）',
          d0.sfxEnabled === (cfg().muted !== true),
          `面板=${d0.sfxEnabled} / muted=${cfg().muted}`);

        check('两个分段也跟 config 一致',
          d0.quietMode === s0.quietMode && d0.hourlyChime === s0.hourlyChime,
          `勿扰=${d0.quietMode}/${s0.quietMode} 报时=${d0.hourlyChime}/${s0.hourlyChime}`);

        check('两个滑块按百分比画（config 里是 0.x 的小数）',
          d0.scale === Math.round(s0.scale * 100) && d0.opacity === Math.round(s0.opacity * 100),
          `大小=${d0.scale}% 透明=${d0.opacity}%`);
      }

      // ③-1 头部最右的版本信息
      if (d0) {
        // ★ 重点仍然是"两个入口说一样的话"：托盘提示 / 单实例锁 / 日志
        //   用的都是 APP_VERSION，面板不能自己另写一个（更不能写死字符串）。
        check('设置面板头部显示的版本就是主进程在跑的那个版本',
          d0.headVerText === 'v' + s0.version && /^v\d+\.\d+\.\d+/.test(d0.headVerText),
          `面板=${d0.headVerText} / 主进程=v${s0.version}`);

        const v = d0.headVerBox, t = d0.titleBox, c = d0.closeBox;
        check('版本号在标题右边、关闭按钮左边（确实在头部这一行）',
          v.left >= t.right && v.right <= c.left,
          `标题右=${t.right} / 版本 ${v.left}..${v.right} / 关闭左=${c.left}`);
        // "最右面"不能只验文字：把版本号挪到标题旁边，前两条照样全过。
        //   所以它离关闭按钮必须比离标题更近。
        check('版本号贴在右边，不是紧跟在标题后面',
          (c.left - v.right) < (v.left - t.right),
          `离关闭=${Math.round(c.left - v.right)}px / 离标题=${Math.round(v.left - t.right)}px`);
      }

      // ③-2 模型目录与扫描缓存
      if (d0) {
        const stM = settingsState();
        check('设置面板上写的模型文件夹就是实际在用的那个',
          d0.modelsDirText === stM.modelsDir && !!stM.modelsDir,
          `面板=${d0.modelsDirText} / 实际=${stM.modelsDir}`);
        // ★ 别写死「没改过就该置灰」：用户指过模型目录之后这条会变成假红。
        //   真正要验的是**按钮有没有说真话** —— 用着默认目录就置灰，
        //   用着自定义目录就能点。这样不管从哪种状态起跑都成立。
        check('「回默认」按钮跟真实状态一致（用默认目录才置灰）',
          d0.modelsDirResetDisabled === stM.modelsDirDefault,
          `disabled=${d0.modelsDirResetDisabled} / 默认目录=${stM.modelsDirDefault}`);
      }

      // ★ 扫描缓存为什么值得一条断言：scanAll() 一次 56~170ms（152 个文件夹），
      //   而每改一项配置会走 broadcast() + refreshTrayMenu() → buildMenu()，
      //   两边各扫一次。没有缓存就是「点一下开关，主进程卡 100~330ms」。
      const m1 = scanModels();
      const m2 = scanModels();
      check('模型扫描有缓存（两次拿到同一个数组，不重复扫盘）',
        m1 === m2, `同一个引用=${m1 === m2} / ${m1.length} 个模型`);
      invalidateModels();
      const m3 = scanModels();
      check('invalidateModels() 之后会真的重扫（不是把旧数组还回来）',
        m3 !== m1 && m3.length === m1.length,
        `新数组=${m3 !== m1} / ${m3.length} vs ${m1.length}`);

      // ④ 点开关：config + 真实窗口双验
      const atBefore = cfg().alwaysOnTop !== false;
      await click('#swAlwaysOnTop');
      await sleep(250);
      check('面板关掉「始终置顶」→ config 落了',
        (cfg().alwaysOnTop !== false) === !atBefore, `config.alwaysOnTop=${cfg().alwaysOnTop}`);
      check('面板关掉「始终置顶」→ 窗口**真的**不置顶了',
        win.isAlwaysOnTop() === !atBefore, `win.isAlwaysOnTop()=${win.isAlwaysOnTop()}`);
      const dAT = await dom();
      check('界面照主进程回读的值画（不是自己先翻的）',
        dAT && dAT.alwaysOnTop === !atBefore, dAT ? `面板=${dAT.alwaysOnTop}` : '读不到');

      await click('#swAlwaysOnTop');
      await sleep(300);
      check('再点一下回到原样（置顶恢复）',
        (cfg().alwaysOnTop !== false) === atBefore && win.isAlwaysOnTop() === atBefore,
        `config=${cfg().alwaysOnTop} / win=${win.isAlwaysOnTop()}`);

      // 音效这一项单独验：它的 config 字段是反向的，最容易翻错
      const dSfx0 = await dom();
      await click('#swSfx');
      await sleep(250);
      const dSfx1 = await dom();
      const sfxOn1 = dSfx1 && dSfx1.sfxEnabled;
      check('音效开关翻过来了',
        dSfx0 && dSfx1 && sfxOn1 === !dSfx0.sfxEnabled,
        dSfx0 && dSfx1 ? `${dSfx0.sfxEnabled} → ${sfxOn1}` : '读不到');
      check('「关音效」落到 config 就是 muted:true（反向只翻一次）',
        (cfg().muted === true) === (sfxOn1 === false),
        `面板开=${sfxOn1} / config.muted=${cfg().muted}`);
      await click('#swSfx');
      await sleep(250);
      check('再点回来 muted 也回来了',
        (cfg().muted === true) === (dSfx0 && dSfx0.sfxEnabled === false),
        `config.muted=${cfg().muted}`);

      // ⑤ 分段：点一档只该亮一档
      await click('#segQuiet button[data-v="work"]');
      await sleep(250);
      check('点「工作时段」→ config 落到 work', cfg().quietMode === 'work', `quietMode=${cfg().quietMode}`);
      const dQ1 = await dom();
      check('分段高亮只有一个（不会两个同时亮）',
        dQ1 && dQ1.quietMode === 'work', dQ1 ? `高亮=${dQ1.quietMode}` : '读不到');

      await click('#segQuiet button[data-v="temp"]');
      await sleep(250);
      check('「静默 1 小时」会记下截止时间（不是只改个标签）',
        cfg().quietMode === 'temp' && cfg().quietUntil > Date.now(),
        `quietMode=${cfg().quietMode} 直到 ${new Date(cfg().quietUntil).toLocaleTimeString()}`);
      const dQ2 = await dom();
      check('静默中分段也停在「静默 1 小时」这一档',
        dQ2 && dQ2.quietMode === 'temp', dQ2 ? `高亮=${dQ2.quietMode}` : '读不到');

      await click('#segQuiet button[data-v="off"]');
      await sleep(250);
      check('「关闭」把截止时间也清了（不然它还会继续静默）',
        cfg().quietMode === 'off' && !cfg().quietUntil,
        `quietMode=${cfg().quietMode} quietUntil=${cfg().quietUntil}`);

      // 报时时段：整点报时关着的时候，这一排必须置灰
      setSetting('hourlyEnabled', true);
      await sleep(250);
      await click('#segHourly button[data-v="evening"]');
      await sleep(250);
      check('点「17–23」→ config 落到 evening',
        cfg().hourlyChime === 'evening', `hourlyChime=${cfg().hourlyChime}`);
      const dH1 = await dom();
      check('报时时段的高亮也跟着走', dH1 && dH1.hourlyChime === 'evening',
        dH1 ? `高亮=${dH1.hourlyChime}` : '读不到');

      setSetting('hourlyEnabled', false);
      await sleep(300);
      const hourGrey = await run(
        "(() => { const b = document.querySelector('#segHourly button');"
        + ' return b ? !!b.disabled : null; })()', null);
      check('整点报时关掉之后，报时时段整排置灰（点了没用就别让人点）',
        hourGrey === true, `disabled=${hourGrey}`);
      check('置灰的时候配置没被顺手改掉（灰不等于清空）',
        cfg().hourlyChime === 'evening', `hourlyChime=${cfg().hourlyChime}`);
      setSetting('hourlyEnabled', orig.hourlyEnabled !== false);
      setSetting('hourlyChime', orig.hourlyChime || 'work');
      await sleep(300);

      // ⑥ 滑块的边界：夹紧值 + 副作用 + 界面回位
      setSetting('opacity', 0.1);
      await sleep(350);
      check('透明度下限夹在 35%（拖不到全透明，否则就找不着它了）',
        cfg().opacity === 0.35, `config.opacity=${cfg().opacity}`);
      check('窗口**真的**半透了一点（副作用跟着走）',
        Math.abs(win.getOpacity() - 0.35) < 0.02,
        `win.getOpacity()=${win.getOpacity().toFixed(2)}`);
      const dOp = await dom();
      check('滑块回到 35，不会停在用户拖出去的那个假值上',
        dOp && dOp.opacity === 35, dOp ? `滑块=${dOp.opacity}` : '读不到');

      setSetting('opacity', 6);
      await sleep(350);
      check('透明度上限夹在 100%',
        cfg().opacity === 1 && win.getOpacity() === 1,
        `config=${cfg().opacity} / win=${win.getOpacity()}`);

      setSetting('scale', 9);
      await sleep(350);
      check('大小上限夹在 250%（再大就铺满屏了）',
        cfg().scale === 2.5, `config.scale=${cfg().scale}`);
      setSetting('scale', 0.01);
      await sleep(350);
      check('大小下限夹在 40%', cfg().scale === 0.4, `config.scale=${cfg().scale}`);

      // ★ Ctrl+滚轮是**无级**缩放，配置里会留下 0.58 这种非 5 倍数的值。
      //   滑块以前是 step=5，浏览器把 input.value 吸附到 60 ——
      //   面板比实际大 2%，用户一碰滑块配置还会被悄悄改成 0.60。
      //   step 改成 1 之后，这条专门守住"界面如实显示连续值"。
      setSetting('scale', 0.58);
      await sleep(350);
      const dFine = await dom();
      check('滚轮留下的连续值 58% 滑块如实显示（不被 step 吸附到 60）',
        dFine && dFine.scale === 58 && cfg().scale === 0.58,
        dFine ? `滑块=${dFine.scale}% / config=${cfg().scale}` : '读不到');

      // 还原成开跑前的样子（这两项会直接改变桌宠的样子，不能留着）
      setSetting('scale', typeof orig.scale === 'number' ? orig.scale : 1);
      setSetting('opacity', typeof orig.opacity === 'number' ? orig.opacity : 1);
      await sleep(400);
      check('大小和透明度已经还原',
        cfg().scale === (typeof orig.scale === 'number' ? orig.scale : 1)
        && cfg().opacity === (typeof orig.opacity === 'number' ? orig.opacity : 1),
        `scale=${cfg().scale} opacity=${cfg().opacity}`);

      // ⑦ 模型清单：就地展开 / 搜索 / 空态
      const nModels = (settingsState().models || []).length;
      await click('#modelBtn');
      await sleep(350);
      const dM1 = await dom();
      check('点名字能就地展开清单（不是另开窗）',
        dM1 && dM1.modelsOpen === true, dM1 ? `modelsOpen=${dM1.modelsOpen}` : '读不到');
      check('清单行数 = 模型数 + 1（「内置角色」永远排第一）',
        dM1 && dM1.modelCount === nModels + 1,
        dM1 ? `${dM1.modelCount} 行 / ${nModels} 个模型` : '读不到');
      check('当前在用的那个带着「当前」标记，而且只有一个',
        dM1 && dM1.modelItems.filter((m) => m.on).length === 1,
        dM1 ? `${dM1.modelItems.filter((m) => m.on).length} 个被标记` : '读不到');

      // ⑦-1 配置里留着一个"清单里没有"的模型 id 时会怎样。
      // 安装版刚装好（零模型）、或者用户换了模型文件夹，都会走到这条。
      // ★ 顶部那行会退回显示「内置角色」，清单里也必须跟着标内置角色 ——
      //   以前是两边都不标/只对一边标，用户不知道自己现在用的是哪个。
      //   这里只 save + pushSettings（不走 setSetting），免得真去切模型。
      const savedModel = cfg().model;
      configStore.save({ model: 'spine:__settingcheck_stale__/not-here.skel' });
      pushSettings();
      await sleep(300);
      const dStale = await dom();
      const staleOn = dStale ? dStale.modelItems.filter((m) => m.on) : [];
      check('模型选择失联时，「当前」标记退回内置角色（顶部和清单说一样的话）',
        dStale && staleOn.length === 1 && staleOn[0].id === ''
          && dStale.modelLabel === '内置角色',
        dStale
          ? `标记=${staleOn.length} id=${JSON.stringify(staleOn[0] && staleOn[0].id)} / 顶部=${dStale.modelLabel}`
          : '读不到');
      configStore.save({ model: savedModel });
      pushSettings();
      await sleep(300);

      await setSearch('zzzz没有这个');
      await sleep(250);
      const dM2 = await dom();
      const hasEmpty = await run("!!document.querySelector('#modelList .mempty')", false);
      check('搜不到时清单是空的，而且给出「没找到」提示（不是一片白）',
        dM2 && dM2.modelItems.length === 0 && hasEmpty === true,
        dM2 ? `${dM2.modelItems.length} 行 / 提示=${hasEmpty}` : '读不到');

      // 拿当前这个模型的名字搜一次，必须能搜回来
      const probe = String((settingsState().modelLabel || '')).slice(0, 2);
      if (probe) {
        await setSearch(probe);
        await sleep(250);
        const dM3 = await dom();
        check(`按名字搜「${probe}」能搜到东西`,
          dM3 && dM3.modelItems.some((m) => String(m.name).indexOf(probe) >= 0),
          dM3 ? `命中 ${dM3.modelItems.length} 条` : '读不到');
      }

      // Esc 只收清单，不关窗（两段式，跟待办面板的菜单一致）
      await run("(() => { const e = document.getElementById('modelSearch');"
        + " e.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); return true; })()");
      await sleep(250);
      const dM4 = await dom();
      check('清单里按 Esc 先收清单，窗口还在',
        dM4 && dM4.modelsOpen === false && winAlive(settingsWin) && settingsWin.isVisible(),
        dM4 ? `modelsOpen=${dM4.modelsOpen}` : '读不到');

      // ⑧ 动作按钮
      const playBefore = sfxPlayCount;
      await click('#btnTestSfx');
      await sleep(500);
      check('点「试听」真的派了一次到点提示音（不是只弹个 toast）',
        sfxPlayCount === playBefore + 1 && lastSfxName === 'reminder',
        `sfxPlayCount ${playBefore}→${sfxPlayCount} / lastSfxName=${lastSfxName}`);

      // 「回到屏幕中央」：这是"把桌宠整个拖到屏幕外"的唯一退路，
      // ★ v2.8.0 重构菜单时它差点被漏掉（两边都没落着），所以必须有一条断言守着。
      //   验法：先把窗口挪到屏幕外，再点面板上的按钮，位置必须回到所在屏的 workArea 里。
      const originPos = win.getPosition();
      const waC = screen.getDisplayNearestPoint({ x: originPos[0], y: originPos[1] }).workArea;
      win.setPosition(waC.x + waC.width + 400, waC.y + 200);
      await sleep(200);
      const away = win.getPosition();
      check('（前置）桌宠已经被挪到屏幕外了',
        away[0] > waC.x + waC.width, `x=${away[0]} 屏右界=${waC.x + waC.width}`);
      await click('#btnRecenter');
      await sleep(400);
      const back = win.getBounds();
      const waBack = screen.getDisplayNearestPoint({
        x: Math.round(back.x + back.width / 2),
        y: Math.round(back.y + back.height / 2),
      }).workArea;
      check('点「回中央」能把拖到屏幕外的桌宠捞回来',
        back.x >= waBack.x && back.x + back.width <= waBack.x + waBack.width,
        `落回 x=${back.x}..${back.x + back.width} 屏 ${waBack.x}..${waBack.x + waBack.width}`);

      // 「恢复默认大小」：先造一个自定义尺寸，看按钮从灰变亮，点完再变灰
      configStore.save({ todoSize: { w: 420, h: 520 } });
      pushSettings();
      await sleep(300);
      const dR1 = await dom();
      check('有自定义尺寸时「恢复默认大小」是可点的',
        dR1 && dR1.resetDisabled === false, dR1 ? `disabled=${dR1.resetDisabled}` : '读不到');
      await click('#btnResetTodoSize');
      await sleep(350);
      check('点完 config 里的 todoSize 清空了', cfg().todoSize == null,
        JSON.stringify(cfg().todoSize));
      const dR2 = await dom();
      check('清空之后按钮立刻置灰（不让人以为还能再点一次）',
        dR2 && dR2.resetDisabled === true, dR2 ? `disabled=${dR2.resetDisabled}` : '读不到');

      // ⑨ 两个入口说一样的话
      //
      // ★ 这就是 v2.8.0 最重要的那条契约：配置只有 setter 能写，
      //   菜单的 click 和面板的 IPC 都调同一批函数。这一段要能抓出
      //   "有一侧自己写了一遍 configStore.save" 的回归。
      const atStart = cfg().alwaysOnTop !== false;
      const menuIt = buildMenu().items.find((i) => i.label === '始终置顶');
      check('一级菜单里还留着「始终置顶」（高频项留在菜单上，不逼人开面板）',
        !!menuIt && menuIt.type === 'checkbox',
        menuIt ? `type=${menuIt.type}` : '菜单里没有这一项');

      /**
       * ★ 为什么这里不能"真的点一下菜单项"：
       *   这一版 Electron 把 `MenuItem.click` 做成了**原生包装** ——
       *   打印出来是 `function () { [native code] }`，原型上只有
       *   `getDefaultRoleAccelerator`。我们传进模板的 JS 回调被存在内部，
       *   只能用真正的菜单去触发（`menu.popup()` 得真人点）。
       *   所以 `it.click(it)` / `it.click(it, win, e)` 都**没有异常、也没有效果** ——
       *   第一次跑这套自检时就吃了三红（config 一动不动）。
       *
       * ★ 那怎么验"两个入口一致"？拆成两条真正能抓回归的断言：
       *   ① 菜单那一侧的 click 体就是一句 `setPetAlwaysOnTop(item.checked)`，
       *      所以直接调这个 setter —— 断言**面板跟着变**。
       *      这条抓的是"改了配置忘了通知面板"（原来的 broadcast 只发给桌宠窗口，
       *      面板开着时就停在老值上，用户以为没改成功）。本轮就是这么发现的。
       *   ② 面板改 → 菜单重建后 checked 必须一致。
       *      这条抓的是"面板改了没 refreshTrayMenu"。
       *   两条合起来，才等于"两边说一样的话"。
       */
      setPetAlwaysOnTop(!atStart);      // ← 菜单那一侧的唯一一句话
      await sleep(350);
      check('从菜单改 → config 跟着变',
        (cfg().alwaysOnTop !== false) === !atStart, `config=${cfg().alwaysOnTop}`);
      const dMenu = await dom();
      check('从菜单改 → 面板跟着变（broadcast 里要推给面板，不然面板会停在老值上）',
        dMenu && dMenu.alwaysOnTop === !atStart,
        dMenu ? `面板=${dMenu.alwaysOnTop}` : '读不到');
      check('从菜单改 → 窗口真的跟着变',
        win.isAlwaysOnTop() === !atStart, `win.isAlwaysOnTop()=${win.isAlwaysOnTop()}`);

      // 反过来：面板改 → 菜单重建后勾选必须一致
      await click('#swAlwaysOnTop');
      await sleep(350);
      const rebuilt = buildMenu().items.find((i) => i.label === '始终置顶');
      check('从面板改 → 菜单重建后勾选状态一致（refreshTrayMenu 被调到了）',
        rebuilt && rebuilt.checked === (cfg().alwaysOnTop !== false),
        `菜单勾=${rebuilt && rebuilt.checked} / config=${cfg().alwaysOnTop}`);
      check('绕一圈之后回到开跑前的值', (cfg().alwaysOnTop !== false) === atStart,
        `config=${cfg().alwaysOnTop}`);

      // ⑩ 关掉再开：值不丢，窗不多
      const snap = {
        scale: cfg().scale,
        opacity: cfg().opacity,
        quietMode: cfg().quietMode,
        hourlyChime: cfg().hourlyChime,
      };
      const nBefore = BrowserWindow.getAllWindows().length;
      closeSettings();
      await sleep(700);
      check('关掉之后窗口对象确实没了（closed 里有清引用，不然会泄漏单例）',
        settingsWin === null || !winAlive(settingsWin));
      check('关掉之后窗口数少了 1', BrowserWindow.getAllWindows().length === nBefore - 1,
        `${nBefore} → ${BrowserWindow.getAllWindows().length}`);

      openSettings();
      for (let i = 0; i < 60 && !(settingsWin && settingsWin.isVisible()); i++) await sleep(100);
      await sleep(700);
      const dRe = await dom();
      check('重开之后能拿到状态（新窗口也接了 settingsRequest）', !!dRe);
      if (dRe) {
        check('重开之后值都还在（不是一片默认白板）',
          dRe.scale === Math.round(snap.scale * 100)
          && dRe.opacity === Math.round(snap.opacity * 100)
          && dRe.quietMode === snap.quietMode
          && dRe.hourlyChime === snap.hourlyChime,
          `大小=${dRe.scale}% 透明=${dRe.opacity}% 勿扰=${dRe.quietMode} 报时=${dRe.hourlyChime}`);
      }
      check('重开只多出 1 个窗口（没有偷偷再建一个）',
        BrowserWindow.getAllWindows().length === nBefore,
        `${nBefore} → ${BrowserWindow.getAllWindows().length}`);

      // ---------------------------------------------------------------- ⑭ 主题色（v2.9.5）
      // 验的是「运行时真的换了」，不是「配置里写了个字符串」：
      //   config → settingsState → 面板分段高亮 / data-theme
      //   → 计算出来的 --accent → 主窗口 data-theme，几层都要对得上。
      // ★ 尤其要读**计算后**的 CSS 变量：只验 data-theme 的话，
      //   变体块忘了插也照样能过，颜色却还是琥珀。
      const THEME_ACCENT = {
        amber: '#e0a54a', blue: '#5b9cf8', teal: '#4bc5a8', violet: '#b18cf0',
      };
      const panelTheme = () => run(
        'document.documentElement.getAttribute("data-theme")', null);
      const panelAccent = () => run(
        'getComputedStyle(document.documentElement).getPropertyValue("--accent").trim()', null);
      const winTheme = () => safeExecWin(win,
        'document.documentElement.getAttribute("data-theme")', null);

      check('默认是琥珀（v2.9.4 的视觉基准，不换色就不该变样）',
        configStore.DEFAULTS.theme === 'amber');
      check('主题白名单就是那四个', PET_THEMES.join(',') === 'amber,blue,teal,violet');

      for (const t of PET_THEMES) {
        setSetting('theme', t);
        await sleep(140);
        const d = await dom();
        const pt = await panelTheme();
        const wt = await winTheme();
        const ac = await panelAccent();
        check(`[主题 ${t}] config 与 settingsState 回读一致`,
          cfg().theme === t && settingsState().theme === t);
        check(`[主题 ${t}] 面板分段高亮 + data-theme 跟着走`,
          !!d && d.theme === t && d.dataTheme === t && pt === t,
          d ? `${d.theme}/${d.dataTheme}/${pt}` : 'null');
        check(`[主题 ${t}] --accent 计算值真的换了`,
          ac === THEME_ACCENT[t] && !!d && d.accentColor === THEME_ACCENT[t],
          String(ac));
        check(`[主题 ${t}] 主窗口同步（广播覆盖所有窗口）`, wt === t, String(wt));
      }

      // 点面板上的**真实按钮**验 UI 接线，不是直接调 setter
      await click('#segTheme button[data-v="teal"]');
      await sleep(140);
      check('点「青绿」按钮 → config 真的改了', cfg().theme === 'teal');
      check('点「青绿」按钮 → 面板回读一致', (await dom()).theme === 'teal');

      // 非法值必须收敛，不能把 data-theme 写成一个没人认识的词
      setSetting('theme', '__not_a_theme__');
      await sleep(140);
      check('非法主题退回 amber 且 --accent 不丢',
        cfg().theme === 'amber' && (await panelTheme()) === 'amber'
        && (await panelAccent()) === THEME_ACCENT.amber);

      // 别让自检把用户桌面留成蓝色
      const restoreTheme = PET_THEMES.includes(orig.theme) ? orig.theme : 'amber';
      setSetting('theme', restoreTheme);
      await sleep(140);
      check('主题已还原成自检前的值', cfg().theme === restoreTheme);

      // ---------------------------------------------------------------- ⑮ 外观材质（v2.9.6）
      // 材质与强调色是**正交**的两维：3 档 surface × 4 档 theme = 12 种。
      // 除了验「切得动」，更要验「换材质不丢强调色 / 换色不丢材质」。
      // 同样读计算后的 CSS 变量 —— 只验 data-surface 的话，
      // 变体块忘了插也照样能过，界面却还是深色。
      const SURFACE_SOLID = {
        dark:    'rgba(24, 32, 44, 0.97)',
        acrylic: 'rgba(246, 249, 255, 0.94)',
        glass:   'rgba(14, 22, 36, 0.68)',
      };
      const SURFACE_FG = {
        dark: '#eef4fb', acrylic: '#1b2735', glass: '#f4f9ff',
      };
      const SURFACE_FILTER = {
        dark: 'none', acrylic: 'blur(18px) saturate(1.5)', glass: 'blur(26px) saturate(1.8)',
      };
      const panelSurface = () => run(
        'document.documentElement.getAttribute("data-surface")', null);
      const panelSolid = () => run(
        'getComputedStyle(document.documentElement).getPropertyValue("--surface-solid").trim()', null);
      const winSurface = () => safeExecWin(win,
        'document.documentElement.getAttribute("data-surface")', null);
      const winSolid = () => safeExecWin(win,
        'getComputedStyle(document.documentElement).getPropertyValue("--surface-solid").trim()', null);

      check('默认材质是深色（v2.9.4/2.9.5 视觉基准，老用户升级不变样）',
        configStore.DEFAULTS.surface === 'dark');
      check('材质白名单就是那三档', SURFACES.join(',') === 'dark,acrylic,glass');
      check('两个维度自由组合共 12 种',
        PET_THEMES.length * SURFACES.length === 12);

      for (const s of SURFACES) {
        setSetting('surface', s);
        await sleep(140);
        const d = await dom();
        const ps = await panelSurface();
        const ws = await winSurface();
        const solid = await panelSolid();
        check(`[材质 ${s}] config 与 settingsState 回读一致`,
          cfg().surface === s && settingsState().surface === s);
        check(`[材质 ${s}] 面板分段高亮 + data-surface 跟着走`,
          !!d && d.surface === s && d.dataSurface === s && ps === s,
          d ? `${d.surface}/${d.dataSurface}/${ps}` : 'null');
        check(`[材质 ${s}] --surface-solid / --fg 计算值真的换了`,
          solid === SURFACE_SOLID[s] && !!d && d.surfaceSolid === SURFACE_SOLID[s]
          && d.fgColor === SURFACE_FG[s],
          `${solid} / ${d && d.fgColor}`);
        check(`[材质 ${s}] backdrop-filter 档位正确（纯 CSS 视觉模拟）`,
          !!d && d.glassFilter === SURFACE_FILTER[s], d ? d.glassFilter : 'null');
        // ★ v2.9.7 回归断言：卡片铺满一个**矩形**透明窗口，外阴影画到圆角外
        //   就会被窗口边界裁成四个直角暗印（向下偏移时下面两角最明显）。
        //   把 --hi 里的 rgba(...) 先抹成占位符再按逗号切层，逐层验 inset。
        const hiLayers = ((d && d.hiValue) || '')
          .replace(/\([^)]*\)/g, '()').split(',')
          .map((x) => x.trim()).filter(Boolean);
        check(`[材质 ${s}] --hi 全是内阴影（外阴影会留直角暗印）`,
          hiLayers.length > 0 && hiLayers.every((x) => x.startsWith('inset')),
          d ? String(d.hiValue).slice(0, 110) : 'null');
        check(`[材质 ${s}] 主窗口同步（广播覆盖所有窗口）`,
          ws === s && (await winSolid()) === SURFACE_SOLID[s], String(ws));
      }

      // 正交性 ①：换材质不能把已选的强调色冲掉
      setSetting('theme', 'violet');
      await sleep(140);
      for (const s of SURFACES) {
        setSetting('surface', s);
        await sleep(120);
        const d = await dom();
        check(`[组合 violet × ${s}] 换材质不丢强调色`,
          cfg().theme === 'violet' && !!d && d.theme === 'violet'
          && d.accentColor === THEME_ACCENT.violet && d.surface === s);
      }
      // 正交性 ②：换强调色不能把已选的材质冲掉
      setSetting('surface', 'glass');
      await sleep(140);
      for (const t of PET_THEMES) {
        setSetting('theme', t);
        await sleep(120);
        const d = await dom();
        check(`[组合 ${t} × glass] 换色不丢材质`,
          cfg().surface === 'glass' && !!d && d.surface === 'glass'
          && d.dataSurface === 'glass' && d.theme === t);
      }

      // 点面板上的**真实按钮**验 UI 接线，不是直接调 setter
      await click('#segSurface button[data-v="acrylic"]');
      await sleep(140);
      check('点「亚克力」按钮 → config 真的改了', cfg().surface === 'acrylic');
      check('点「亚克力」按钮 → 面板回读一致', (await dom()).surface === 'acrylic');

      // 非法值必须收敛，不能把 data-surface 写成一个没人认识的词
      setSetting('surface', '__not_a_surface__');
      await sleep(140);
      check('非法材质退回 dark 且 --surface-solid 不丢',
        cfg().surface === 'dark' && (await panelSurface()) === 'dark'
        && (await panelSolid()) === SURFACE_SOLID.dark);

      // 别让自检把用户桌面留成「紫藤 + 玻璃」。
      // 主题段已还原过一次 theme，这里两个维度一起还原（正交组合又改过 theme）。
      const restoreSurface = SURFACES.includes(orig.surface) ? orig.surface : 'dark';
      setSetting('surface', restoreSurface);
      setSetting('theme', restoreTheme);
      await sleep(140);
      check('外观两维都已还原成自检前的值',
        cfg().surface === restoreSurface && cfg().theme === restoreTheme,
        `${cfg().theme} / ${cfg().surface}`);

      // ------------------------------------------------ v2.10.0 自定义提示音
      /**
       * ★ 只碰自己造的 `__sfxcheck__*` 临时文件，收尾逐个删掉；
       *   用户 sounds/ 里已有的文件一个都不动。
       * ★ 开头先把用户原本的 sfxCustom 在**配置里**挂起（不删文件），
       *   这样后面的 clearSfxFile() 看到的 old 一定是 null，
       *   绝不会把用户的音频当成测试文件删掉。
       */
      const savedCustom = cfg().sfxCustom ? JSON.stringify(cfg().sfxCustom) : null;
      const savedVol = typeof cfg().sfxVolume === 'number' ? cfg().sfxVolume : 1;
      configStore.save({
        sfxCustom: { reminder: null, done: null, hourly: null },
        sfxVolume: 1,
      });
      pushSfxSounds();
      pushSettings();
      await sleep(180);

      // ★ v2.11.0：自检临时音频别写进 ROOT/.tmp —— 打包后 ROOT 落在只读的
      //   app.asar 里，mkdirSync 会失败，--settingcheck 的自定义音那一段
      //   在**安装版**里会连报 10 条假红（产品功能没事：导入走 soundsDir()）。
      //   改用系统临时目录，源码版 / 安装版都能写，收尾照样逐个删干净。
      const SFX_SRC = path.join(app.getPath('temp'), 'deskpet-sfxcheck');
      const mkTinyWav = (freq) => {
        const sr = 8000, n = sr / 20;               // 0.05 秒，够 decodeAudioData 认出来
        const b = Buffer.alloc(44 + n * 2);
        b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4);
        b.write('WAVE', 8); b.write('fmt ', 12);
        b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20);
        b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24);
        b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32);
        b.writeUInt16LE(16, 34); b.write('data', 36);
        b.writeUInt32LE(n * 2, 40);
        for (let i = 0; i < n; i++) {
          b.writeInt16LE(Math.round(Math.sin(2 * Math.PI * freq * i / sr) * 9000), 44 + i * 2);
        }
        return b;
      };
      const srcBeep = path.join(SFX_SRC, '__sfxcheck_beep.wav');
      const srcTone = path.join(SFX_SRC, '__sfxcheck_tone.wav');
      const srcBad = path.join(SFX_SRC, '__sfxcheck_bad.exe');
      const srcBig = path.join(SFX_SRC, '__sfxcheck_big.wav');
      try {
        fs.mkdirSync(SFX_SRC, { recursive: true });
        fs.writeFileSync(srcBeep, mkTinyWav(440));
        fs.writeFileSync(srcTone, mkTinyWav(660));
        fs.writeFileSync(srcBad, 'not an audio file');
        const fd = fs.openSync(srcBig, 'w');
        fs.ftruncateSync(fd, 15 * 1024 * 1024 + 1);
        fs.closeSync(fd);
      } catch (err) {
        console.log('[settingcheck] 造测试音频失败: ' + err.message);
      }
      const madeSrc = fs.existsSync(srcBeep) && fs.existsSync(srcBig);
      const SFX_TEST_NAMES = [
        '__sfxcheck_beep.wav', '__sfxcheck_beep-2.wav', '__sfxcheck_tone.wav',
      ];
      const cleanSfxArtifacts = () => {
        for (const n of SFX_TEST_NAMES) {
          try { fs.rmSync(path.join(soundsDir(), n), { force: true }); } catch { }
        }
        for (const p of [srcBeep, srcTone, srcBad, srcBig]) {
          try { fs.rmSync(p, { force: true }); } catch { }
        }
      };

      // ① 结构与留空时的默认外观
      const dA = await dom();
      check('自检钩子把自定义提示音的五种状态都读出来了',
        dA && typeof dA.sfxVolume === 'number' && !!dA.sfxCustom && !!dA.sfxStatus
          && !!dA.sfxDescs && Array.isArray(dA.sfxButtons));
      check('三个事件各有「选择 / 试听 / 清除」（共 9 颗按钮）',
        dA && dA.sfxButtons.length === 9
          && ['reminder', 'done', 'hourly'].every((ev) =>
            ['pick', 'preview', 'clear'].every((a) =>
              dA.sfxButtons.some((x) => x.ev === ev && x.act === a))));
      check('留空时三行都写「内置…」，清除按钮全置灰',
        dA && ['reminder', 'done', 'hourly'].every((ev) => /内置/.test(dA.sfxDescs[ev]))
          && dA.sfxButtons.filter((x) => x.act === 'clear').every((x) => x.disabled));
      check('留空时主进程状态是 builtin × 3',
        Object.values(sfxStatus()).every((s) => s === 'builtin'));

      // ② 音量：config / 面板 / 主进程读值三处一致，且真实拖滑块也落库
      setSetting('sfxVolume', 0.35);
      await sleep(150);
      const dV = await dom();
      check('音量 0.35 → config 0.35 / 面板 35%',
        Math.abs(cfg().sfxVolume - 0.35) < 1e-6 && dV && dV.sfxVolume === 35
          && dV.sfxVolumeText === '35%');
      setSetting('sfxVolume', 2); await sleep(130);
      check('音量超过 1 收敛成 1',
        cfg().sfxVolume === 1 && (await dom()).sfxVolumeText === '100%');
      setSetting('sfxVolume', -3); await sleep(130);
      check('音量小于 0 收敛成 0',
        cfg().sfxVolume === 0 && (await dom()).sfxVolumeText === '0%');
      setSetting('sfxVolume', 'oops'); await sleep(130);
      check('非法音量收敛成默认 1', cfg().sfxVolume === 1 && sfxVolume() === 1);
      await run(`(() => { const e = document.getElementById('sfxVolume');
        e.value = '60'; e.dispatchEvent(new Event('input'));
        e.dispatchEvent(new Event('change')); return true; })()`);
      await sleep(180);
      check('拖滑块（input + change）真的把 0.6 写回 config',
        Math.abs(cfg().sfxVolume - 0.6) < 1e-6);
      check('松手后面板回读也是 60%，主进程 sfxVolume() 一致',
        (await dom()).sfxVolumeText === '60%' && Math.abs(sfxVolume() - 0.6) < 1e-6);

      // ③ 真实导入：复制 / 白名单 / 配置只存纯文件名 / 面板回读
      check('自检临时音频造出来了', madeSrc);
      const r1 = installSfxFile('done', srcBeep);
      await sleep(200);
      check('导入成功并返回了落盘文件名',
        r1.ok === true && r1.name === '__sfxcheck_beep.wav', r1.message);
      check('配置里存的是纯文件名（不带用户原路径）',
        cfg().sfxCustom.done === '__sfxcheck_beep.wav'
          && path.basename(cfg().sfxCustom.done) === cfg().sfxCustom.done);
      check('文件真的复制进了 sounds/',
        fs.existsSync(path.join(soundsDir(), '__sfxcheck_beep.wav')));
      check('sfxStatus 变 custom，另两个仍是 builtin',
        sfxStatus().done === 'custom' && sfxStatus().reminder === 'builtin'
          && sfxStatus().hourly === 'builtin');
      const dI = await dom();
      check('面板文案写「已设置：文件名」',
        dI && /已设置：__sfxcheck_beep\.wav/.test(dI.sfxDescs.done));
      check('done 的清除按钮亮起，另两个仍置灰',
        dI && dI.sfxButtons.find((x) => x.ev === 'done' && x.act === 'clear').disabled === false
          && dI.sfxButtons.filter((x) => x.ev !== 'done' && x.act === 'clear')
            .every((x) => x.disabled));
      const payload = loadSfxPayload();
      check('推给渲染层的载荷带 base64 数据，且只带设了的那个事件',
        !!payload.done && payload.done.name === '__sfxcheck_beep.wav'
          && payload.done.data.length > 100 && !payload.reminder && !payload.hourly);

      // ④ 各种坏输入都不能把配置写坏
      const rBad = installSfxFile('hourly', srcBad);
      check('非白名单扩展名被拒，配置不变', rBad.ok === false && !cfg().sfxCustom.hourly);
      const rBig = installSfxFile('hourly', srcBig);
      check('超过 15MB 被拒，配置不变', rBig.ok === false && !cfg().sfxCustom.hourly);
      check('不认识的事件被拒', installSfxFile('__nope__', srcBeep).ok === false);
      configStore.save({ sfxCustom: { ...cfg().sfxCustom, reminder: '../evil.wav' } });
      check('配置被手改成 ../ 逃逸路径时收敛成 null',
        sfxCustomMap().reminder === null && sfxStatus().reminder === 'builtin');
      configStore.save({ sfxCustom: { ...cfg().sfxCustom, reminder: null } });

      // ⑤ 同名冲突自动改名，清除只删没人引用的文件
      const r2 = installSfxFile('hourly', srcBeep);
      check('同名文件给第二个事件用会自动改名 -2',
        r2.ok === true && r2.name === '__sfxcheck_beep-2.wav'
          && cfg().sfxCustom.hourly === '__sfxcheck_beep-2.wav'
          && cfg().sfxCustom.done === '__sfxcheck_beep.wav', r2.message);
      clearSfxFile('done');
      await sleep(180);
      check('清除后配置回 null', cfg().sfxCustom.done === null);
      check('清除后没人引用的文件被删掉',
        !fs.existsSync(path.join(soundsDir(), '__sfxcheck_beep.wav')));
      check('还被 hourly 引用的 -2 文件没被误删',
        fs.existsSync(path.join(soundsDir(), '__sfxcheck_beep-2.wav')));
      const dC = await dom();
      check('清除后面板文案回内置、按钮重新置灰',
        dC && /内置/.test(dC.sfxDescs.done)
          && dC.sfxButtons.find((x) => x.ev === 'done' && x.act === 'clear').disabled === true);

      // ⑥ 试听：按钮真的按事件分派，主进程状态如实回报
      const pBefore = sfxPlayCount;
      settingsAction('testSfx', 'hourly');
      check('试听可指定事件（派发 hourly 而不是默认 reminder）',
        sfxPlayCount === pBefore + 1 && lastSfxName === 'hourly');
      check('主进程记下了正在试听哪个事件',
        sfxPreview.playing === true && sfxPreview.event === 'hourly');
      settingsAction('stopSfx');
      await sleep(150);
      check('「停止」把试听状态复位', sfxPreview.playing === false);
      const p2 = sfxPlayCount;
      await click('button[data-sfx="done"][data-act="preview"]');
      await sleep(150);
      check('点 done 行的「试听」真的派发了 done',
        sfxPlayCount === p2 + 1 && lastSfxName === 'done');
      settingsAction('stopSfx');
      await sleep(150);
      await click('button[data-sfx="hourly"][data-act="clear"]');
      await sleep(180);
      check('点「清除」按钮真的清掉了 hourly（不是只改界面）',
        cfg().sfxCustom.hourly === null && sfxStatus().hourly === 'builtin');

      // ⑦ 状态注入验 render：不依赖真实音频什么时候播完
      pushSettings({ sfxPlaying: true, sfxPreviewEvent: 'hourly' });
      await sleep(160);
      const dP = await dom();
      check('试听中只有 hourly 那行写「停止」并高亮，另两行还是「试听」',
        dP && dP.sfxButtons.find((x) => x.ev === 'hourly' && x.act === 'preview').text === '停止'
          && dP.sfxButtons.find((x) => x.ev === 'hourly' && x.act === 'preview').on === true
          && dP.sfxButtons.filter((x) => x.ev !== 'hourly' && x.act === 'preview')
            .every((x) => x.text === '试听' && !x.on));
      check('试听 hourly 时老试听按钮保持「试听」',
        (await run(`document.getElementById('btnTestSfx').textContent.trim()`, '')) === '试听');
      pushSettings({ sfxPlaying: true, sfxPreviewEvent: 'reminder' });
      await sleep(160);
      check('试听 reminder 时老试听按钮也变成「停止」（两个入口说一样的话）',
        (await run(`document.getElementById('btnTestSfx').textContent.trim()`, '')) === '停止');
      pushSettings();
      await sleep(160);
      const dQ = await dom();
      check('复位后所有试听按钮都回到「试听」',
        dQ && dQ.sfxButtons.filter((x) => x.act === 'preview')
          .every((x) => x.text === '试听' && !x.on));

      // ⑧ v2.11.0 番茄钟：面板里的三行控件确实画出来了，且读的是主进程状态
      const dPomo = await dom();
      const sPomo = settingsState();
      check('设置面板有番茄钟状态快照',
        dPomo && dPomo.pomodoro && typeof dPomo.pomodoro.rounds === 'number');
      check('四个数字框与白名单收敛后的偏好一致',
        dPomo && dPomo.pomoFocus === sPomo.pomodoro.focusMin
        && dPomo.pomoBreak === sPomo.pomodoro.breakMin
        && dPomo.pomoLong === sPomo.pomodoro.longMin
        && dPomo.pomoRounds === sPomo.pomodoro.rounds);
      check('番茄钟没把五组撑成六组',
        dPomo && JSON.stringify(dPomo.groups)
          === JSON.stringify(['形象', '行为', '不挡事', '待办面板', '系统']));
      check('未开始时「开始 / 停止」按钮状态自洽',
        dPomo && (sPomo.pomodoro.running
          ? dPomo.pomoToggleText === '暂停' && !dPomo.pomoStopDisabled
          : dPomo.pomoToggleText === '开始' && dPomo.pomoStopDisabled));
      check('番茄钟说明行不是空的',
        dPomo && typeof dPomo.pomoDesc === 'string' && dPomo.pomoDesc.length > 4);
      // 面板点「开始」→ 真起；再点「停止」→ 真停（不是乐观更新）
      if (!sPomo.pomodoro.running) {
        await run(`(() => { document.getElementById('btnPomoToggle').click(); return true; })()`);
        await sleep(250);
        check('面板点「开始」真的启动了番茄钟', settingsState().pomodoro.running === true);
        const dRunPomo = await dom();
        check('启动后按钮等主进程回读再变成「暂停」',
          dRunPomo && dRunPomo.pomoToggleText === '暂停' && dRunPomo.pomoStopDisabled === false);
        await run(`(() => { document.getElementById('btnPomoStop').click(); return true; })()`);
        await sleep(250);
        check('面板点「停止」真的停了', settingsState().pomodoro.running === false);
        clearNotices();
      } else {
        check('面板番茄钟起停（本次已在运行，跳过以免打断用户）', true);
      }

      // ⑩-a v2.12.0：日期时钟胶囊的面板控件
      // ⑩-b v2.12.0：日期时钟胶囊的设置面板控件读的是真实状态 --------------
      const dClock = await dom();
      check('时钟胶囊四项控件都画出来了',
        !!dClock && typeof dClock.clockTemplate === 'string'
          && Number.isFinite(dClock.clockOpacity)
          && Number.isFinite(dClock.clockFontSize)
          && /^#[0-9a-fA-F]{6}$/.test(dClock.clockColor),
        dClock ? JSON.stringify({
          tpl: dClock.clockTemplate, op: dClock.clockOpacity,
          fs: dClock.clockFontSize, color: dClock.clockColor,
        }) : 'n/a');
      const sClock = settingsState();
      check('面板回读的时钟配置等于主进程白名单结果',
        !!dClock && dClock.clockEnabled === !!sClock.clockPill.enabled
          && dClock.clockLocked === !!sClock.clockPill.locked
          && dClock.clockTemplate === sClock.clockPill.template
          && dClock.clockOpacity === sClock.clockPill.opacity
          && dClock.clockFontSize === sClock.clockPill.fontSize
          && dClock.clockColor === sClock.clockPill.color,
        sClock ? JSON.stringify(sClock.clockPill) : 'n/a');
      // 改一项，面板要跟着主进程回读变（不做乐观更新）
      await run(`(() => { const e = document.getElementById('clockFontSize');`
        + ` e.value = '24'; e.dispatchEvent(new Event('change')); return true; })()`);
      await sleep(280);
      const dClock2 = await dom();
      check('锁定开关与说明文字都在，且跟着开关状态变',
        !!dClock && typeof dClock.clockLocked === 'boolean'
          && typeof dClock.clockLockDesc === 'string'
          && dClock.clockLockDesc.length > 2,
        dClock ? dClock.clockLockDesc : 'n/a');
      check('面板改字号，主进程收敛后回写到控件',
        !!dClock2 && dClock2.clockFontSize === 24 && settingsState().clockPill.fontSize === 24,
        dClock2 ? String(dClock2.clockFontSize) : 'n/a');

      // ⑩ v2.11.1：状态回执跟点击互动同一个位置、同一套皮 --------------------
      //
      // 用户原话「开关某项功能，桌宠下面会提示功能启用关闭，把这个做到上面吧，
      // 和互动点击一样的位置和展现方式」。所以既验位置（角色头顶上方、
      // 不再贴窗口底部），也验版式（圆角 / 字号 / 内边距 / 背景 / 尖角
      // 逐项一致），还验两条消息不会叠在同一个位置。
      // ★ 前面几段可能把气泡开关 / 勿扰拨过，先拨回默认，否则 say() 会被
      //   自己的规则挡掉，这里的"没弹"就成了假红。配置最后按 rawCfg 原文还原。
      configStore.save({ bubbleEnabled: true, quietMode: 'off', quietUntil: 0 });
      broadcast();
      await sleep(220);
      const fb = () => safeExecWin(win,
        'window.__feedbackDebug ? window.__feedbackDebug() : null', null);
      toast('自检：功能已开启');
      await sleep(320);
      const f1 = await fb();
      check('状态回执弹出来了（不是只写进调试变量）',
        !!f1 && f1.toast.shown === true && f1.toast.text === '自检：功能已开启',
        f1 ? `shown=${f1.toast.shown} text=${f1.toast.text}` : 'n/a');
      check('状态回执在角色头顶上方（不再是桌宠脚下）',
        !!f1 && !!f1.hitbox && f1.toast.rectBottom <= f1.hitbox.y + 1,
        f1 ? `回执底=${f1.toast.rectBottom} / 角色顶=${f1.hitbox && f1.hitbox.y}` : 'n/a');
      check('两种消息钉在同一个 bottom 上',
        !!f1 && f1.toast.bottom === f1.bubble.bottom && parseFloat(f1.toast.bottom) > 0,
        f1 ? `toast=${f1.toast.bottom} bubble=${f1.bubble.bottom}` : 'n/a');
      check('状态回执不再贴在窗口底部（不是 8px 那种固定值）',
        !!f1 && parseFloat(f1.toast.bottom) > 8,
        f1 ? `bottom=${f1.toast.bottom}` : 'n/a');
      check('状态回执和对话气泡是同一套皮（圆角/字号/内边距/背景/尖角）',
        !!f1 && f1.toast.radius === f1.bubble.radius
          && f1.toast.fontSize === f1.bubble.fontSize
          && f1.toast.padding === f1.bubble.padding
          && f1.toast.background === f1.bubble.background
          && f1.toast.tailBorderBottom === f1.bubble.tailBorderBottom,
        f1 ? JSON.stringify({
          radius: [f1.bubble.radius, f1.toast.radius],
          fontSize: [f1.bubble.fontSize, f1.toast.fontSize],
          padding: [f1.bubble.padding, f1.toast.padding],
          background: [f1.bubble.background, f1.toast.background],
          tail: [f1.bubble.tailBorderBottom, f1.toast.tailBorderBottom],
        }) : 'n/a');
      // 点击互动那一路：气泡顶上来，状态回执要让位（同一位置只留一条）
      win.webContents.send('pet:say', { kind: 'chat', text: '自检：点了一下' });
      await sleep(320);
      const f2 = await fb();
      check('点击互动的气泡也在头顶，且跟状态回执同一个位置',
        !!f2 && f2.bubble.shown === true && f2.bubble.text === '自检：点了一下'
          && f2.bubble.bottom === f1.toast.bottom,
        f2 ? `shown=${f2.bubble.shown} bottom=${f2.bubble.bottom}` : 'n/a');
      check('同一个位置只留最新一条：气泡起来时状态回执收掉了',
        !!f2 && f2.toast.shown === false,
        f2 ? `toast.shown=${f2.toast.shown}` : 'n/a');

      // ⑨ 还原：配置、渲染层缓存、磁盘临时文件，一个都不留
      cleanSfxArtifacts();
      configStore.save({
        sfxCustom: savedCustom ? JSON.parse(savedCustom) : null,
        sfxVolume: savedVol,
      });
      pushSfxSounds();
      pushSettings();
      await sleep(180);
      const dZ = await dom();
      const sZ = settingsState();
      check('收尾把用户的自定义音 / 音量原样还原，面板回读一致',
        dZ && JSON.stringify(dZ.sfxCustom) === JSON.stringify(sZ.sfxCustom)
          && Math.abs(dZ.sfxVolume - sZ.sfxVolume * 100) < 1
          && Math.abs(cfg().sfxVolume - savedVol) < 1e-6);
      check('自检造的临时音频和 sounds/ 副本都清干净了',
        ![srcBeep, srcTone, srcBad, srcBig].some((p) => fs.existsSync(p))
          && !SFX_TEST_NAMES.some((n) => fs.existsSync(path.join(soundsDir(), n))));

      // ---------------------------------------------------------------- 收尾
      closeSettings();
      await sleep(300);
      // 按原文写回，一个字都不改 —— 面板改了 19 项，逐字段还原迟早漏
      try {
        if (rawCfg !== null) fs.writeFileSync(cfgPath, rawCfg, 'utf8');
        else fs.rmSync(cfgPath, { force: true });
      } catch (err) {
        console.log('[settingcheck] 配置还原失败: ' + err.message);
      }

      console.log(`[settingcheck] 结果: ${pass} 过 / ${fail} 不过 ` + (fail === 0 ? '✓' : '✗'));
      app.exit(fail === 0 ? 0 : 1);
    }, 3200);
  }

  // 调试：--clockcheck 单独验「日期时钟胶囊」（v2.12.0）。
  //
  // ★ 重点不是"窗口建出来了没有"，而是**五条线对得上**：
  //   模板解析 / 配置白名单 / 真实 DOM / 位置落盘 / 常驻不受桌宠和全屏影响。
  // ★ 配置按原文写回，跟其它自检同一套纪律。
  if (process.argv.includes('--clockcheck')) {
    setTimeout(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      let pass = 0;
      let fail = 0;
      const check = (name, ok, detail = '') => {
        console.log(`[clockcheck] ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
        ok ? pass++ : fail++;
      };
      const cfgPath = configStore.configPath();
      let rawCfg = null;
      try { rawCfg = fs.readFileSync(cfgPath, 'utf8'); } catch { rawCfg = null; }

      // ① 模板解析：固定日期，避免"今天"让断言随日历飘
      const d = new Date(2026, 10, 24, 9, 5, 3);   // 2026-11-24 周二
      check('模板占位符全量替换',
        clockText('{yyyy}-{MM}-{dd} {周} {HH}:{mm}:{ss}', d) === '2026-11-24 周二 09:05:03',
        clockText('{yyyy}-{MM}-{dd} {周} {HH}:{mm}:{ss}', d));
      check('单位数占位符不补零 / 12 小时制 / 上下午',
        clockText('{M}/{d} {h}:{m}:{s} {ampm}', d) === '11/24 9:5:3 上午',
        clockText('{M}/{d} {h}:{m}:{s} {ampm}', d));
      check('固定文字与未知占位符原样保留（不吞字、不炸）',
        clockText('摸鱼时间 {HH}:{mm} {unknown}', d) === '摸鱼时间 09:05 {unknown}',
        clockText('摸鱼时间 {HH}:{mm} {unknown}', d));
      check('空模板 / 非字符串走默认模板渲染',
        clockText('   ', d) === clockText(CLOCK_DEFAULT_TPL, d)
          && clockText(null, d) === clockText(CLOCK_DEFAULT_TPL, d),
        clockText('   ', d));

      // ② 白名单收敛
      configStore.save({
        clockPillTemplate: 'x'.repeat(200), clockPillOpacity: 999,
        clockPillFontSize: 999, clockPillColor: 'bad',
      });
      check('超长模板回默认', clockTemplate() === CLOCK_DEFAULT_TPL,
        'len=' + clockTemplate().length);
      const look = clockLook();
      check('透明度 / 字号 / 颜色都夹回合法区间',
        look.opacity === 100 && look.fontSize === 40 && look.color === '#eef4fb',
        JSON.stringify(look));
      setClockLook('clockPillTemplate', 'y'.repeat(200));
      check('setter 把超长模板截到上限而不是回默认',
        configStore.load().clockPillTemplate.length === CLOCK_TPL_MAX);

      // ③ 真窗口 + 真 DOM
      // ★ 先解锁：位置 / 拖动断言必须在未锁定状态下做。
      //   用户现场可能就锁着（安装版实测 cx 差了 100px 的假红），
      //   锁态会在 ⑥-b 单独验，这里不能让它提前介入。
      //   配置最后按 rawCfg 原文还原，不动用户设置。
      configStore.save({ clockPillLocked: false });
      setClockPillEnabled(true);
      setClockLook('clockPillTemplate', '{HH}:{mm}:{ss}');
      setClockLook('clockPillOpacity', 50);
      setClockLook('clockPillFontSize', 20);
      setClockLook('clockPillColor', '#ff0000');
      await sleep(700);
      check('时钟胶囊窗口真的建出来了', !!clockPillWin && !clockPillWin.isDestroyed());
      check('窗口是置顶的（全屏也压得住）',
        !!clockPillWin && clockPillWin.isAlwaysOnTop() === true);
      const shape = () => safeExecWin(clockPillWin,
        'window.__clockShape ? window.__clockShape() : null', null);
      const s1 = await shape();
      check('渲染层读到了主进程推去的模板结果',
        !!s1 && /^\d{2}:\d{2}:\d{2}$/.test(s1.text), s1 ? s1.text : 'n/a');
      check('圆角拉满 = 药丸形',
        !!s1 && parseFloat(s1.radius) >= s1.h / 2 - 1,
        s1 ? `${s1.radius} / h=${s1.h}` : 'n/a');
      check('透明度 / 字号 / 颜色都落到真实 DOM',
        !!s1 && s1.background.includes('0.5') && s1.fontSize === '20px'
          && s1.color === 'rgb(255, 0, 0)',
        s1 ? JSON.stringify({ bg: s1.background, fs: s1.fontSize, c: s1.color }) : 'n/a');

      // ④ 独立常驻：藏桌宠不影响它
      const wasShown = win.isVisible();
      win.hide();
      await sleep(250);
      check('桌宠藏起来，时钟胶囊还在',
        !!clockPillWin && !clockPillWin.isDestroyed() && clockPillWin.isVisible());
      if (wasShown) win.showInactive();
      // 全屏让位只影响桌宠和提醒胶囊，这里没有调用 hideAllPills

      // ⑤ 位置落盘 + 重开复用
      const b0 = clockPillWin.getBounds();
      clockPillWin.setPosition(b0.x + 64, b0.y + 32);
      stopClockDrag(true);
      const saved = clockSavedPos();
      check('拖完的位置按中心点落盘',
        !!saved && Math.abs(saved.cx - (b0.x + 64 + b0.width / 2)) < 2,
        JSON.stringify(saved));
      setClockPillEnabled(false);
      await sleep(200);
      check('关掉后窗口销毁', !clockPillWin || clockPillWin.isDestroyed());
      setClockPillEnabled(true);
      await sleep(500);
      const b1 = clockPillWin && clockPillWin.getBounds();
      check('重开回到上次摆的位置（不是桌宠头顶）',
        !!b1 && Math.abs(b1.x + b1.width / 2 - saved.cx) < 3,
        b1 ? JSON.stringify(b1) : 'n/a');

      // ⑥ 外观实时生效，不必重开
      setClockLook('clockPillColor', '#00ff00');
      await sleep(300);
      const s2 = await shape();
      check('颜色改了立刻生效（不用重开窗口）',
        !!s2 && s2.color === 'rgb(0, 255, 0)', s2 ? s2.color : 'n/a');

      // ⑥-b v2.12.1：锁定位置 + 鼠标穿透 + 无文字阴影
      setClockPillLocked(true);
      await sleep(200);
      check('锁定后主进程穿透标记为真', clockMouseIgnored === true);
      const lockState = await safeExecWin(clockPillWin, 'window.__clockLocked', null);
      check('渲染层收到锁定态（光标不再提示可拖）', lockState === true, String(lockState));
      const bp = clockPillWin.getBounds();
      startClockDrag();
      await sleep(150);
      stopClockDrag(true);
      const ap = clockPillWin.getBounds();
      check('锁定后拖动完全无效，位置纹丝不动',
        bp.x === ap.x && bp.y === ap.y,
        `before=${bp.x},${bp.y} after=${ap.x},${ap.y}`);
      resizeClockPill({ width: 300, height: 64 });
      const rp = clockPillWin.getBounds();
      check('锁定时改字号也不自动挪位置（左上角不动）',
        rp.x === bp.x && rp.y === bp.y,
        `before=${bp.x},${bp.y} after=${rp.x},${rp.y}`);
      const s3 = await shape();
      check('文字上没有任何阴影',
        !!s3 && s3.textShadow === 'none', s3 ? String(s3.textShadow) : 'n/a');
      setClockPillLocked(false);
      await sleep(150);
      check('解锁后穿透关闭，可以重新拖动',
        clockMouseIgnored === false, String(clockMouseIgnored));

      // ⑦ 收尾
      setClockPillEnabled(false);
      await sleep(150);
      try {
        if (rawCfg !== null) fs.writeFileSync(cfgPath, rawCfg, 'utf8');
        else fs.rmSync(cfgPath, { force: true });
      } catch (err) {
        console.log('[clockcheck] 配置还原失败: ' + err.message);
      }
      console.log(`[clockcheck] 结果: ${pass} 过 / ${fail} 不过 ` + (fail === 0 ? '✓' : '✗'));
      app.exit(fail === 0 ? 0 : 1);
    }, 3200);
  }

  // 调试：--pomodorocheck 单独验「番茄钟 25/5」（v2.11.0）。
  //
  // ★ 重点不是"倒计时会不会走"，而是**五条线说一样的话**：
  //   状态机 / 常驻胶囊 / 托盘一级菜单 / 设置面板 / 桌宠陪坐姿态。
  //   任何一条只在自己那边对、其它地方没跟上，用户看到的就是自相矛盾的桌宠。
  // ★ 不真的等 25 分钟：pomoDebug().advance(Date.now()) 直接拨阶段，
  //   每次拨完立刻 clearNotices()，免得七八个通知窗排队挡住后面的验。
  // ★ 配置按原文写回，跟 settingcheck 一样的纪律。
  if (process.argv.includes('--pomodorocheck')) {
    setTimeout(async () => {
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      let pass = 0;
      let fail = 0;
      const check = (name, ok, detail = '') => {
        console.log(`[pomodorocheck] ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
        ok ? pass++ : fail++;
      };
      const cfgPath = configStore.configPath();
      let rawCfg = null;
      try { rawCfg = fs.readFileSync(cfgPath, 'utf8'); } catch { rawCfg = null; }

      const pet = (code, fb = null) => safeExecWin(win, code, fb);
      const pane = () => safeExecWin(settingsWin,
        'window.__settingsState ? window.__settingsState() : null', null);
      const paneRun = (code, fb = false) => safeExecWin(settingsWin, code, fb);
      const comp = () => pet('window.__companion || null', null);
      const mood = () => pet('window.__companionMood || null', null);
      const idleTalk = () => pet('window.__idleTalkOn ? window.__idleTalkOn() : null', null);

      clearNotices();
      stopPomodoro();
      // ★ 用户本人的配置可能本来就关着「空闲时自言自语」。那样
      //   「专注时自言自语被关掉」会白捡一个 true，等于没验。
      //   所以自检期间先把它打开并真实广播到渲染层，让后面的 false
      //   只能来自番茄钟的 quiet，而不是用户自己的偏好。
      configStore.save({
        pomoFocusMin: 25, pomoBreakMin: 5, pomoLongBreakMin: 15, pomoRounds: 4,
        idleTalk: true,
      });
      broadcast();
      await sleep(250);
      const itBefore = await idleTalk();
      check('自检前置：自言自语本来是开着的（后面的「关掉」才不是白捡）',
        itBefore === true, String(itBefore));

      // ── ① 配置白名单收敛 ──────────────────────────────────────────
      let c = pomoCfg();
      check('默认偏好 25/5/15 分钟 × 4 轮',
        c.focus === 25 && c.breakMin === 5 && c.longMin === 15 && c.rounds === 4,
        JSON.stringify(c));
      const CLAMP = [
        ['pomoFocusMin', 'focus', 0, 1], ['pomoFocusMin', 'focus', -7, 1],
        ['pomoFocusMin', 'focus', 9999, 180], ['pomoFocusMin', 'focus', 'abc', 25],
        ['pomoBreakMin', 'breakMin', 0, 1], ['pomoBreakMin', 'breakMin', 999, 60],
        ['pomoLongBreakMin', 'longMin', -1, 1], ['pomoLongBreakMin', 'longMin', 9999, 180],
        ['pomoRounds', 'rounds', 0, 1], ['pomoRounds', 'rounds', 99, 12],
      ];
      for (const [k, key, v, want] of CLAMP) {
        configStore.save({ [k]: v });
        const got = pomoCfg()[key];
        check(`配置 ${k}=${JSON.stringify(v)} 收敛到 ${want}`, got === want, String(got));
      }
      configStore.save({
        pomoFocusMin: 25, pomoBreakMin: 5, pomoLongBreakMin: 15, pomoRounds: 4,
      });
      const beforeBad = JSON.stringify(configStore.load());
      check('setPomoPref 拒绝白名单外的键', setPomoPref('pomoEvil', 1) === false
        && JSON.stringify(configStore.load()) === beforeBad);
      check('setPomoPref 只写这一个顶层标量，不抹掉其它字段',
        setPomoPref('pomoFocusMin', 30) === true
        && configStore.load().pomoFocusMin === 30
        && configStore.load().pomoRounds !== undefined);
      configStore.save({ pomoFocusMin: 25 });

      // ── ② 起停 / 暂停 / 继续 ──────────────────────────────────────
      check('初始状态是「未开始」',
        pomoState().phase === 'idle' && pomoState().running === false);
      check('未开始时胶囊不显示', pomoPillRecord(Date.now()) === null);
      check('托盘文案是「开始番茄钟」', /^开始番茄钟/.test(pomoMenuLabel()));
      check('托盘文案不带实时秒（菜单不每秒重建）',
        !/\d{1,2}:\d{2}/.test(pomoMenuLabel()), pomoMenuLabel());

      startPomodoro();
      clearNotices();
      await sleep(200);
      let s = pomoState();
      check('开始后进入第 1 轮专注',
        s.running && !s.paused && s.phase === 'focus' && s.round === 1);
      check('专注时长按配置 = 25 分钟',
        Math.abs(s.remainMs - 25 * 60000) < 5000, Math.round(s.remainMs / 1000) + 's');
      check('胶囊文案「专注 · 第 1/4 轮」',
        pomoPillText() === '专注 · 第 1/4 轮', pomoPillText());
      const rec = pomoPillRecord(Date.now());
      check('虚拟胶囊用固定 id 混进 pending',
        !!rec && rec.id === POMODORO_PILL_ID && rec.at > Date.now());
      updateTimerPill();
      await sleep(300);
      check('胶囊窗口真的建出来了（复用 pillWins）',
        pillWins.has(POMODORO_PILL_ID), 'winVisible=' + win.isVisible());
      check('托盘文案变成「暂停番茄钟」', /^暂停番茄钟/.test(pomoMenuLabel()));

      pausePomodoro();
      await sleep(220);
      const s1 = pomoState();
      await sleep(220);
      const s2 = pomoState();
      check('暂停后 remainMs 被冻结（两次读一模一样）',
        s1.paused && s1.remainMs === s2.remainMs, `${s1.remainMs} / ${s2.remainMs}`);
      check('暂停时胶囊文案带「已暂停」', pomoPillText().startsWith('已暂停 · '));
      check('托盘文案变成「继续番茄钟」', /^继续番茄钟/.test(pomoMenuLabel()));
      resumePomodoro();
      check('继续后取消暂停且剩余时间接近冻结值',
        !pomoState().paused && Math.abs(pomoState().remainMs - s1.remainMs) < 3000);

      // ── ③ 陪坐通道 ────────────────────────────────────────────────
      const c0 = await comp();
      check('专注时陪坐状态送到渲染层（active + quiet）',
        !!c0 && c0.active === true && c0.quiet === true && c0.phase === 'focus',
        JSON.stringify(c0));
      const capable = await pet('!!window.__companionCapable', false);
      const m0 = await mood();
      if (capable) {
        check('内置 Canvas 猫切到 companion 姿态', m0 === 'companion', String(m0));
      } else {
        check('非 Canvas 渲染器优雅跳过视觉姿态（只共享安静）',
          m0 === null || m0 === 'idle', String(m0));
      }
      const it0 = await idleTalk();
      check('专注时自言自语被关掉', it0 === false, String(it0));
      const r0 = pomoState();
      await sleep(320);
      const r1 = pomoState();
      check('remainMs 会随真实时间递减', r1.remainMs < r0.remainMs,
        `${Math.round(r0.remainMs / 1000)}s → ${Math.round(r1.remainMs / 1000)}s`);

      // ── ④ 一次 tick 推进 + 完整 4 轮循环 ─────────────────────────
      pomoDebug().setEndAt(Date.now() - 1);
      const moved = pomoTick(Date.now());
      clearNotices();
      check('pomoTick 到点会推进一个阶段（挂进 reminderTick 的那条线）',
        moved === true && pomoState().phase === 'short', pomoState().phase);
      check('第 1 轮专注结束进短休（不是长休）',
        pomoState().phase === 'short' && pomoState().round === 1);

      const seq = [];
      for (let i = 0; i < 7; i++) {
        pomoDebug().advance(Date.now());
        clearNotices();
        const q = pomoState();
        seq.push(q.phase + '#' + q.round);
      }
      const want = ['focus#2', 'short#2', 'focus#3', 'short#3', 'focus#4', 'long#4', 'done#4'];
      check('4 轮完整循环：focus→short ×3，第 4 轮后长休，再收工',
        JSON.stringify(seq) === JSON.stringify(want), JSON.stringify(seq));
      check('跑完后自动停（running=false）',
        pomoState().running === false && pomoState().phase === 'done');
      check('跑完后胶囊不再挂', pomoPillRecord(Date.now()) === null);
      check('跑完后胶囊文案不残留上一阶段',
        pomoPillText() === '收工啦', pomoPillText());
      check('跑完后托盘回到「开始番茄钟」', /^开始番茄钟/.test(pomoMenuLabel()));
      check('跑完后可以再开一轮（round 归 1）',
        startPomodoro() && pomoState().round === 1 && pomoState().phase === 'focus');
      clearNotices();

      // ── ⑤ 胶囊右键：只收显示，计时继续 ───────────────────────────
      dismissPill(POMODORO_PILL_ID);
      check('右键收起胶囊后计时继续跑',
        pomodoro.pillHidden === true && pomoState().running === true);
      check('收起后虚拟胶囊不再进 pending', pomoPillRecord(Date.now()) === null);
      updateTimerPill();
      await sleep(200);
      check('收起后胶囊窗口也被销毁', !pillWins.has(POMODORO_PILL_ID));
      startPomodoro();
      clearNotices();
      check('重新开始时胶囊自动回来',
        pomodoro.pillHidden === false && pomoPillRecord(Date.now()) !== null);

      // ── ⑥ 阶段切换时陪坐 / 安静跟着变 ────────────────────────────
      pomoDebug().advance(Date.now());   // focus → short
      clearNotices();
      await sleep(200);
      const c1 = await comp();
      check('短休时退出陪坐姿态、但仍保持安静',
        !!c1 && c1.active === false && c1.quiet === true && c1.phase === 'short',
        JSON.stringify(c1));
      if (capable) {
        const m1 = await mood();
        check('短休时 Canvas 猫回到 idle 表情', m1 === 'idle', String(m1));
      }
      pausePomodoro();
      await sleep(180);
      const c2 = await comp();
      check('暂停时安静解除（不假装还在陪坐）',
        !!c2 && c2.active === false && c2.quiet === false, JSON.stringify(c2));
      stopPomodoro();
      await sleep(180);
      const c3 = await comp();
      check('停止后陪坐与安静都解除',
        !!c3 && c3.active === false && c3.quiet === false && c3.phase === 'idle');
      const it3 = await idleTalk();
      check('停止后自言自语恢复原样', it3 === itBefore, `${itBefore} → ${it3}`);
      check('停止后重复停止是安全的无操作', stopPomodoro() === false);

      // ── ⑦ 设置面板 ────────────────────────────────────────────────
      closeSettings();
      await sleep(250);
      openSettings();
      for (let i = 0; i < 60 && !(settingsWin && settingsWin.isVisible()); i++) await sleep(100);
      await sleep(500);
      const d = await pane();
      const ss = settingsState();
      check('设置面板读到了 pomodoro 状态快照',
        !!d && !!d.pomodoro && typeof d.pomodoro.rounds === 'number');
      check('四个数字框与白名单收敛后的偏好一致',
        !!d && d.pomoFocus === ss.pomodoro.focusMin
        && d.pomoBreak === ss.pomodoro.breakMin
        && d.pomoLong === ss.pomodoro.longMin
        && d.pomoRounds === ss.pomodoro.rounds);
      check('番茄钟没把五组撑成六组',
        !!d && JSON.stringify(d.groups)
          === JSON.stringify(['形象', '行为', '不挡事', '待办面板', '系统']));
      check('未开始时按钮写「开始」且停止置灰',
        !!d && d.pomoToggleText === '开始' && d.pomoStopDisabled === true);
      check('番茄钟说明行不是空的',
        !!d && typeof d.pomoDesc === 'string' && d.pomoDesc.length > 4);

      await paneRun(`(() => { document.getElementById('btnPomoToggle').click(); return true; })()`);
      await sleep(320);
      clearNotices();
      const dRun = await pane();
      check('面板点「开始」真的启动（等主进程回读，不是乐观更新）',
        settingsState().pomodoro.running === true
        && !!dRun && dRun.pomoToggleText === '暂停' && dRun.pomoStopDisabled === false);

      await paneRun(`(() => { const e = document.getElementById('pomoFocus');`
        + ` e.value = '999'; e.dispatchEvent(new Event('change')); return true; })()`);
      await sleep(320);
      const dClamp = await pane();
      check('面板填 999 被夹到 180，界面跟着回读',
        !!dClamp && dClamp.pomoFocus === 180 && pomoCfg().focus === 180,
        `面板=${dClamp && dClamp.pomoFocus} / 收敛=${pomoCfg().focus}`);

      await paneRun(`(() => { document.getElementById('btnPomoStop').click(); return true; })()`);
      await sleep(320);
      const dStop = await pane();
      check('面板点「停止」真的停了',
        settingsState().pomodoro.running === false
        && !!dStop && dStop.pomoToggleText === '开始' && dStop.pomoStopDisabled === true);

      // ── ⑧ 复用既有约定 ────────────────────────────────────────────
      check('没有偷偷加第四种音效（阶段结束复用 reminder）',
        JSON.stringify(SFX_EVENTS) === JSON.stringify(['reminder', 'done', 'hourly']));
      check('运行态只放内存，没往配置里写阶段 / 剩余秒',
        !('pomoPhase' in configStore.load()) && !('pomoRemainMs' in configStore.load()));

      // ── 收尾：状态机、通知、面板、配置，一个都不留 ──────────────
      stopPomodoro();
      clearNotices();
      closeSettings();
      await sleep(250);
      try {
        if (rawCfg !== null) fs.writeFileSync(cfgPath, rawCfg, 'utf8');
        else fs.rmSync(cfgPath, { force: true });
      } catch (err) {
        console.log('[pomodorocheck] 配置还原失败: ' + err.message);
      }
      console.log(`[pomodorocheck] 结果: ${pass} 过 / ${fail} 不过 ` + (fail === 0 ? '✓' : '✗'));
      app.exit(fail === 0 ? 0 : 1);
    }, 3200);
  }

  // 调试：验证「不挡事三件套」—— 贴边吸附的算术、勿扰的三档时间规则、
  // 全屏检测进程到底起没起来。跑完会把配置和窗口位置还原。
  if (process.argv.includes('--calmcheck')) {
    setTimeout(async () => {
      const backup = configStore.load();
      const originBounds = win.getBounds();
      let pass = 0;
      let fail = 0;
      const check = (name, ok, detail = '') => {
        console.log(`[calmcheck] ${ok ? '✓' : '✗'} ${name}${detail ? ' — ' + detail : ''}`);
        ok ? pass++ : fail++;
      };

      // 1) 全屏检测进程
      //
      // ★ 用户把「全屏时自动隐藏」关掉时，这个进程**压根不会启动**（省资源），
      //   fsAvailable 会一直停在 null —— 那不是坏了。这里先临时打开把进程拉起来，
      //   测完按原样收回去；否则这条断言在"关着全屏隐藏"的机器上永远是红的。
      const fsWanted = configStore.load().hideOnFullscreen !== false;
      if (!fsWanted) {
        configStore.save({ hideOnFullscreen: true });
        startFullscreenWatch();
      }
      // PowerShell 冷启动 + 杀软拦截都要时间，只问一次等于赌它已经起来了 —— 改成轮询
      {
        const t0 = Date.now();
        while (fsAvailable === null && Date.now() - t0 < 6000) {
          await new Promise((r) => setTimeout(r, 120));
        }
      }
      check('全屏检测进程已就绪', fsAvailable === true,
        fsAvailable === false ? '起不来（PowerShell 被挡？）'
          : (fsAvailable === null ? '6 秒还没回话' : ''));

      // 2) 拖拽**没有任何边界限制**：可以把桌宠拖到屏幕外面去（用户明确要这个）
      const wa = screen.getDisplayMatching(originBounds).workArea;
      const hb = hitbox;
      check('渲染层已上报角色包围盒', !!(hb && hb.w > 0), JSON.stringify(hb));

      // ★ 用户很可能把位置锁上了（`locked`）。锁着时 `startDrag()` 第一行就返回，
      //   窗口一动不动 —— 这条用例就变成在测"锁生效了没"，而不是在测"有没有边界钳制"，
      //   报出来的"探出屏幕 -1232px"完全是误导（窗口宽度 616 对上 -1848 的原地位置）。
      //   所以测之前临时解锁，测完按原样锁回去。
      const wasLocked = configStore.load().locked === true;
      if (wasLocked) configStore.save({ locked: false });

      // 用真实的 startDrag → stopDrag 路径。拖拽轮询读的是光标位置，
      // 所以先把光标接口钉成一个可变的假光标，再把它"移动"到屏幕外。
      const realCursor = screen.getCursorScreenPoint;
      let fake = { x: wa.x + 300, y: wa.y + 300 };
      screen.getCursorScreenPoint = () => fake;
      win.setPosition(wa.x + 200, wa.y + 200);
      startDrag();
      fake = { x: wa.x + wa.width + 300, y: wa.y + wa.height + 200 };
      await new Promise((r) => setTimeout(r, 250));
      stopDrag(true);
      screen.getCursorScreenPoint = realCursor;
      const dragged = win.getBounds();
      const overhang = (dragged.x + dragged.width) - (wa.x + wa.width);
      check('可以整个拖到屏幕外（无边界钳制）', overhang > 200,
        `探出屏幕 ${overhang}px（拖前锁定=${wasLocked}，测时已临时解锁）`);
      if (wasLocked) configStore.save({ locked: true });

      // 3) 拖没了之后，「回到屏幕中央」能把它捞回来
      centerOnScreen();
      const centered = win.getBounds();
      // ★ 参照系要用**它落点所在那块屏**的 workArea。
      //   「回到屏幕中央」的实现是"回到窗口当前所在屏的中央"（centerOnScreen 里
      //   问的是 getDisplayNearestPoint），而上面这一步已经把它拖到另一块屏去了 ——
      //   还拿拖拽前那块屏的 wa 比，跨屏时就必然对不上（这条以前被"拖不动"掩盖了）。
      const waNow = screen.getDisplayNearestPoint({
        x: Math.round(centered.x + centered.width / 2),
        y: Math.round(centered.y + centered.height / 2),
      }).workArea;
      const hb3 = hitbox || hb;
      const charLeft = centered.x + Math.round(hb3.x);
      const charRight = charLeft + Math.round(hb3.w);
      check('回到屏幕中央能把角色放回屏内',
        charLeft >= waNow.x && charRight <= waNow.x + waNow.width,
        `角色 ${charLeft}..${charRight} 屏幕 ${waNow.x}..${waNow.x + waNow.width}`);

      // 4) 勿扰三档：主进程算的和渲染进程算的必须一致
      const modes = [
        ['off', { quietMode: 'off' }],
        ['work', { quietMode: 'work' }],
        ['night', { quietMode: 'night' }],
        ['temp 还剩 1 分钟', { quietMode: 'temp', quietUntil: Date.now() + 60000 }],
        ['temp 已过期', { quietMode: 'temp', quietUntil: Date.now() - 1000 }],
      ];
      for (const [name, patch] of modes) {
        configStore.save(patch);
        broadcast();
        await new Promise((r) => setTimeout(r, 150));
        let rendererSide = 'n/a';
        try {
          rendererSide = await safeExecWin(win, 'window.__quietNow()');
        } catch (err) {
          rendererSide = 'err:' + err.message;
        }
        const mainSide = quietNow();
        check(`勿扰一致性 ${name}`, mainSide === rendererSide,
          `主=${mainSide} 渲染=${rendererSide}`);
      }

      // 5) 点击穿透是**整体**的：光标压在角色身上，窗口也得放过鼠标
      //
      // ★ v2.5.1 之前穿透只管"角色以外的透明区域"，所以这类断言以前只能测到
      //   "空白处会穿"。现在整窗放行 —— 光标在角色正中间也必须穿过去，
      //   否则名不副实：用户以为点了不挡事，结果点到角色身上还是被拦住。
      //
      // ★ 这条**不许跳过**。桌宠可能正被全屏让位藏着（用户开着全屏视频时就是这样），
      //   藏着的时候看护逻辑整个不跑，断言自然测不出东西。
      //   老写法遇到这种情况直接 skip，于是这条最关键的断言在这台机器上从没真跑过。
      //   改成：先临时露个面，测完按原样藏回去。
      {
        const wasShown = win.isVisible();
        if (!wasShown) {
          win.showInactive();
          await new Promise((r) => setTimeout(r, 400));
        }
        const realCursor2 = screen.getCursorScreenPoint;
        const wasPassThrough = configStore.load().clickThrough === true;
        const box = hitbox || { x: 60, y: 60, w: 260, h: 390 };
        const b1 = win.getBounds();
        const cx = b1.x + Math.round(box.x + box.w / 2);
        const cy = b1.y + Math.round(box.y + box.h / 2);
        screen.getCursorScreenPoint = () => ({ x: cx, y: cy });

        configStore.save({ clickThrough: true });
        await new Promise((r) => setTimeout(r, 260));
        check('开着「点击穿透」时，光标压在角色正中间也放过鼠标',
          ignoreMouseState === true, `ignoreMouse=${ignoreMouseState}（期望 true）`);

        configStore.save({ clickThrough: false });
        await new Promise((r) => setTimeout(r, 260));
        check('关掉之后立刻恢复接收鼠标（不然点不动、拖不了）',
          ignoreMouseState === false, `ignoreMouse=${ignoreMouseState}（期望 false）`);

        // 用户本来就是开着的话要还回去 —— 测一遍不能顺手改掉人家的设置
        configStore.save({ clickThrough: wasPassThrough });
        screen.getCursorScreenPoint = realCursor2;
        if (!wasShown) win.hide();      // 本来是藏着的，还回藏着的状态
      }

      // 6) 真开一个全屏窗口，走完整链路（前台窗口 → 检测进程 → 藏起来）
      if (fsAvailable && fsState) {
        // 桌面上已经有别的全屏窗口（而且它正占着前台）。这时候再去抢前台是做不成的：
        // Windows 不允许后台进程随便 SetForegroundWindow，用例会假失败。直接跳过并说明。
        console.log('[calmcheck] – 跳过全屏往返用例：当前已有一个全屏窗口在前台，' +
          '没法稳定地模拟 Alt+Tab');
      } else if (fsAvailable) {
        // 测试窗口要当"全屏应用"，但 Windows 不允许后台进程随便抢前台 ——
        // 实测常常抢不到（用户自己的浏览器还开着呢），那这条用例就测了个寂寞。
        // 所以给测试窗口起个独一无二的标题，再用检测脚本报告的前台窗口标题来判断
        // "它到底有没有成为系统前台"。
        const probe = new BrowserWindow({
          fullscreen: true,
          frame: false,
          backgroundColor: '#101820',
          show: true,
        });
        probe.loadURL('data:text/html,<title>DeskPetProbe</title>' +
          '<body style="background:%23101820"></body>');
        probe.focus();
        await new Promise((r) => setTimeout(r, 2600)); // 检测进程 1.2s 一轮，留两轮

        const fgIsProbe = fsHistory.some((l) => l.includes('DeskPetProbe'));
        if (!fgIsProbe) {
          console.log('[calmcheck] – 跳过全屏用例：测试窗口没能成为系统前台窗口' +
            '（Windows 不允许后台进程抢前台）');
        } else {
          const hidWhenFs = !win.isVisible() && fsState === true;
          check('真全屏窗口 → 自动藏起来', hidWhenFs, `fsState=${fsState} 可见=${win.isVisible()}`);

          // Alt+Tab 往返：切走要放出来，切回来必须重新藏起来。
          // 这一段就是用户报的那个 bug，之前只测了"开全屏 / 关全屏"，没测中间来回切。
          const other = new BrowserWindow({ width: 620, height: 420, backgroundColor: '#22364a' });
          other.loadURL('data:text/html,<title>DeskPetOther</title>' +
            '<body style="background:%2322364a"></body>');
          other.show();
          other.focus();
          await new Promise((r) => setTimeout(r, 3000));

          if (!fsHistory.some((l) => l.includes('DeskPetOther'))) {
            console.log('[calmcheck] – 跳过 Alt+Tab 用例：系统没把前台交给测试窗口');
          } else {
            const shownWhenAway = win.isVisible() && fsState === false;
            check('切到别的窗口 → 放出来', shownWhenAway,
              `fsState=${fsState} 可见=${win.isVisible()}`);

            probe.focus();
            // ★ 不能"等 3 秒就断言"：检测脚本 1.2 秒一轮，而 Windows 对后台进程
            //   抢前台是有限制的 —— 前台压根没还回来时，桌宠当然不会藏，
            //   那测到的是 Windows 的脾气，不是这个功能。所以先确认前台真的回到
            //   全屏窗口，再轮询等它藏起来；前台没回来就跳过并说明。
            {
              const t0 = Date.now();
              while (!probe.isFocused() && Date.now() - t0 < 2500) {
                await new Promise((r) => setTimeout(r, 100));
              }
            }
            if (!probe.isFocused()) {
              console.log('[calmcheck] – 跳过「切回全屏」用例：系统没把前台还给全屏窗口');
            } else {
              const t0 = Date.now();
              while (!(fsState === true && !win.isVisible()) && Date.now() - t0 < 5000) {
                await new Promise((r) => setTimeout(r, 150));
              }
              check('切回全屏 → 再次藏起来', fsState === true && !win.isVisible(),
                `fsState=${fsState} 可见=${win.isVisible()}`);
            }
          }

          other.destroy();
          probe.destroy();
          await new Promise((r) => setTimeout(r, 2600));
          const backWhenExit = win.isVisible() && fsState === false;
          check('退出全屏 → 自动放回来', backWhenExit, `fsState=${fsState} 可见=${win.isVisible()}`);
        }
      }

      // 5c) 关键回归：桌宠被重新显示、并且抢到了前台时，不能把"底下还是全屏"判成
      //     "已经退出全屏"。这正是 Alt+Tab 切回游戏后不再隐藏的成因。
      if (fsAvailable && fsState && !win.isVisible()) {
        win.show(); // 显示并尝试拿焦点
        await new Promise((r) => setTimeout(r, 700));
        if (!win.isFocused()) {
          console.log('[calmcheck] – 跳过「桌宠抢到焦点」用例：系统没把前台交给我们');
        } else {
          // ★ 轮询而不是死等 2.7 秒：检测脚本 1.2 秒才走一轮，等两轮有时不够
          //   （实测三轮里会有一轮差那么一点点，报出 fsState=false 的假失败）。
          //   等不到还要分清"功能真的坏了"和"前台又被系统抢走了"—— 后者跳过并说明。
          const t0 = Date.now();
          while (fsState !== true && win.isFocused() && Date.now() - t0 < 6000) {
            await new Promise((r) => setTimeout(r, 150));
          }
          if (!win.isFocused()) {
            console.log('[calmcheck] – 跳过「桌宠抢到焦点」用例：前台中途被系统抢走了');
          } else {
            check('桌宠抢到焦点仍按底层窗口判全屏', fsState === true, `fsState=${fsState}`);
          }
        }
        win.hide();
        fsHidden = true;
      }

      // 7) 用户自己藏起来时，全屏让位不许把他顶出来
      userHidden = true;
      win.hide();
      fsHidden = false;
      setFullscreenState(true);
      await new Promise((r) => setTimeout(r, 300));
      const stayed = !win.isVisible();
      setFullscreenState(false);
      await new Promise((r) => setTimeout(r, 300));
      check('手动藏起后不被自动放出', stayed && !win.isVisible());
      userHidden = false;
      win.showInactive();

      // 8) 诊断报告要能生成（用户出问题时靠它把现场发过来）
      const report = buildFsDiagnosticsReport();
      check('诊断报告可生成',
        report.includes('hideOnFullscreen') && report.includes('== 显示器 ==') &&
        report.length > 300,
        report.length + ' 字符');

      // 9) 恢复现场：配置 + 位置都还原，别把用户摆好的地方弄乱
      configStore.save({
        quietMode: backup.quietMode || 'off',
        quietUntil: backup.quietUntil || 0,
        hideOnFullscreen: backup.hideOnFullscreen !== false,
        clickThrough: backup.clickThrough !== false,
        locked: backup.locked === true,
      });
      // 原来没开「全屏时自动隐藏」的话，检测进程也要收掉（别留一个白跑的 PowerShell）
      if (!fsWanted) stopFullscreenWatch();
      win.setBounds(originBounds);
      broadcast();

      // ★ v2.11.0：上面那次 save() 同样会把 DEFAULTS 新键带进用户配置，
      //   广播完再按启动时的原始字节写回。
      restoreRawConfig();
      console.log(`[calmcheck] 结果: ${pass} 过 / ${fail} 不过 ` + (fail === 0 ? '✓' : '✗'));
      app.exit(fail === 0 ? 0 : 1);
    }, 5200);
  }

  // 调试用：导出 canvas 快照 + 渲染进程状态，绕开 capturePage 的合成限制
  const shotMode = process.argv.includes('--shot') || process.argv.includes('--selftest')
    || process.argv.includes('--shotpage') || process.argv.includes('--noticeshot')
    || process.argv.includes('--screenshot') || process.argv.includes('--dlgscreen')
    || process.argv.includes('--shotdlg') || process.argv.includes('--pillshot')
    || process.argv.includes('--pilllive') || process.argv.includes('--dlglive')
    || process.argv.includes('--shotodo') || process.argv.includes('--shotsettings')
    || process.argv.includes('--clockshot');

  // 快照默认 2.8s 后拍；要看"更晚才发生的事"（比如空闲说话）可以 --shotdelay=7000
  const shotDelayArg = process.argv.find((a) => a.startsWith('--shotdelay='));
  const shotDelay = (() => {
    // 截「自定义提醒」/「小胶囊」时不用再截桌宠那张，否则它会先 app.exit 把人掐了
    if (process.argv.includes('--shotdlg')) return 999999;
    if (process.argv.includes('--pillshot')) return 999999;
    if (process.argv.includes('--pilllive')) return 999999;
    if (process.argv.includes('--dlglive')) return 999999;
    if (process.argv.includes('--shotodo')) return 999999;
    if (process.argv.includes('--shotsettings')) return 999999;
    if (!shotDelayArg) return 2800;
    const v = parseInt(shotDelayArg.split('=')[1], 10);
    return Number.isFinite(v) && v > 300 ? v : 2800;
  })();

  if (shotMode) {
    const out = path.join(debugDir(), 'debug-shot.png');

    // 调试：--say="文本" 让桌宠在截图前说这句话，用来看气泡长什么样
    // （走 chat 那一路 —— 报时和提醒现在弹的是通知窗，用 --noticeshot 看）
    const sayArg = process.argv.find((a) => a.startsWith('--say='));
    if (sayArg) {
      const text = sayArg.slice('--say='.length);
      setTimeout(() => {
        if (win && !win.isDestroyed()) {
          win.webContents.send('pet:say', { kind: 'chat', text });
        }
      }, 2000);
    }

    // 调试：--toast="文本" 弹一条桌宠状态回执（配 --shotpage 看它长什么样）
    // v2.11.1 起它也落在角色头顶，跟对话气泡是同一套版式。
    const toastArg = process.argv.find((a) => a.startsWith('--toast='));
    if (toastArg) {
      const t = toastArg.slice('--toast='.length);
      setTimeout(() => toast(t), 1800);
    }

    // 调试：--screenshot 截**整个屏幕**。
    // 想看通知窗在真实桌面上的位置（而不只是它自己的画面）时用。
    // 自己会先弹一条通知再截 —— 截的就是它落在桌面上的样子。
    if (process.argv.includes('--screenshot')) {
      setTimeout(async () => {
        try {
          showNotice({ kind: 'hourly', text: '十点整，看一眼表' });
          await new Promise((r) => setTimeout(r, 1400));
          const { desktopCapturer } = require('electron');
          const sources = await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: { width: 2560, height: 1440 },
          });
          const main = sources.find((s) => s.display_id === String(screen.getPrimaryDisplay().id))
            || sources[0];
          if (!main) throw new Error('没拿到屏幕源');
          fs.writeFileSync(path.join(debugDir(), 'debug-screen.png'), main.thumbnail.toPNG());
          console.log('[shot] 整屏图已保存: debug-screen.png');
        } catch (err) {
          console.error('[shot] 整屏截图失败: ' + err.message);
        }
        app.exit(0);
      }, 1500);
    }

    // 调试：--shotpage 截**整个窗口**（不是画布）。
    // 气泡和状态回执都是 DOM 元素，不在画布里，画布快照看不到它们 ——
    // 想看这两个长什么样、位置对不对，就得截整窗。
    if (process.argv.includes('--shotpage')) {
      setTimeout(async () => {
        try {
          const img = await win.capturePage();
          fs.writeFileSync(path.join(debugDir(), 'debug-page.png'), img.toPNG());
          console.log('[shot] 整窗图已保存: debug-page.png');
        } catch (err) {
          console.error('[shot] 整窗截图失败: ' + err.message);
        }
        app.exit(0);
      }, shotDelay);
    }

    // 调试：--clockshot 截日期时钟胶囊本体（配 --clocktpl / --clockop /
    //   --clockfs / --clockcolor 指定外观）。改过的配置由 exit 钩子按原文还原。
    if (process.argv.includes('--clockshot')) {
      setTimeout(async () => {
        try {
          const arg = (name, dflt) => {
            const a = process.argv.find((x) => x.startsWith('--' + name + '='));
            return a ? a.slice(name.length + 3) : dflt;
          };
          const patch = {
            clockPillEnabled: true,
            clockPillTemplate: arg('clocktpl', '{yyyy}年{M}月{d}日 {周} {HH}:{mm}:{ss}'),
            clockPillOpacity: Number(arg('clockop', '88')),
            clockPillFontSize: Number(arg('clockfs', '15')),
            clockPillColor: arg('clockcolor', '#eef4fb'),
          };
          configStore.save(patch);
          clockTick();
          await new Promise((r) => setTimeout(r, 1200));
          if (!clockPillWin || clockPillWin.isDestroyed()) {
            console.log('[shot] 时钟胶囊没开出来');
            app.exit(1);
            return;
          }
          const img = await clockPillWin.capturePage();
          fs.writeFileSync(path.join(debugDir(), 'debug-clock.png'), img.toPNG());
          const shape = await safeExecWin(clockPillWin,
            'window.__clockShape ? window.__clockShape() : null', null);
          console.log('[shot] 时钟胶囊图已保存: debug-clock.png');
          console.log('[shot] 时钟状态=' + JSON.stringify(shape));
        } catch (err) {
          console.error('[shot] 时钟截图失败: ' + err.message);
        }
        app.exit(0);
      }, 1000);
    }

    // 调试：--noticeshot 弹一条通知并把它截下来。
    // 通知窗是独立窗口，桌宠那边的截图截不到它，得单独截。
    if (process.argv.includes('--noticeshot')) {
      const textArg = process.argv.find((a) => a.startsWith('--noticetext='));
      const text = textArg ? textArg.slice('--noticetext='.length) : '十点整';
      // 类型也能指定：hourly（默认）/ reminder / info，看三种标签长什么样
      const kindArg = process.argv.find((a) => a.startsWith('--noticekind='));
      const kind = kindArg ? kindArg.slice('--noticekind='.length) : 'hourly';
      // 右端提示也能指定，用来看"多条合并"那条（hint=全部知道了）长什么样
      const hintArg = process.argv.find((a) => a.startsWith('--noticehint='));
      const hint = hintArg ? hintArg.slice('--noticehint='.length) : '';
      setTimeout(async () => {
        showNotice({ kind, text, hint });
        await new Promise((r) => setTimeout(r, 1600));
        try {
          if (!noticeWin || noticeWin.isDestroyed()) {
            console.log('[shot] 通知窗没开出来');
          } else {
            const img = await noticeWin.capturePage();
            fs.writeFileSync(path.join(debugDir(), 'debug-notice.png'), img.toPNG());
            const b = noticeWin.getBounds();
            console.log('[shot] 通知窗图已保存: debug-notice.png  bounds=' +
              JSON.stringify(b));
          }
        } catch (err) {
          console.error('[shot] 通知窗截图失败: ' + err.message);
        }
        app.exit(0);
      }, 1800);
    }

    // 调试：--dlglive 把「自定义提醒」窗口挂出来保持 12 秒（配合外部整屏截屏，
    // 确认它在真实桌面上四角没有直角暗印 —— capturePage 看不出来这个）
    if (process.argv.includes('--dlglive')) {
      setTimeout(() => {
        openReminderDialog();
        setTimeout(() => app.exit(0), 12000);
      }, 2600);
    }

    // 调试：--pilllive 把小胶囊挂出来**保持 12 秒**。
    // capturePage 只拿得到窗口自己的画面，看不到"合成到桌面上"的效果 ——
    // 四角有没有直角暗印、边缘有没有毛边，只有整屏截屏才能确认。
    if (process.argv.includes('--pilllive')) {
      setTimeout(() => {
        const pnArg = process.argv.find((a) => a.startsWith('--pillcount='));
        const n = Math.max(1, Math.min(6, Number(pnArg ? pnArg.split('=')[1] : 1) || 1));
        for (let i = 0; i < n; i++) {
          addReminderAt(Date.now() + (5 + i * 4) * 60 * 1000,
            i === 0 ? '五分钟喝水' : `第 ${i + 1} 条提醒`);
        }
        setTimeout(() => app.exit(0), 12000);
      }, 2600);
    }

    // 调试：--pillshot 把「倒计时小胶囊」单独截一张（临时设几条提醒让它们自己冒出来）
    if (process.argv.includes('--pillshot')) {
      setTimeout(async () => {
        // 文案可以用 --pilltext="…" 指定，方便看长文案时宽度撑到哪儿
        const ptArg = process.argv.find((a) => a.startsWith('--pilltext='));
        const pillText = ptArg ? ptArg.slice('--pilltext='.length) : '五分钟喝水';
        // --pillcount=N 一次挂 N 颗，用来看多颗堆叠的样子
        const pnArg = process.argv.find((a) => a.startsWith('--pillcount='));
        const n = Math.max(1, Math.min(6, Number(pnArg ? pnArg.split('=')[1] : 1) || 1));
        for (let i = 0; i < n; i++) {
          addReminderAt(Date.now() + (5 + i * 4) * 60 * 1000,
            i === 0 ? pillText : `第 ${i + 1} 条提醒`);
        }
        await new Promise((r) => setTimeout(r, 2200));
        const list = pillsNow();
        if (!list.length) {
          console.log('[shot] 小胶囊没出来');
          app.exit(1);
          return;
        }
        for (let i = 0; i < list.length; i++) {
          const rec = pillWins.get(list[i].id);
          if (!rec || !winAlive(rec.win)) continue;
          try {
            const img = await rec.win.capturePage();
            const name = i === 0 ? 'debug-pill.png' : `debug-pill-${i + 1}.png`;
            fs.writeFileSync(path.join(debugDir(), name), img.toPNG());
            console.log(`[shot] 小胶囊图已保存: ${name}  bounds=` +
              JSON.stringify(rec.win.getBounds()));
          } catch (err) {
            console.log('[shot] 小胶囊截图失败: ' + err.message);
          }
        }
        console.log('[shot] 一共 ' + list.length + ' 颗: ' + JSON.stringify(list));
        app.exit(0);
      }, 2600);
    }

    // 调试：--shotdlg 把「自定义提醒」窗口单独截一张
    if (process.argv.includes('--shotdlg')) {
      setTimeout(async () => {
        openReminderDialog();
        await new Promise((r) => setTimeout(r, 1200));
        if (!reminderDialog || reminderDialog.isDestroyed()) {
          console.log('[shot] 提醒窗口没开出来');
          app.exit(1);
          return;
        }
        try {
          // --dlgkind=daily|weekdays|weekly|monthly 先点一下那一档再拍，
          // 用来肉眼确认"每周"那排小圆片、"每月"那个号框有没有把窗口挤爆。
          const kindArg = process.argv.find((a) => a.startsWith('--dlgkind='));
          if (kindArg) {
            const kind = kindArg.split('=')[1];
            await safeExecWin(reminderDialog, 
              `(() => { const b = document.querySelector('.chip[data-kind="${kind}"]');`
              + ' if (b) b.click(); return true; })()');
            await new Promise((r) => setTimeout(r, 300));
          }
          // --dlgmin=30 先把分钟数填上；--dlgmode=clock 切到"按时刻"那一档。
          // 用来核对「不重复」两种填法的样子：分钟模式右边显示"→ 今天 15:30"，
          // 时钟模式换成时刻框、右边显示"→ 今天到点 / 明天到点"。
          const minArg = process.argv.find((a) => a.startsWith('--dlgmin='));
          if (minArg) {
            const v = parseInt(minArg.split('=')[1], 10);
            if (Number.isFinite(v) && v > 0) {
              await safeExecWin(reminderDialog, 
                `(() => { const m = document.getElementById('minutes');`
                + ` if (m) { m.value = '${v}'; m.dispatchEvent(new Event('input')); } return true; })()`);
              await new Promise((r) => setTimeout(r, 200));
            }
          }
          const modeArg = process.argv.find((a) => a.startsWith('--dlgmode='));
          if (modeArg) {
            const mode = modeArg.split('=')[1];
            if (mode === 'clock' || mode === 'min') {
              await safeExecWin(reminderDialog, 
                `(() => { const u = document.getElementById('unit');`
                + ` if (u) u.click(); return true; })()`);
              await new Promise((r) => setTimeout(r, 300));
            }
          }
          const img = await reminderDialog.capturePage();
          fs.writeFileSync(path.join(debugDir(), 'debug-dialog.png'), img.toPNG());
          console.log('[shot] 提醒窗口图已保存: debug-dialog.png  bounds=' +
            JSON.stringify(reminderDialog.getBounds()));
        } catch (err) {
          console.log('[shot] 提醒窗口截图失败: ' + err.message);
        }
        app.exit(0);
      }, 2600);
    }

    // 调试：--shotodo 塞几条样例待办，把「待办面板」单独截一张。
    // 面板是全透明的窗，拍出来是透明底，看的时候要垫个底色。
    if (process.argv.includes('--shotodo')) {
      setTimeout(async () => {
        const now = Date.now();
        // --todoempty 不塞样例，用来看空状态
        configStore.save({
          hourlyEnabled: false,
          reminders: process.argv.includes('--todoempty') ? [] : [
            { id: 'demo1', at: now + 4 * 60000, text: '三点半跟客户对一下包装方案' },
            { id: 'demo2', at: now + 47 * 60000, text: '喝水' },
            { id: 'demo3', at: now + 3 * 3600000, text: '交周报', repeat: { kind: 'daily' } },
            {
              id: 'demo4', at: now + 5 * 3600000, text: '起来走动',
              repeat: { kind: 'every', everyMin: 30, times: 5 },
            },
            {
              id: 'demo5', at: now + 26 * 3600000, text: '危包证续期',
              repeat: { kind: 'monthly', days: [15] },
            },
            // 按「到点 09:00」设的一次性提醒（v2.2.0 新增的那种填法）
            // at 要跟 onceClock 对得上，不然图上会出现"09:00 到点"但时间不是 09:00
            {
              id: 'demo6',
              at: (() => {
                const d = new Date();
                let t = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 9, 0, 0, 0);
                if (t.getTime() <= now) t = new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, 9, 0, 0, 0);
                return t.getTime();
              })(),
              text: '到点开会',
              onceClock: '09:00',
            },
          ],
        });
        // 调试：--todosize=620x700 把面板按指定尺寸打开，看"拖大之后长什么样"
        const sizeArg = process.argv.find((a) => a.startsWith('--todosize='));
        if (sizeArg) {
          const m = /^(\d+)x(\d+)$/i.exec(sizeArg.slice('--todosize='.length));
          if (m) configStore.save({ todoSize: { w: +m[1], h: +m[2] } });
          else configStore.save({ todoSize: null });
        }
        openTodoPanel();
        await new Promise((r) => setTimeout(r, 1600));
        if (!todoPanel || todoPanel.isDestroyed()) {
          console.log('[shot] 待办面板没开出来');
          app.exit(1);
          return;
        }
        try {
          // --tomenu 顺手把第一行的红点菜单点开，拍一张"菜单长什么样"
          if (process.argv.includes('--tomenu')) {
            await safeExecWin(todoPanel, 
              "(() => { const b = document.querySelector('.row .more');"
              + ' if (b) b.click(); return true; })()');
            await new Promise((r) => setTimeout(r, 250));
          }
          const img = await todoPanel.capturePage();
          const out = path.join(debugDir(), '.tmp', 'icons', 'todo-panel.png');
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.writeFileSync(out, img.toPNG());
          console.log(`[shot] 待办面板图已保存: ${out}  bounds=` +
            JSON.stringify(todoPanel.getBounds()));
        } catch (err) {
          console.log('[shot] 待办面板截图失败: ' + err.message);
        }
        app.exit(0);
      }, 2600);
    }

    // 调试：--shotsettings 单独拍一张「设置面板」（v2.8.0）。
    // 面板同样走透明底，看图时要垫个底色。
    if (process.argv.includes('--shotsettings')) {
      setTimeout(async () => {
        openSettings();
        await new Promise((r) => setTimeout(r, 1600));
        if (!settingsWin || settingsWin.isDestroyed()) {
          console.log('[shot] 设置面板没开出来');
          app.exit(1);
          return;
        }
        // ★ v2.11.0：--pomodemo 让文档图拍到「番茄钟正在跑」的真实状态，
        //   而不是永远一张「未开始」。走真的 startPomodoro()，面板和胶囊
        //   都靠 afterPomoChange() 自己刷，截图不另造一份假 UI。
        if (process.argv.includes('--pomodemo')) {
          startPomodoro();
          clearNotices();          // 开局那条通知别挡着（截的是面板自己）
          updateTimerPill();
          await new Promise((r) => setTimeout(r, 900));
        }
        try {
          // --modelopen 顺手把形象清单展开（看搜索框和长列表的样子）
          if (process.argv.includes('--modelopen')) {
            await safeExecWin(settingsWin,
              "(() => { const b = document.getElementById('modelBtn');"
              + ' if (b) b.click(); return true; })()');
            await new Promise((r) => setTimeout(r, 350));
          }
          // --settingsscroll=420 滚到某个位置（看下面那几组）
          const scArg = process.argv.find((a) => a.startsWith('--settingsscroll='));
          if (scArg) {
            const v = parseInt(scArg.split('=')[1], 10) || 0;
            await safeExecWin(settingsWin,
              `(() => { document.getElementById('body').scrollTop = ${v}; return true; })()`);
            await new Promise((r) => setTimeout(r, 250));
          }
          const img = await settingsWin.capturePage();
          const out = path.join(debugDir(), '.tmp', 'icons', 'settings-panel.png');
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.writeFileSync(out, img.toPNG());
          console.log(`[shot] 设置面板图已保存: ${out}  bounds=` +
            JSON.stringify(settingsWin.getBounds()));
          // ★ v2.11.0：同一趟把番茄钟胶囊也截下来，两张图出自同一个现场，
          //   不会出现「面板说第 1 轮、胶囊说第 2 轮」的对不上。
          if (process.argv.includes('--pomodemo')) {
            const rec = pillWins.get(POMODORO_PILL_ID);
            if (rec && winAlive(rec.win)) {
              const pimg = await rec.win.capturePage();
              const pout = path.join(debugDir(), '.tmp', 'icons', 'pomodoro-pill.png');
              fs.writeFileSync(pout, pimg.toPNG());
              console.log(`[shot] 番茄钟胶囊图已保存: ${pout}  bounds=` +
                JSON.stringify(rec.win.getBounds()));
            } else {
              console.log('[shot] 番茄钟胶囊没挂上（桌宠可能被全屏让位藏了）');
            }
          }
        } catch (err) {
          console.log('[shot] 设置面板截图失败: ' + err.message);
        }
        app.exit(0);
      }, 2600);
    }

    // 调试：--dlgscreen 截**整个屏幕**并且把「自定义提醒」窗口摆上去 ——
    // 用来肉眼确认它跟通知窗落在同一个位置、同一个胶囊风格。
    if (process.argv.includes('--dlgscreen')) {
      setTimeout(async () => {
        try {
          openReminderDialog();
          await new Promise((r) => setTimeout(r, 1400));
          const { desktopCapturer } = require('electron');
          const sources = await desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: { width: 2560, height: 1440 },
          });
          const main = sources.find((s) => s.display_id === String(screen.getPrimaryDisplay().id))
            || sources[0];
          if (!main) throw new Error('没拿到屏幕源');
          fs.writeFileSync(path.join(debugDir(), 'debug-screen.png'), main.thumbnail.toPNG());
          console.log('[shot] 整屏图已保存: debug-screen.png');
        } catch (err) {
          console.error('[shot] 整屏截图失败: ' + err.message);
        }
        app.exit(0);
      }, 1500);
    }

    ipcMain.once('pet:snapshot-data', (_e, payload) => {
      try {
        const dataUrl = typeof payload === 'string' ? payload : payload.img;
        const b64 = String(dataUrl).split(',')[1] || '';
        fs.writeFileSync(out, Buffer.from(b64, 'base64'));
        console.log('[shot] 图已保存: ' + out);
        if (payload && typeof payload === 'object') {
          console.log('[shot] 状态: bubble=' + JSON.stringify(payload.bubble) +
            ' shown=' + payload.bubbleShown +
            ' mood=' + payload.mood +
            ' mouseInside=' + payload.mouseInside);
          if (payload.toast) {
            console.log('[shot] 提示条=' + JSON.stringify(payload.toast) +
              ' shown=' + payload.toastShown);
          }
          console.log('[shot] hitbox=' + JSON.stringify(payload.hitbox));
        }
      } catch (err) {
        console.error('[shot] 写入失败:', err.message);
      }
      app.exit(0);
    });

    // 自测：向渲染进程注入一次点击，验证事件链路是否通
    if (process.argv.includes('--selftest')) {
      setTimeout(() => {
        const b = hitbox || { x: 60, y: 60, w: 260, h: 390 };
        const tx = Math.round(b.x + b.w / 2);
        const ty = Math.round(b.y + b.h * 0.32);
        console.log('[selftest] 注入点击 @', tx, ty);

        win.webContents.sendInputEvent({ type: 'mouseMove', x: tx, y: ty });
        win.webContents.sendInputEvent({ type: 'mouseDown', x: tx, y: ty, button: 'left', clickCount: 1 });
        setTimeout(() => {
          win.webContents.sendInputEvent({ type: 'mouseUp', x: tx, y: ty, button: 'left', clickCount: 1 });
        }, 90);

        setTimeout(() => {
          if (win && !win.isDestroyed()) win.webContents.send('pet:take-snapshot');
        }, 800);
      }, 3000);
    } else {
      setTimeout(() => {
        // 截通知窗 / 整屏的时候不用再截桌宠那张，否则它会先 app.exit 把人掐了
        if (process.argv.includes('--noticeshot')) return;
        if (process.argv.includes('--screenshot')) return;
        if (process.argv.includes('--dlgscreen')) return;
        if (win && !win.isDestroyed()) win.webContents.send('pet:take-snapshot');
      }, shotDelay);
    }

    setTimeout(() => {
      console.log('[shot] 超时，渲染进程没有响应');
      app.exit(1);
    }, Math.max(16000, shotDelay + 4000));
  }
}

/**
 * 把窗口重新顶回最上层。
 *
 * Windows 的"置顶"不是一个绝对层级，而是 topmost 这一带里的相对顺序 —— 任务栏自己
 * 也是 topmost 窗口。所以任何一次 setSize / setIgnoreMouseEvents 之类的调用只要动了
 * z 序，任务栏就会盖到桌宠上面（表现就是"点一下它掉到任务栏后面去了"）。
 *
 * 唯一的解法是动手之后再声明一次 topmost：setAlwaysOnTop 内部就是
 * SetWindowPos(HWND_TOPMOST)，会把它抬回 topmost 带的最上面。
 * moveTop 再补一次，确保不被同带里的其他置顶窗口压住。
 */
function raiseTop() {
  if (!winAlive(win)) return;
  if (menuOpen) return; // 菜单开着的时候别抢到菜单上面去
  if (!configStore.load().alwaysOnTop) return;
  try {
    if (!win.isVisible()) return;
    win.setAlwaysOnTop(true, 'screen-saver');
    win.moveTop();
  } catch {
    // 窗口正在被销毁 —— 置顶不上了就算了，别把它变成一个 uncaughtException
    return;
  }
  if (process.argv.includes('--top-dbg')) console.log('[top] raise');
}

// ---------------------------------------------------------------- 拖拽
/**
 * 告诉渲染层"正在拖拽"，让渲染层冻结排版。
 *
 * 为什么要主进程来通知，而不是渲染层自己判断：
 * 拖拽有三条入口 —— 鼠标拖、菜单触发、调试脚本模拟。主进程是唯一知道
 * "拖拽已经开始了"的地方，从这里发一条消息，三条路径就统一了。
 * 渲染层收到后把舞台尺寸钉死、并跳过 resize 事件里的重新排版。
 */
function sendDragging(on) {
  if (!safeSend(win, 'pet:dragging', !!on)) {
    // 窗口没了就算了 —— 拖到一半窗口被关掉是常事
  }
}

function stopDrag(savePosition = true) {
  if (dragTimer) {
    clearInterval(dragTimer);
    dragTimer = null;
  }
  // 解冻尺寸：松手后尺寸可能被系统改过，这里恢复"可以写尺寸"的状态
  dragFreezeSize = false;
  sendDragging(false);
  if (!winAlive(win)) return;
  try {
    // 停手时再按一次，清掉最后一 tick 漂出来的 1～2px
    restoreSoon();
    if (savePosition) {
      const [x, y] = win.getPosition();
      configStore.save({ windowPos: { x, y } });
    }
    // 拖拽全程都在 setPosition，收手时把 topmost 重新声明一次
    raiseTop();
    // 小胶囊跟着桌宠走：松手后立刻对齐（拖的过程中每秒会跟一次，滞后最多 1 秒）
    updateTimerPill();
  } catch {
    // 窗口正在被销毁 —— 收尾动作做不了就算了
  }
}

/**
 * 把桌宠挪回所在屏幕的中间。
 *
 * 有了这个是因为拖拽不再有任何边界限制（见 startDrag 里的说明）——
 * 完全拖出屏幕外的话，桌宠就找不回来了，托盘里的「显示/隐藏」也只管可见不管位置。
 * 这个菜单项就是那个"找回来"的兜底。
 */
function centerOnScreen() {
  if (!winAlive(win)) return;
  try {
    const b = win.getBounds();
    const wa = screen.getDisplayNearestPoint({
      x: Math.round(b.x + b.width / 2),
      y: Math.round(b.y + b.height / 2),
    }).workArea;
    const x = Math.round(wa.x + (wa.width - b.width) / 2);
    const y = Math.round(wa.y + (wa.height - b.height) / 2);
    win.setPosition(x, y);
    configStore.save({ windowPos: { x, y } });
  } catch {
    // 窗口正在被销毁 —— 挪不动就算了
    return;
  }
  restoreSoon();
  raiseTop();
}

function startDrag() {
  if (!winAlive(win)) return;
  // 锁了位置就别让它动。渲染进程已拦过一道，这里是兜底
  if (configStore.load().locked) return;
  stopDrag(false);
  setIgnoreMouse(false);

  let originWin;
  try {
    originWin = win.getPosition();
  } catch {
    return;                            // 窗口正在被销毁
  }
  const originCursor = screen.getCursorScreenPoint();

  // 拖之前把尺寸记下来，拖动过程中任何偏差都按回这个值。
  // 已经记过就别重记：重记会把上一轮的取整误差当成新基准，尺寸一点点被带偏。
  if (!desiredSize) rememberSize();

  // ★ 拖拽期间锁死尺寸 + 通知渲染层冻结排版
  //
  // 抖动的根源是"写尺寸"：每帧写一次尺寸，Windows 取整到不同的值
  // （实测 384↔385↔386 / 464↔465↔466 来回跳），每一次都是一次 resize 事件，
  // 渲染层收到就重新排版 —— 角色的缩放系数和脚底位置每帧都变，
  // 抓在手里就是每秒抖 30~60 次，非常明显。
  //
  // 锁住尺寸之后：拖拽只挪位置（setPosition 内部是 SWP_NOSIZE，不产生 resize），
  // 渲染层同时冻结排版，两条路都断了，抖动就没有了。
  // 尺寸要不要纠正留到松手后一次性做（stopDrag → restoreSoon）。
  dragFreezeSize = true;
  dragSizeMin = null;
  dragSizeMax = null;
  sendDragging(true);

  // 轮询光标位置：比依赖 mousemove 更可靠，鼠标移出窗口也不会丢
  dragTimer = setInterval(() => {
    if (!winAlive(win)) return stopDrag(false);

    const c = screen.getCursorScreenPoint();

    // 位置完全跟着光标走，**不做任何边界钳制**：
    // 用户明确要求能把桌宠拖出屏幕外（半挂在屏幕边上、或者整个藏到屏幕后面）。
    // 代价是完全拖出去就看不见了，所以设置面板里配了「回到屏幕中央」兜底。
    const rawX = originWin[0] + (c.x - originCursor.x);
    const rawY = originWin[1] + (c.y - originCursor.y);

    // 目标位置落在哪块屏上，就用那块屏的缩放比。
    // 多显示器各(scale 不同)时，跨屏拖动这一行会自动换算。
    let k = 1;
    try {
      const disp = screen.getDisplayNearestPoint({ x: Math.round(rawX), y: Math.round(rawY) });
      k = disp.scaleFactor || 1;
    } catch {
      /* 拿不到就用 1 */
    }

    // ★ 位置吸附到物理像素网格（见 snapCoordToGrid 的注释）
    const nx = snapCoordToGrid(rawX, k);
    const ny = snapCoordToGrid(rawY, k);

    // 尺寸写**固定值**（我们认可的期望尺寸），位置写**物理像素网格上的值**。
    //
    // 两个都必须对：
    //   尺寸固定  —— 读回来再写会成正反馈（客户区/外框差一圈边框），窗口越拖越大；
    //   位置在格子上 —— Electron 用 floor(左边)/ceil(右边) 算矩形，位置不在格子上
    //                  时右边会多出不到 1 物理像素，尺寸每帧抖 1px。
    // 这样写出去的外框矩形和上一帧完全一致，尺寸纹丝不动。
    try {
      const [cw, ch] = win.getSize();
      const target = {
        x: nx,
        y: ny,
        width: snapSizeToGrid(desiredSize ? desiredSize.w : cw, k),
        height: snapSizeToGrid(desiredSize ? desiredSize.h : ch, k),
      };
      win.setBounds(target);

      // 记一下拖拽过程中的尺寸极值，用来验证"确实没抖过"
      const [w, h] = win.getSize();
      if (!dragSizeMin) {
        dragSizeMin = { w, h };
        dragSizeMax = { w, h };
      } else {
        dragSizeMin.w = Math.min(dragSizeMin.w, w);
        dragSizeMin.h = Math.min(dragSizeMin.h, h);
        dragSizeMax.w = Math.max(dragSizeMax.w, w);
        dragSizeMax.h = Math.max(dragSizeMax.h, h);
      }
    } catch {
      // 窗口正在被销毁 —— 拖到一半窗口被关掉是常事，安静收摊
      stopDrag(false);
      return;
    }
  }, 16);
}

function setIgnoreMouse(ignore) {
  if (!winAlive(win)) return;
  ignore = !!ignore;
  if (ignore === ignoreMouseState) return;
  ignoreMouseState = ignore;
  if (process.argv.includes('--dev')) console.log('[ignore] =>', ignore);
  try {
    // forward:true 只是尽力而为，真正判断靠下面的光标轮询
    win.setIgnoreMouseEvents(ignore, { forward: true });
  } catch {
    // 窗口正在被销毁 —— 穿不穿透都无所谓了
    return;
  }
  // 切换穿透会让系统顺手改窗口尺寸（每次 ±2px），这里按回去
  restoreSoon();
  // 这一步也会动 z 序 —— 不重新声明 topmost，任务栏就会盖上来
  raiseTop();
}

/**
 * 穿透看护：按配置决定这个窗口要不要放过鼠标。
 *
 * ★ v2.5.1：从「按角色包围盒区分身上 / 空白」改成**整体穿透**。
 *   以前只有角色以外的透明区域会穿过去，角色身上还是拦得住 ——
 *   用户要的是"让它纯粹只是看着"，所以现在是整个窗口一起放行。
 *
 * 于是这里不再需要问光标在哪了（原来要轮询 `screen.getCursorScreenPoint()`
 * 是为了判断"鼠标进没进角色"，那套现在没用了）。轮询留下 50ms 的节拍，
 * 只是当个便宜的安全网：任何一条改配置的路径漏了手动同步，下一拍也会纠正过来。
 *
 * 代价要说清楚：开着的期间**鼠标点不到桌宠**（拖不动、右键菜单也出不来），
 * 关掉只能走托盘菜单 —— 所以菜单项被勾上时桌宠会自己说一句提醒。
 */
let hitbox = null;
let hoverTimer = null;
let hoverDbg = 0;

function startHoverWatcher() {
  if (hoverTimer) clearInterval(hoverTimer);

  const tick = () => {
    if (!winAlive(win)) return;
    try {
      if (!win.isVisible()) return;
    } catch {
      return;                            // 窗口正在被销毁
    }

    // 拖拽中必须接收鼠标，不然拖到一半光标一离开角色，拖拽就断了
    if (dragTimer) return setIgnoreMouse(false);

    const passThrough = !!configStore.load().clickThrough;
    if (process.argv.includes('--dev') && ++hoverDbg % 40 === 0) {
      console.log('[hover] clickThrough=', passThrough,
        'ignoreMouse=', ignoreMouseState);
    }
    setIgnoreMouse(passThrough);
  };

  tick();                       // 立刻判定一次，避免刚显示时短暂挡住桌面
  hoverTimer = setInterval(tick, 50);
}

// ---------------------------------------------------------------- 不挡事
/**
 * 全屏让位。
 *
 * Electron 没有"当前前台窗口是谁"的 API（只能问自己的窗口），而桌宠是常驻置顶的，
 * 看全屏视频 / 打游戏 / 放演示的时候它一定挡人。唯一可靠的办法是问 Windows 要
 * 前台窗口的矩形，再跟显示器矩形比。
 *
 * 为什么不用 Node 每秒轮询：每次 spawn 一个 powershell.exe 有 60~120ms 的进程
 * 开销，每秒一次既费 CPU 也会被安全软件盯上。改成子进程里跑死循环、只在状态
 * 翻转时打一行 `FS 0/1`，主进程这边就只剩 readline 的开销。
 *
 * 判据是"矩形正好盖住显示器"，所以**最大化窗口不算全屏**（它的下边停在任务栏
 * 上面），桌宠照常站着 —— 这才是想要的行为。
 */
let fsChild = null;
let fsAvailable = null;   // null 还没结论 / true 可用 / false 起不来
let fsState = false;      // 当前是否检测到全屏
let fsHidden = false;     // 这一轮全屏里，是不是我们自动藏的
let userHidden = false;   // 用户自己从托盘藏的（自动逻辑不许把他顶出来）
let fsRestarts = 0;       // 意外退出后的重启次数（防死循环）
// 最近几十条检测输出，供「全屏检测诊断」导出。
// 一直收着（不做日志打印），这样用户随时点一下就能拿到现场，不用重现。
const fsHistory = [];
function fsRemember(line) {
  fsHistory.push(new Date().toLocaleTimeString() + '  ' + line);
  if (fsHistory.length > 60) fsHistory.shift();
}

function setFullscreenState(isFs) {
  if (isFs === fsState) return;
  fsState = isFs;
  if (!win || win.isDestroyed()) return;

  if (isFs) {
    if (configStore.load().hideOnFullscreen === false) return;
    // 用户自己藏起来的，就别记成"我们藏的"，否则退出全屏会把他藏的那只放出来
    if (userHidden || !win.isVisible()) return;
    fsHidden = true;
    win.hide();
    if (process.argv.includes('--fsdbg')) console.log('[fs] 全屏 → 藏起来');
  } else {
    if (fsHidden && !userHidden) {
      win.showInactive();
      if (process.argv.includes('--fsdbg')) console.log('[fs] 退出全屏 → 放出来');
    }
    fsHidden = false;
  }
}

// 取自己的窗口句柄，传给检测脚本用于"忽略自己"。
// getNativeWindowHandle 在 win32 x64 上是 8 字节小端；万一以后变了，退回 4 字节也不会崩。
function petHwndArg() {
  try {
    const buf = win.getNativeWindowHandle();
    if (buf.length >= 8) return buf.readBigInt64LE(0).toString();
    return String(buf.readUInt32LE(0));
  } catch {
    return '0';
  }
}

function startFullscreenWatch() {
  if (process.platform !== 'win32') {
    fsAvailable = false;
    return;
  }
  if (fsChild) return;

  // ★ 这个脚本是交给 powershell.exe 打开的，必须用 unpacked 里的真实路径 ——
  //   操作系统不认识 app.asar，直接给 asar 里的路径会说「文件不存在」。
  const script = unpackedPath(path.join(__dirname, 'fullscreen-watch.ps1'));
  if (!fs.existsSync(script)) {
    fsAvailable = false;
    console.error('[fs] 找不到 fullscreen-watch.ps1，全屏让位不可用');
    return;
  }

  let child;
  try {
    child = spawn(
      'powershell.exe',
      [
        '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', script,
        // 把自己的窗口句柄告诉它：焦点偶尔会落到桌宠身上，那种采样要当成"不知道"，
        // 不能当成"不是全屏"—— 否则会在全屏应用前面把桌宠放出来，而且再也不藏了
        '-PetHwnd', petHwndArg(),
        // 一直要详细采样：不为打印（那是 --fsdbg 的事），而是为了「全屏检测诊断」
        // 随时能导出一份现场，不用让用户去重现问题
        '-Debug', '1',
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }
    );
  } catch (err) {
    fsAvailable = false;
    console.error('[fs] 启动检测进程失败:', err.message);
    return;
  }

  fsChild = child;
  let ready = false;
  fsRemember('— 检测进程启动 pid=' + child.pid);

  readline.createInterface({ input: child.stdout }).on('line', (line) => {
    const t = line.trim();
    if (!t) return;
    fsRemember(t);
    if (t.startsWith('DBG ')) {
      if (process.argv.includes('--fsdbg')) console.log('[fs] ' + t.slice(4));
      return;
    }
    const m = /^FS\s+([01])$/.exec(t);
    if (!m) return;
    if (!ready) {
      ready = true;
      fsAvailable = true;
      fsRestarts = 0;
      if (process.argv.includes('--fsdbg') || process.argv.includes('--calmcheck')) {
        console.log('[fs] 检测就绪，当前 =', m[1] === '1' ? '全屏' : '非全屏');
      }
      refreshTrayMenu(); // 把「全屏时自动隐藏」从置灰变回可点
    }
    setFullscreenState(m[1] === '1');
  });

  child.stderr.on('data', (b) => {
    const s = b.toString().trim();
    if (s) fsRemember('ERR ' + s.slice(0, 300));
    if (process.argv.includes('--fsdbg')) console.log('[fs] stderr:', s.slice(0, 400));
  });

  child.on('error', (err) => {
    fsAvailable = false;
    fsChild = null;
    fsRemember('进程错误 ' + err.message);
    console.error('[fs] 检测进程出错:', err.message);
  });

  child.on('exit', (code) => {
    fsChild = null;
    fsState = false;
    fsRemember('— 检测进程退出 code=' + code);
    if (!ready) {
      fsAvailable = false;
      console.error('[fs] 检测进程退出（code ' + code + '），全屏让位不可用');
      return;
    }
    // 跑着跑着死掉 = 之后再也不会自动隐藏，而且用户完全看不出原因。
    // 悄悄拉起来（最多 5 次），别让一个后台脚本的崩溃变成"功能莫名失效"。
    if (quitting) return;
    if (configStore.load().hideOnFullscreen === false) return;
    if (fsRestarts >= 5) {
      console.error('[fs] 检测进程反复退出，已放弃重启');
      return;
    }
    fsRestarts++;
    setTimeout(() => {
      if (!quitting && !fsChild) startFullscreenWatch();
    }, 2000);
  });
}

/**
 * 导出一份"全屏检测"的现场报告并打开它。
 *
 * 为什么要有这个：全屏让位的判断依赖"Windows 认为谁是前台窗口"，这个信息在主进程和
 * 检测脚本之外完全看不见。光凭"它没藏起来"没法区分是开关关了、进程死了、前台窗口
 * 不是以为的那个、还是多屏坐标算错了。与其来回问，不如让用户点一下把现场发过来。
 */
function buildFsDiagnosticsReport() {
  const cfg = configStore.load();
  const L = [];
  const add = (s) => L.push(s);

  add('桌宠 · 全屏检测诊断');
  add('生成时间  ' + new Date().toLocaleString());
  add('Electron  ' + process.versions.electron + '   ' + process.platform + ' ' + process.arch);
  add('');
  add('== 开关与状态 ==');
  add('hideOnFullscreen = ' + cfg.hideOnFullscreen + (cfg.hideOnFullscreen === false ? '   ← 关着的，不会隐藏任何窗口' : ''));
  add('fsAvailable = ' + fsAvailable + '   (null=还没回话 true=可用 false=起不来)');
  add('fsState     = ' + fsState + '   (当前是否判定为全屏)');
  add('fsHidden    = ' + fsHidden + '  userHidden = ' + userHidden);
  add('检测进程    = ' + (fsChild ? '运行中 pid=' + fsChild.pid : '未运行') +
    '   重启次数=' + fsRestarts);
  add('');
  add('== 显示器 ==');
  try {
    for (const d of screen.getAllDisplays()) {
      add('id=' + d.id + '  bounds=' + d.bounds.x + ',' + d.bounds.y + ' ' +
        d.bounds.width + 'x' + d.bounds.height +
        '  workArea=' + d.workArea.x + ',' + d.workArea.y + ' ' +
        d.workArea.width + 'x' + d.workArea.height +
        '  scale=' + d.scaleFactor);
    }
  } catch (err) {
    add('取显示器失败: ' + err.message);
  }
  add('');
  add('== 窗口与角色 ==');
  try {
    const b = win.getBounds();
    add('窗口 bounds=' + b.x + ',' + b.y + ' ' + b.width + 'x' + b.height +
      '  可见=' + win.isVisible());
    add('角色 hitbox=' + JSON.stringify(hitbox));
    if (hitbox && hitbox.w > 0) {
      const boxRight = b.x + Math.round(hitbox.x) + Math.round(hitbox.w);
      const boxBottom = b.y + Math.round(hitbox.y) + Math.round(hitbox.h);
      add('角色屏幕范围  右=' + boxRight + '  下=' + boxBottom);
      const wa = screen.getDisplayNearestPoint({
        x: Math.round(b.x + hitbox.x + hitbox.w / 2),
        y: Math.round(b.y + hitbox.y + hitbox.h / 2),
      }).workArea;
      add('角色所在屏工作区  ' + wa.x + ',' + wa.y + ' ' + wa.width + 'x' + wa.height);
      add('离左右上下边界   左=' + (b.x + Math.round(hitbox.x) - wa.x) +
        '  右=' + (wa.x + wa.width - boxRight) +
        '  上=' + (b.y + Math.round(hitbox.y) - wa.y) +
        '  下=' + (wa.y + wa.height - boxBottom) + '   (负数=已探出边界)');
    }
  } catch (err) {
    add('取窗口信息失败: ' + err.message);
  }
  add('');
  add('== 最近 ' + fsHistory.length + ' 条检测输出（新的在下面）==');
  for (const line of fsHistory) add(line);

  return L.join('\r\n');
}

function stopFullscreenWatch() {
  if (!fsChild) return;
  try {
    fsChild.kill();
  } catch {
    /* 已经没了 */
  }
  fsChild = null;
}

/**
 * 勿扰时段。
 *
 * 这里只在主进程算，渲染层也有一份同样规则的实现（它要知道该不该开口）——
 * 两处都是纯函数读同一份配置，不靠 IPC 同步，临时静默到期也不需要广播。
 */
function quietNow() {
  const cfg = configStore.load();
  const mode = cfg.quietMode;
  if (!mode || mode === 'off') return false;
  if (mode === 'temp') return Date.now() < (cfg.quietUntil || 0);
  const d = new Date();
  const mins = d.getHours() * 60 + d.getMinutes();
  if (mode === 'work') return mins >= 9 * 60 && mins < 18 * 60;
  if (mode === 'night') return mins >= 22 * 60 || mins < 8 * 60;
  return false;
}

function setQuiet(mode, ms) {
  const patch = { quietMode: mode, quietUntil: mode === 'temp' ? Date.now() + (ms || 3600000) : 0 };
  configStore.save(patch);
  refreshTrayMenu();
  broadcast();
  toast(quietNow() ? '好，我安静一会儿' : '可以说话了');
}

// ---------------------------------------------------------------- 整点报时 / 定时提醒
/**
 * 整点报时的时段预设。
 *
 * 为什么用预设而不是让用户填两个数字：原生菜单里没法输入，要支持输入就得再开一个
 * 小窗口（为两个数字不值得）。真要覆盖各种情况，"全天"那档已经够用了。
 */
const HOURLY_PRESETS = {
  work: [9, 16],        // 工作时间 09:00–16:00（含 16 点整这一档）
  evening: [17, 23],    // 晚间 17:00–23:00
  all: [0, 23],         // 全天
};

const HOURLY_LABELS = {
  work: '工作时间（09:00–16:00）',
  evening: '晚间（17:00–23:00）',
  all: '全天（00:00–23:00）',
};

// 报时文案。以前放在渲染层（跟自言自语共用语气），现在报时走独立的通知窗，
// 文案跟着搬到这边 —— 一份就够，别在两个地方各写一遍。
const CN_HOUR = [
  '零', '一', '二', '三', '四', '五', '六', '七', '八', '九', '十', '十一',
  '十二', '十三', '十四', '十五', '十六', '十七', '十八', '十九', '二十',
  '二十一', '二十二', '二十三',
];

const HOURLY_LINES = [
  (h) => `${CN_HOUR[h]}点整`,
  (h) => `现在${CN_HOUR[h]}点整`,
  (h) => `${CN_HOUR[h]}点了`,
  (h) => `${CN_HOUR[h]}点整，看一眼表`,
  (h) => `报时：${CN_HOUR[h]}点整`,
  (h) => `${CN_HOUR[h]}点整啦`,
];

/** 报时那句话：挑一条 */
function hourlyText(hour) {
  const h = Number(hour);
  if (!Number.isFinite(h) || h < 0 || h > 23) return '到点了';
  const f = HOURLY_LINES[Math.floor(Math.random() * HOURLY_LINES.length)];
  return f(h);
}

// 定时提醒的快捷档：分钟数 + 到点时说的那句话
const REMINDER_PRESETS = [
  { min: 5, text: '五分钟了，歇一下' },
  { min: 10, text: '十分钟到' },
  { min: 15, text: '该喝水了' },
  { min: 30, text: '半小时了，起来动动' },
  { min: 60, text: '一小时到了' },
];

const REMINDER_MAX_MIN = 24 * 60;
let lastHourlyKey = '';   // 已经报过的那一整点，防止同一小时内重复报
let reminderSeq = 0;
let reminderDialog = null;   // 「自定义提醒」小窗口，只有一个
/**
 * 编辑窗被打开过几次（只增不减）。
 *
 * ★ 自检要验的是"**这一下点击**有没有把编辑窗叫出来"，而不是"此刻有没有编辑窗"。
 *   后者会被上一步留下的窗口污染：明明拦截住了，却因为窗本来就开着而报失败
 *   —— 一条因果关系说不清的断言，等于随机数。
 */
let reminderDialogOpens = 0;
let todoPanel = null;        // 「待办」面板窗口，只有一个
let todoPanelTimer = null;   // 面板开着时每 5 秒刷一次相对时间
let todoPosTimer = null;     // 拖动停止后落盘位置的防抖定时器
let todoPanelLastPos = null; // 面板最后一次所在的位置（关窗那一刻要立刻落盘）
/**
 * 我们刚刚把面板**自己**挪到了哪儿（贴边吸附用的）。
 *
 * ★ 为什么需要它：`move` 事件分不清"用户拖的"和"我用 setPosition 挪的"。
 *   吸附完一次 setPosition，会再触发一次 `move` → 又进防抖 → 又算一遍吸附。
 *   收敛是能收敛（已经贴上去了，距离 0，不会再挪），但白跑一轮。
 *   更麻烦的是自检里"拖动会不会记位置"这类断言会被这多出来的一轮搅乱。
 *
 * 判据用**坐标相等**而不是一个布尔开关：布尔开关得靠"下一次 move 把它清掉"，
 * 万一 setPosition 没触发 move（Electron 在某些平台/时机就是不触发），
 * 开关会一直卡在 true，把用户第一次真实拖动给吞掉。
 * 坐标相等则是自限的 —— 下次用户真的动了，坐标对不上，自然就清掉了。
 */
let todoSnapTarget = null;
/**
 * 拖右下角改尺寸的现场。
 *
 * `{ cursor, bounds, wa }` —— 按下那一刻的光标屏幕坐标、窗口矩形、那块屏的工作区。
 * 之后每 16ms 拿当前光标减起始光标，得到"该长多少"，**始终以起始值为基准累加**。
 * （不能拿上一帧的尺寸当基准：那样每帧取整一次，误差会累积，越拖越偏。）
 */
let todoResizeStart = null;
let todoResizeTimer = null;
/** 用户拖**系统边框**改尺寸时的落盘防抖（那条路不经过我们的 start/stop） */
let todoSizeTimer = null;
let reminderTickEnabled = true;   // 测试时用来暂停真实时钟的 tick

function hourlyRange() {
  const cfg = configStore.load();
  if (cfg.hourlyEnabled === false) return null;
  return HOURLY_PRESETS[cfg.hourlyChime] || HOURLY_PRESETS.work;
}

/**
 * 整点报时的开关 / 时段。
 *
 * 分成两个动作是有原因的：用户要的是"能开能关"。要是把"关闭"也做成四档 radio 的一档，
 * 点那个已经选中的 radio 只会保持选中（Windows 的 radio 没有"全不选"这个状态），
 * 看上去就成了"点不了"。所以开关单独用 checkbox，时段单独用 radio。
 */
function setHourlyEnabled(on) {
  configStore.save({ hourlyEnabled: !!on });
  menuLog(`整点报时 → ${on ? '开启' : '关闭'}`);
  refreshTrayMenu();
  broadcast();
  // 让桌宠自己说一句，点击的结果就摆在他眼前。
  // 渲染层会根据"气泡开没开"决定用气泡还是提示条（气泡关着时整点报时也靠它出声，
  // 不然那个开关打开着也等于没开）。所以这里只发一条，别再补一个提示条刷屏。
  sayNow(on ? '好，整点报时开了，以后整点我喊你' : '好，整点报时不报了');
}

function setHourlyRange(mode) {
  if (!HOURLY_PRESETS[mode]) return;
  configStore.save({ hourlyChime: mode, hourlyEnabled: true });
  menuLog(`整点报时时段 → ${HOURLY_LABELS[mode]}`);
  refreshTrayMenu();
  broadcast();
  sayNow('好，改成' + HOURLY_LABELS[mode].replace(/（.*）/, '') + '报时');
}

function reminderList() {
  const list = configStore.load().reminders;
  return Array.isArray(list) ? list : [];
}

function saveReminders(list) {
  configStore.save({ reminders: list });
  refreshTrayMenu();
  // 面板开着的时候，删/改/清空都要立刻反映过去 ——
  // 不然点完"删"那一行还杵在原处，用户以为没点到
  pushTodo();
}

function addReminder(minutes, text) {
  const m = Math.round(Number(minutes));
  if (!Number.isFinite(m) || m <= 0) return false;
  const mm = Math.min(REMINDER_MAX_MIN, m);
  addReminderAt(Date.now() + mm * 60000, String(text || '').trim() || '时间到了');
  menuLog(`定时提醒 → ${mm} 分钟后`);
  // ★ 确认提示走**通知窗**（主屏中间偏上的大胶囊），不塞进桌宠窗口的状态回执。
  //   两个原因：
  //     · 位置 —— 回执跟着桌宠跑，而桌宠可能被拖到屏幕任何一个角落，
  //       用户盯着屏幕中间时压根注意不到；
  //     · 样子 —— 回执跟着头顶气泡走，跟报时/提醒那些胶囊弹窗不是一套东西。
  showNotice({ kind: 'info', text: `好，${mm} 分钟后提醒你` });
  return true;
}

/**
 * 按绝对时间戳加一条提醒（addReminder 是它的"多少分钟后"版本）。
 *
 * `repeat` 有值时就是**重复提醒**：`at` 是"下一次"，到点后不出队，
 * 而是由 nextRepeatAt 推到下一次（见 reminderTick）。
 */
function addReminderAt(at, text, repeat, extra) {
  const list = reminderList().slice();
  const item = {
    id: `r${Date.now()}_${++reminderSeq}`,
    at,
    text: String(text || '').trim() || '时间到了',
  };
  if (repeat && repeat.kind) item.repeat = repeat;
  // 附加字段（比如 onceClock：当初是"到点 09:00"设的，编辑时要切回那个填法）
  if (extra && typeof extra === 'object') Object.assign(item, extra);
  list.push(item);
  list.sort((a, b) => (a.at || 0) - (b.at || 0));
  saveReminders(list);
  // 立刻把小胶囊顶出来，别让用户等下一轮 tick 才看见"设上了"
  updateTimerPill();
  return item;
}

function cancelReminder(id) {
  saveReminders(reminderList().filter((r) => r.id !== id));
}

/**
 * 钟点 → 具体是哪一天的那一分钟。
 *
 * 今天这个点已经过了就顺延到明天（用户看到的是"→ 明天到点"，不会以为定错）。
 * 推进用 `new Date(y, m, d + 1)` 而不是 `+86400000` —— 后者在夏令时那天差一小时
 * （跟 nextRepeatAt 同一个坑）。
 *
 * `nowMs` 是给自检用的注入口：把"现在"固定住，测试才能确定地断言
 * "今天已过 → 明天"。生产路径一律走默认值。
 */
function nextOnceClockAt(clockStr, nowMs = Date.now()) {
  const t = parseClock(clockStr);
  if (!t) return null;
  const now = new Date(nowMs);
  let d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), t.h, t.m, 0, 0);
  if (d.getTime() <= now.getTime()) {
    d = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, t.h, t.m, 0, 0);
  }
  return d.getTime();
}

/**
 * 按「到点几点」建一条一次性提醒。
 *
 * ★ 跟「每天 09:00」是两回事：这个只响一次，到点就出队；
 *   「每天 09:00」是每天都在。
 *   所以这里存的 repeat 是空的，只多记一个 onceClock 表明"当初是按时刻设的"。
 */
function addReminderAtClock(clockStr, text) {
  const at = nextOnceClockAt(clockStr);
  if (!at) return null;
  const norm = parseClock(clockStr);
  const item = addReminderAt(at, text, null, { onceClock: `${String(norm.h).padStart(2, '0')}:${String(norm.m).padStart(2, '0')}` });
  const d = new Date(at);
  const tag = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  menuLog(`定时提醒 → ${tag} 到点`);
  showNotice({ kind: 'info', text: `好，${tag} 提醒你一次` });
  return item;
}

/**
 * 改一条已有的提醒（待办面板里点「改」走这条）。
 *
 * ★ `id` 不变、`firedCount` **不继承**。
 *   id 不变是为了"改完还是那条"，面板里不会跳成一条新的；
 *   firedCount 归零是因为改完本质上是一次**新排期**——把「每 30 分钟共 5 次」
 *   改成「每 10 分钟共 5 次」还从第 4 次接着算，用户看到"第 4/5 次"会莫名其妙。
 */
function updateReminderAt(id, at, text, repeat, onceClock) {
  const list = reminderList().slice();
  const i = list.findIndex((r) => r.id === id);
  if (i < 0) return null;   // 面板那边还留着一条已经没了的，忽略掉就行
  const item = { id, at, text: String(text || '').trim() || '时间到了' };
  if (repeat && repeat.kind) item.repeat = repeat;
  // 改成"到点几点"就把 onceClock 记上；改回"多少分钟后"就抹掉 ——
  // 这个字段是"当初怎么填的"的意思，留着会让编辑时切错模式
  if (onceClock) item.onceClock = String(onceClock);
  else delete item.onceClock;
  list[i] = item;
  list.sort((a, b) => (a.at || 0) - (b.at || 0));
  saveReminders(list);
  updateTimerPill();
  return item;
}

// ---------------------------------------------------------------- 重复提醒
/**
 * 重复规则。数据长这样（存在提醒项上）：
 *
 *   repeat: { kind: 'daily' }                    每天同一时刻
 *   repeat: { kind: 'weekdays' }                 周一到周五
 *   repeat: { kind: 'weekly',   days: [1, 3] }   每周几（0=周日 … 6=周六，可多选）
 *   repeat: { kind: 'monthly',  days: [15] }     每月几号
 *
 * ★ **不存"几点几分"**，时刻是从 `at` 上读的（getHours/getMinutes）。
 *   这样只有一个真相来源：`at` 既是"下一次什么时候"、也是"每次几点"。
 *   要是另存一份 hh:mm，两边迟早对不上。
 *
 * ★ 29/30/31 号这种月份不存在的那天会被自然跳过（2 月没有 31 号就是那个月不响），
 *   不补到最后一天 —— 补的话"每月 31 号"会变成"每月最后一天"，语义就变了。
 */
const WEEK_CN = ['日', '一', '二', '三', '四', '五', '六'];

/** 把 '9' / '930' / '9:30' / '0930' 解析成 { h, m }；解析不出来返回 null */
function parseClock(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return null;
  const withColon = /^(\d{1,2})\s*[:：]\s*(\d{1,2})$/.exec(s);
  if (withColon) {
    const h = Number(withColon[1]);
    const m = Number(withColon[2]);
    if (h > 23 || m > 59) return null;
    return { h, m };
  }
  // 纯数字：≤2 位当小时（"9"→09:00），3~4 位当 HHMM（"930"→09:30）
  const digits = s.replace(/\D/g, '');
  if (!digits || digits.length > 4 || digits.length !== s.replace(/\s/g, '').length) return null;
  let h;
  let m;
  if (digits.length <= 2) {
    h = Number(digits);
    m = 0;
  } else {
    h = Number(digits.slice(0, digits.length - 2));
    m = Number(digits.slice(-2));
  }
  if (h > 23 || m > 59) return null;
  return { h, m };
}

/** 这一天符不符合重复规则 */
function repeatHits(rep, d) {
  if (!rep || !rep.kind) return false;
  const wd = d.getDay();
  if (rep.kind === 'daily') return true;
  if (rep.kind === 'weekdays') return wd >= 1 && wd <= 5;
  if (rep.kind === 'weekly') return Array.isArray(rep.days) && rep.days.includes(wd);
  if (rep.kind === 'monthly') return Array.isArray(rep.days) && rep.days.includes(d.getDate());
  return false;
}

/**
 * 下一次什么时候响：从 `fromMs` 之后找第一个符合规则、且时刻等于 `item.at` 的时点。
 *
 * 抽成纯函数是为了能直接喂时间戳去测（跟 shouldReportHour 一个理由）。
 * 返回 null 表示规则不成立 —— 调用方据此把这条当一次性处理（出队），别留在队列里空转。
 *
 * 逐日推进用的是 `new Date(y, m, d + i, h, mi)` 而不是 `+86400000`：
 * 后者在有夏令时的时区会漂一个小时，用户设的"每天 9 点"过半年就变成 8 点/10 点。
 */
function nextRepeatAt(item, fromMs) {
  const raw = item && item.repeat;
  if (!raw || !raw.kind) return null;
  const seed = Number(item.at);
  const from = typeof fromMs === 'number' ? fromMs : Date.now();

  // 「每隔 N 分钟」跟另外四种不是一个路子：它不锚在"几点"，
  // 而是锚在**上一次响的时刻**，按固定步长往后走。所以单独算，
  // 不能进下面那套"逐日找一个同样的钟点"的循环。
  if (raw.kind === 'every') {
    const step = Math.round(Number(raw.everyMin) || 0) * 60000;
    if (!(step > 0)) return null;
    const base = Number.isFinite(seed) && seed > 0 ? seed : from;
    let next = base + step;
    // 关机/休眠错过了好几轮：**一次只补一个"下一次"**（绝不连发一串），
    // 但保持原节奏对齐 —— 每 30 分钟就还是落在 :00 / :30，
    // 不会因为休眠了 7 分钟就漂成 :07 起算。
    if (next <= from) next += (Math.floor((from - next) / step) + 1) * step;
    return next;
  }

  const base = new Date(Number.isFinite(seed) && seed > 0 ? seed : (fromMs || Date.now()));
  const rep = { ...raw };
  // 只写了"每周"没挑具体哪几天 → 按创建那天算（不然规则匹配不上，永远不响）
  if (rep.kind === 'weekly' && !(Array.isArray(rep.days) && rep.days.length)) {
    rep.days = [base.getDay()];
  }
  if (rep.kind === 'monthly' && !(Array.isArray(rep.days) && rep.days.length)) {
    rep.days = [base.getDate()];
  }
  const h = base.getHours();
  const mi = base.getMinutes();
  const start = new Date(from);
  // 最长空档是"每月 31 号"（遇上连续两个短月，约 62 天），400 天足够覆盖
  for (let i = 0; i <= 400; i++) {
    const cand = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i, h, mi, 0, 0);
    if (cand.getTime() <= from) continue;
    if (repeatHits(rep, cand)) return cand.getTime();
  }
  return null;
}

/**
 * 「每隔」的两个数字：间隔与总次数。
 *
 * 间隔能被 60 整除就说"小时" ——「每 120 分钟一次」不如「每 2 小时一次」顺眼。
 * `times === 0` 表示**不限次数**（一直循环，直到用户自己去取消）。
 */
function everyText(rep) {
  const minutes = Math.max(1, Math.round(Number(rep && rep.everyMin) || 0));
  const times = Math.max(0, Math.round(Number(rep && rep.times) || 0));
  return {
    minutes,
    times,
    span: minutes >= 60 && minutes % 60 === 0 ? `${minutes / 60} 小时` : `${minutes} 分钟`,
  };
}

/** 重复规则的说法：'每天 09:00' / '每周一、周三 09:00' / '每 30 分钟一次，共 5 次' */
function repeatLabel(rep, clock) {
  if (!rep || !rep.kind) return '';
  if (rep.kind === 'every') {
    const { span, times } = everyText(rep);
    return `每 ${span}一次` + (times ? `，共 ${times} 次` : '');
  }
  const hh = String(clock.h).padStart(2, '0');
  const mm = String(clock.m).padStart(2, '0');
  const at = `${hh}:${mm}`;
  if (rep.kind === 'daily') return `每天 ${at}`;
  if (rep.kind === 'weekdays') return `每个工作日 ${at}`;
  if (rep.kind === 'weekly') {
    const days = (Array.isArray(rep.days) ? rep.days : []).slice().sort();
    if (!days.length) return `每周 ${at}`;
    return '每' + days.map((d) => '周' + WEEK_CN[d]).join('、') + ' ' + at;
  }
  if (rep.kind === 'monthly') {
    const days = (Array.isArray(rep.days) ? rep.days : []).slice().sort((a, b) => a - b);
    if (!days.length) return `每月 ${at}`;
    return `每月 ${days.join('、')} 号 ${at}`;
  }
  return at;
}

/** 从显示月/日的角度看一眼：这条提醒下一次是几点（重复项没有"还有几分钟"这个说法） */
function reminderWhenLabel(r) {
  // 按时刻设的一次性提醒：一直显示"几点到"，别一会儿"还有 12 分钟"一会儿"09:00 到点"
  if (r.onceClock) {
    const d = new Date(r.at || 0);
    const now = new Date();
    const t = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const t0 = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const t1 = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1).getTime();
    const day = t === t0 ? '' : (t === t1 ? '明天 ' : '');
    return `${day}${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} 到点`;
  }
  if (r.repeat && r.repeat.kind === 'every') {
    const { span, times } = everyText(r.repeat);
    const done = Math.max(0, Math.round(Number(r.firedCount) || 0));
    // 菜单里带上"第几次" —— 循环提醒最要紧的就是"还剩几次"
    return `每 ${span}` + (times ? `（第 ${Math.min(done + 1, times)}/${times} 次）` : '');
  }
  const d = new Date(r.at || 0);
  const clock = { h: d.getHours(), m: d.getMinutes() };
  if (r.repeat) return repeatLabel(r.repeat, clock);
  const left = Math.max(0, Math.round(((r.at || 0) - Date.now()) / 60000));
  if (left >= 120) return `${String(clock.h).padStart(2, '0')}:${String(clock.m).padStart(2, '0')} 到点`;
  return `还有 ${left} 分钟`;
}

/**
 * 把窗口传来的重复规则洗一遍：能救的救（缺 days 就按创建那天补），救不了的返回 null。
 *
 * 渲染层是自己写的，但 IPC 那头的数据不该无条件相信 —— 一条脏规则进队列，
 * 轻则永远不响，重则每次 tick 都算出一个很远的将来，用户以为"设上了"其实没有。
 */
function normalizeRepeat(repeat) {
  const kind = String((repeat && repeat.kind) || '');
  if (kind === 'daily' || kind === 'weekdays') return { kind };
  if (kind === 'weekly') {
    const days = (Array.isArray(repeat.days) ? repeat.days : [])
      .map((d) => Math.round(Number(d)))
      .filter((d) => Number.isFinite(d) && d >= 0 && d <= 6);
    return days.length ? { kind, days: [...new Set(days)].sort() } : null;
  }
  if (kind === 'monthly') {
    const days = (Array.isArray(repeat.days) ? repeat.days : [])
      .map((d) => Math.round(Number(d)))
      .filter((d) => Number.isFinite(d) && d >= 1 && d <= 31);
    return days.length ? { kind, days: [...new Set(days)].sort((a, b) => a - b) } : null;
  }
  if (kind === 'every') {
    const m = Math.round(Number(repeat.everyMin));
    if (!Number.isFinite(m) || m < 1) return null;
    const t = Math.round(Number(repeat.times));
    return {
      kind,
      everyMin: Math.min(REMINDER_MAX_MIN, m),
      // 0 = 不限次数。上限 99：再多的话"第 87/99 次"这种菜单文案已经没人看了
      times: Number.isFinite(t) && t > 0 ? Math.min(99, t) : 0,
    };
  }
  return null;
}

/**
 * 加一条提醒：给规则，算出下一次的绝对时间戳。
 *
 * 两种起点：
 *   「每隔 N 分钟」 —— 从现在起算，第一次在 N 分钟后（用户设的就是"从现在开始循环"）
 *   其它四种       —— 锚在"几点几分"，今天这个点过了就顺延到下一个符合规则的日子
 */
/**
 * 把「重复规则 + 时刻」算成一个具体的 `at`，顺带给出人话标签。
 *
 * 抽出来是因为有两个调用方：新建（addRepeatReminder）和改期（reminder-submit 的编辑分支）。
 * 时间怎么算只能有一份 —— 两边各写一遍，迟早有一边算错而另一边看着是对的。
 *
 * 返回 `{ at, label }`，算不出来返回 null（时刻看不懂之类）。
 */
function resolveRepeatAt(clockStr, clean, now) {
  if (clean.kind === 'every') {
    const { minutes } = everyText(clean);
    return { at: now + minutes * 60000, label: '' };   // label 由调用方按自己的措辞拼
  }
  const t = parseClock(clockStr);
  if (!t) return null;
  const d = new Date(now);
  const seedAt = new Date(d.getFullYear(), d.getMonth(), d.getDate(), t.h, t.m, 0, 0).getTime();
  // from 用 now-1000：正好卡在这一分钟开头时，今天这个点也算"还没过"
  const at = nextRepeatAt({ at: seedAt, repeat: clean }, now - 1000);
  if (!at) return null;
  return { at, label: repeatLabel(clean, t) };
}

function addRepeatReminder(clockStr, repeat, text) {
  if (!repeat || !repeat.kind) return false;
  const clean = normalizeRepeat(repeat);
  if (!clean) return false;
  const now = Date.now();

  const res = resolveRepeatAt(clockStr, clean, now);
  if (!res) return false;

  if (clean.kind === 'every') {
    const { span, times } = everyText(clean);
    const tail = times ? `，共 ${times} 次` : '，不限次数';
    addReminderAt(res.at, text, clean);
    menuLog(`循环提醒 → 每 ${span}一次${tail}`);
    showNotice({ kind: 'info', text: `好，每 ${span}提醒你一次${tail}` });
    return true;
  }

  addReminderAt(res.at, text, clean);
  menuLog(`重复提醒 → ${res.label} · ${String(text || '').trim() || '时间到了'}`);
  showNotice({ kind: 'info', text: `好，${res.label} 提醒你` });
  return true;
}

/**
 * 这一小时该不该报？
 *
 * 抽成纯函数是为了能直接喂小时/分钟去测 —— reminderTick 里读的是真实时钟，
 * 没法在测试里"假装现在是十点"。
 */
function shouldReportHour(hour, minute) {
  const range = hourlyRange();
  if (!range) return false;
  return minute === 0 && hour >= range[0] && hour <= range[1];
}

/** 整点去重用的键：同一天同一小时算同一个 */
function hourKey(d) {
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}-${d.getHours()}`;
}

/**
 * 让桌宠说一句话。
 *
 * 返回 false 表示"现在说不出来"（窗口不存在 / 不可见）—— 调用方据此决定
 * 是把这事押后（提醒）还是就此放过（报时）。
 *
 * 分两种去处：
 *   报时 / 提醒 → **独立的通知窗**（主屏幕中间偏上，点击即关）
 *   其它（设置改了什么）→ 桌宠自己窗口里的气泡
 */
function fireSay(payload) {
  if (!payload) return false;
  if (payload.kind === 'hourly' || payload.kind === 'reminder') {
    return showNotice(payload);
  }
  // ★ `win.webContents.isDestroyed()` 这行本身就会抛 —— 窗口正在销毁时
  //   `win.isDestroyed()` 还是 false，但取 webContents 就炸。
  //   所以判活一律走 liveWebContents()，不要自己拼 isDestroyed 判断。
  const wc = liveWebContents(win);
  if (!wc) return false;
  try {
    if (!win.isVisible()) {
      if (process.argv.includes('--remindcheck')) {
        console.log('[say] 窗口不可见，放弃：' + JSON.stringify(payload));
      }
      return false;
    }
  } catch {
    return false;
  }
  try {
    wc.send('pet:say', payload);
    return true;
  } catch {
    return false;
  }
}

/**
 * 让桌宠马上说一句指定的话。
 *
 * 用在"设置改了什么"这类地方：让桌宠自己说一声，点击的结果就摆在他眼前了。
 * v2.11.1 起气泡和状态回执都在头顶同一套版式，不再有"脚下那条小提示条"。
 */
function sayNow(text) {
  return fireSay({ kind: 'chat', text });
}

// ---------------------------------------------------------------- 通知窗
/**
 * 「通知窗」—— 报时和提醒的弹出层。
 *
 * 为什么不接着用桌宠自己的气泡：
 *   气泡贴在桌宠身上。桌宠在屏幕角落、被全屏让位藏起来、或者用户压根没看它，
 *   到点那一声基本等于没响。用户原话："整点报时的弹出位置锁定在主屏幕中间偏上的位置，
 *   做成为点击关闭。不然容易忽视。"
 *
 * 所以通知窗：
 *   · 位置**锁在主屏幕中间偏上** —— 不跟桌宠跑、不跟鼠标跑、拖也拖不动
 *   · 独立置顶，桌宠藏起来了照样弹（全屏应用上面也盖得住）
 *   · **点一下就关**（也可以等它自己到点消失）
 *   · **胶囊形状** —— 圆角拉满（= 高度的一半），像个药丸
 *   · 一次只显示一条，多条排队 —— 后来的不会把前面的挤掉
 */

// 两个弹窗**同宽**：位置、样式才对得上，像一对东西而不是两个各弹各的窗。
//
// ★ 尺寸必须落在 DPI 网格上（snapSize 负责吸附），否则 Windows 会把窗口撑大几像素：
//   位置：物理像素得是整数 → 1.25 缩放下是 4 的倍数
//   尺寸：物理像素宽高还得是偶数 → 1.25 缩放下是 8 的倍数
//   实测：请求 640×72 @y=259 → 实得 640×76，胶囊就比另一个高 4px，对不齐。
//   640 / 72 / 104 / 136 在 1.25、1.5、1.0 三种缩放下都合格。
const NOTICE_W = 640;
const NOTICE_H = 72;             // 单行时的基准高度
const NOTICE_LINE_H = 32;        // 每多一行加多少（72+32=104、+64=136）
const NOTICE_MAX_LINES = 3;
const NOTICE_TOP_RATIO = 0.24;   // 主屏幕高度的 24% 处 —— 中间偏上
const NOTICE_MS_HOURLY = 10000;   // 报时自动消失
const NOTICE_MS_REMINDER = 15000; // 提醒自动消失
// 合并摘要多给 5 秒：一条摘要代表好几件事，而且它还带着前三条文案，
// 按单条的 15 秒计时会让人没读完就没了
const NOTICE_MS_MERGED = 20000;
const NOTICE_MS_INFO = 4000;      // 「已设置」这类回执 —— 看一眼就够，别赖着不走

let noticeWin = null;
let noticeReady = false;
let noticeQueue = [];
let noticeShowing = false;
/** 现在屏上那条（已经 shift 出队列了，稍后再说要靠它读回文案） */
let noticeCurrent = null;
let noticeTimer = null;
let noticeShownCount = 0;   // 一共弹出过几条（自检用来验"没有重复报"）

/** 「稍后再说」推迟多久 */
const SNOOZE_MIN = 10;

/**
 * DPI 网格步长（位置用，DIP）。
 *
 * Windows 按**物理像素**摆窗口。坐标 × scaleFactor 得是整数才算落在网格上，
 * 不在网格上时 Windows 会把窗口尺寸撑大几像素（实测：请求 640×72 @y=259
 * → 实得 640×**76**，胶囊就比另一个高 4px，两个弹窗对不齐）。
 *
 * scaleFactor 是分数 a/b 的话，坐标就必须是 b 的倍数：
 *   1.25 = 5/4 → 4 的倍数；1.5 = 3/2 → 2 的倍数；1 → 1 的倍数；2 → 1 的倍数。
 */
function dpiGridStep(scaleFactor) {
  // ★ 收一个可选的缩放比：待办面板可能停在**副屏**上，
  //   而副屏的缩放比常常跟主屏不同（1.25 主屏 + 1.0 副屏是最常见的组合）。
  //   拿主屏的步长去修副屏上的坐标，等于修不到点上 ——
  //   每停一次手就挪 1~3px（v2.7.1 修的就是这个）。
  const s = (scaleFactor > 0)
    ? scaleFactor
    : (screen.getPrimaryDisplay().scaleFactor || 1);
  let best = 1;
  let bestErr = Infinity;
  for (let b = 1; b <= 64; b++) {
    const err = Math.abs(Math.round(s * b) / b - s);
    if (err < bestErr - 1e-9) {
      bestErr = err;
      best = b;
      if (err < 1e-9) break;   // 找到精确分数就停，取最小分母
    }
  }
  return best;
}

/**
 * 尺寸的网格步长（DIP）。
 *
 * 位置只要物理像素是整数就行，但**尺寸**的物理像素宽高还得是**偶数** ——
 * 不然 Windows 会把窗口撑大（实测：请求宽 620 → 实得 623、宽 660 → 实得 663）。
 * 所以尺寸得落在"DIP × scaleFactor 是偶数整数"的格子上。
 *
 *   scale 1.25 → 8 的倍数（8×1.25=10，偶数）→ 640 / 72 / 104 / 136 都合格
 *   scale 1.5  → 4 的倍数（4×1.5=6）
 *   scale 1    → 2 的倍数
 */
function dpiSizeStep(scaleFactor) {
  // ★ 跟 `dpiGridStep()` 一样收一个可选缩放比：
  //   面板可能停在副屏上，副屏 100% + 主屏 125% 时，
  //   按主屏的 8 去取整，在副屏上就落不到偶数物理像素上，Windows 会撑大几像素。
  const s = (scaleFactor > 0)
    ? scaleFactor
    : (screen.getPrimaryDisplay().scaleFactor || 1);
  for (let step = 1; step <= 64; step++) {
    const phys = step * s;
    if (Number.isInteger(phys) && phys % 2 === 0) return step;
  }
  return 1;
}

/** 把坐标吸到 DPI 网格上 */
function snapCoord(v) {
  const step = dpiGridStep();
  return Math.round(Math.round(v / step) * step);
}

/** 把尺寸吸到 DPI 网格上（保证 Windows 原样给，不多撑几像素） */
function snapSize(v, scaleFactor) {
  const step = dpiSizeStep(scaleFactor);
  return Math.round(Math.round(v / step) * step);
}

/**
 * 通知窗和「自定义提醒」窗口共用的**顶部锚点**。
 *
 * 两个弹窗都用这个 y —— 它们的顶边落在同一条线上，看起来就是"同一种东西"，
 * 而不是屏幕上飘着两个位置不一样的窗。
 *
 * ★ y 必须落在 DPI 网格上：不在网格上的话 Windows 会把窗口高度撑大几像素，
 *   胶囊就跟另一个不一样高了。
 */
function noticeAnchorY() {
  const b = screen.getPrimaryDisplay().bounds;
  return snapCoord(b.y + (b.height - NOTICE_H) * NOTICE_TOP_RATIO);
}

/**
 * 把窗口**水平居中**到主屏幕上。
 *
 * ★ 为什么不能拿"请求宽度"去算居中位置：
 *   Windows 会把无边框窗口的实际宽度微调几个像素（请求 660 实得 663/665，
 *   什么时候调、调多少还不固定 —— 高度也一样）。
 *   照请求宽度算出来的 x，窗口实际就偏了 2~3px，两个胶囊对不齐，看着像没居中。
 *
 * ★ 为什么用 setPosition 而不是 setBounds：
 *   setBounds 会把宽高一起设回去，一设就又触发一次系统的微调，越调越偏。
 *   setPosition 只挪位置、不碰尺寸 —— 这是唯一稳的做法。
 */
function centerOnPrimary(win) {
  if (!winAlive(win)) return;
  try {
    const b = screen.getPrimaryDisplay().bounds;
    const cur = win.getBounds();
    const x = snapCoord(b.x + (b.width - cur.width) / 2);
    if (cur.x !== x) win.setPosition(x, cur.y);
  } catch {
    // 窗口正在被销毁 —— 居中不上了就算了
  }
}

/**
 * 通知窗该出现在哪儿：主屏幕正中、往上偏一点。
 *
 * y 是**顶部锚定**：高度变了（文字换行）顶部不动，只往下长 ——
 * 这样连续弹几条时它们的顶边是对齐的，不会一条高一条低地跳。
 *
 * x 也要吸到 DPI 网格上：不在网格上时 Windows 会把宽度撑大几像素，
 * 胶囊就跟「自定义提醒」那个不一样宽了。
 */
function noticeBounds(height) {
  const b = screen.getPrimaryDisplay().bounds;
  return {
    width: snapSize(NOTICE_W),
    height: snapSize(height || NOTICE_H),
    x: snapCoord(b.x + (b.width - NOTICE_W) / 2),
    y: noticeAnchorY(),
  };
}

/**
 * 粗算一行能放几个中文字。
 *
 * 640 宽减去左右两个小胶囊（标签 ~92 + 提示 ~78）和间隙，正文还剩约 400px。
 * 22px 字号下中文一字约 22px（18 字），英文数字一字约 12px（33 字 ≈ 20 个中文单位）。
 *
 * 这里取 **16** 故意偏小 —— 宁可先估多一行（胶囊高一点、随后被修正），
 * 也不能估少了（那样字会被裁掉 30ms，提醒看漏了最要命）。
 * 真正的行数由渲染层用 Range 精确数出来再报回来修正。
 */
const NOTICE_UNITS_PER_LINE = 16;

/** 文字宽度（以"中文字"为单位）：中文算 1，英文数字算 0.6 */
function noticeTextUnits(text) {
  let u = 0;
  for (const ch of String(text || '')) {
    u += /[\u2e80-\u9fff\uff00-\uffef]/.test(ch) ? 1 : 0.6;
  }
  return u;
}

/** 按文字长度估一个高度（渲染层之后还会量一次真实高度来修正） */
function noticeHeightFor(text) {
  const lines = Math.min(NOTICE_MAX_LINES,
    Math.max(1, Math.ceil(noticeTextUnits(text) / NOTICE_UNITS_PER_LINE)));
  return NOTICE_H + (lines - 1) * NOTICE_LINE_H;
}

function ensureNoticeWindow() {
  if (winAlive(noticeWin)) return noticeWin;
  const g = noticeBounds();
  noticeWin = new BrowserWindow({
    ...g,
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,          // 位置锁定：拖不动
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  noticeWin.setAlwaysOnTop(true, 'screen-saver');
  applyAppIcon(noticeWin);
  // 全屏应用上面也盖得住 —— 不然全屏打游戏时弹出来等于没弹
  noticeWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  noticeWin.on('closed', () => { noticeWin = null; noticeReady = false; });
  // ★ 这个回调是异步的 —— 跑的时候窗口可能已经被销毁了。
  //   `noticeWin.webContents` 在销毁中访问会抛 "Object has been destroyed"，
  //   而这里正好是"用户手快点掉通知窗"的时刻。
  noticeWin.webContents.on('did-finish-load', () => {
    if (!winAlive(noticeWin)) return;
    noticeReady = true;
  });
  noticeWin.loadFile(path.join(ROOT, 'src', 'main', 'notice.html'));
  return noticeWin;
}

/** 通知窗关掉了（用户点的，或者到点自动消失的）：关掉窗口，接着显示下一条 */
function onNoticeClosed() {
  noticeCurrent = null;
  if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null; }
  if (winAlive(noticeWin)) {
    try { noticeWin.destroy(); } catch { }
  }
  noticeWin = null;
  noticeReady = false;
  if (noticeQueue.length) {
    nextNotice();
  } else {
    noticeShowing = false;
  }
}

/** 弹出下一条通知 */
function nextNotice() {
  const item = noticeQueue.shift();
  if (!item) {
    noticeShowing = false;
    return;
  }
  noticeShowing = true;
  // 记住"现在屏上这条"，稍后再说要用它 —— 队列里的 item 已经被 shift 走了，
  // 光靠队列读不到当前这条。
  noticeCurrent = item;
  const w = ensureNoticeWindow();
  // 每次都重算位置：拔了显示器、换了主屏、分辨率变了都要跟上。
  // 高度按文字长度先估一个，渲染层量完真实高度会再来修正。
  try {
    w.setBounds(noticeBounds(noticeHeightFor(item.text)));
    // 宽高设完之后再按**实际宽度**居中 —— Windows 会微调无边框窗口的尺寸，
    // 照请求宽度算出来的位置会偏 2~3px。
    centerOnPrimary(w);
  } catch {
    // 窗口正在被销毁 —— 这条通知就别发了
    noticeShowing = false;
    return;
  }

  // ★ show 是 `did-finish-load` 的**异步**回调 ——
  //   从这里到回调真正跑，中间可能隔了几百毫秒，窗口完全可能已经被销毁了
  //   （用户手快点了、或者 clearNotices() 收走了）。
  //
  //   而 `noticeWin.isDestroyed()` 在**销毁进行中**时仍然返回 false，
  //   紧接着的 `noticeWin.webContents.send(...)` 就会抛
  //   "TypeError: Object has been destroyed"。
  //
  //   这个异常发生在**定时器回调**里 → uncaughtException →
  //   Electron 弹一个**没法关的系统级红叉框**，直接把桌宠挡住。
  //   用户看到的正是那个框。
  //
  //   所以这里用 safeSend：它把整个访问包在 try/catch 里，
  //   销毁中的窗口一律当"没了"处理。
  const show = () => {
    const ok = safeSend(noticeWin, 'pet:notice', {
      kind: item.kind,
      text: item.text,
      hint: item.hint || '',
      // 「稍后再说」只给**到点提醒**。报时推迟没意义
      //（"十点整"挪到十点十分报是什么东西），操作回执更是没什么好推迟的。
      canSnooze: item.kind === 'reminder',
    });
    if (!ok) {
      // 窗口没了，这条通知就作废 —— 排下一条
      noticeShowing = false;
      if (noticeQueue.length) nextNotice();
      return;
    }
    noticeShownCount++;
    // showInactive：不抢焦点，用户正在打字的话光标不会被夺走
    try {
      noticeWin.showInactive();
    } catch {
      // 窗口正在被销毁 —— 忽略
    }
    if (noticeTimer) clearTimeout(noticeTimer);
    noticeTimer = setTimeout(onNoticeClosed,
      item.holdMs
      || (item.kind === 'reminder' ? NOTICE_MS_REMINDER
        : item.kind === 'info' ? NOTICE_MS_INFO
          : NOTICE_MS_HOURLY));
  };

  if (noticeReady) show();
  else {
    // 挂回调这一步本身也可能撞上"窗口正在被销毁"
    const wc = liveWebContents(w);
    if (!wc) {
      noticeShowing = false;
      if (noticeQueue.length) nextNotice();
      return;
    }
    try {
      wc.once('did-finish-load', show);
    } catch {
      noticeShowing = false;
    }
  }
}

/**
 * 显示一条通知。返回 true 表示"已经受理"（排队成功）。
 *
 * 报时和提醒都走这里。
 */
function showNotice(payload) {
  if (!payload || !payload.text) return false;
  noticeQueue.push({
    // 三种：报时 / 到点提醒 / 「已设置」这类回执。都是同一个胶囊，只是标签不同
    kind: payload.kind === 'reminder' ? 'reminder'
      : payload.kind === 'info' ? 'info' : 'hourly',
    text: String(payload.text),
    // 右端那句提示。默认「点击关闭」，合并摘要时换成「全部知道了」
    hint: payload.hint ? String(payload.hint) : '',
    // 自己指定停留时间（不传就按 kind 的默认值）
    holdMs: Number(payload.holdMs) > 0 ? Number(payload.holdMs) : 0,
  });
  if (!noticeShowing) nextNotice();
  return true;
}

/** 调试：读通知窗当前显示了什么（给自检用） */
function noticeState() {
  const wc = liveWebContents(noticeWin);
  if (!wc) return Promise.resolve(null);
  return wc
    .executeJavaScript('({ text: window.__noticeText || "", hint: window.__noticeHint || "",'
      + ' count: window.__noticeCount || 0 })')
    .catch(() => null);
}

/** 调试：读通知窗的胶囊形状（圆角半径、宽高、真实行数）—— 给自检用 */
function noticeShape() {
  const wc = liveWebContents(noticeWin);
  if (!wc) return Promise.resolve(null);
  return wc
    .executeJavaScript('window.__noticeShape ? window.__noticeShape() : null')
    .catch(() => null);
}

/** 调试：读通知窗当前的位置（给自检用） */
function noticeBoundsNow() {
  if (!winAlive(noticeWin)) return null;
  try { return noticeWin.getBounds(); } catch { return null; }
}

/**
 * 把通知窗全收了：关掉当前这条、清空排队。
 *
 * 自检里每换一个场景就要先收一下 —— 不然上一条还挂在屏幕上，
 * 下一条只能排队等着显示，测出来的是"延迟"不是"对不对"。
 */
function clearNotices() {
  noticeQueue = [];
  noticeCurrent = null;
  noticeShowing = false;
  if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null; }
  if (noticeWin && !noticeWin.isDestroyed()) noticeWin.destroy();
  noticeWin = null;
  noticeReady = false;
}

// ---------------------------------------------------------------- 倒计时小胶囊
/**
 * 桌宠头顶那些小倒计时胶囊。**一条提醒一颗，各显示各的**。
 *
 * 为什么要有它：设了「15 分钟后提醒我」之后，到点之前那 15 分钟屏幕上
 * 什么提示都没有 —— 不知道到底设上没、还剩多久，心里没底就只能干等。
 * 大胶囊（通知窗）是"到点那一刻"才出现的，这个小的负责"到点之前"那一段。
 *
 * 几个刻意的选择：
 *   · **一条提醒一颗胶囊**。早先只显示最近到期那颗、末尾挂 `+N`，
 *     用户提出来"多个计时的时候现在是重叠的，只能显示一个，需要改成显示多个小胶囊"——
 *     确实，`+N` 只告诉你"还有",不告诉你还有几件、还剩多久、是什么事。
 *   · **位置是它自己的绝对坐标**（用户明确要求"桌宠拖动时小胶囊不要跟着动"）：
 *     桌宠拖到哪儿都不关它们事。第一次出现时才贴着桌宠头顶放一下。
 *   · **整摞一起动**：按住任意一颗拖，其余几颗跟着平移 —— 它们是一组，
 *     各拖各的迟早叠成一堆互相盖住的东西。存的是**第一颗**（最早到期）的中心点。
 *   · **不抢焦点**（focusable:false + showInactive）—— 它只是个倒计时钟，
 *     不该打断你正在打的字。
 *   · **右键只关这一颗胶囊，不取消提醒**（用户明确要求："小胶囊上右键是关闭胶囊，
 *     不是取消计时"）。关掉的是"看见它"这件事，到点照样提醒 ——
 *     跟"取消提醒"是两件事，想取消要走托盘菜单。
 *     关掉的状态记在提醒上（`pillHidden`），下一 tick 不会又冒出来。
 */
const PILL_W = 200;   // **初始**宽度（8 的倍数）；真实宽度由渲染层量出来再报，见 resizePill
const PILL_H = 40;    // 8 的倍数
const PILL_GAP = 10;  // 跟桌宠之间留的空隙
const PILL_STEP = 48; // 上下相邻两颗的间距（40 + 8）。48 是 4 的倍数 —— 堆叠时也不能离开 DPI 网格

/** 提醒 id → { win, ready } */
const pillWins = new Map();
/** 当前从早到晚排好的 id 顺序；第 0 颗是锚点（`pillPos` 记的是它的中心点） */
let pillOrder = [];
let pillDragging = false;
let pillDragTimer = null;
let pillDragGrab = { x: 0, y: 0 };      // 按下时光标在被拖那颗胶囊内的位置
let pillDragLeadStart = { x: 0, y: 0 }; // 被拖那颗按下去时的左上角
let pillDragSnapshot = [];              // 按下时每颗的位置，拖的时候整体平移

/** 小胶囊自己记的绝对位置（第一颗的中心点）；还没摆过就是 null */
function pillSavedPos() {
  const p = configStore.load().pillPos;
  if (!p || !Number.isFinite(p.cx) || !Number.isFinite(p.cy)) return null;
  return { cx: p.cx, cy: p.cy };
}

/** 这个矩形还有没有大半块落在某块屏幕里（换显示器、拔屏之后可能跑到屏幕外） */
function pillOnSomeDisplay(x, y, w, h) {
  return screen.getAllDisplays().some((d) => {
    const b = d.bounds;
    const ow = Math.min(x + w, b.x + b.width) - Math.max(x, b.x);
    const oh = Math.min(y + h, b.y + b.height) - Math.max(y, b.y);
    return ow >= w * 0.5 && oh >= h * 0.5;
  });
}

/** 第一次出现时贴哪儿：桌宠头顶正中；桌宠贴到屏幕顶了就放脚下 */
function defaultPillPos(width) {
  if (!win || win.isDestroyed()) return null;
  const wb = win.getBounds();
  const dsp = screen.getDisplayNearestPoint({
    x: Math.round(wb.x + wb.width / 2),
    y: Math.round(wb.y + wb.height / 2),
  }).bounds;
  let y = wb.y - PILL_H - PILL_GAP;
  if (y < dsp.y + 2) y = wb.y + wb.height + PILL_GAP;
  return {
    x: snapCoord(wb.x + (wb.width - width) / 2),
    y: snapCoord(y),
  };
}

/**
 * 整摞胶囊的锚点 = **第一颗**（最早到期）的中心点。
 *
 * ★ 和桌宠是两个独立的东西：有存档就用存档，桌宠拖到哪儿都不重算。
 *   只有"没摆过"或"换显示器导致旧坐标出界"时才回到桌宠头顶。
 * ★ `fresh` 标明"这个位置是临时算的，不是用户摆的"——调用方要顺手重新钉一次，
 *   否则每秒 tick 都会退回这里，又变回"跟着桌宠跑"。
 */
function pillAnchor(width0) {
  const w0 = Math.max(80, width0 || PILL_W);
  const saved = pillSavedPos();
  if (saved) {
    const x = snapCoord(saved.cx - w0 / 2);
    const y = snapCoord(saved.cy - PILL_H / 2);
    if (pillOnSomeDisplay(x, y, w0, PILL_H)) return { cx: saved.cx, cy: saved.cy, fresh: false };
  }
  const d = defaultPillPos(w0);
  if (!d) return null;
  return { cx: d.x + w0 / 2, cy: d.y + PILL_H / 2, fresh: true };
}

/**
 * 把整摞胶囊按锚点排好：第一颗占锚点，后面的往下依次排。
 *
 * 宽度各不相同，所以 **x 按各自宽度居中到锚点 cx**；y 用同一个步长往下走。
 * 一摞放不下（贴着屏幕底）就整体上移，别让最后几颗掉到看不见的地方。
 */
function layoutPills(pending) {
  const ids = pending
    .map((r) => r.id)
    .filter((id) => {
      const rec = pillWins.get(id);
      return rec && winAlive(rec.win);
    });
  pillOrder = ids;
  if (!ids.length) return;

  const first = pillWins.get(ids[0]).win;
  let firstBounds;
  try { firstBounds = first.getBounds(); } catch { return; }
  const anchor = pillAnchor(firstBounds.width);
  if (!anchor) return;

  const b = screen.getDisplayNearestPoint({
    x: Math.round(anchor.cx),
    y: Math.round(anchor.cy),
  }).bounds;
  let y0 = snapCoord(anchor.cy - PILL_H / 2);
  const totalH = PILL_H + (ids.length - 1) * PILL_STEP;
  if (y0 + totalH > b.y + b.height - 4) {
    y0 = snapCoord(Math.max(b.y + 4, b.y + b.height - 4 - totalH));
  }

  ids.forEach((id, i) => {
    const w = pillWins.get(id).win;
    const wb = w.getBounds();
    const x = snapCoord(anchor.cx - wb.width / 2);
    const y = y0 + i * PILL_STEP;
    // 高度也一起掰回来：位置一旦落在 DPI 网格外，Windows 会把 40 撑成 42/44，
    // 之后按中心点反算就会差 1~2px（表现为"松手后胶囊自己跳一下"）。
    if (wb.x !== x || wb.y !== y || wb.height !== PILL_H) {
      w.setBounds({ x, y, width: wb.width, height: PILL_H });
    }
  });

  // 第一次露面就把位置**定下来**：先贴着桌宠头顶放一下，
  // 然后记成绝对坐标 —— 从这一刻起它跟桌宠各走各的，桌宠再挪它也不动。
  if (!pillSavedPos() || anchor.fresh) {
    configStore.save({ pillPos: { cx: anchor.cx, cy: y0 + PILL_H / 2 } });
  }
}

/** 新胶囊先落在哪儿：有存档贴存档，没有就贴桌宠头顶（随后 layoutPills 会摆正） */
function pillInitialPos() {
  const saved = pillSavedPos();
  if (saved) {
    const x = snapCoord(saved.cx - PILL_W / 2);
    const y = snapCoord(saved.cy - PILL_H / 2);
    if (pillOnSomeDisplay(x, y, PILL_W, PILL_H)) return { x, y };
  }
  return defaultPillPos(PILL_W) || { x: 0, y: 0 };
}

/** 没有就造一颗。返回 { win, ready } */
function ensurePill(id) {
  const had = pillWins.get(id);
  if (had && winAlive(had.win)) return had;

  const pos = pillInitialPos();
  const w = new BrowserWindow({
    width: PILL_W,
    height: PILL_H,
    x: pos.x,
    y: pos.y,
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,              // 位置由主进程算（用户拖动走 startPillDrag）
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    focusable: false,            // 只是个钟，别抢输入焦点
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const rec = { win: w, ready: false };
  pillWins.set(id, rec);

  w.setAlwaysOnTop(true, 'screen-saver');
  applyAppIcon(w);
  w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  w.loadFile(path.join(__dirname, 'timer-pill.html'));

  // ★ 这里有**两个**时刻，得分开：
  //   · 内容得等**页面脚本挂上 IPC 监听之后**才送 ——
  //     `did-finish-load` 才是那个时刻。`ready-to-show` 只代表第一帧画出来了，
  //     页面脚本可能还没跑，这时候发出去的消息**没人收**，
  //     胶囊就一直停在 `--:--` / 空白。
  //   · 露面得等**内容量过宽度之后**，不然会先闪一下"初始宽"再跳到正确宽度。
  //
  // ★ 而且透明窗口的 `ready-to-show` **不一定触发** ——
  //   主窗口那边就踩过这个坑（所以那边挂了三条兜底路径），胶囊窗原来只有一条。
  //   万一它不来，`rec.ready` 永远是 false：内容送不进去、`showInactive()` 也不会被调，
  //   胶囊根本不露面。所以补 `did-finish-load` 和一个定时器两条兜底。
  let contentSent = false;
  let pillShown = false;

  const showPillSoon = () => {
    if (pillShown || !contentSent || !winAlive(w)) return;
    pillShown = true;
    // 量完宽度再露面，不然会先闪一下"初始宽"、再跳到正确宽度
    setTimeout(() => {
      if (!winAlive(w)) return;
      updateTimerPill();        // 宽度变了，按真实宽度重新摆一次
      try {
        w.showInactive();
      } catch {
        /* 窗口正在被销毁 */
      }
    }, 90);
  };

  const sendContent = () => {
    if (contentSent || !winAlive(w)) return;
    contentSent = true;
    rec.ready = true;
    updateTimerPill();          // 先送内容：让它量出真实宽度
    showPillSoon();
  };

  // 主路径：页面加载完 → 脚本肯定挂上监听了 → 送内容 → 露面
  w.webContents.once('did-finish-load', () => {
    sendContent();
    showPillSoon();
  });
  // 兜底一：ready-to-show 早到的话，至少把窗露出来
  w.once('ready-to-show', showPillSoon);
  // 兜底二：万一上面两个事件都不来，1.2 秒后也照样点亮
  setTimeout(() => {
    sendContent();
    showPillSoon();
  }, 1200);

  w.on('closed', () => {
    if (pillWins.get(id) === rec) pillWins.delete(id);
  });
  return rec;
}

/** 收掉某一颗（提醒没了 / 用户右键关掉） */
function destroyPill(id) {
  const rec = pillWins.get(id);
  pillWins.delete(id);
  if (rec && winAlive(rec.win)) {
    try { rec.win.destroy(); } catch { }
  }
}

/** 全收掉 */
function hideAllPills() {
  if (pillDragTimer) { clearInterval(pillDragTimer); pillDragTimer = null; }
  pillDragging = false;
  pillDragSnapshot = [];
  pillOrder = [];
  for (const id of [...pillWins.keys()]) destroyPill(id);
}

/**
 * 渲染层量完真实内容宽度报上来，把窗口撑到正好。
 *
 * ★ 宽度取 **8 的倍数**：Windows 按物理像素取整，本机 125% 缩放下
 *   DIP 宽度必须是 8 的倍数（8×1.25=10，偶数），否则实得宽度会多 3~4px，
 *   胶囊右边就多出一条空边（v1.6.1 查这个查了很久）。
 * ★ 中心不动：往两边长，不从左边顶出去。
 */
function resizePill(id, contentWidth) {
  const rec = pillWins.get(id);
  if (!rec || !winAlive(rec.win)) return;
  const want = Math.min(464, Math.max(96, Math.round(Number(contentWidth) || 0)));
  const width = Math.ceil(want / 8) * 8;
  try {
    const cur = rec.win.getBounds();
    if (Math.abs(cur.width - width) < 2) return;
    const cx = cur.x + cur.width / 2;
    rec.win.setBounds({
      x: snapCoord(cx - width / 2),
      y: cur.y,
      width,
      height: PILL_H,
    });
  } catch {
    // 窗口正在被销毁 —— 尺寸没改成就算了
  }
}

/**
 * 开始拖：按住哪一颗都行，**整摞一起动**。
 *
 * 为什么不用 CSS 的 `-webkit-app-region: drag`：被设成拖动区域之后，
 * 那块地方会把右键事件一起吞掉，「右键关掉」就没了。
 * 所以拖动自己做：按下时记住"光标抓在这颗胶囊的哪个点"，
 * 之后用 16ms 轮询光标位置来挪窗口 —— 鼠标跑多快都能跟住，
 * 也不依赖渲染层的 mousemove（鼠标一出窗口就收不到了）。
 */
function startPillDrag(id) {
  const rec = pillWins.get(id);
  if (!rec || !winAlive(rec.win)) return;
  const pt = screen.getCursorScreenPoint();
  let b;
  try {
    b = rec.win.getBounds();
  } catch {
    return;                            // 窗口正在被销毁
  }
  pillDragLeadStart = { x: b.x, y: b.y };
  pillDragGrab = { x: pt.x - b.x, y: pt.y - b.y };
  pillDragSnapshot = [];
  for (const r of pillWins.values()) {
    if (!winAlive(r.win)) continue;
    try {
      const rb = r.win.getBounds();
      pillDragSnapshot.push({ win: r.win, x: rb.x, y: rb.y });
    } catch {
      /* 这颗正在被销毁，跳过 */
    }
  }
  pillDragging = true;
  if (pillDragTimer) clearInterval(pillDragTimer);
  pillDragTimer = setInterval(() => {
    if (!pillDragging) return;
    if (!pillDragSnapshot.length) { stopPillDrag(false); return; }
    const p = screen.getCursorScreenPoint();
    // 先算"被拖那颗"该到哪儿，再把同一个位移套给其余几颗 ——
    // 各算各的话，宽度不同会让整摞在拖动途中慢慢错位。
    const nx = snapCoord(p.x - pillDragGrab.x);
    const ny = snapCoord(p.y - pillDragGrab.y);
    const dx = nx - pillDragLeadStart.x;
    const dy = ny - pillDragLeadStart.y;
    for (const s of pillDragSnapshot) {
      if (!winAlive(s.win)) continue;
      try {
        s.win.setPosition(snapCoord(s.x + dx), snapCoord(s.y + dy));
      } catch {
        // 这颗正在被销毁 —— 跳过，别让整个拖拽轮询崩掉
      }
    }
  }, 16);
}

/**
 * 松手：把**第一颗**（锚点）拖到的地方存成绝对坐标（中心点）。
 *
 * ★ 先夹屏幕内、再 snap 到 DPI 网格、最后由左上角反推中心点。
 *   顺序不能反过来：如果先算中心点再夹，Windows 可能已经把窗口位置微调过
 *   1~2px（非网格坐标），下一 tick 用 snapCoord(cy - H/2) 反算就会差 2px，
 *   表现为"松手后胶囊自己跳一下"。用 snap 过的左上角反推，两次落在同一个像素上。
 * ★ 用 PILL_H 而不是实测高度：实测高度可能已经被 Windows 撑大过。
 */
function stopPillDrag(save) {
  if (pillDragTimer) { clearInterval(pillDragTimer); pillDragTimer = null; }
  const was = pillDragging;
  pillDragging = false;
  pillDragSnapshot = [];
  if (!was || !save) return;

  const firstId = pillOrder[0];
  const rec = firstId ? pillWins.get(firstId) : null;
  if (!rec || !winAlive(rec.win)) return;

  let pb;
  try { pb = rec.win.getBounds(); } catch { return; }
  // 夹回屏幕里：别让用户把胶囊拖到看不见的地方，那等于把它弄丢了
  const b = screen.getDisplayNearestPoint({
    x: Math.round(pb.x + pb.width / 2),
    y: Math.round(pb.y + PILL_H / 2),
  }).bounds;
  let x = Math.min(Math.max(pb.x, b.x + 4), b.x + b.width - pb.width - 4);
  let y = Math.min(Math.max(pb.y, b.y + 4), b.y + b.height - PILL_H - 4);
  x = snapCoord(x);
  y = snapCoord(y);
  try { rec.win.setBounds({ x, y, width: pb.width, height: PILL_H }); } catch { return; }
  const cx = Math.round(x + pb.width / 2);
  const cy = Math.round(y + PILL_H / 2);
  configStore.save({ pillPos: { cx, cy } });
  petLog(`小胶囊位置 → (${cx}, ${cy})`);
  updateTimerPill();            // 其余几颗按新锚点重新排，别留着拖动途中的错位
}

/**
 * 每秒跟一次：有提醒就显示/更新，没有就收掉。
 *
 * 桌宠被用户藏起来时小胶囊也跟着收 —— 桌宠都不在屏幕上了，
 * 头顶上挂一串倒计时飘在那里说不过去。
 */
/**
 * 这条提醒值不值得挂一颗小胶囊？
 *
 *   一次性、「每隔 N 分钟」→ **挂**。都是短倒计时，胶囊本来就是为这个做的。
 *   「每天 / 工作日 / 每周 / 每月」→ **不挂**：一条"每天 9 点"的倒计时能顶 20 小时，
 *     挂在桌宠头上等于常驻一块广告牌。
 *
 * 循环提醒挂了也不算常驻：次数用完它自己就出队了，胶囊跟着消失。
 */
function pillWorthy(r) {
  if (!r || !r.repeat || !r.repeat.kind) return true;
  return r.repeat.kind === 'every';
}

function updateTimerPill() {
  if (!winAlive(win)) { hideAllPills(); return; }
  // ★ 桌宠不可见的时候，胶囊**分两种情况**（v2.7.2）：
  //
  //   ① 全屏让位把它藏了（`fsHidden`）→ 胶囊**照样挂**。
  //      倒计时是"还剩几分钟"的信息，跟桌宠在不在屏幕上没关系；
  //      全屏看视频/开会的时候，恰恰是最需要知道还剩多久的时候。
  //      用户原话：「全屏时胶囊也别藏」。
  //   ② 用户自己从托盘/热键藏的（`userHidden`）→ 连胶囊一起收。
  //      那一下的意思是"这一整套我都先不想看"，留一颗胶囊飘在空处更怪。
  //      （这一条是原来的行为，没动。）
  try {
    if (!win.isVisible() && !(fsHidden && !userHidden)) { hideAllPills(); return; }
  } catch {
    hideAllPills();
    return;
  }

  const now = Date.now();
  // pillHidden = 用户右键关掉的那颗：提醒还在，只是不显示
  // ★ v2.11.0 番茄钟：伪装成一条一次性提醒混进来，
  //   ensurePill / layoutPills / resizePill 全都按 id 管窗口，一行都不用重写。
  const pomoRec = pomoPillRecord(now);
  const pending = reminderList()
    .filter((r) => (r.at || 0) > now && !r.pillHidden && pillWorthy(r))
    .concat(pomoRec ? [pomoRec] : [])
    .sort((a, b) => (a.at || 0) - (b.at || 0));

  // 到点了 / 被取消了 / 被关掉了 —— 对应的窗口都收掉
  const keep = new Set(pending.map((r) => r.id));
  for (const id of [...pillWins.keys()]) {
    if (!keep.has(id)) destroyPill(id);
  }
  if (!pending.length) { pillOrder = []; return; }

  for (const r of pending) ensurePill(r.id);
  if (!pillDragging) layoutPills(pending);   // 拖的时候别跟用户抢

  pending.forEach((r) => {
    const rec = pillWins.get(r.id);
    if (!rec || !rec.ready) return;
    safeSend(rec.win, 'pet:timer-state', {
      remain: (r.at || 0) - now,
      text: String(r.text || ''),
    });
  });
}

/**
 * 右键某一颗：**只关这颗胶囊，提醒照旧**（到点还会提醒）。
 *
 * 两者是不同的事：关胶囊 = 我不想看见这个倒计时；取消提醒 = 到点别叫我。
 * 早先右键直接 cancelReminder，等于把"关显示"当成了"取消"——
 * 用户明确要求改掉。想取消提醒走托盘菜单里的「定时提醒」。
 *
 * 关掉的状态记在提醒对象上（`pillHidden`），不放内存 ——
 * 放内存的话重启一次它又冒出来，等于没关。
 */
function dismissPill(id) {
  // ★ 番茄钟胶囊不是一条提醒：右键只收起这次的显示，计时继续跑。
  //   记在内存里就够了 —— 它是一次会话，重启本来也不该接着跑。
  if (id === POMODORO_PILL_ID) {
    pomodoro.pillHidden = true;
    petLog("[pomodoro] 右键收起胶囊，计时继续");
    destroyPill(id);
    updateTimerPill();
    return;
  }
  let hit = false;
  const list = reminderList().map((r) => {
    if (r.id !== id) return r;
    hit = true;
    return { ...r, pillHidden: true };
  });
  if (!hit) return;
  saveReminders(list);
  menuLog(`倒计时小胶囊 → 只关胶囊，提醒保留（${id}）`);
  destroyPill(id);
  updateTimerPill();            // 剩下的往上补位
}

/** 从 IPC 的发送者认出是哪一颗胶囊 —— 一颗一个窗口，不能再假定"只有一个" */
function pillIdOf(sender) {
  for (const [id, r] of pillWins) {
    const wc = liveWebContents(r.win);
    if (wc && wc === sender) return id;
  }
  return '';
}

/** 调试：现在挂着几颗胶囊 */
function pillCount() {
  let n = 0;
  for (const r of pillWins.values()) if (winAlive(r.win)) n++;
  return n;
}

/** 调试：每颗胶囊的窗口矩形，**按屏幕 y 从上到下**排（给自检用） */
function pillsNow() {
  const out = [];
  for (const [id, r] of pillWins) {
    if (!winAlive(r.win)) continue;
    let b;
    try { b = r.win.getBounds(); } catch { continue; }
    out.push({ id, x: b.x, y: b.y, width: b.width, height: b.height });
  }
  return out.sort((a, b) => a.y - b.y || a.x - b.x);
}

/** 调试：读某一颗显示的内容和形状（给自检用） */
function pillShapeAt(index) {
  const row = pillsNow()[index || 0];
  if (!row) return Promise.resolve(null);
  const rec = pillWins.get(row.id);
  const wc = liveWebContents(rec && rec.win);
  if (!wc) return Promise.resolve(null);
  return wc
    .executeJavaScript('window.__pillShape ? window.__pillShape() : null')
    .catch(() => null);
}

/**
 * 等某一颗胶囊**真的有内容**了再返回（给自检用）。
 *
 * ★ 为什么不能死等固定时长：
 *   胶囊的内容是**异步**送进去的 —— 主进程等页面脚本挂上 IPC 监听
 *   （`did-finish-load`）才发 `pet:timer-state`，页面收到后再渲染出文字。
 *   死等 1 秒在快机器上够用、在慢机器上就偶发"内容还没到就开测"，
 *   判出来的失败是**假的**，而且会掩盖真正的 bug。
 *   轮询等的是"条件成立"，不是"时间够了"。
 */
async function waitPillReady(index, timeoutMs = 8000) {
  const t0 = Date.now();
  let last = null;
  for (;;) {
    last = await pillShapeAt(index);
    // 有倒计时（形如 4:59）且有提醒语 = 内容真的到位了
    if (last && /^\d+:\d{2}$/.test(String(last.time || '')) && String(last.text || '').trim()) {
      return last;
    }
    if (Date.now() - t0 >= timeoutMs) return last;
    await new Promise((r) => setTimeout(r, 150));
  }
}

// ------------------------------------------------- 番茄钟（v2.11.0 起）
/**
 * 25 分钟专注 × N 轮、轮间短休、最后一轮后长休，跑完自动停。
 *
 * ★ 为什么运行态只放内存、不进 config：
 *   reminderTick 每秒跑一次，把「当前阶段 / 剩余秒 / 第几轮」写进配置
 *   就是每秒一次全量写盘。而且番茄钟是**一次会话**，重启桌宠后本来
 *   也不该"接着上次没跑完的 17 分钟"继续跑。落盘的只有四个偏好标量。
 *
 * ★ 为什么挂进 reminderTick 而不是另起一个 setInterval：
 *   项目已经有每秒一次的 tick，另起一个只会多一条时间线，
 *   自检也没法用同一个假时钟把两条一起拨。
 *
 * ★ 为什么胶囊用「虚拟 id 混进 pending」：
 *   ensurePill / layoutPills / resizePill / hideAllPills 全是按 id 管一摞窗口，
 *   复用它们比再写一套窗口生命周期省得多，位置也自动跟现有胶囊对齐。
 */
const POMODORO_PILL_ID = '__pomodoro__';
const POMO_LABELS = {
  idle: '未开始', focus: '专注', short: '短休', long: '长休', done: '已完成',
};

let pomodoro = {
  running: false,
  paused: false,
  phase: 'idle',        // idle | focus | short | long | done
  round: 0,             // 当前第几轮（1..rounds）
  phaseEndAt: 0,        // 当前阶段结束的绝对时间戳
  phaseStartAt: 0,
  pausedRemainMs: 0,    // 暂停时冻结的剩余时间
  pillHidden: false,    // 右键收起胶囊，下次 start 时复位
};

/** 白名单收敛：配置被手改坏（0 / 负数 / NaN / 巨大值）也不会让倒计时变 NaN。 */
function pomoCfg() {
  const c = configStore.load();
  const clamp = (v, lo, hi, dflt) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
  };
  return {
    focus: clamp(c.pomoFocusMin, 1, 180, 25),
    breakMin: clamp(c.pomoBreakMin, 1, 60, 5),
    longMin: clamp(c.pomoLongBreakMin, 1, 180, 15),
    rounds: clamp(c.pomoRounds, 1, 12, 4),
  };
}

/** 对外快照。remainMs 每次现算，不缓存 —— 面板和自检都要读到「现在」。 */
function pomoState() {
  const p = pomodoro;
  const cfg = pomoCfg();
  const now = Date.now();
  const remainMs = !p.running ? 0
    : p.paused ? p.pausedRemainMs
      : Math.max(0, p.phaseEndAt - now);
  return {
    running: p.running,
    paused: p.paused,
    phase: p.phase,
    phaseLabel: POMO_LABELS[p.phase] || '未开始',
    round: p.round,
    rounds: cfg.rounds,
    remainMs,
    focusMin: cfg.focus,
    breakMin: cfg.breakMin,
    longMin: cfg.longMin,
    phaseEndAt: p.phaseEndAt,
  };
}

/** 胶囊上那行字。要短 —— timer-pill.html 的 .text 是 max-width:300px + 省略号。 */
function pomoPillText() {
  const s = pomoState();
  const who = s.phase === 'done' ? '收工啦'
    : s.phase === 'long' ? '长休 · 收工'
      : s.phase === 'short' ? `短休 · 第 ${s.round}/${s.rounds} 轮`
        : `专注 · 第 ${s.round}/${s.rounds} 轮`;
  return (s.paused ? '已暂停 · ' : '') + who;
}

/**
 * 把番茄钟伪装成一条「一次性提醒」混进胶囊列表。
 * ★ at 用 now + remain 而不是 phaseEndAt：updateTimerPill 内部是
 *   (r.at - now) 算剩余，自检把时钟拨到假 now 时两者会差一截。
 */
function pomoPillRecord(now) {
  const p = pomodoro;
  if (!p.running || p.pillHidden || p.phase === 'idle' || p.phase === 'done') return null;
  const remain = p.paused ? p.pausedRemainMs : Math.max(0, p.phaseEndAt - now);
  return {
    id: POMODORO_PILL_ID,
    at: now + remain,
    text: pomoPillText(),
    pillHidden: false,
  };
}

/** 陪坐状态推给常驻桌宠窗口（preload → app.js → canvasPet）。 */
function pushCompanion() {
  const p = pomodoro;
  const playing = p.running && !p.paused
    && (p.phase === 'focus' || p.phase === 'short' || p.phase === 'long');
  if (winAlive(win)) {
    safeSend(win, 'pet:companion', {
      // 只有专注时段进「陪坐」姿态；整段会话都不自言自语
      active: playing && p.phase === 'focus',
      quiet: playing,
      phase: p.phase,
    });
  }
}

/** 状态变了：菜单 / 面板 / 胶囊 / 陪坐 一起刷，避免四个地方说四种话。 */
function afterPomoChange() {
  refreshTrayMenu();
  pushSettings();
  pushCompanion();
  updateTimerPill();
}

function setPomoPhase(phase, durationMs, now) {
  pomodoro.phase = phase;
  pomodoro.phaseStartAt = now;
  pomodoro.phaseEndAt = now + durationMs;
  pomodoro.paused = false;
  pomodoro.pausedRemainMs = 0;
}

/** 阶段到点：弹通知 + 响一声 + 推进到下一阶段。 */
function advancePomodoro(now) {
  const p = pomodoro;
  const cfg = pomoCfg();
  const from = p.phase;
  let text = '';

  if (from === 'focus') {
    if (p.round < cfg.rounds) {
      setPomoPhase('short', cfg.breakMin * 60000, now);
      text = `第 ${p.round}/${cfg.rounds} 轮专注结束，休息 ${cfg.breakMin} 分钟`;
    } else {
      setPomoPhase('long', cfg.longMin * 60000, now);
      text = `${cfg.rounds} 轮全部完成，长休 ${cfg.longMin} 分钟`;
    }
  } else if (from === 'short') {
    p.round += 1;
    setPomoPhase('focus', cfg.focus * 60000, now);
    text = `休息好了，开始第 ${p.round}/${cfg.rounds} 轮专注`;
  } else if (from === 'long') {
    p.running = false;
    p.paused = false;
    p.phase = 'done';
    p.phaseEndAt = now;
    text = '番茄钟跑完了，这一轮干得不错';
  } else {
    return false;
  }

  // ★ 通知一定弹，音效按现有规矩（静音 / 勿扰时不响，但绝不静默切换阶段）。
  //   跟整点报时不同：这里通知窗没起来也照样推进，不把阶段卡住。
  showNotice({ kind: 'info', text });
  if (playSfx('reminder')) { lastSfxName = 'reminder'; sfxPlayCount++; }
  petLog(`[pomodoro] ${from} → ${p.phase}（第 ${p.round}/${cfg.rounds} 轮）`);
  afterPomoChange();
  return true;
}

/** 每秒从 reminderTick 调一次。一次 tick 只推一步，避免假时钟下连跳。 */
function pomoTick(now) {
  const p = pomodoro;
  if (!p.running || p.paused) return false;
  if (p.phase === 'idle' || p.phase === 'done') return false;
  if (now < p.phaseEndAt) return false;
  return advancePomodoro(now);
}

function startPomodoro() {
  const cfg = pomoCfg();
  const now = Date.now();
  pomodoro.running = true;
  pomodoro.paused = false;
  pomodoro.round = 1;
  pomodoro.pillHidden = false;
  setPomoPhase('focus', cfg.focus * 60000, now);
  petLog(`[pomodoro] 开始：${cfg.focus}/${cfg.breakMin}/${cfg.longMin} 分钟 × ${cfg.rounds} 轮`);
  showNotice({ kind: 'info', text: `开始第 1/${cfg.rounds} 轮，专注 ${cfg.focus} 分钟` });
  afterPomoChange();
  return true;
}

function pausePomodoro() {
  const p = pomodoro;
  if (!p.running || p.paused) return false;
  p.pausedRemainMs = Math.max(0, p.phaseEndAt - Date.now());
  p.paused = true;
  petLog('[pomodoro] 暂停');
  afterPomoChange();
  return true;
}

function resumePomodoro() {
  const p = pomodoro;
  if (!p.running || !p.paused) return false;
  p.phaseEndAt = Date.now() + p.pausedRemainMs;
  p.paused = false;
  p.pausedRemainMs = 0;
  petLog('[pomodoro] 继续');
  afterPomoChange();
  return true;
}

function stopPomodoro() {
  if (!pomodoro.running) return false;
  pomodoro.running = false;
  pomodoro.paused = false;
  pomodoro.phase = 'idle';
  pomodoro.round = 0;
  pomodoro.phaseEndAt = 0;
  pomodoro.phaseStartAt = 0;
  pomodoro.pausedRemainMs = 0;
  pomodoro.pillHidden = false;
  petLog('[pomodoro] 停止');
  afterPomoChange();
  return true;
}

/** 托盘那一条：点一下开始 → 暂停 → 继续 → …；停止在设置面板里。 */
function togglePomodoro() {
  if (!pomodoro.running) return startPomodoro();
  return pomodoro.paused ? resumePomodoro() : pausePomodoro();
}

/** 托盘菜单文案：既说动作，也说还剩多久和第几轮。 */
function pomoMenuLabel() {
  const s = pomoState();
  const cfg = pomoCfg();
  if (!s.running) return `开始番茄钟（${cfg.focus}/${cfg.breakMin} × ${cfg.rounds}）`;
  // ★ 不把「还剩几分几秒」写进菜单：托盘菜单只在状态变化时重建，
  //   每秒重建原生菜单会让正开着的菜单闪一下。剩余时间交给常驻胶囊。
  const what = s.paused ? '继续番茄钟' : '暂停番茄钟';
  return `${what} · ${s.phaseLabel} 第 ${s.round}/${s.rounds} 轮`;
}

/** 面板改偏好：只写白名单认识的键；正在跑的那一段不打断，下一阶段才用新值。 */
function setPomoPref(key, value) {
  const keys = ['pomoFocusMin', 'pomoBreakMin', 'pomoLongBreakMin', 'pomoRounds'];
  if (!keys.includes(key)) return false;
  configStore.save({ [key]: Number(value) });
  return true;
}

/** 自检钩子：读内存状态，也能把到期时间拨到过去验证阶段推进。 */
function pomoDebug() {
  return {
    state: pomoState(),
    pillText: pomoPillText(),
    menuLabel: pomoMenuLabel(),
    cfg: pomoCfg(),
    setEndAt(ms) { pomodoro.phaseEndAt = Number(ms) || 0; return pomoState(); },
    advance(now) { return advancePomodoro(Number(now) || Date.now()); },
  };
}

/**
 * 每秒跑一次：到点报时 + 到点提醒。
 *
 * nowMs 是为了测试能"把时钟拨到整点"—— 真实运行时不传，用当前时间。
 *
 * 两条的"送不出去怎么办"处理方式不一样：
 *   报时 —— 送不出去就跳过。这一小时过了就是过了，押到下一小时报"十点整"是胡闹。
 *   提醒 —— 送不出去就**押后**。你在全屏打游戏，15 分钟该喝水的提醒不会因为
 *           看不见就作废，等你切回来它还在。
 *
 * ★ 不过报时和提醒现在都走**独立的通知窗**（主屏幕中间偏上），那个窗自己置顶、
 *   不依赖桌宠在不在屏幕上。所以桌宠被全屏让位藏起来了，提醒照样弹 ——
 *   否则"你在全屏打游戏"就等于"永远收不到提醒"，那提醒就没意义了。
 */
function reminderTick(nowMs) {
  const now = typeof nowMs === 'number' ? nowMs : Date.now();

  // ① 整点报时
  const range = hourlyRange();
  if (range) {
    const d = new Date(now);
    const h = d.getHours();
    if (shouldReportHour(h, d.getMinutes())) {
      // 用"日期+小时"当键，同一小时里 tick 再跑多少次都只报一次
      const key = hourKey(d);
      if (key !== lastHourlyKey) {
        lastHourlyKey = key;
        // 每个整点都记一行：报没报、为什么没报。
        // 这样"整点没提醒"一查日志就知道卡在哪一环，不用再猜。
        if (quietNow()) {
          petLog(`[hourly] ${h}:00 到点但勿扰中（quietMode=${configStore.load().quietMode}），跳过`);
        } else {
          const ok = fireSay({ kind: 'hourly', text: hourlyText(h) });
          // 整点报时也响一声 —— 音高比提醒音低八度，闭着眼睛也分得出。
          // 跟提醒一样：通知窗没弹出来就不响（用户什么都没看见，
          // 光听个声音反而莫名其妙）。
          if (ok && playSfx('hourly')) {
            lastSfxName = 'hourly';
            sfxPlayCount++;
          }
          petLog(`[hourly] ${h}:00 → ${ok ? '已弹通知' : '发送失败（通知窗没起来）'}`);
        }
      }
    }
  }

  // ② 定时提醒
  //
  // ★ 别在这里写 `if (!list.length) return` —— 后面还有小胶囊要刷新，
  //   提前 return 会让"提醒全部到点后胶囊没人收"。
  const list = reminderList();
  const due = list.filter((r) => (r.at || 0) <= now);
  // 勿扰期间先押着，等不静默了再说（勿扰的语义就是"别吵我"，不是"别理我"）
  const holding = due.length > 0 && quietNow();
  if (holding) {
    if (process.argv.includes('--remindcheck')) console.log('[say] 勿扰中，押着：' + due.length + ' 条');
  } else if (due.length) {
    fireDueReminders(due, now);
  }

  // ③ 番茄钟：同一个时钟、同一个 tick，不另起定时器
  pomoTick(now);

  // ④ 小胶囊：每秒跟一次（有没有提醒都要跑，否则提醒收完后就没人把胶囊收掉了）
  updateTimerPill();
}

/**
 * 到点了：该说的说出来，然后**一次性项出队、重复项推到下一次**。
 *
 * ★ 多条同时到点要**合并成一条**（v2.0）。
 *   早先是 for 循环里一条一条 fireSay，每条在通知窗里各占 15 秒 ——
 *   关机一夜回来攒了 5 条，就得干看 75 秒，还得自己挨个点掉。
 *   现在只弹一条摘要：「5 条提醒到点了：喝水、开会、交报告…」，点一下全消。
 *   摘要仍走通知窗，只是多了个 `hint`（右端那句提示改成「全部知道了」）。
 *
 * ★ `fireSay` 返回 false（通知窗没起来）就**什么都不改** —— 押着下个 tick 再来。
 *   要是先出队再弹，弹失败这条提醒就凭空消失了。
 */
function fireDueReminders(due, now) {
  // 空数组直接返回 —— 下面要取 due[0]，传空数组会崩。
  // 生产路径不会这样（调用方先判了 due.length），但自检会直接调这个函数，
  // 多一层守卫总比"某天自检莫名其妙中断"好。
  if (!due || !due.length) return false;
  const merged = due.length >= 2;
  const text = merged
    ? dueSummaryText(due)
    : dueItemText(due[0], (Math.round(Number(due[0].firedCount)) || 0) + 1);
  const ok = fireSay(merged
    ? { kind: 'reminder', text, hint: '全部知道了', holdMs: NOTICE_MS_MERGED }
    : { kind: 'reminder', text });
  if (!ok) return false;

  // ★ 音效跟通知窗**同时**发。
  //   为什么不在 fireSay 成功之后才发 —— 就是现在这样：ok 为 true 才发。
  //   通知窗弹不出来的时候不响是对的：用户什么都没看见，
  //   光听个声音却不知道发生了什么，更烦。
  if (playSfx('reminder')) {
    lastSfxName = 'reminder';
    sfxPlayCount++;
  }

  const firedIds = new Set(due.map((r) => r.id));
  const next = [];
  let repeated = 0;
  let exhaustedCount = 0;
  for (const r of reminderList()) {
    if (!firedIds.has(r.id)) { next.push(r); continue; }
    const count = (Math.round(Number(r.firedCount)) || 0) + 1;
    const rep = r.repeat || {};
    // 「每隔 N 分钟，共 M 次」：这一响之后次数就用完了 → 出队，别再排下一次。
    // 判断放在**响完之后**（count 已经是响过后的次数），times=1 就等于一次性。
    if (rep.kind === 'every' && Number(rep.times) > 0 && count >= Number(rep.times)) {
      exhaustedCount++;
      continue;
    }
    const at = nextRepeatAt(r, now);
    if (at) {
      // 重复提醒：不出队，把 at 推到下一次。
      // `pillHidden` 顺手清掉 —— 用户下次大概还是想看见那个倒计时胶囊。
      next.push({ ...r, at, pillHidden: false, lastFiredAt: now, firedCount: count });
      repeated++;
    }
    // 一次性的：不再 push —— 说过了就出队
  }
  next.sort((a, b) => (a.at || 0) - (b.at || 0));
  saveReminders(next);
  petLog(`[reminder] 到点 ${due.length} 条${merged ? '（合并成一条）' : ''}`
    + `${repeated ? `，其中 ${repeated} 条是重复提醒，已推进到下一次` : ''}`
    + `${exhaustedCount ? `，${exhaustedCount} 条循环提醒次数用完，已出队` : ''}`);
  return true;
}

/**
 * 单条到点时弹什么。
 *
 * 「每隔 N 分钟，共 M 次」要在后面缀上**第几次** —— 循环提醒最要紧的信息
 * 就是"还剩几次"，只说"起来走动"的话第 4 次和第 5 次听起来一模一样。
 * 不限次数（times=0）时不缀：一个永远在涨的"第 11 次"没有任何信息量。
 */
function dueItemText(r, count) {
  const base = String(r.text || '时间到了');
  if (r.repeat && r.repeat.kind === 'every') {
    const { times } = everyText(r.repeat);
    if (times > 0) return `${base}（第 ${Math.min(count, times)}/${times} 次）`;
  }
  return base;
}

/** 多条到点的摘要文案：'5 条提醒到点了：喝水、开会、交报告…' */
function dueSummaryText(list) {
  const n = list.length;
  const names = list
    .slice(0, 3)
    .map((r) => String(r.text || '').trim() || '提醒');
  return `${n} 条提醒到点了：${names.join('、')}${n > names.length ? '…' : ''}`;
}

/**
 * 「自定义提醒」小窗口（就是那个「倒计时 … 分钟后」）。
 *
 * 原生菜单里没法输入文字，定时提醒要能写自己的那句话就得开个窗口。
 *
 * ★ v1.6.1：跟「通知窗」彻底统一成一套 ——
 *   · 形状：无边框 + 透明 + 圆角拉满的**胶囊**（原来是个浅色方框）
 *   · 位置：主屏幕水平正中、顶边跟通知窗落在同一条线上（noticeAnchorY）
 *   · 样式：深色卡片 + 胶囊输入框/按钮，跟通知窗一个配色
 *   · 宽度：跟通知窗一样（640）
 *
 * ★ v2.0：多出一排重复选项（不重复 / 每天 / 工作日 / 每周 / 每月），
 *   所以高度 72 → 96。宽度和顶边仍然对齐 —— 分成两排是没得选的：
 *   640 宽塞不下「五个重复档位 + 七个星期几」还留得下文案输入框。
 *
 * 为什么不再 parent 到桌宠、也不再 modal：
 *   通知窗已经定死在主屏幕中间偏上了，这个窗要跟它**长得一样、待在一块儿**。
 *   挂着桌宠的话，用户把桌宠一拖，这个窗就跟着跑到屏幕边上去，
 *   两个弹窗就对不齐了 —— 位置统一的前提是它不跟着别的东西跑。
 *   modal 也不要了：它是独立窗，不该把桌宠锁死。
 */
// ★ v2.0：高度从 72 涨到 96 —— 多了一排「不重复 / 每天 / 工作日 / 每周 / 每月」。
//   宽度仍是 640（跟通知窗同宽、顶边对齐，还是一对东西），但不再同高：
//   它是一张**表单**，不是一句话的通知，多一行是应该的。
//   96 仍在 DPI 网格上（1.25 缩放下物理高 120，是偶数），不会被 Windows 撑大。
const DIALOG_W = 640;    // 与 NOTICE_W 一致
const DIALOG_H = 96;

/**
 * 给「自定义提醒」窗口的初始数据。
 *
 * `edit` 为 null 就是新建（面板点「新增」、托盘点「自定义…」都走这条），
 * 有值就是**改一条已有的**——窗口会回填规则和时刻，确定之后替换而不是新增。
 *
 * ★ 只有 `at` 没有 `hh:mm`：时刻从 `at` 上读，跟 repeat 的处理保持一致
 *   （见 addRepeatReminder 上面那段注释，时刻只有一个真相来源）。
 */
function reminderInitPayload(item) {
  if (!item || !item.id) return null;
  return {
    id: String(item.id),
    text: String(item.text || ''),
    at: Number(item.at) || 0,
    repeat: item.repeat && item.repeat.kind ? { ...item.repeat } : null,
    // 当初是按"到点几点"设的 → 编辑时切回那个填法
    onceClock: item.onceClock ? String(item.onceClock) : '',
  };
}

function openReminderDialog(editItem) {
  reminderDialogOpens++;
  const init = reminderInitPayload(editItem);
  if (winAlive(reminderDialog)) {
    // 已经开着了：直接把回填数据换过去（正在改 A 时点了改 B，不该什么都不发生）
    safeSend(reminderDialog, 'pet:reminder-init', { edit: init });
    try {
      reminderDialog.focus();
    } catch {
      /* 窗口正在被销毁 */
    }
    return;
  }
  const b = screen.getPrimaryDisplay().bounds;
  reminderDialog = new BrowserWindow({
    width: snapSize(DIALOG_W),
    height: snapSize(DIALOG_H),
    // x/y 都要落在 DPI 网格上：不在网格上 Windows 会把窗口尺寸撑大几像素，
    // 胶囊就跟通知窗不一样宽/高了对不齐
    x: snapCoord(b.x + (b.width - DIALOG_W) / 2),
    y: noticeAnchorY(),          // 跟通知窗同一个顶边
    transparent: true,
    frame: false,
    resizable: false,
    movable: false,              // 位置锁定：跟通知窗一样不乱跑
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,            // 阴影自己在 HTML 里画
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  reminderDialog.setAlwaysOnTop(true, 'screen-saver');
  applyAppIcon(reminderDialog);
  reminderDialog.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  reminderDialog.setMenuBarVisibility(false);
  reminderDialog.loadFile(path.join(__dirname, 'reminder-dialog.html'));
  // did-finish-load 之后才发 —— ready-to-show 太早，脚本可能还没挂上监听
  // ★ 这两个都是**异步回调**，回调跑的时候窗口可能已经被销毁了 ——
  //   而销毁中的窗口 `isDestroyed()` 仍返回 false，
  //   直接访问 webContents 会抛 "Object has been destroyed"。
  reminderDialog.webContents.once('did-finish-load', () => {
    safeSend(reminderDialog, 'pet:reminder-init', { edit: init });
  });
  reminderDialog.once('ready-to-show', () => {
    if (!winAlive(reminderDialog)) return;
    try {
      reminderDialog.show();
      // 这个窗要能打字，必须拿焦点（通知窗用 showInactive 是因为它不抢焦点）
      reminderDialog.focus();
      // 显示出来之后再按**实际宽度**居中 ——
      // Windows 会微调无边框窗口的尺寸（请求 660 实得 663/665），
      // 照请求宽度算的位置会偏 2~3px，跟通知窗就对不齐了。
      centerOnPrimary(reminderDialog);
    } catch {
      // 窗口正在被销毁 —— 忽略
    }
  });
  reminderDialog.on('closed', () => {
    reminderDialog = null;
  });
}

// ---------------------------------------------------------------- 待办面板
/**
 * 「待办」面板：把队列里的提醒一次性摊开看。
 *
 * 在这之前只能从托盘菜单一条条看/一条条点掉 —— 条数一多就没法用：
 * 菜单是一层一层的，看不到全貌，也没法改。
 *
 * ★ 面板本身**只管看、删、清空**，改时间一律转给「自定义提醒」窗口（openReminderDialog(editItem)）。
 *   它已经有六档重复规则、三档输入校验和「每隔 vs 按钟点」那套语义，
 *   在面板里再写一套时间选择器必然对不上。
 *
 * ★ 相对时间的措辞一律由主进程出（reminderWhenLabel），面板只在旁边补一句"还有多久"。
 *   两边各算一套，迟早出现"面板说还有 5 分钟、弹窗说已经到点了"。
 */
const TODO_W = 440;   // 都在 DPI 尺寸网格上（440/8=55、560/8=70）
const TODO_H = 560;
// 能拖到多小 / 多大（v2.7.3 起面板可改尺寸）
//
// ★ 两个下限都得落在网格上（8 的倍数 @125%、4 的倍数 @150%），
//   否则 `snapSize()` 会把请求改掉，用户拖到"最小"还会再动一下。
//   360×320 也正好是"头部 54 + 底栏 46 + 两三条待办"能看的最小样子。
const TODO_MIN_W = 360;
const TODO_MIN_H = 320;
// 离屏幕边留一点空隙，别让面板贴着工作区边缘严丝合缝（看着像被裁了）
const TODO_SIZE_MARGIN = 24;
const TODO_SOON_MS = 10 * 60000;

/** 把毫秒差说成人话：马上 / 12 分钟 / 3 小时 / 2 天 */
function humanLeft(ms) {
  const min = Math.round(ms / 60000);
  if (min <= 0) return '马上';
  if (min < 60) return `${min} 分钟`;
  const h = Math.floor(min / 60);
  if (h < 24) {
    const rest = min % 60;
    return rest ? `${h} 小时 ${rest} 分` : `${h} 小时`;
  }
  return `${Math.floor(h / 24)} 天`;
}

/** 左侧那颗小标签：一条提醒"是什么类型"一眼可见 */
function todoBadgeOf(rep) {
  if (!rep || !rep.kind) return { text: '一次', cls: '' };
  if (rep.kind === 'every') return { text: '循环', cls: 'run' };
  const text = { daily: '每天', weekdays: '工作日', weekly: '每周', monthly: '每月' }[rep.kind];
  return text ? { text, cls: 'rep' } : { text: '重复', cls: 'rep' };
}

/** 面板要的行数据（纯展示用，时间戳原样带上，自检要看） */
function todoRows(now = Date.now()) {
  return reminderList()
    .map((r) => {
      const at = Number(r.at) || 0;
      const left = at - now;
      // 重复项的 when 是规则（"每天 09:00"），旁边补一句"还有多久"才看得出紧迫度
      // 按时刻设的一次性项（onceClock）也一样：光看"14:30 到点"不知道还有多久
      const isRule = !!(r.repeat && r.repeat.kind) || !!r.onceClock;
      const when = isRule
        ? `${reminderWhenLabel(r)} · 还有 ${humanLeft(left)}`
        : reminderWhenLabel(r);
      const badge = todoBadgeOf(r.repeat);
      return {
        id: String(r.id),
        text: String(r.text || ''),
        when,
        badge: badge.text,
        badgeClass: badge.cls,
        at,
        soon: left <= TODO_SOON_MS && left >= -60000,
      };
    })
    .sort((a, b) => a.at - b.at);
}

function todoPanelState() {
  return {
    items: todoRows(),
    now: Date.now(),
  };
}

/** 面板开着就推一份新的；没开就什么也不做（saveReminders 每次都调它，得便宜） */
function pushTodo() {
  safeSend(todoPanel, 'pet:todo-data', todoPanelState());
}

/**
 * 面板该用多大（v2.7.3 起可调）。
 *
 * 顺序：存档尺寸 → 夹进 [最小值, 工作区] → 过 DPI 尺寸网格。
 *
 * ★ 为什么必须 `snapSize()`：尺寸的物理像素宽高得是偶数，
 *   不然 Windows 会把窗口撑大几像素（README「DPI 网格」那段）。
 *   撑大之后 `getBounds()` 和 config 里的数字对不上，下次打开又抖一下。
 *
 * ★ 为什么上限是"工作区 - 24"而不是写死一个数：
 *   面板可能开在小屏副屏上（1280×720），写死 1200 宽也能撑出去。
 */
/**
 * 面板尺寸的上下限（DIP）。
 *
 * ★ 抽成函数是为了让自检能直接验"夹"的算法 ——
 *   拖把手的路径要动真光标，没法在自检里跑；但夹边界这件事是纯算术，
 *   抽出来就能验"存个 9999 → 读回来是不是被夹到工作区"。
 * ★ 上限取"工作区 − 24"：面板不能比屏幕还大，不然底栏会跑到屏幕外，
 *   「清空全部」点不着。
 */
function todoSizeLimits(wa) {
  let area = wa;
  if (!area) {
    try {
      area = screen.getPrimaryDisplay().workArea;
    } catch {
      area = { x: 0, y: 0, width: 1920, height: 1080 };
    }
  }
  return {
    minW: TODO_MIN_W,
    minH: TODO_MIN_H,
    maxW: Math.max(TODO_MIN_W, area.width - TODO_SIZE_MARGIN),
    maxH: Math.max(TODO_MIN_H, area.height - TODO_SIZE_MARGIN),
  };
}

function todoPanelSize(display) {
  let wa;
  let sc;
  try {
    wa = (display && display.workArea) || screen.getPrimaryDisplay().workArea;
    sc = display && display.scaleFactor;
  } catch {
    wa = { x: 0, y: 0, width: 1920, height: 1080 };
  }
  const lim = todoSizeLimits(wa);
  const saved = configStore.load().todoSize;
  let w = TODO_W;
  let h = TODO_H;
  if (saved && Number.isFinite(saved.w) && Number.isFinite(saved.h)) {
    w = saved.w;
    h = saved.h;
  }
  w = Math.min(lim.maxW, Math.max(lim.minW, w));
  h = Math.min(lim.maxH, Math.max(lim.minH, h));
  return { w: snapSize(w, sc), h: snapSize(h, sc) };
}

/**
 * 面板的落点。
 *
 * 优先用**上次关掉时**的位置（用户说的"打开后位置保持在上次关闭的位置"），
 * 但那个位置得先验一遍还在不在 —— 换了个分辨率、把副屏拔了之后，
 * 老坐标可能整个跑到屏幕外面，面板一开就找不着了。
 *
 * 兜底顺序：老位置（可见）→ 主屏中央。
 *
 * ★ 返回值里带一个 `moved` —— 这次是不是**改过**落点。
 *   改过就说明老位置已经失效了（比如拔了副屏），新位置得记下来，
 *   不然下次打开又要重新推一遍，用户会看到面板"闪"一下从边上跳回来。
 */
function todoPanelBounds() {
  const pos = configStore.load().todoPos;
  // 尺寸按"面板将要在的那块屏"算 —— 副屏小的话上限也跟着小
  let home;
  try {
    home = (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y))
      ? screen.getDisplayNearestPoint({ x: Math.round(pos.x), y: Math.round(pos.y) })
      : screen.getPrimaryDisplay();
  } catch {
    home = screen.getPrimaryDisplay();
  }
  const { w, h } = todoPanelSize(home);
  if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.y)) {
    // 面板得**大部分**还在某块屏幕的工作区里，不然就是"开在虚空里"
    const vis = screen.getAllDisplays().some((d) => {
      const a = d.workArea;
      const ix = Math.max(0, Math.min(pos.x + w, a.x + a.width) - Math.max(pos.x, a.x));
      const iy = Math.max(0, Math.min(pos.y + h, a.y + a.height) - Math.max(pos.y, a.y));
      // 露出至少一半面积才算"还在屏上"
      return (ix * iy) >= (w * h) * 0.5;
    });
    if (vis) {
      // 坐标要落在 DPI 网格上，否则 Windows 会把窗口撑大几像素
      return { x: snapCoord(pos.x), y: snapCoord(pos.y), w, h, moved: false };
    }
  }
  const b = screen.getPrimaryDisplay().workArea;
  return {
    x: snapCoord(b.x + (b.width - w) / 2),
    y: snapCoord(b.y + (b.height - h) / 2),
    w,
    h,
    moved: true,
  };
}

/**
 * 贴边吸附的判定距离（DIP）。
 *
 * 12 是试出来的：再小（比如 6）就得瞄得很准，"差不多贴上去"这个意思传不到手；
 * 再大（比如 24）则会变成"我明明想留条缝，它偏要贴死"，反而烦人。
 */
const TODO_SNAP_GAP = 12;

/**
 * 把面板矩形往工作区四边上吸。
 *
 * 规则：某条边离工作区对应的那条边 ≤ `TODO_SNAP_GAP` 就贴上去，
 * 四条边**各自独立**判断 —— 所以拖到角落会同时吸两条边。
 *
 * ★ 这几处必须踩对：
 *
 * ① **参照系用窗口中心所在的那块屏**，不是拖拽起点那块。
 *    跨屏拖的时候，用起点屏的 workArea 会把面板吸到另一块屏的边上去，
 *    用户看到的是"一松手它跑远了"。这个坑在 `--calmcheck` 里已经踩过一次
 *    （"回到屏幕中央能把角色放回屏内"那条就是这么红的）。
 *
 * ② **左边优先于右边**。窗口比工作区还宽的时候（425% 缩放见过），
 *    两条边会同时落在阈值内，此时贴左边至少标题栏还看得见。
 *
 * ③ **贴上了才修网格，而且是按「那块屏」的网格修**。
 *    网格步长用目标屏的 `scaleFactor` 算，不是主屏的 ——
 *    副屏缩放比跟主屏不一样（1.25 + 1.0 最常见），拿主屏的步长去修副屏的坐标，
 *    永远修不到点上，每停一次手就挪 1~3px。
 *
 * ④ **没贴上就一个像素都别动**（`edges` 为空直接原样返回）。
 *    v2.7.0 是无条件取整的，于是"拖到屏幕中间、松手"也会跳一两像素，
 *    日志还写着「贴边吸附（）」，括号空着 —— 排查时极其误导。
 *
 * ⑤ 只在**停手之后**调它（见 `todoPanel.on('move')` 那个 400ms 防抖）——
 *    拖动过程中每帧吸一次，手感是一顿一顿的。
 *
 * @returns {{x:number, y:number, edges:string}} edges 是吸到了哪几条边，
 *          以 `+` 连接（`left+top`），没有吸到就是空串。调试和自检都靠它。
 */
function snapTodoBounds(x, y, w, h) {
  let disp;
  let wa;
  try {
    disp = screen.getDisplayNearestPoint({
      x: Math.round(x + w / 2),
      y: Math.round(y + h / 2),
    });
    wa = disp.workArea;
  } catch {
    return { x, y, edges: '' };        // 屏幕刚被拔掉之类的，老实返回原样
  }
  const right = wa.x + wa.width;
  const bottom = wa.y + wa.height;
  const edges = [];
  let nx = x;
  let ny = y;
  if (Math.abs(x - wa.x) <= TODO_SNAP_GAP) {
    nx = wa.x;
    edges.push('left');
  } else if (Math.abs(x + w - right) <= TODO_SNAP_GAP) {
    nx = right - w;
    edges.push('right');
  }
  if (Math.abs(y - wa.y) <= TODO_SNAP_GAP) {
    ny = wa.y;
    edges.push('top');
  } else if (Math.abs(y + h - bottom) <= TODO_SNAP_GAP) {
    ny = bottom - h;
    edges.push('bottom');
  }
  // ★ 一条边都没贴上 → **原样返回，一个像素都不许动**。
  //
  //   v2.7.0 这里是无条件 `snapCoord(nx)`，后果是：用户把面板拖到离边很远的地方、
  //   松手，坐标被"顺手取整"了 1~3px —— 面板就跳一下，日志里还写着「贴边吸附（）」，
  //   括号是空的，排查时极其误导。
  //   副屏上必现：`snapCoord` 用的是**主屏**的网格步长，副屏缩放比不同就永远修不到点上。
  //   现在两处都改对了 —— 没贴上就不碰，贴上了按**那块屏**的网格修。
  if (!edges.length) return { x, y, edges: '' };
  const step = dpiGridStep(disp.scaleFactor);
  const onGrid = (v) => Math.round(Math.round(v / step) * step);
  return { x: onGrid(nx), y: onGrid(ny), edges: edges.join('+') };
}

/** 面板的置顶/锁定状态，推给渲染层（头部那两颗按钮要点亮） */
function pushTodoFlags() {
  const cfg = configStore.load();
  safeSend(todoPanel, 'pet:todo-flags', {
    alwaysOnTop: cfg.todoAlwaysOnTop !== false,
    locked: cfg.todoLocked === true,
  });
}

function openTodoPanel() {
  if (winAlive(todoPanel)) {
    try {
      todoPanel.show();
      todoPanel.focus();
    } catch {
      /* 窗口正在被销毁 */
    }
    pushTodo();
    return;
  }
  const cfg = configStore.load();
  const pos = todoPanelBounds();
  todoPanelLastPos = { x: pos.x, y: pos.y };
  // ★ 老位置已经失效、这次是**兜底**落到主屏中央的 → 新位置得记下来，
  //   不然 config 里还躺着那个跑到屏幕外的坐标，下次打开又要重新兜底一次，
  //   用户会看到面板先在虚空里闪一下再跳回来。
  //   具体落盘放在 ready-to-show 里用**窗口真实坐标**写 —— Windows 可能会把
  //   请求的坐标微调一两像素，写算出来的值会和 getBounds() 对不上。
  const fellBack = pos.moved;
  // 面板的置顶跟桌宠的置顶**各管各的** —— 面板是临时叫出来看一眼的，
  // 有时候正想把它压到编辑器底下干活。
  const onTop = cfg.todoAlwaysOnTop !== false;
  todoPanel = new BrowserWindow({
    width: pos.w,
    height: pos.h,
    x: pos.x,
    y: pos.y,
    transparent: true,
    frame: false,
    // ★ 必须 `resizable: true`，哪怕我们只是想"用代码改尺寸"：
    //   Windows 上 `resizable: false` 会让 `setSize` / `setBounds` 的宽高**完全失效**
    //   （README「窗口相关的三个坑」第一条，无级缩放那次就是这么栽的）。
    //   副作用是窗口边缘多了一圈系统给的调整边框 —— 正好，右下角那道
    //   4~5px 的边框本身也能拖，跟卡片里的把手是两条路。
    resizable: true,
    minWidth: TODO_MIN_W,
    minHeight: TODO_MIN_H,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,           // 跟桌宠一致：不在任务栏留条目
    hasShadow: false,
    alwaysOnTop: onTop,
    movable: cfg.todoLocked !== true,   // 锁了位置就别让系统拖得动
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  todoPanel.setAlwaysOnTop(onTop, 'floating');
  applyAppIcon(todoPanel);
  todoPanel.setMenuBarVisibility(false);
  todoPanel.loadFile(path.join(__dirname, 'todos.html'));
  todoPanel.once('ready-to-show', () => {
    if (!winAlive(todoPanel)) return;
    try {
      todoPanel.show();
      todoPanel.focus();
    } catch {
      /* 窗口正在被销毁 */
    }
    // 兜底开回来的话，把**窗口的真实坐标**记下来（Windows 可能微调过）。
    // 不记的话 config 里还躺着那个跑到屏幕外的坐标，
    // 下次打开又要重新兜底一次，用户会看到面板先在虚空里闪一下再跳回来。
    if (fellBack && cfg.todoLocked !== true) {
      try {
        const b = todoPanel.getBounds();
        todoPanelLastPos = { x: b.x, y: b.y };
        configStore.save({ todoPos: { x: b.x, y: b.y } });
        petLog(`[todoPanel] 老位置失效，兜底到 ${b.x},${b.y} 并已记下`);
      } catch (err) {
        /* 窗口正在被销毁 */
        petLog(`[todoPanel] 兜底落点没记成：${err && err.message ? err.message : err}`);
      }
    } else if (fellBack) {
      petLog('[todoPanel] 老位置失效但处于锁定状态，按"别动它"处理，不记新位置');
    }
    // 面板刚打开时把两个开关的当前状态推过去（头部那两颗按钮要点亮）
    pushTodoFlags();
  });
  // ★ 每次露面都重新声明一次置顶。
  //   Windows 在窗口 show 的前后一小段里会静默吞掉 SetWindowPos ——
  //   建窗时设的那次 `alwaysOnTop` 有可能就是这么丢的。
  //   这一下是给真实使用兜底（用户从菜单打开面板，结果它没在最上层）。
  todoPanel.on('show', () => applyTodoPanelFlags());
  // 相对时间要自己走：不刷新的话"还有 3 分钟"会一直停在那儿
  todoPanelTimer = setInterval(pushTodo, 5000);
  // 位置变了就记下来，下次打开还在这儿。
  // ★ 锁了位置就不记 —— 锁的意思就是"别动它"，哪怕是被误拖了也不认。
  //
  // 用 `move` 而不是 `moved`：
  //   `moved` 只在**用户拖动结束**时触发，程序化 `setPosition` 根本不触发它
  //   （"回中央"那个按钮就靠 setPosition，那条路径必须也能记位置）
  //   `move` 则是位置一变就触发，程序化和用户拖动都覆盖。
  //
  // `move` 在拖动过程中每秒能触发几十次，每次都写盘会把 SSD 写废。
  // 所以这里攒着，**停手 400ms 之后**才落盘 —— 拖动的最终位置一样不丢。
  todoPanel.on('move', () => {
    if (!winAlive(todoPanel)) return;
    if (configStore.load().todoLocked === true) return;
    // 先把当前位置记在内存里 —— 关窗那一刻要立刻落盘，
    // 那时窗口对象已经没了，getBounds() 取不到。
    let b;
    try {
      b = todoPanel.getBounds();
    } catch {
      return;                            // 窗口正在被销毁
    }
    // 这一次是我自己刚吸附过去的，不是用户在拖 —— 别当用户动作处理
    if (todoSnapTarget && b.x === todoSnapTarget.x && b.y === todoSnapTarget.y) {
      todoSnapTarget = null;
      todoPanelLastPos = { x: b.x, y: b.y };
      return;
    }
    todoSnapTarget = null;
    todoPanelLastPos = { x: b.x, y: b.y };
    if (todoPosTimer) clearTimeout(todoPosTimer);
    todoPosTimer = setTimeout(() => {
      todoPosTimer = null;
      if (!winAlive(todoPanel)) return;
      if (configStore.load().todoLocked === true) return;
      try {
        let nb = todoPanel.getBounds();
        // ★ 吸附只在**停手之后**做。
        //   放到拖动过程中做（每帧）会一顿一顿的：手指还在走，窗口已经被拽到边上。
        if (configStore.load().todoSnap !== false) {
          const s = snapTodoBounds(nb.x, nb.y, nb.width, nb.height);
          // `s.edges` 必须非空才算"吸到了" —— 没吸到的时候 snapTodoBounds 原样返回，
          // 这里再判一次是第二道保险：绝不会因为"取整"而去动用户的窗口。
          if (s.edges && (s.x !== nb.x || s.y !== nb.y)) {
            todoSnapTarget = { x: s.x, y: s.y };
            try {
              todoPanel.setPosition(s.x, s.y);
              // 落盘用窗口**真实**落点，不用算出来的值 —— Windows 会微调一两像素
              nb = todoPanel.getBounds();
              petLog(`[todoPanel] 贴边吸附（${s.edges}）→ ${nb.x},${nb.y}`);
            } catch {
              todoSnapTarget = null;
            }
          }
        }
        todoPanelLastPos = { x: nb.x, y: nb.y };
        configStore.save({ todoPos: todoPanelLastPos });
      } catch {
        /* 窗口正在被销毁 */
      }
    }, 400);
  });
  // ★ 用户拖**系统边框**改尺寸时走不到我们的 start/stop（那条路是 OS 直接改窗口），
  //   所以这里补一个防抖落盘。不补的话："拖大了 → 关掉 → 再打开"会缩回去，
  //   用户会以为"我的尺寸没记住"。
  //
  //   注意 `todoResizeTimer` 非空时**直接跳过** —— 那是我们自己在拖卡片里的把手，
  //   每一帧 `setBounds` 都会触发一次 `resized`，不跳过的话防抖永远在重置。
  todoPanel.on('resized', () => {
    if (!winAlive(todoPanel)) return;
    if (todoResizeTimer) return;
    if (todoSizeTimer) clearTimeout(todoSizeTimer);
    todoSizeTimer = setTimeout(() => {
      todoSizeTimer = null;
      saveTodoSize();
    }, 400);
  });
  todoPanel.on('closed', () => {
    // 关窗那一刻位置要**立刻**落盘，不能等那个 400ms 的定时器 ——
    // 面板一关，窗口对象就没了，定时器里就取不到 bounds 了。
    // 这里直接再取一次实时位置（拖完马上关也不会丢）。
    let last = todoPanelLastPos;
    // 尺寸也要顺手记一次（改完尺寸立刻关窗，那个防抖跟「位置」那个一样来不及）
    let lastSize = null;
    try {
      if (winAlive(todoPanel)) {
        const b = todoPanel.getBounds();
        last = { x: b.x, y: b.y };
        lastSize = { w: b.width, h: b.height };
      }
    } catch { /* 窗口已经没了，用内存里那份 */ }
    todoPanel = null;
    todoSnapTarget = null;
    todoResizeStart = null;
    if (todoPanelTimer) { clearInterval(todoPanelTimer); todoPanelTimer = null; }
    if (todoPosTimer) { clearTimeout(todoPosTimer); todoPosTimer = null; }
    if (todoSizeTimer) { clearTimeout(todoSizeTimer); todoSizeTimer = null; }
    if (todoResizeTimer) { clearInterval(todoResizeTimer); todoResizeTimer = null; }
    if (lastSize) {
      let disp2 = null;
      try {
        disp2 = screen.getDisplayNearestPoint({
          x: Math.round((last ? last.x : 0) + lastSize.w / 2),
          y: Math.round((last ? last.y : 0) + lastSize.h / 2),
        });
      } catch { /* 屏幕信息取不到就按主屏算 */ }
      const next = todoSizeToSave(lastSize.w, lastSize.h, disp2);
      const prevSize = configStore.load().todoSize;
      if (!sameTodoSize(next, prevSize)) configStore.save({ todoSize: next });
    }
    if (last && configStore.load().todoLocked !== true) {
      // ★ 这里也要吸一次：用户可能拖完 400ms 内就关窗，
      //   那个防抖定时器还没来得及跑，落盘的就是**没吸过**的坐标。
      //   窗口已经在关了，不用 setPosition（也没意义），只把坐标修正后再存 ——
      //   下次打开就是贴边的。
      if (configStore.load().todoSnap !== false) {
        try {
          // ★ 宽高必须用**窗口真实尺寸** —— 面板能改大小了，
          //   拿 `TODO_W/TODO_H` 常量算，改大之后贴右边就会差好几百像素。
          const size = todoPanelSize();
          const bw = lastSize ? lastSize.w : size.w;
          const bh = lastSize ? lastSize.h : size.h;
          const s = snapTodoBounds(last.x, last.y, bw, bh);
          if (s.edges) {
            last = { x: s.x, y: s.y };
            petLog(`[todoPanel] 关窗时补一次吸附（${s.edges}）→ ${last.x},${last.y}`);
          }
        } catch { /* 屏幕信息取不到就算了，存原值 */ }
      }
      configStore.save({ todoPos: last });
    }
  });
}

function closeTodoPanel() {
  if (winAlive(todoPanel)) {
    try {
      todoPanel.close();
    } catch {
      /* 窗口正在被销毁 */
    }
  }
}

/**
 * 开始拖右下角改面板尺寸（v2.7.3）。
 *
 * ★ 为什么用"主进程轮询光标"，而不是渲染层听 mousemove：
 *   渲染层的 `screenX/screenY` 在混合 DPI 下会飘（副屏 100% + 主屏 125% 时
 *   差得最明显），用它算出的宽度和窗口真实宽度对不上。
 *   `screen.getCursorScreenPoint()` 是系统统一的 DIP 坐标，跟 `getBounds()` 同一套。
 *   拖胶囊（`startPillDrag`）也是这么做的，同一个理由。
 *
 * ★ 基准值只在按下那一刻取一次，之后所有帧都按"当前光标 - 起始光标"算增量。
 *   拿上一帧当基准的话，每帧都要过一次 `snapSize()` 取整，误差会一点点攒起来。
 *
 * ★ `cursorFn` 只给自检用（塞一个假光标进来）。真跑的时候不传，
 *   走 `screen.getCursorScreenPoint()`。自检不能去动用户鼠标：会打断人家干活，
 *   而且真光标一动断言就飘 —— 有了这个参数，这条路径**整条**都能在自检里跑一遍。
 */
function startTodoResize(cursorFn) {
  if (!winAlive(todoPanel)) return false;
  const getCursor = (typeof cursorFn === 'function')
    ? cursorFn
    : () => screen.getCursorScreenPoint();
  if (todoResizeTimer) { clearInterval(todoResizeTimer); todoResizeTimer = null; }
  let b;
  try {
    b = todoPanel.getBounds();
  } catch {
    return false;
  }
  let disp;
  try {
    disp = screen.getDisplayNearestPoint({
      x: Math.round(b.x + b.width / 2),
      y: Math.round(b.y + b.height / 2),
    });
  } catch {
    disp = screen.getPrimaryDisplay();
  }
  todoResizeStart = { cursor: getCursor(), bounds: b, wa: disp.workArea };
  // 这块屏自己的网格：面板可能在副屏上，主屏的步长在副屏上不一定对
  const gStep = dpiGridStep(disp.scaleFactor);
  const onGrid = (v) => Math.round(Math.round(v / gStep) * gStep);
  todoResizeTimer = setInterval(() => {
    const s = todoResizeStart;
    if (!s) return;
    if (!winAlive(todoPanel)) { stopTodoResize(false); return; }
    const p = getCursor();
    const wa = s.wa;

    // 上限取"工作区 - 24"：面板不能比屏幕还大，不然标题栏和底栏会跑到屏幕外
    const lim = todoSizeLimits(wa);
    const maxW = lim.maxW;
    const maxH = lim.maxH;
    let w = Math.max(TODO_MIN_W, Math.min(maxW, s.bounds.width + (p.x - s.cursor.x)));
    let h = Math.max(TODO_MIN_H, Math.min(maxH, s.bounds.height + (p.y - s.cursor.y)));
    w = snapSize(w, disp.scaleFactor);
    h = snapSize(h, disp.scaleFactor);

    // ★ 右下角**跟手**：变大时如果右/下边超出工作区，把左上角往回让，
    //   而不是把尺寸卡住。卡住的话，面板贴着右边缘（吸附之后很常见）就一格都变不大 ——
    //   用户会以为"尺寸调不了"。
    let x = s.bounds.x;
    let y = s.bounds.y;
    const right = wa.x + wa.width;
    const bottom = wa.y + wa.height;
    if (x + w > right) x = right - w;
    if (y + h > bottom) y = bottom - h;
    if (x < wa.x) x = wa.x;
    if (y < wa.y) y = wa.y;

    try {
      todoPanel.setBounds({ x: onGrid(x), y: onGrid(y), width: w, height: h });
    } catch {
      stopTodoResize(false);
    }
  }, 16);
  return true;
}

/**
 * 一个尺寸值落盘之前先"归一化"。
 *
 * ★ 拖回默认大小（440×560）就等于**没调过** —— 存成 `null`。
 *   不归一化的话：用户拖大、又拖回来，菜单里的「恢复默认大小」会一直亮着，
 *   点下去什么都不变，看着像坏了。
 * ★ 判断"是不是默认"必须按**那块屏的步长**取整再比：
 *   副屏 100% 时默认值是 440×560，主屏 125% 时也是 440×560（都在网格上），
 *   但万一哪天改了默认值、新值在别的缩放下取整后不是 440，这里也不会漏判。
 */
function todoSizeToSave(w, h, display) {
  const sc = display && display.scaleFactor;
  if (w === snapSize(TODO_W, sc) && h === snapSize(TODO_H, sc)) return null;
  if (!Number.isFinite(w) || !Number.isFinite(h)) return null;
  return { w, h };
}

/** 两个尺寸值算不算"一样"（null 也算一种值） */
function sameTodoSize(a, b) {
  if (!a && !b) return true;
  if (!a || !b) return false;
  return a.w === b.w && a.h === b.h;
}

/**
 * 把**窗口真实尺寸**记下来。
 *
 * ★ 记 `getBounds()` 而不是刚才算出来的 w/h ——
 *   Windows 会对尺寸做微调，记算出来的值会和下次打开对不上（差 2~4px 就够看了）。
 * ★ 尺寸没变就不写盘：`resized` 每次 setBounds 都会响，白白写一遍 config 没意义。
 */
function saveTodoSize() {
  if (!winAlive(todoPanel)) return;
  try {
    const b = todoPanel.getBounds();
    let disp = null;
    try {
      disp = screen.getDisplayNearestPoint({
        x: Math.round(b.x + b.width / 2),
        y: Math.round(b.y + b.height / 2),
      });
    } catch { /* 屏幕信息取不到就按主屏算 */ }
    const next = todoSizeToSave(b.width, b.height, disp);
    const prev = configStore.load().todoSize;
    if (sameTodoSize(next, prev)) return;
    configStore.save({ todoSize: next });
    petLog(next
      ? `[todoPanel] 尺寸改成 ${next.w}×${next.h}`
      : '[todoPanel] 尺寸拖回默认了，配置里清空');
  } catch {
    /* 窗口正在被销毁 */
  }
}

/**
 * 松手：停轮询，把尺寸记下来。
 */
function stopTodoResize(save = true) {
  if (todoResizeTimer) { clearInterval(todoResizeTimer); todoResizeTimer = null; }
  todoResizeStart = null;
  if (save) saveTodoSize();
}

/**
 * 面板恢复默认大小（440×560）。
 *
 * 拖太小了看不清、或者拖太大挡事，菜单里得有一条退路 ——
 * 「回到屏幕中央」管位置，这条管尺寸。
 */
function resetTodoSize() {
  configStore.save({ todoSize: null });
  if (!winAlive(todoPanel)) return;
  let b;
  let disp;
  try {
    b = todoPanel.getBounds();
    disp = screen.getDisplayNearestPoint({
      x: Math.round(b.x + b.width / 2),
      y: Math.round(b.y + b.height / 2),
    });
  } catch {
    return;
  }
  const wa = disp.workArea;
  const sc = disp.scaleFactor;
  const w = snapSize(TODO_W, sc);
  const h = snapSize(TODO_H, sc);
  const gStep = dpiGridStep(sc);
  const onGrid = (v) => Math.round(Math.round(v / gStep) * gStep);
  let x = b.x;
  let y = b.y;
  if (x + w > wa.x + wa.width) x = wa.x + wa.width - w;
  if (y + h > wa.y + wa.height) y = wa.y + wa.height - h;
  if (x < wa.x) x = wa.x;
  if (y < wa.y) y = wa.y;
  try {
    todoPanel.setBounds({ x: onGrid(x), y: onGrid(y), width: w, height: h });
  } catch {
    /* 窗口正在被销毁 */
  }
}

/**
 * 面板的置顶/锁定开关（跟桌宠那套各管各的）。
 *
 * `alwaysOnTop` —— 关掉之后面板就是普通窗口，会被别的窗盖住。
 * `locked`      —— 锁上之后头部不再能拖，位置固定在 `todoPos` 上。
 */
function applyTodoPanelFlags() {
  if (!winAlive(todoPanel)) return;
  const cfg = configStore.load();
  const locked = cfg.todoLocked === true;
  /**
   * 声明一次置顶，返回"吃住了没有"（null = 窗口没了 / 抛异常）。
   *
   * ★ 每次重试都**重新读配置**，不用外面那份 —— 用户连点两下的话，
   *   80ms 后的重试必须按"最新意图"来，不能把旧值又按回去。
   */
  const putOnTop = () => {
    if (!winAlive(todoPanel)) return null;
    const want = configStore.load().todoAlwaysOnTop !== false;
    try {
      todoPanel.setAlwaysOnTop(want, 'floating');
      return todoPanel.isAlwaysOnTop() === want;
    } catch {
      return null;
    }
  };
  try {
    // ★ 一次不够。实测约一半概率：`setAlwaysOnTop(true)` 调完立刻读回来还是 false ——
    //   面板刚 show() 出来的那一小段里，Windows 会**静默吞掉**这次 SetWindowPos
    //   （不抛异常、不报错，就是没生效）。
    //   跟桌宠那句 `raiseTop()` 是同一个病，解法也一样：动手之后再声明一次。
    //   不补这一下的话，用户从菜单勾「面板始终置顶」会有一半概率没反应。
    if (putOnTop() === false) {
      setTimeout(() => {
        if (putOnTop() === false) petLog('[todoPanel] 置顶声明两次都没生效');
      }, 80);
    }
    // movable 只能在建窗时定；运行中改它 Electron 不认，
    // 所以锁定是靠渲染层"不响应拖拽"实现的（见 todos.html 的 .head.locked）。
    // movable 这行在建窗时已经按 locked 给对了，这里再补一次给新建的窗。
    todoPanel.setMovable(!locked);
  } catch {
    // 窗口正在被销毁 —— 忽略
  }
}

/** 调试：读面板真实状态（给 --todocheck 用） */
function todoPanelView() {
  const wc = liveWebContents(todoPanel);
  if (!wc) return Promise.resolve(null);
  return wc
    .executeJavaScript('window.__todoState ? window.__todoState() : null')
    .catch(() => null);
}

/** 调试：读「自定义提醒」窗口当前的胶囊形状和内容（给自检用） */
function reminderDialogState() {
  const wc = liveWebContents(reminderDialog);
  if (!wc) return Promise.resolve(null);
  return wc
    .executeJavaScript('window.__dlgRadius ? window.__dlgRadius() : null')
    .catch(() => null);
}

/** 调试：读「自定义提醒」窗口当前的位置（给自检用） */
function reminderDialogBoundsNow() {
  if (!winAlive(reminderDialog)) return null;
  try { return reminderDialog.getBounds(); } catch { return null; }
}

// ---------------------------------------------------------------- 图标
/**
 * 应用图标（窗口 / Alt+Tab / 任务管理器 / 将来打包 exe 用的那一个）。
 *
 * ★ 以前 `assets/icon.ico` 和 `icon.png` 只是躺在目录里 ——
 *   **没有任何一个 BrowserWindow 设过 `icon`**，自检也只验了"文件存在"。
 *   于是"换 logo"换了半天，界面上哪儿都看不见。
 *   现在统一从这里取，窗口都挂上。
 *
 * 优先用 `.ico`：Windows 下它内部带 16/32/48/64/128/256 六个尺寸，
 * 系统会按场景自己挑最合适的那张（Alt+Tab 用 32、任务管理器用 48），
 * 不用我们从一张大图反复重采样。
 */
let appIconCache = null;
function appIcon() {
  if (appIconCache !== null) return appIconCache;
  const candidates = [
    path.join(ASSETS_DIR, 'icon.ico'),
    path.join(ASSETS_DIR, 'icon.png'),
  ];
  for (const p of candidates) {
    try {
      if (!fs.existsSync(p)) continue;
      const img = nativeImage.createFromPath(p);
      if (!img.isEmpty()) {
        appIconCache = img;
        return img;
      }
    } catch { /* 读不了就试下一个 */ }
  }
  appIconCache = nativeImage.createEmpty();
  return appIconCache;
}

/** 给窗口挂图标。加不上去不该影响功能，所以整段兜住。 */
function applyAppIcon(w) {
  if (!w) return false;
  const img = appIcon();
  if (!img || img.isEmpty()) return false;
  try {
    w.setIcon(img);
    iconAppliedCount++;
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- 托盘
/**
 * 托盘图标尺寸要跟 DPI 走：Windows 托盘图标实际像素是
 * 16 × scaleFactor（125% → 20px、150% → 24px）。
 * 以前这里写死 resize 到 18px，系统再把它缩到 20px，等于两次重采样，
 * 图标在托盘里就糊了。现在一次缩到位，并把 master 图留在 64px（assets/tray.png）。
 */
function trayPixelSize(min = 16, max = 32) {
  let sf = 1;
  try {
    sf = screen.getPrimaryDisplay().scaleFactor || 1;
  } catch { /* 主屏还没就绪时按 100% 处理 */ }
  return Math.max(min, Math.min(max, Math.round(16 * sf)));
}

function trayIcon() {
  const candidates = [
    path.join(ASSETS_DIR, 'tray.png'),
    path.join(ASSETS_DIR, 'icon.png'),
  ];
  const px = trayPixelSize();
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      const img = nativeImage.createFromPath(p);
      if (!img.isEmpty()) return img.resize({ width: px, height: px, quality: 'best' });
    }
  }
  return nativeImage.createEmpty();
}

function createTray() {
  const img = trayIcon();
  try {
    tray = new Tray(img);
  } catch (err) {
    console.error('[tray] 创建失败:', err.message);
    petLog(`[tray] 创建失败：${err.message}`);
    return;
  }
  // 记一行：托盘到底建起来了没有、图标是多大。
  // ★ 用户问"托盘里怎么没看到"的时候，第一件事是分清
  //   「托盘没建」和「建了但被 Windows 收进隐藏区」—— 这行就是那把尺子。
  try {
    const sz = img.isEmpty() ? null : img.getSize();
    petLog(`[tray] 已创建 | 图标 ${sz ? `${sz.width}×${sz.height}` : '空图（会看不见！）'}`);
  } catch { /* 记日志失败不影响功能 */ }
  // Windows 要过一会儿才把图标放进通知区域，晚一点再问它"你在哪"。
  // 有坐标 = 直接可见；坐标是 0 = 被收进「隐藏的图标」里了。
  setTimeout(() => {
    try {
      if (!tray) return;
      const b = tray.getBounds();
      if (b.width > 0 && b.height > 0) {
        petLog(`[tray] 通知区域位置 ${b.x},${b.y} ${b.width}×${b.height}`);
      } else {
        petLog('[tray] 被 Windows 收进「隐藏的图标」了 —— '
          + '任务栏上找那个 ^ 箭头，或设置 → 个性化 → 任务栏 → 其他系统托盘图标 里打开');
      }
    } catch { /* ignore */ }
  }, 2500);
  // 版本号挂在提示上：鼠标一停在托盘图标上就知道跑的是哪一版，
  // 不用再靠"改完没生效"这种猜谜
  tray.setToolTip(`桌宠 v${APP_VERSION}`);
  tray.on('click', () => {
    // 藏 / 显的逻辑放在 togglePetVisible 里 —— 托盘左键和全局热键走同一条路，
    // 各写一份的话 userHidden / fsHidden 这两个标记迟早对不上
    togglePetVisible();
  });
  refreshTrayMenu();
}

function refreshTrayMenu() {
  if (!tray) return;
  tray.setContextMenu(buildMenu());
}

// ---------------------------------------------------------------- 全局热键
/**
 * 为什么这个功能是"补漏"而不是"锦上添花"。
 *
 * v2.5.1 把「空白处点击穿透」改成**整窗穿透**之后，桌宠多了一个死胡同：
 * 开着穿透时鼠标点不到它（拖不动、右键菜单弹不出来），唯一的开关是
 * **托盘图标右键菜单** —— 而 Windows 11 经常把托盘图标收进「隐藏的图标」里。
 * 本机就是这种情况（实测 `tray.getBounds()` 返回的是那个 ^ 按钮的位置，
 * 关掉桌宠前后可见托盘区的截图逐像素一致）。
 * 也就是说：勾上穿透 → 重启 → 找不到托盘图标 → 再也关不掉了。
 *
 * 全局热键是最小代价的出口：不依赖任何窗口，系统级生效。
 */
const HOTKEY_KEYS = ['toggle', 'passThrough', 'remind5'];
// ★ 默认键不是 Ctrl+Alt+P —— 本机实测那个组合**已经被别的软件占了**
//   （`globalShortcut.register` 直接返回 false）。D / T / R 实测都空闲。
const HOTKEY_DEFAULTS = {
  toggle: 'Control+Alt+D',
  passThrough: 'Control+Alt+T',
  remind5: 'Control+Alt+R',
};
const HOTKEY_DESC = {
  toggle: '藏 / 显示桌宠',
  passThrough: '切换「点击穿透」',
  remind5: 'N 分钟后提醒',
};

/**
 * 几组预设。撞车时不用去翻 config.json —— 菜单里点「换下一组热键」轮着试。
 * 三组的区别只是修饰键：Alt → Shift → F9~F11（后者几乎不会跟常用软件冲突）。
 */
const HOTKEY_PRESETS = [
  { toggle: 'Control+Alt+D', passThrough: 'Control+Alt+T', remind5: 'Control+Alt+R' },
  { toggle: 'Control+Shift+P', passThrough: 'Control+Shift+T', remind5: 'Control+Shift+R' },
  { toggle: 'Control+Alt+F9', passThrough: 'Control+Alt+F10', remind5: 'Control+Alt+F11' },
];

/** 当前生效的热键表（配置里缺字段就用默认值补齐 —— 老 config 没有 hotkeys 这一节） */
function hotkeyMap() {
  const raw = configStore.load().hotkeys;
  const out = {};
  for (const k of HOTKEY_KEYS) {
    const v = raw && typeof raw[k] === 'string' ? raw[k] : HOTKEY_DEFAULTS[k];
    out[k] = String(v || '').trim();
  }
  return out;
}

/** `Control+Alt+P` → `Ctrl+Alt+P`，给人看的那种写法 */
function hotkeyLabel(key) {
  const acc = hotkeyMap()[key] || '';
  if (!acc) return '';
  return acc.split('+').map((p) => {
    const s = p.trim();
    if (s === 'Control' || s === 'CommandOrControl' || s === 'CmdOrCtrl') return 'Ctrl';
    if (s === 'Command' || s === 'Cmd') return 'Cmd';
    return s;
  }).join('+');
}

/** key → 'ok' | 'off'（配置留空 / 总开关关着）| 'conflict' | 'error' */
let hotkeyState = {};

/**
 * 注册（或重新注册）全部热键。
 *
 * ★ 先 `unregisterAll()` 再逐条注册：改键、换预设、总开关来回切都要走这里，
 *   不先清空的话旧键会一直挂着 —— 用户会遇到"换了键但旧键还能用"。
 *   而且 `globalShortcut.register` 对**自己已经注册过**的组合也返回 false，
 *   不清空的话重新注册必然假冲突。
 */
function applyHotkeys() {
  try {
    globalShortcut.unregisterAll();
  } catch { /* 还没 ready 之类，忽略 */ }
  hotkeyState = {};

  const enabled = configStore.load().hotkeysEnabled !== false;
  const map = hotkeyMap();
  if (!enabled) {
    for (const k of HOTKEY_KEYS) hotkeyState[k] = 'off';
    return { enabled, map, state: hotkeyState };
  }

  for (const k of HOTKEY_KEYS) {
    const acc = map[k];
    if (!acc) { hotkeyState[k] = 'off'; continue; }
    let ok = false;
    try {
      ok = globalShortcut.register(acc, () => runHotkey(k));
    } catch (err) {
      // accelerator 写法不合法（比如写成 `Ctrl-Alt-P`）会抛，不是"被占用"
      hotkeyState[k] = 'error';
      petLog(`[hotkey] ${k} = "${acc}" 写法不合法：${err && err.message ? err.message : err}`);
      continue;
    }
    hotkeyState[k] = ok ? 'ok' : 'conflict';
    if (!ok) petLog(`[hotkey] 注册失败：${k} = ${acc}（多半被别的软件占了）`);
  }

  petLog('[hotkey] ' + HOTKEY_KEYS
    .map((k) => `${k}=${map[k] || '—'}(${hotkeyState[k]})`).join(' | '));
  return { enabled, map, state: hotkeyState };
}

/** 撞车的描述，给菜单和提示用 */
function hotkeyTrouble() {
  const map = hotkeyMap();
  const bad = HOTKEY_KEYS.filter((k) => hotkeyState[k] === 'conflict' || hotkeyState[k] === 'error');
  if (!bad.length) return '';
  return bad.map((k) => `${hotkeyLabel(k)}${hotkeyState[k] === 'error' ? '（写法不对）' : '（被占用）'}`).join('、');
}

/** 换到下一组预设（撞车时的应急出口，不用去改 json） */
function cycleHotkeyPreset() {
  const now = hotkeyMap();
  const same = (p) => HOTKEY_KEYS.every((k) => p[k] === now[k]);
  let idx = HOTKEY_PRESETS.findIndex(same);
  idx = (idx + 1) % HOTKEY_PRESETS.length;      // 没匹配上（用户手改过）就从第一组开始
  configStore.save({ hotkeys: { ...HOTKEY_PRESETS[idx] }, hotkeysEnabled: true });
  applyHotkeys();
  broadcast();
  return HOTKEY_PRESETS[idx];
}

/** 藏 / 显示。托盘左键和热键走同一条路，别各写一份 */
function togglePetVisible() {
  if (!winAlive(win)) return null;
  if (win.isVisible()) {
    userHidden = true;   // 用户自己藏：全屏让位逻辑不许再把他放出来
    win.hide();
    return 'hidden';
  }
  userHidden = false;
  fsHidden = false;      // 手动叫出来之后，这一轮全屏不再自动藏
  win.showInactive();
  return 'shown';
}

/**
 * 设置「点击穿透」的唯一入口 —— 菜单勾选和热键都走这里。
 *
 * ★ 两条路径各写一份的话，提示语迟早会分叉（改一处忘另一处）。
 *   打开时的提示还要分情况：从菜单打开只能指向托盘；从热键打开可以直接报热键，
 *   那条路更靠谱（托盘图标可能压根看不见）。
 */
function setClickThrough(next, source) {
  const on = !!next;
  configStore.save({ clickThrough: on });
  setIgnoreMouse(on);              // 立刻生效，不等 50ms 的看护节拍
  if (on) {
    const acc = hotkeyLabel('passThrough');
    const how = (source === 'hotkey' && acc)
      ? `再按一次 ${acc}，或者右键托盘图标 →「点击穿透」`
      : (acc ? `按 ${acc}，或者右键托盘图标 →「点击穿透」` : '右键托盘图标 →「点击穿透」');
    sayNow(`现在我挡不住鼠标了，点不到我哦。要关掉：${how}`);
  }
  broadcast();
  return on;
}

/** 热键按下时做什么 */
function runHotkey(name) {
  if (name === 'toggle') {
    togglePetVisible();
    return;
  }
  if (name === 'passThrough') {
    setClickThrough(!configStore.load().clickThrough, 'hotkey');
    return;
  }
  if (name === 'remind5') {
    const min = Math.max(1, Math.min(600, Math.round(Number(configStore.load().hotkeyRemindMin) || 5)));
    // addReminder 内部已经 pushTodo + 刷托盘菜单了，这里不用重复
    const ok = addReminder(min, `${min} 分钟后提醒`);
    // 窗口可能正被穿透或被藏起来 —— toast 在桌宠窗口里，看不见就白说
    if (ok) sayNow(`${min} 分钟后叫你`);
    petLog(`[hotkey] 加一条 ${min} 分钟后的提醒 ${ok ? '成功' : '失败'}`);
  }
}

/**
 * 从扫描到的模型里随机挑一个。
 * exclude 可以是单个 id，也可以是一组 id（随机重试时要把试过的、坏掉的都排掉）。
 * 排完没得挑了就返回 null —— 让调用方决定是"什么都不做"还是"给个提示"。
 */
function pickRandomModel(models, exclude) {
  if (!models || !models.length) return null;
  const skip = new Set(
    exclude == null ? [] : (Array.isArray(exclude) ? exclude : [exclude])
  );
  const pool = models.filter((m) => !skip.has(m.id));
  if (!pool.length) return null;
  return pool[Math.floor(Math.random() * pool.length)];
}

/** 去掉 `spine:` 前缀，再去掉前面两段（`spine` 和**角色文件夹**），剩下的就是"尾巴"。 */
function spineIdTail(id) {
  const parts = String(id || '').replace(/^spine:/, '').split('/');
  return parts.length > 2 ? parts.slice(2).join('/') : '';
}

/**
 * 文件夹改名之后，把存档里那个"已经不存在的模型 id"接回来。
 *
 * 模型 id 是带路径的：`spine:spine/c010/aim/c010_aim_00.skel`。
 * 里面有**角色文件夹名** —— 用户把 `c010/` 改成 `初音未来/`，
 * 这个 id 就失效了，桌宠下次启动会退回内置角色，用户以为"模型丢了"。
 *
 * 补救办法：用**尾巴**去匹配。尾巴是 `aim/c010_aim_00.skel`，
 * 是模型自己的文件名，改文件夹名不影响它。
 *
 * ★ 只有**唯一命中**才改。命中多个说明这套判断不可靠，
 *   宁可不动 —— 猜错比不猜更糟（把用户的角色换成别的，比退回内置更难理解）。
 */
function repairStaleModelId(models) {
  const id = configStore.load().model;
  if (!id || !String(id).startsWith('spine:')) return null;
  if (models.some((m) => m.id === id)) return null;   // 还在，不用管

  const want = spineIdTail(id);
  if (!want) return null;
  const hits = models.filter((m) => m.type === 'spine' && spineIdTail(m.id) === want);
  if (hits.length !== 1) return null;

  configStore.save({ model: hits[0].id });
  petLog(`[model] 文件夹改过名，自动接上：${id} → ${hits[0].id}`);
  return hits[0].id;
}

/** 扫模型 + 顺手把"改名后失联"的选择接回来。 */
/**
 * 模型清单缓存。
 *
 * ★ 为什么必须缓存（v2.8.2 实测）：scanAll() 要遍历 models/ 下 152 个模型文件夹，
 *   **一次 56~170ms**。而它的调用频率比想象中密 —— 每改一项配置都会走
 *   `broadcast()` + `refreshTrayMenu()`，后者又 `buildMenu()`，
 *   两边各扫一次 → **点一下开关，主进程同步卡 100~330ms**。
 *   期间拖桌宠会顿、菜单要慢半拍，全是因为这个。
 *
 * ★ 失效时机只有两处，别在别处偷偷加：
 *   ① 点「重新扫描」；② 打开设置面板（用户可能刚往目录里丢了新模型）。
 *   模型不会自己变，扫一次就够——用户要看到新模型，本来也得点「重新扫描」。
 */
let modelsCache = null;
function scanModels(force) {
  if (!force && modelsCache) return modelsCache;
  const models = scanAll(modelsDir(), modelsBase());
  repairStaleModelId(models);
  modelsCache = models;
  return models;
}

/** 让下一次 scanModels() 重新扫盘 */
function invalidateModels() {
  modelsCache = null;
}

/**
 * 开机启动。
 *
 * 只有**系统注册表**说了算 —— 没在 config 里再存一份开关。
 * 存两份迟早对不上：用户在任务管理器「启动」页里禁用掉，config 还写着"开着"，
 * 菜单就会骗人。所以勾选状态一律现读 `getLoginItemSettings()`。
 *
 * ★ 未打包时（双击「启动桌宠.bat」跑的就是这种）必须显式给出 `path` + `args`：
 *   否则注册表里只会写一条裸的 electron.exe，开机时弹出来的是一个空的 Electron 壳。
 *   打包之后 exe 自己就是入口，不能再传 args（传了反而多一个命令行参数）。
 */
function loginItemOpts() {
  return app.isPackaged ? {} : { path: process.execPath, args: [app.getAppPath()] };
}

function launchAtLoginNow() {
  try {
    return !!app.getLoginItemSettings(loginItemOpts()).openAtLogin;
  } catch {
    return false;
  }
}

/** 写入并在回读确认后才返回 true —— 别信"设过了"，策略组挡掉是静默失败的 */
function setLaunchAtLogin(on) {
  try {
    app.setLoginItemSettings({ openAtLogin: !!on, ...loginItemOpts() });
  } catch (err) {
    console.error('[login] 设置开机启动失败:', err.message);
    return false;
  }
  return launchAtLoginNow() === !!on;
}

// ------------------------------------------------------------ 设置面板
/**
 * 设置面板（v2.8.0）。
 *
 * ★ 为什么要有它：托盘菜单那时候已经 53 个 label、9 个子菜单，
 *   最深四级（托盘 → 更多设置 → 定时提醒 → 一条提醒）。
 *   而里面绝大多数是"设一次就不动"的配置项 ——
 *   气泡、音效、勿扰、整点报时、热键、开机启动、面板开关……
 *   这些塞在菜单里，把真正天天要用的动作（打开待办、5 分钟后提醒）也稀释了。
 *
 * ★ 菜单和面板的分工（定死，别回头又混）：
 *   **菜单只放动作** —— 点了就发生一件事（打开面板、设个提醒、换形象）。
 *   **面板只放状态** —— 一个开关/滑块的当前值。
 *   两边共用同一批 setter（见上面「配置 setter」那一节），
 *   所以不存在"菜单改了面板不知道"这种事。
 */
let settingsWin = null;
// ★ 宽高必须落在**尺寸网格**上：1.25 缩放下步长是 8（物理像素要偶数），
//   请求 660 的话 Windows 会自己撑成 663，卡片右下角的圆角就跟窗口对不齐。
//   560 = 70×8，664 = 83×8。
const SETTINGS_W = 560;
const SETTINGS_H = 664;

/**
 * 模型清单缓存。
 *
 * ★ 必须缓存：`scanModels()` 要扫 models/ 下面一百多个文件夹。
 *   面板每改一个开关都会推一次状态，每次都重扫的话，
 *   拨个亮度滑杆能卡出好几秒。
 *   什么时候失效：打开面板时、点「重新扫描」时。
 */
let settingsModels = null;

function settingsModelList() {
  if (!settingsModels) {
    settingsModels = scanModels().map((m) => ({
      id: m.id,
      label: m.displayName || m.name || m.id,
      type: m.type,
    }));
  }
  return settingsModels;
}

/** 面板要的全量状态。一次给全，渲染层不做二次请求 */
function settingsState(extra) {
  const cfg = configStore.load();
  const models = settingsModelList();
  const cur = models.find((m) => m.id === cfg.model);
  const quietLeftMin = cfg.quietMode === 'temp' && cfg.quietUntil > Date.now()
    ? Math.max(1, Math.round((cfg.quietUntil - Date.now()) / 60000))
    : 0;
  return {
    // ★ 版本号由主进程给，不要渲染层自己读 package.json：
    //   安装版的文件在 asar 里，而且"跑的是哪个版本"这件事本来就该只有一个出处
    //   （托盘提示、单实例锁、日志用的都是同一个 APP_VERSION）。
    version: APP_VERSION,
    // ★ v2.9.5 主题色 / v2.9.6 材质：给的都是白名单收敛后的值，面板照它画分段高亮
    theme: currentTheme(),
    surface: currentSurface(),
    // 形象
    model: cfg.model || null,
    modelLabel: cur ? cur.label : '内置角色',
    models,
    scale: typeof cfg.scale === 'number' ? cfg.scale : 1,
    opacity: typeof cfg.opacity === 'number' ? cfg.opacity : 1,
    // 行为
    alwaysOnTop: cfg.alwaysOnTop !== false,
    locked: cfg.locked === true,
    clickThrough: cfg.clickThrough === true,
    bubbleEnabled: cfg.bubbleEnabled !== false,
    idleTalk: cfg.idleTalk !== false,
    sfxEnabled: cfg.muted !== true,
    // ★ v2.10.0 自定义提示音：面板永远读主进程回读的真实状态，不做乐观更新
    sfxCustom: sfxCustomMap(),
    sfxStatus: sfxStatus(),
    sfxVolume: sfxVolume(),
    sfxPlaying: sfxPreview.playing,
    sfxPreviewEvent: sfxPreview.event,
    // ★ v2.11.0 番茄钟：状态机只在内存里，面板读主进程现算的快照。
    //   focusMin / breakMin / longMin / rounds 都是白名单收敛后的值，
    //   手改坏配置也不会在数字框里出现 NaN。
    pomodoro: pomoState(),
    // 不挡事
    hideOnFullscreen: cfg.hideOnFullscreen !== false,
    fsAvailable: fsAvailable !== false,
    quietMode: cfg.quietMode || 'off',
    quietLeftMin,
    hourlyEnabled: cfg.hourlyEnabled !== false,
    hourlyChime: cfg.hourlyChime || 'work',
    // 待办面板
    todoAlwaysOnTop: cfg.todoAlwaysOnTop !== false,
    todoLocked: cfg.todoLocked === true,
    todoSnap: cfg.todoSnap !== false,
    todoSize: cfg.todoSize || null,
    // 系统
    modelsDir: modelsDir(),
    modelsDirDefault: !configStore.load().modelsDir,
    launchAtLogin: launchAtLoginNow(),
    hotkeysEnabled: cfg.hotkeysEnabled !== false,
    hotkeys: hotkeyMap(),
    hotkeyKeys: HOTKEY_KEYS.slice(),
    hotkeyState: { ...hotkeyState },
    hotkeyRemindMin: Math.max(1, Math.round(Number(cfg.hotkeyRemindMin) || 5)),
    // v2.12.0 日期时钟胶囊：面板和自检都读主进程的白名单结果
    clockPill: {
      enabled: cfg.clockPillEnabled === true,
      locked: cfg.clockPillLocked === true,
      template: clockTemplate(),
      opacity: clockLook().opacity,
      fontSize: clockLook().fontSize,
      color: clockLook().color,
      pos: clockSavedPos(),
      alive: !!(clockPillWin && !clockPillWin.isDestroyed()),
    },
    ...extra,
  };
}

function pushSettings(extra) {
  if (!winAlive(settingsWin)) return;
  safeSend(settingsWin, 'pet:settings-state', settingsState(extra));
}

function openSettings() {
  if (winAlive(settingsWin)) {
    try {
      settingsWin.show();
      settingsWin.focus();
    } catch { /* 窗口正在被销毁 */ }
    pushSettings();
    return;
  }

  // 每次打开都重扫模型清单：用户可能刚才往 models/ 里丢了个新角色
  settingsModels = null;
  invalidateModels();

  // 跟着**桌宠所在的那块屏**居中 —— 多显示器时开在主屏会跑到另一块屏上去
  let disp;
  try {
    const p = winAlive(win) ? win.getPosition() : [0, 0];
    disp = screen.getDisplayNearestPoint({ x: p[0], y: p[1] });
  } catch {
    disp = screen.getPrimaryDisplay();
  }
  const wa = disp.workArea;
  const x = snapCoord(wa.x + Math.round((wa.width - SETTINGS_W) / 2));
  const y = snapCoord(wa.y + Math.round((wa.height - SETTINGS_H) / 2));

  settingsWin = new BrowserWindow({
    width: SETTINGS_W,
    height: SETTINGS_H,
    x,
    y,
    transparent: true,
    frame: false,
    // 设置窗是个固定版式（内容自己滚），不让系统改尺寸 ——
    // 版式一变形，那几排「标签 + 控件」就会挤成一团
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    show: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, '..', 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  // 档位跟待办面板一致：'floating' 能压住普通窗口，又不至于像通知那样顶到最前面
  settingsWin.setAlwaysOnTop(true, 'floating');
  applyAppIcon(settingsWin);
  settingsWin.setMenuBarVisibility(false);
  settingsWin.loadFile(path.join(__dirname, 'settings.html'));
  settingsWin.once('ready-to-show', () => {
    if (!winAlive(settingsWin)) return;
    try {
      settingsWin.show();
      settingsWin.focus();
    } catch { /* 窗口正在被销毁 */ }
    pushSettings();
  });
  // ★ 同待办面板：Windows 会在 show 前后那一小段静默吞掉 SetWindowPos，
  //   建窗时设的置顶可能就这么丢了。`setAlwaysOnTop()` 不抛异常、不报错，
  //   就是读回来还是 false；不补的话设置面板会悄悄掉到桌宠后面。
  //   ★ v2.11.0：`focus()` 抢前台时 Windows 有 foreground lock，敏感期长短不固定
  //     （实测 0~1.8s 内的逐拍声明都会被吞，再晚一点重新声明才落地）。
  //     所以固定补"一拍 / 五拍"都不够 —— 改成按 show 时刻排一串递减密度的重试，
  //     **每拍读回来验，真的置顶了就收手**；之后的回调全部空转，不留常驻定时器。
  //     窗口关掉（或被新窗口顶替）时 winAlive(thisWin) 也会让它们立刻停。
  const thisWin = settingsWin;
  let topDone = false;
  const putOnTop = () => {
    if (topDone || !winAlive(thisWin)) return;
    try {
      thisWin.setAlwaysOnTop(true, 'floating');
      topDone = thisWin.isAlwaysOnTop() === true;
      // ★ Windows 上 'floating' 会被系统静默拒绝（调用不抛，读回还是 false）。
      //   实测退回 'screen-saver' 能落地；每拍都读回验，不靠猜。
      if (!topDone) {
        thisWin.setAlwaysOnTop(true, 'screen-saver');
        topDone = thisWin.isAlwaysOnTop() === true;
      }
    } catch { /* 窗口正在销毁，别当成失败 */ }
  };
  settingsWin.on('show', () => {
    topDone = false;              // 从托盘再次呼出也要重新声明一遍
    putOnTop();
    for (const ms of [50, 120, 240, 400, 650, 950, 1300, 1800, 2400, 3200, 4200, 5200, 6400]) {
      setTimeout(putOnTop, ms);
    }
  });
  settingsWin.on('closed', () => {
    settingsWin = null;
  });
}

function closeSettings() {
  if (winAlive(settingsWin)) {
    try {
      settingsWin.close();
    } catch { /* 窗口正在被销毁 */ }
  }
}

/**
 * v2.9.5 换强调色 / v2.9.6 换材质。
 *
 * ★ 两个维度**分开存**：setTheme() 只写 theme，setSurface() 只写 surface，
 *   configStore.save() 是局部合并，所以自由组合（3 × 4 = 12 种）成立 ——
 *   换个材质不会把选好的强调色冲掉，反之亦然。
 *
 * ★ 只写配置 + 走一次 broadcast()：broadcast() 里会 broadcastAppearance()
 *   把 {theme, surface} 推给所有窗口，pushSettings() 也会把两个值回给面板。
 *   不在这里单独刷窗口，免得两个入口说出两种状态。
 */
function setTheme(value) {
  configStore.save({ theme: PET_THEMES.includes(value) ? value : 'amber' });
  broadcast();
}

function setSurface(value) {
  configStore.save({ surface: SURFACES.includes(value) ? value : 'dark' });
  broadcast();
}

/** v2.10.0 提示音音量：0~1，非法值收敛成 1（保持原来的听感）。 */
function setSfxVolume(value) {
  const n = Number(value);
  const v = Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1;
  configStore.save({ sfxVolume: v });
  broadcast();
  // broadcast() 已经把 config 推给桌宠窗口，onConfigChanged 里会 setVolume；
  // 这里再补一次专用推送，保证「面板刚拖动滑块」也能立刻生效。
  if (winAlive(win)) safeSend(win, 'pet:sfx-volume', v);
}

/**
 * 面板改了一项配置。
 *
 * ★ 这里只做**分派**，具体怎么落地全交给 setter。
 *   面板永远不知道"置顶要顺带 raiseTop()""音效是 muted 取反"这些细节 ——
 *   知道得越多，越容易和菜单那一侧走偏。
 */
function setSetting(key, value) {
  switch (key) {
    case 'theme': setTheme(value); break;
    case 'surface': setSurface(value); break;
    case 'model': selectModel(value || null); break;
    case 'scale': applyScale(value); break;
    case 'opacity': setOpacity(value); break;
    case 'alwaysOnTop': setPetAlwaysOnTop(value); break;
    case 'locked': setPetLocked(value); break;
    case 'clickThrough': setClickThrough(value === true, 'settings'); break;
    case 'bubbleEnabled': setBubbleEnabled(value); break;
    case 'idleTalk': setIdleTalk(value); break;
    case 'sfxEnabled': setSfxEnabled(value); break;
    case 'sfxVolume': setSfxVolume(value); break;
    // ★ v2.11.0 番茄钟偏好：只写白名单认识的顶层标量，
    //   正在跑的那一段不打断（setPomoPref 不动 phaseEndAt）。
    case 'pomoFocusMin':
    case 'pomoBreakMin':
    case 'pomoLongBreakMin':
    case 'pomoRounds':
      setPomoPref(key, value);
      break;
    // v2.12.0 日期时钟胶囊：开关 + 四项外观，全部走白名单 setter
    case 'clockPillEnabled': setClockPillEnabled(value === true); break;
    case 'clockPillLocked': setClockPillLocked(value === true); break;
    case 'clockPillTemplate':
    case 'clockPillOpacity':
    case 'clockPillFontSize':
    case 'clockPillColor':
      setClockLook(key, value);
      break;
    case 'hideOnFullscreen': setFullscreenHide(value); break;
    case 'quietMode':
      // 「静默 1 小时」是**从此刻起算 1 小时**，不是"到某个整点"
      setQuiet(value, 60 * 60 * 1000);
      break;
    case 'hourlyEnabled': setHourlyEnabled(value === true); break;
    case 'hourlyChime': setHourlyRange(value); break;
    case 'todoAlwaysOnTop': setTodoAlwaysOnTop(value); break;
    case 'todoLocked': setTodoLocked(value); break;
    case 'todoSnap': setTodoSnap(value); break;
    case 'launchAtLogin': setLaunchAtLoginChecked(value === true); break;
    case 'modelsDir':
      // 换模型文件夹：缓存作废 → 重扫 → 顺手把失联的选择接回来
      invalidateModels();
      repairStaleModelId(scanModels());
      break;
    case 'hotkeysEnabled':
      configStore.save({ hotkeysEnabled: value === true });
      applyHotkeys();
      break;
    default:
      petLog(`[settings] 不认识的配置项：${key}`);
      return;
  }
  // 副作用可能是"部分失败"的（注册表被挡、热键撞了），
  // 所以**不回显传进来的值，而是回读真实状态** —— 界面照实画。
  pushSettings();
  refreshTrayMenu();
}

/** 面板上的按钮。这些不是"配置"，是动作，所以单独一条通道。
 *  ★ v2.10.0 起可以多带一个参数（试听/选择/清除要指定是哪个事件）。
 *    老调用只传 name，arg 是 undefined，行为完全不变。 */
function settingsAction(name, arg) {
  switch (name) {
    case 'testSfx': {
      // ★ 试听**故意绕过静音和勿扰**：用户点它就是想听一下音色，
      //   要是因为"音效关着"而不出声，他会以为音效坏了。
      //   但也给个回执，免得"关了音效却响了"让人困惑。
      // ★ 不传 arg 时仍是「到点提醒」，settingcheck 那条老断言靠这个。
      const ev = SFX_EVENTS.includes(arg) ? arg : 'reminder';
      const wasMuted = configStore.load().muted === true;
      previewSfx(ev);
      pushSettings({ toast: wasMuted
        ? '这是提示音（音效现在是关着的）'
        : `这就是「${SFX_LABELS[ev]}」的声音` });
      return;
    }
    case 'stopSfx':
      stopSfxPreview();
      return;
    case 'pickSfx':
      pickSfxFile(arg);
      return;
    case 'clearSfx':
      clearSfxFile(arg);
      return;
    // ★ v2.11.0 番茄钟：起停是动作不是配置。togglePomodoro /
    //   stopPomodoro 内部都会 afterPomoChange()（刷菜单 + 面板 + 胶囊 + 陪坐），
    //   这里再补一次 pushSettings 只是为了「无效动作」也能把状态照实回显。
    case 'pomoToggle':
      togglePomodoro();
      pushSettings();
      return;
    case 'pomoStop':
      stopPomodoro();
      pushSettings();
      return;
    case 'recenter':
      // ★ 「回到屏幕中央」原来是托盘菜单里的一项（交互 → 回到屏幕中央）。
      //   v2.8.0 把配置项搬进面板、菜单瘦到 7 项时，它两边都没落着 ——
      //   而它是"把桌宠整个拖到屏幕外"的唯一退路，不能丢。归到「行为」这组。
      centerOnScreen();
      pushSettings({ toast: '回到屏幕中央了' });
      return;
    case 'resetTodoSize':
      resetTodoSize();
      pushSettings({ toast: '面板大小恢复默认了' });
      refreshTrayMenu();
      return;
    case 'cycleHotkeys': {
      const p = cycleHotkeyPreset();
      pushSettings({ toast: `热键换成 ${p.toggle} / ${p.passThrough} / ${p.remind5}` });
      return;
    }
    case 'reapplyHotkeys': {
      applyHotkeys();
      const bad = hotkeyTrouble();
      pushSettings({ toast: bad ? `还有冲突：${bad}` : '热键都注册上了' });
      return;
    }
    case 'openModels':
      try {
        fs.mkdirSync(modelsDir(), { recursive: true });
        shell.openPath(modelsDir());
      } catch (err) {
        pushSettings({ toast: `打不开：${err.message}` });
      }
      return;

    case 'pickModelsDir': {
      // ★ 为什么要有这个：安装版**不打包模型**（585MB 塞不进安装包），
      //   而很多人的模型早就躺在别处了。让他们指过去，比复制一份省事得多。
      const picked = dialog.showOpenDialogSync(settingsWin || undefined, {
        title: '选一个模型文件夹',
        properties: ['openDirectory'],
        defaultPath: modelsDir(),
      });
      if (!picked || !picked.length) return;
      const dir = picked[0];
      if (!fs.existsSync(dir)) {
        pushSettings({ toast: '这个文件夹不存在' });
        return;
      }
      configStore.save({ modelsDir: dir });
      setSetting('modelsDir', dir);
      settingsModels = null;
      pushSettings({ toast: `模型文件夹换成 ${dir}` });
      return;
    }

    case 'resetModelsDir':
      configStore.save({ modelsDir: null });
      setSetting('modelsDir', null);
      settingsModels = null;
      pushSettings({ toast: '模型文件夹回到默认位置' });
      return;
    case 'rescanModels':
      settingsModels = null;
      invalidateModels();          // ★ 必须放在下面几行**之前**，否则复用旧缓存
      refreshTrayMenu();
      broadcast();
      pushSettings({ toast: `重新扫过了，${settingsModelList().length} 个模型` });
      return;
    default:
      petLog(`[settings] 不认识的动作：${name}`);
  }
}

// ------------------------------------------------------------ 配置 setter
/**
 * 每一个配置项一个**命名函数**。
 *
 * ★ 为什么非要把这些从菜单的 `click` 里抽出来（v2.8.0）：
 *   设置面板做出来之后，同一个开关会有**两个入口**（托盘菜单里留的高频项 + 面板里的全量项）。
 *   如果两边各写一遍 `configStore.save(...) + 副作用`，迟早在某一边漏掉一句 ——
 *   而漏掉的那句通常就是"真正让改动生效"的那句，表现是"开关勾上了但没反应"。
 *   （这类 bug 本仓库踩过：`muted` 从 v1.x 就躺在配置里，没有任何代码读它。）
 *
 *   所以规矩定死：**只有这里能写配置**。菜单的 click、面板的 IPC 全都调这些函数。
 *   加新配置项时，先在这里加一个 setter，再让两个入口去调它。
 *
 * ★ 每个 setter 都接受"要变成什么值"，不接受"当前值"。
 *   调用方从界面拿到的是新状态；如果让 setter 自己去读旧值再取反，
 *   连点两下时两次都读到同一个旧值，第二下就等于没点。
 */

/** 日期时钟胶囊：开关 */
function setClockPillEnabled(on) {
  const v = on === true;
  configStore.save({ clockPillEnabled: v });
  clockTick();                  // 立刻建 / 拆，不等下一秒
  broadcast();
  return v;
}

/** 日期时钟胶囊：锁定位置（顺带切换鼠标穿透） */
function setClockPillLocked(on) {
  const v = on === true;
  configStore.save({ clockPillLocked: v });
  applyClockMouse();
  broadcast();
  return v;
}

/** 日期时钟胶囊：模板 / 透明度 / 字号 / 颜色。每个都收敛白名单。 */
function setClockLook(key, value) {
  const patch = {};
  const clamp = (v, lo, hi, dflt) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
  };
  if (key === 'clockPillTemplate') {
    patch.clockPillTemplate = typeof value === 'string'
      ? value.slice(0, CLOCK_TPL_MAX) : CLOCK_DEFAULT_TPL;
  } else if (key === 'clockPillOpacity') {
    patch.clockPillOpacity = clamp(value, 0, 100, 88);
  } else if (key === 'clockPillFontSize') {
    patch.clockPillFontSize = clamp(value, 10, 40, 15);
  } else if (key === 'clockPillColor') {
    patch.clockPillColor = /^#[0-9a-fA-F]{6}$/.test(value) ? value : '#eef4fb';
  } else {
    return null;
  }
  configStore.save(patch);
  clockTick();                  // 外观改了立刻推，不用等下一秒
  broadcast();
  return patch[key];
}

/** 桌宠：始终置顶 */
function setPetAlwaysOnTop(on) {
  const v = on !== false;
  configStore.save({ alwaysOnTop: v });
  if (winAlive(win)) {
    try {
      win.setAlwaysOnTop(v, 'screen-saver');
    } catch { /* 窗口正在销毁 */ }
    // 重新置顶之后要把 z 序顶上去，不然它只是"在置顶层里排最后"
    if (v) raiseTop();
  }
  broadcast();
  return v;
}

/** 桌宠：锁定位置 */
function setPetLocked(on) {
  const v = on === true;
  configStore.save({ locked: v });
  // 正在拖的时候锁上，得先把拖拽收尾，不然窗口会一直粘着鼠标
  if (v) stopDrag(true);
  broadcast();
  return v;
}

/** 对话气泡 */
function setBubbleEnabled(on) {
  const v = on !== false;
  configStore.save({ bubbleEnabled: v });
  broadcast();
  return v;
}

/**
 * 提示音效。
 *
 * ★ 配置字段叫 `muted`（反向），接口收的是 `on`（正向）。
 *   这个反向转换**只在这里做一次** —— 界面上全都说"开/关"，
 *   要是让每个入口自己 `!` 一下，迟早有人少写一个叹号。
 */
function setSfxEnabled(on) {
  const enabled = on !== false;
  configStore.save({ muted: !enabled });
  broadcast();
  return enabled;
}

/** 空闲时自言自语 */
function setIdleTalk(on) {
  const v = on !== false;
  configStore.save({ idleTalk: v });
  broadcast();
  return v;
}

/**
 * 窗口透明度。
 *
 * ★ 下限 0.35 不是随便定的：再低桌宠就快看不见了，而它的托盘图标
 *   在 Windows 11 里常被收进「隐藏的图标」，用户找不到入口调回来。
 *   真想要更透，可以直接改 config.json。
 */
function setOpacity(value) {
  const v = Math.min(1, Math.max(0.35, Number(value) || 1));
  configStore.save({ opacity: v });
  if (winAlive(win)) {
    try {
      win.setOpacity(v);
    } catch { /* 窗口正在销毁 */ }
  }
  broadcast();
  return v;
}

/** 全屏时自动隐藏 */
function setFullscreenHide(on) {
  const v = on !== false;
  configStore.save({ hideOnFullscreen: v });
  // 关掉的时候如果正被自动藏着，得把它放出来
  if (!v && fsHidden && !userHidden && winAlive(win)) {
    try {
      win.showInactive();
    } catch { /* 窗口正在销毁 */ }
    fsHidden = false;
  }
  // 重新勾上时把检测进程拉起来（启动时若开关是关的就没起过）
  if (v) startFullscreenWatch();
  broadcast();
  return v;
}

/** 待办面板：始终置顶 */
function setTodoAlwaysOnTop(on) {
  const v = on !== false;
  configStore.save({ todoAlwaysOnTop: v });
  applyTodoPanelFlags();
  return v;
}

/** 待办面板：锁定位置 */
function setTodoLocked(on) {
  const v = on === true;
  configStore.save({ todoLocked: v });
  applyTodoPanelFlags();
  pushTodoFlags();
  return v;
}

/** 待办面板：贴边吸附 */
function setTodoSnap(on) {
  const v = on !== false;
  configStore.save({ todoSnap: v });
  return v;
}

/** 开机启动。返回是否**真的**设上了（注册表可能被策略/杀软挡住） */
function setLaunchAtLoginChecked(on) {
  const v = on === true;
  const ok = setLaunchAtLogin(v);
  if (!ok) {
    // 设不进去就说一声。勾选状态一律现读系统，不用手工回滚
    toast(v ? '开机启动没设上，可能被系统策略挡住了' : '没能关掉开机启动');
  }
  menuLog(`开机启动 → ${v ? '开' : '关'}${ok ? '' : '（失败）'}`);
  broadcast();
  return ok;
}

function buildMenu() {
  const cfg = configStore.load();
  const models = scanModels();

  // 模型多到一百多个，逐条翻太累 —— 随机放在一级菜单里，右键一下就换。
  // 标签不再带模型总数（「共 152 个」对随手点一下的菜单来说是噪音），
  // 只在 models/ 空着这种真需要提示的时候才加后缀。
  const randomItem = {
    label: models.length ? '随机切换' : '随机切换（models/ 里还没有模型）',
    enabled: models.length > 1,
    click: () => {
      const pick = pickRandomModel(models, cfg.model);
      if (!pick) return;
      randomTried = new Set([cfg.model, pick.id].filter(Boolean));
      selectModel(pick.id, { random: true });
    },
  };

  // 定时提醒：几个快捷倒计时 + 自定义。已设的提醒列在下面，点一条就取消它。
  const reminderItems = [];
  for (const p of REMINDER_PRESETS) {
    reminderItems.push({
      label: `${p.min} 分钟后`,
      click: () => addReminder(p.min, p.text),
    });
  }
  reminderItems.push({ label: '自定义…', click: () => openReminderDialog(null) });

  const pending = reminderList();

  if (pending.length) {
    reminderItems.push({ type: 'separator' });
    for (const r of pending) {
      reminderItems.push({
        // 一次性说"还有几分钟"，重复的说规则本身（"每天 09:00"）——
        // 重复项离下次还有二十个小时，写"还有 1200 分钟"等于没说
        label: `${reminderWhenLabel(r)} · ${r.text}（点击取消）`,
        click: () => {
          cancelReminder(r.id);
          // 跟面板里「删掉」是同一件事 —— 响一声「完成」。
          completeTodo(r.text);
          showNotice({ kind: 'info', text: '这条提醒取消了' });
        },
      });
    }
    reminderItems.push({ type: 'separator' });
    reminderItems.push({
      label: '清空全部提醒',
      click: () => {
        saveReminders([]);
        completeTodo('清空全部提醒');
        showNotice({ kind: 'info', text: '提醒都清空了' });
      },
    });
  }

  // ★ v2.8.0：一级菜单瘦到 7 项，「更多设置」整个删掉 ——
  //   （v2.11.0 加了番茄钟这条**动作**，现在是 8 项，仍然一条配置项都没有。）
  //   那棵子树最深四级（托盘 → 更多设置 → 定时提醒 → 一条提醒），
  //   而里面**绝大多数是配置项**（气泡、音效、勿扰、整点报时、热键、开机启动…），
  //   设一次就不动的东西占了菜单的大半。它们全搬进设置面板了。
  //
  //   这里只留**每天都要用的动作**：
  //     随机切换（一眼可点，比翻面板快）
  //     始终置顶 / 锁定位置（随时想改）
  //     定时提醒（5/10/15/30/60 分钟 —— 上班时随手设一个，不能要两步以上）
  //     打开待办面板（最常用的入口，条数直接写在菜单上）
  //     设置…（其它一切）
  return Menu.buildFromTemplate([
    randomItem,
    {
      label: '始终置顶',
      type: 'checkbox',
      checked: !!cfg.alwaysOnTop,
      click: (item) => setPetAlwaysOnTop(item.checked),
    },
    {
      label: '锁定位置',
      type: 'checkbox',
      checked: !!cfg.locked,
      click: (item) => setPetLocked(item.checked),
    },
    { type: 'separator' },
    { label: '定时提醒', submenu: reminderItems },
    // ★ v2.11.0 番茄钟：一级第 8 项。文案自带当前动作 + 阶段 + 轮数，
    //   点一下开始 / 暂停 / 继续；「停止本轮」在设置面板（不常用，别把菜单撑成两组）。
    { label: pomoMenuLabel(), click: () => togglePomodoro() },
    {
      // 条数写在标题上，一眼就知道有几条（不然得先打开面板才知道）
      label: pending.length ? `打开待办面板（${pending.length} 条）` : '打开待办面板',
      click: () => openTodoPanel(),
    },
    { type: 'separator' },
    { label: '设置…', click: () => openSettings() },
    { label: '退出', click: () => { quitting = true; app.quit(); } },
  ]);
}

/**
 * 菜单树的快照（给自检用）。
 *
 * 把整棵菜单拍平成一串「父 > 子 > 孙」的路径，
 * 这样"某一项在第几层、跟谁平级"就能直接断言，
 * 不用去猜原生菜单的层级。
 */
function menuTree() {
  const out = [];
  const walk = (items, path) => {
    for (const it of items) {
      const p = path ? path + ' > ' + it.label : it.label;
      out.push(p);
      if (it.submenu && it.submenu.items) walk(it.submenu.items, p);
    }
  };
  walk(buildMenu().items, '');
  return out;
}

function broadcast() {
  safeSend(win, 'pet:config-changed', {
    config: configStore.load(),
    models: scanModels(),
  });
  // ★ 设置面板开着的时候也要跟着变。
  //   少了这一句，从**托盘菜单**改一项（比如「始终置顶」），
  //   面板上还是老值 —— 用户看着面板以为没改成功，其实已经改了。
  //   v2.8.0 的两个入口共用 setter 只解决"写法一致"，
  //   "两个窗口都收到通知"得靠这里。
  pushSettings();
  refreshTrayMenu();
  // ★ v2.9.5 主题色 / v2.9.6 材质：外观对**所有**窗口生效，
  //   不只主窗和设置面板。待办 / 提醒 / 通知 / 倒计时胶囊平时收不到
  //   pet:config-changed，少了这一句，换外观之后它们还是老样子。
  //   每次配置变更都读一次 config 顺手推一遍，幂等且不会说谎。
  broadcastAppearance();
}

// ------------------------------------------------------------------ 音效
/**
 * 让桌宠窗口响一声。
 *
 * ★ 为什么音效统一由**桌宠窗口**播（用户明确选的）：
 *   桌宠是常驻窗口，AudioContext 一直活着；通知窗是弹一下就关的，
 *   每次都要重建音频上下文。而且全屏让位时桌宠被 `win.hide()` 了 ——
 *   隐藏不等于销毁，渲染进程还在跑，声音照常出（这点很重要：
 *   用户全屏打游戏时提醒必须能听见）。
 *
 * 静音的判断放在**主进程**这一侧，而不是渲染层：
 *   主进程是唯一知道"现在该不该响"的地方 —— 勿扰、开关、
 *   重复提醒该不该占胶囊，这些判断都在这儿。
 *   渲染层只管"收到就合成"。
 *
 * @param {string} name  reminder | done | hourly
 */
// ------------------------------------------------- 自定义提示音（v2.10.0 起）
/**
 * ★ 为什么把音频**字节**推给渲染层，而不是给个 file:// 路径：
 *   桌宠窗口是 file:// 加载且带 CSP，跨到 %APPDATA% 读文件既要看 CSP
 *   又要看 Chromium 对跨目录 file:// 的脸色。主进程读成 base64 走 IPC，
 *   渲染层 decodeAudioData 成 AudioBuffer 缓存起来，绕过整条路径问题；
 *   顺带复用了那个常驻的 AudioContext —— 静音 suspend、勿扰判断、
 *   全屏时窗口 hide() 但声音照出，全都自动沿用，一行都不用重写。
 *
 * ★ 每个事件只留一份文件，配置里存的是 sounds/ 下的**纯文件名**。
 *   用户把原音乐挪走、删掉、换电脑，桌宠这边都还在。
 */
const SFX_EVENTS = ['reminder', 'done', 'hourly'];
const SFX_EXT = ['mp3', 'wav', 'ogg', 'm4a', 'aac', 'flac', 'webm', 'opus'];
const SFX_MAX_BYTES = 15 * 1024 * 1024;
const SFX_LABELS = { reminder: '到点提醒', done: '待办完成', hourly: '整点报时' };

/** 试听状态由主进程持有：任何一次 pushSettings 都能说出真话，不靠面板猜。 */
let sfxPreview = { playing: false, event: null };

function soundsDir() {
  return path.join(path.dirname(configStore.configPath()), 'sounds');
}

/** 白名单收敛：只认纯文件名 + 允许的扩展名，配置文件被手改坏也不会出事。 */
function sfxCustomMap() {
  const raw = configStore.load().sfxCustom;
  const out = { reminder: null, done: null, hourly: null };
  if (raw && typeof raw === 'object') {
    for (const ev of SFX_EVENTS) {
      const v = raw[ev];
      if (typeof v !== 'string' || !v) continue;
      if (path.basename(v) !== v) continue;                 // 防 ../ 逃逸
      if (SFX_EXT.includes(path.extname(v).slice(1).toLowerCase())) out[ev] = v;
    }
  }
  return out;
}

function sfxFilePath(ev) {
  const name = sfxCustomMap()[ev];
  return name ? path.join(soundsDir(), name) : null;
}

/** builtin（留空）/ custom（文件在）/ missing（设过但文件没了） */
function sfxStatus() {
  const map = sfxCustomMap();
  const out = {};
  for (const ev of SFX_EVENTS) {
    const p = sfxFilePath(ev);
    out[ev] = !map[ev] ? 'builtin'
      : (p && fs.existsSync(p) ? 'custom' : 'missing');
  }
  return out;
}

function sfxVolume() {
  const v = Number(configStore.load().sfxVolume);
  return Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 1;
}

/** 只在「导入 / 清除 / 启动」时调，不搭 broadcast() 顺风车 —— 每次开关重读最多 45MB 太浪费。 */
function loadSfxPayload() {
  const map = sfxCustomMap();
  const out = {};
  for (const ev of SFX_EVENTS) {
    const p = sfxFilePath(ev);
    if (!p || !fs.existsSync(p)) { out[ev] = null; continue; }
    try {
      const st = fs.statSync(p);
      if (st.size > SFX_MAX_BYTES) {
        petLog(`[sfx] ${ev} 自定义音频超过 15MB，本次忽略`);
        out[ev] = null;
        continue;
      }
      out[ev] = { name: map[ev], data: fs.readFileSync(p).toString('base64') };
    } catch (err) {
      petLog(`[sfx] ${ev} 自定义音频读不了：${err.message}`);
      out[ev] = null;
    }
  }
  return out;
}

function pushSfxSounds() {
  if (!winAlive(win)) return false;
  return safeSend(win, 'pet:sfx-sounds', {
    sounds: loadSfxPayload(), volume: sfxVolume(),
  });
}

/** 旧文件没人再引用了就删掉，别让 sounds/ 越攒越多。 */
function dropUnusedSfxFile(name, keepMap) {
  if (!name) return;
  if (SFX_EVENTS.some((ev) => keepMap[ev] === name)) return;
  try {
    const p = path.join(soundsDir(), path.basename(name));
    if (fs.existsSync(p)) fs.rmSync(p, { force: true });
  } catch (err) {
    petLog(`[sfx] 旧音频删不掉：${err.message}`);
  }
}

/**
 * 把选中的文件装进 sounds/ 并写配置。
 * ★ 单独抽出来是为了**自检**：自检不能弹原生文件对话框，
 *   但复制 / 格式白名单 / 同名冲突 / 清理旧文件这一整条必须能验到。
 */
function installSfxFile(ev, src) {
  if (!SFX_EVENTS.includes(ev)) return { ok: false, message: '不认识的事件' };
  const ext = path.extname(src).slice(1).toLowerCase();
  if (!SFX_EXT.includes(ext)) {
    return { ok: false, message: '这个格式放不了，换 mp3 / wav / ogg / m4a 试试' };
  }
  let size = 0;
  try { size = fs.statSync(src).size; } catch { /* 下面统一报错 */ }
  if (!size || size > SFX_MAX_BYTES) {
    return { ok: false, message: '文件太大或读不了（上限 15MB），换一段短的' };
  }

  const map = sfxCustomMap();
  let base = path.basename(src).replace(/[\\/:*?"<>|]/g, '_');
  // 同一个文件被两个事件引用时，第二个另存一份，免得清除一个把另一个也删了
  const baseExt = path.extname(base);
  const stem = base.slice(0, base.length - baseExt.length);
  let n = 2;
  while (SFX_EVENTS.some((e) => e !== ev && map[e] === base)) {
    base = `${stem}-${n}${baseExt}`;
    n++;
  }
  try {
    const dir = soundsDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(src, path.join(dir, base));
  } catch (err) {
    return { ok: false, message: `复制失败：${err.message}` };
  }
  const old = map[ev];
  const next = { ...map, [ev]: base };
  configStore.save({ sfxCustom: next });
  if (old && old !== base) dropUnusedSfxFile(old, next);
  broadcast();
  pushSfxSounds();
  petLog(`[sfx] ${ev} 自定义音频已导入：${base}（${size} 字节）`);
  return { ok: true, name: base, message: `「${SFX_LABELS[ev]}」换成 ${base}` };
}

function pickSfxFile(ev) {
  if (!SFX_EVENTS.includes(ev)) return;
  const picked = dialog.showOpenDialogSync(
    winAlive(settingsWin) ? settingsWin : undefined, {
      title: `给「${SFX_LABELS[ev]}」选一段提示音`,
      properties: ['openFile'],
      filters: [{ name: '音频文件', extensions: SFX_EXT }],
    });
  if (!picked || !picked.length) return;                   // 用户取消，什么都不改
  pushSettings({ toast: installSfxFile(ev, picked[0]).message });
}

function clearSfxFile(ev) {
  if (!SFX_EVENTS.includes(ev)) return;
  const map = sfxCustomMap();
  const old = map[ev];
  const next = { ...map, [ev]: null };
  configStore.save({ sfxCustom: next });
  dropUnusedSfxFile(old, next);
  broadcast();
  pushSfxSounds();
  pushSettings({ toast: `「${SFX_LABELS[ev]}」已改回内置提示音` });
  petLog(`[sfx] ${ev} 自定义音频已清除`);
}

function playSfx(name) {
  if (!name) return false;
  const cfg = configStore.load();
  // ★ 每一条"没响"的原因都记一行。
  //   音效这类问题最难查的就是"到底响没响" —— 用户说没响，
  //   日志里能看出是静音了、勿扰挡了、还是发出去了但没收到。
  //   跟整点报时那句「到点但勿扰中，跳过」是同一个思路。
  if (cfg.muted) {
    petLog(`[sfx] ${name} → 没响（用户关了音效）`);
    return false;
  }
  if (quietNow()) {
    petLog(`[sfx] ${name} → 没响（勿扰中）`);
    return false;
  }
  // 桌宠窗口没了（正在退出）就别响了
  if (!winAlive(win)) {
    petLog(`[sfx] ${name} → 没响（桌宠窗口不在）`);
    return false;
  }
  const sent = safeSend(win, 'pet:sfx', name);
  petLog(`[sfx] ${name} → ${sent ? '已派发' : '派发失败'}`);
  return sent;
}

/** 最近一次播过的音效名。自检用。 */
let lastSfxName = '';
let sfxPlayCount = 0;

/**
 * 设置面板上的「试听」。
 *
 * ★ 跟 `playSfx()` 唯一的区别：**故意不看静音和勿扰**。
 *   用户点它就是想听一下这是什么音色；要是因为"音效关着"而不出声，
 *   他只会以为音效坏了。所以这里直接派发。
 * ★ 但仍然要**记数**（lastSfxName / sfxPlayCount）——
 *   不记的话自检没法验"这一下到底响没响"，
 *   而"点了没反应"恰恰是这类按钮最容易出的毛病。
 */
function previewSfx(name) {
  lastSfxName = name;
  sfxPlayCount++;
  if (!winAlive(win)) {
    petLog(`[sfx] 试听 ${name} → 没派发（桌宠窗口不在）`);
    sfxPreview = { playing: false, event: null };
    return false;
  }
  // ★ 多带一个 preview 标记：普通的 playSfx() 只发 name，
  //   渲染层据此决定要不要在播完时回报「试听结束」（好把按钮从「停止」切回来）。
  //   旧的 onSfx 回调只接第一个参数，忽略它也完全没问题。
  const sent = safeSend(win, 'pet:sfx', name, { preview: true });
  sfxPreview = sent ? { playing: true, event: name } : { playing: false, event: null };
  petLog(`[sfx] 试听 ${name} → ${sent ? '已派发' : '派发失败'}`);
  return sent;
}

/** 停止当前试听。自定义音频可能是一整首歌，不给出路会很难受。 */
function stopSfxPreview() {
  if (winAlive(win)) safeSend(win, 'pet:sfx-stop');
  sfxPreview = { playing: false, event: null };
  pushSettings({ toast: '试听已停止' });
}

/**
 * 待办完成 —— 响一声「叮—叮」。
 *
 * ★ 什么叫"完成"：把一条待办从队列里拿掉。
 *   面板里叫「删掉」（红点菜单里那个），托盘菜单里叫「点击取消」——
 *   其实是同一件事：**这件事办完了 / 不需要了**，所以清掉。
 *   用户从面板里划掉一条，耳朵里应该有个"落了地"的反馈。
 *
 * 合并成一条摘要的提醒到点（`reminder`）不归这儿管 ——
 * 那是"时间到了"，不是"事情办完了"，两回事。
 */
function completeTodo(text) {
  if (playSfx('done')) {
    lastSfxName = 'done';
    sfxPlayCount++;
  }
  menuLog(`待办完成 → ${text || '(多条)'}`);
}
/**
 * 待办面板里点「删掉」—— 把这条从队列里拿掉，并响一声完成音。
 *
 * 抽成具名函数而不是写成匿名 IPC 回调，是为了**自检能调同一条路径**：
 * 自检里模拟"用户划掉一条"，验的是完整链路（删了 → 响），
 * 而不是绕过链路直接调 completeTodo()。
 */
function todoDeleteHandler(id) {
  const r = reminderList().find((x) => x.id === id);
  if (!r) return false;
  cancelReminder(id);
  completeTodo(r.text);
  return true;
}

/**
 * ★ 音效的「首次询问」—— 只做一次。
 *
 * 桌宠第一次带音效启动时：
 *   · 说一句「以后到点我响一声」
 *   · **当场放一声示例**给用户听 —— 光说不响，用户不知道是什么声音；
 *     响一下，用户觉得吵就自己去托盘菜单关掉。
 *
 * 为什么不用通知窗做「开/关」两个按钮：
 *   通知窗只有一个「点击关闭」，要做成选择式就得改它的结构。
 *   而"给个开关在菜单里 + 让他听一声"已经够了 ——
 *   用户要的是"知道有这回事"，不是当场做决定。
 *
 * 用配置里的 `sfxIntroDone` 记住做过了没有，保证**只问一次**。
 *
 * @param {boolean} silent  true = 只走逻辑不真的说话出声（自检用）。
 *        自检要的是确定性的状态，不是"桌宠在跟你说话"；
 *        而且不排那个 2.2 秒的定时器，自检快结束时它才响会很难看。
 */
function maybeSfxIntro(silent = false) {
  const cfg = configStore.load();
  if (cfg.sfxIntroDone) return false;
  if (cfg.muted) {
    // 用户已经把音效关了 —— 别再啰嗦
    configStore.save({ sfxIntroDone: true });
    return false;
  }
  configStore.save({ sfxIntroDone: true });
  if (silent) return true;
  // 延迟一点：等桌宠窗口和渲染层都就绪了再说话、才出声
  setTimeout(() => {
    sayNow('以后到点我会响一声，想安静就去托盘菜单里关掉');
    // 示例音：放一声"提醒音"，就是用户最常听到的那个
    setTimeout(() => playSfx('reminder'), 900);
  }, 2200);
  return true;
}

/** 自检钩子：读音效派发状态。 */
function sfxState() {
  return {
    lastSfxName,
    sfxPlayCount,
    muted: !!configStore.load().muted,
    quiet: quietNow(),
    winAlive: winAlive(win),
  };
}

function selectModel(id, opts = {}) {
  // 随机流程要一路跟到加载结果，手动选就直接结束随机状态
  randomPending = !!opts.random;
  if (!randomPending) randomTried.clear();
  configStore.save({ model: id });
  broadcast();
}

function applyScale(scale) {
  const v = Math.min(Math.max(Number(scale) || 1, 0.4), 2.5);
  configStore.save({ scale: v });
  broadcast();
}

// ---------------------------------------------------------------- 模型加载反馈
// 随机切换时如果抽到坏模型（atlas 缺区域之类），别让用户看着它掉回内置角色 ——
// 主进程自动再抽一个。手动选的时候不跳，如实报错，方便用户知道哪个文件坏了。
let randomPending = false;
let randomTried = new Set();
const RANDOM_MAX_TRIES = 5;

// 原生菜单弹出期间不要去抢 z 序，否则窗口会盖住自己刚弹出的菜单
let menuOpen = false;

function toast(text) {
  safeSend(win, 'pet:toast', text);
}

/**
 * 菜单操作写一份日志。
 *
 * 为什么不靠用户口头反馈：菜单这类问题（"这个开关点不了"）光看界面很难定位
 * —— 到底是 click 没触发、还是触发了但配置没存、还是存了但界面没更新。
 * 有日志就能一眼看出走到哪一步了。
 */
function menuLog(line) {
  try {
    const p = path.join(app.getPath('userData'), 'menu.log');
    fs.appendFileSync(p, `[${new Date().toLocaleString('zh-CN')}] ${line}\n`, 'utf8');
  } catch {
    /* 写不了就算了，不影响功能 */
  }
}

/**
 * 排查日志（userData/pet.log）。
 *
 * ★ 为什么非得有个日志文件：
 *   "整点没提醒"这一个现象，背后至少有四种原因 ——
 *     ① 程序没在跑 / 跑的是旧版本
 *     ② 不在报时时段（默认只有工作时间 9–16 点）
 *     ③ 到点了但勿扰挡了
 *     ④ 真弹了但人没看见
 *   这四种的处理方式完全不同。没日志就只能反复试、反复猜，
 *   而整点一小时才来一次 —— 猜错一次就得多等一小时，太贵。
 */
/** 日志超过这个大小就换一份（安装版会被长期挂着跑，没有上限迟早几个 G） */
const LOG_MAX_BYTES = 512 * 1024;

function petLog(line) {
  try {
    const p = path.join(app.getPath('userData'), 'pet.log');
    // ★ 为什么要轮转：这东西是**只增不减**的 —— 一天几十行看着不多，
    //   挂一年也有几 MB，而 --hourlydiag / runningVersionFromLog 都要整份读。
    //   留一份 .1 就够：出问题只看最近一段，旧的没有价值。
    try {
      if (fs.statSync(p).size > LOG_MAX_BYTES) fs.renameSync(p, p + '.1');
    } catch {
      /* 文件还不存在（第一次写），不用管 */
    }
    fs.appendFileSync(p, `[${new Date().toLocaleString('zh-CN')}] ${line}\n`, 'utf8');
  } catch {
    /* 写不了就算了，不影响功能 */
  }
}

/**
 * 下一次会在什么时候报时（给日志和诊断用）。
 *
 * 从下一个整点开始往后扫，找第一个落在当前时段里的整点 ——
 * 用户问"到底什么时候会响"的时候，能给一个准确时间，而不是"你等着看"。
 */
function nextHourlyAt(nowMs) {
  const range = hourlyRange();
  if (!range) return null;
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const d = new Date(now);
  d.setMinutes(0, 0, 0);
  d.setHours(d.getHours() + 1);          // 从下一个整点起算
  for (let i = 0; i < 24 * 8; i++) {
    if (d.getHours() >= range[0] && d.getHours() <= range[1]) return new Date(d);
    d.setHours(d.getHours() + 1);
  }
  return null;
}

// ---------------------------------------------------------------- IPC
function registerIpc() {
  ipcMain.handle('pet:bootstrap', () => ({
    config: configStore.load(),
    models: scanModels(),
    modelsDir: modelsDir(),
    root: ROOT,
  }));

  // 渲染进程上报角色在窗口内的命中矩形（CSS 像素 = DIP）
  ipcMain.on('pet:update-hitbox', (_e, box) => {
    if (!box || typeof box.x !== 'number') return;
    hitbox = box;
  });

  ipcMain.on('pet:drag-start', () => startDrag());
  ipcMain.on('pet:drag-end', () => stopDrag(true));

  // 「自定义提醒」小窗口回填结果
  ipcMain.on('pet:reminder-submit', (e, payload) => {
    const dlg = BrowserWindow.fromWebContents(e.sender);
    if (dlg && !dlg.isDestroyed()) dlg.close();
    if (!payload || payload.cancel) return;

    // 带 editId 的是"改一条已有的"（待办面板点「改」进来的）。
    // 目标要是已经被删掉了就当新建处理 —— 面板可能比主进程慢半拍。
    const editId = payload.editId ? String(payload.editId) : '';
    const editing = !!editId && reminderList().some((r) => r.id === editId);

    // 「不重复」按**时刻**填的（onceClock）：只响一次，落在今天或明天的那个点。
    // 它跟「每天 09:00」是两回事，所以不能走 repeat 那条路。
    if (payload.onceClock) {
      const at = nextOnceClockAt(payload.onceClock);
      if (!at) {
        showNotice({ kind: 'info', text: '时间没看懂，写成 09:30 这样再试' });
        return;
      }
      const d = new Date(at);
      const tag = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      if (editing) {
        updateReminderAt(editId, at, payload.text, null, payload.onceClock);
        menuLog(`改提醒 → ${tag} 到点`);
        showNotice({ kind: 'info', text: '改好了' });
        return;
      }
      if (!addReminderAtClock(payload.onceClock, payload.text)) {
        showNotice({ kind: 'info', text: '时间没看懂，写成 09:30 这样再试' });
      }
      return;
    }

    // 两条路：一次性（多少分钟后）/ 重复（每天/工作日/每周几/每月几号的几点几分）
    if (payload.repeat && payload.repeat.kind) {
      const clean = normalizeRepeat(payload.repeat);
      if (!clean) {
        showNotice({ kind: 'info', text: '时间没看懂，写成 09:30 这样再试' });
        return;
      }
      if (editing) {
        const res = resolveRepeatAt(payload.clock, clean, Date.now());
        if (!res) {
          showNotice({ kind: 'info', text: '时间没看懂，写成 09:30 这样再试' });
          return;
        }
        updateReminderAt(editId, res.at, payload.text, clean);
        menuLog(`改提醒 → ${reminderWhenLabel(reminderList().find((r) => r.id === editId) || {})}`);
        showNotice({ kind: 'info', text: '改好了' });
        return;
      }
      const ok = addRepeatReminder(payload.clock, payload.repeat, payload.text);
      if (!ok) showNotice({ kind: 'info', text: '时间没看懂，写成 09:30 这样再试' });
      return;
    }

    if (editing) {
      const m = Math.round(Number(payload.minutes));
      if (!Number.isFinite(m) || m <= 0) {
        showNotice({ kind: 'info', text: '分钟数填得不对，得是大于 0 的整数' });
        return;
      }
      updateReminderAt(editId, Date.now() + Math.min(REMINDER_MAX_MIN, m) * 60000, payload.text, null);
      menuLog('改提醒 → 改成 ' + Math.min(REMINDER_MAX_MIN, m) + ' 分钟后');
      showNotice({ kind: 'info', text: '改好了' });
      return;
    }

    const ok = addReminder(payload.minutes, payload.text);
    if (!ok) showNotice({ kind: 'info', text: '分钟数填得不对，得是大于 0 的整数' });
  });

  // ------------------------------------------------------------ 待办面板
  // 面板加载完就自己来要一份（renderer 主动 request，主进程不猜时机）
  ipcMain.on('pet:todo-request', () => pushTodo());

  ipcMain.on('pet:todo-delete', (_e, id) => todoDeleteHandler(id));

  ipcMain.on('pet:todo-clear', () => {
    const n = reminderList().length;
    saveReminders([]);
    completeTodo(`清空全部提醒（${n} 条）`);
  });

  // 「改」不在面板里改，转给「自定义提醒」窗口 —— 那边有六档规则和完整校验
  ipcMain.on('pet:todo-edit', (_e, id) => {
    const r = reminderList().find((x) => x.id === id);
    if (r) openReminderDialog(r);
  });

  ipcMain.on('pet:todo-add', () => openReminderDialog(null));

  ipcMain.on('pet:todo-close', () => closeTodoPanel());

  // 面板自己的两个开关（跟桌宠那套分开）。
  // 头部那两颗按钮点一下就换，跟托盘菜单里勾的效果一样 —— 两处都留着，
  // 因为面板开着的时候托盘菜单是点不到的。
  ipcMain.on('pet:todo-toggle-top', () => {
    const cur = configStore.load().todoAlwaysOnTop !== false;
    configStore.save({ todoAlwaysOnTop: !cur });
    applyTodoPanelFlags();
    pushTodoFlags();
    refreshTrayMenu();
  });

  ipcMain.on('pet:todo-toggle-lock', () => {
    const cur = configStore.load().todoLocked === true;
    configStore.save({ todoLocked: !cur });
    applyTodoPanelFlags();
    pushTodoFlags();
    refreshTrayMenu();
  });

  // 把当前开关状态推给渲染层（面板刚打开时也要推一次）
  ipcMain.on('pet:todo-flags-request', () => pushTodoFlags());

  // 面板挪到难找的地方了 —— 拉回主屏中央。
  // 位置记忆之后这个更有必要：记住的位置下次直接用，万一那块屏没了就找不着了。
  ipcMain.on('pet:todo-center', () => {
    if (!todoPanel || todoPanel.isDestroyed()) return;
    const b = screen.getPrimaryDisplay().workArea;
    // ★ 按**当前窗口尺寸**居中，不用默认尺寸 ——
    //   面板能改大小了（v2.7.3），拿 440×560 算的话，拖大过的面板"回中央"会偏。
    let w = snapSize(TODO_W);
    let h = snapSize(TODO_H);
    try {
      const cur = todoPanel.getBounds();
      w = cur.width;
      h = cur.height;
    } catch { /* 窗口正在被销毁，用默认值 */ }
    const x = snapCoord(b.x + (b.width - w) / 2);
    const y = snapCoord(b.y + (b.height - h) / 2);
    todoPanel.setPosition(x, y);
    configStore.save({ todoPos: { x, y } });
  });

  // 拖右下角改面板尺寸（v2.7.3）。
  // 开始/松手分开发：尺寸得靠主进程轮询光标算，松手那一刻只有渲染层知道。
  ipcMain.on('pet:todo-resize-start', () => { startTodoResize(); });
  ipcMain.on('pet:todo-resize-end', () => { stopTodoResize(true); });

  // 设置面板（v2.8.0）。三条通道：
  //   request —— 渲染层就绪，要一份全量状态
  //   set     —— 改一项配置（渲染层只说"改成什么"，不关心怎么落地）
  //   action  —— 按钮，不是配置而是一次动作
  ipcMain.on('pet:settings-request', () => { pushSettings(); });
  ipcMain.on('pet:settings-set', (_e, key, value) => { setSetting(key, value); });
  ipcMain.on('pet:settings-action', (_e, name, arg) => { settingsAction(name, arg); });
  ipcMain.on('pet:settings-close', () => { closeSettings(); });

  // ★ v2.10.0：渲染层播完（或被停止）时回报，把面板上的「停止」切回「试听」。
  //   只有试听中的那一下才需要推面板，普通提醒不打扰设置窗口。
  ipcMain.on('pet:sfx-ended', () => {
    if (!sfxPreview.playing) return;
    sfxPreview = { playing: false, event: null };
    pushSettings();
  });

  // 通知窗被点了一下 → 关掉（队列里还有就接着弹下一条）
  ipcMain.on('pet:notice-close', () => {
    if (process.argv.includes('--remindcheck')) console.log('[say] 通知窗被点掉了');
    onNoticeClosed();
  });

  /**
   * 通知窗上的「10 分钟后」。
   *
   * ★ 做法是**新建一条一次性提醒**，不去改原来那条 ——
   *   因为到点那一下原项已经出队了（一次性的）或已经推到下一次了（重复的）。
   *   去"改"它就得先把它藏回来，还得判断它是哪种、该不该重置 pillHidden……
   *   新建一条最干净：10 分钟后响一次，说同一句话，然后照常出队。
   *   对「5 条提醒到点了」那种合并摘要也成立 —— 文案就是摘要本身，
   *   10 分钟后原样再念一遍。
   *
   * ★ 顺序要紧：先关窗（队列里排着的下一条接着弹），再建提醒。
   *   反过来也能跑，但用户会看到"新的回执"抢在旧通知前面，显得莫名其妙。
   */
  ipcMain.on('pet:notice-snooze', () => {
    const cur = noticeCurrent;
    if (!cur || cur.kind !== 'reminder') return;
    const text = cur.text;
    if (process.argv.includes('--remindcheck')) console.log('[say] 稍后再说：' + text);
    onNoticeClosed();
    addReminderAt(Date.now() + SNOOZE_MIN * 60000, text);
    menuLog(`稍后再说 → ${SNOOZE_MIN} 分钟后 · ${text}`);
    showNotice({ kind: 'info', text: `好，${SNOOZE_MIN} 分钟后再提醒你一次` });
  });

  // 小胶囊右键：**只关这一颗胶囊，提醒照旧**（用户明确要求）
  ipcMain.on('pet:timer-pill-close', (e) => {
    const id = pillIdOf(e.sender);
    if (!id) return;
    if (process.argv.includes('--remindcheck')) console.log(`[pill] 小胶囊被右键关掉（${id}）`);
    dismissPill(id);
  });

  // 小胶囊量完自己的真实宽度报上来，把窗口撑到正好（宽度跟着内容走）
  ipcMain.on('pet:timer-pill-width', (e, width) => {
    const id = pillIdOf(e.sender);
    if (id) resizePill(id, width);
  });

  // 小胶囊拖动：按住哪一颗都行，整摞一起动
  ipcMain.on('pet:timer-pill-drag-start', (e) => {
    const id = pillIdOf(e.sender);
    if (id) startPillDrag(id);
  });
  ipcMain.on('pet:timer-pill-drag-end', () => stopPillDrag(true));

  // 日期时钟胶囊（v2.12.0）：只有它会发这四条，不用按 sender 分辨
  ipcMain.on('pet:clock-resize', (_e, size) => resizeClockPill(size));
  ipcMain.on('pet:clock-drag-start', () => startClockDrag());
  ipcMain.on('pet:clock-drag-end', () => stopClockDrag(true));

  // 通知窗量完自己的真实行数，报回来把窗口撑到正好贴着文字。
  //
  // 传的是**行数**不是像素高：高度换算的规矩（基准高 + 每行加多少）只有主进程知道，
  // 渲染层只要老实报"我排了几行"就行，两边不用各算一遍。
  //
  // 为什么非要量准：字被裁掉 = 提醒看漏了，是最要命的毛病。
  ipcMain.on('pet:notice-resize', (_e, lines) => {
    if (!noticeWin || noticeWin.isDestroyed()) return;
    const n = Math.round(Number(lines) || 0);
    if (!Number.isFinite(n) || n < 1) return;
    const want = snapSize(NOTICE_H + (Math.min(n, NOTICE_MAX_LINES) - 1) * NOTICE_LINE_H);
    const cur = noticeWin.getBounds();
    if (Math.abs(cur.height - want) < 2) return;
    // 顶部锚定：只改高度，y 不动（连续弹的时候顶边才对得齐）
    noticeWin.setBounds({ x: cur.x, y: cur.y, width: cur.width, height: want });
    // 高度变了不影响宽度，但保险起见再居中一次（Windows 也可能顺手改了宽）
    centerOnPrimary(noticeWin);
  });

  // 单击（没拖动）也要上报：被点这一下正是任务栏容易盖上来的时候
  ipcMain.on('pet:clicked', () => {
    if (process.argv.includes('--top-dbg')) console.log('[top] clicked');
    raiseTop();
  });

  ipcMain.on('pet:save-config', (_e, partial) => {
    configStore.save(partial || {});
  });

  // 渲染进程报告模型加载结果
  ipcMain.on('pet:model-result', (_e, r) => {
    if (!r || !r.id) return;

    if (r.ok) {
      randomPending = false;
      randomTried.clear();
      return;
    }

    const models = scanModels();
    const info = models.find((m) => m.id === r.id);
    const name = (info && (info.displayName || info.name)) || r.id;

    // 随机流程里撞上坏模型：换一个再来，最多试 RANDOM_MAX_TRIES 次
    if (randomPending && configStore.load().model === r.id) {
      const next = pickRandomModel(models, [...randomTried, r.id]);
      if (next && randomTried.size < RANDOM_MAX_TRIES) {
        randomTried.add(r.id);
        randomTried.add(next.id);
        configStore.save({ model: next.id });
        broadcast();
        return;
      }
      randomPending = false;
      toast(`随机试了 ${Math.max(randomTried.size, 1)} 个都加载不了，先停在内置角色`);
      return;
    }

    toast(`「${name}」加载失败：${r.error || '未知错误'}`);
  });

  ipcMain.handle('pet:context-menu', () => {
    const menu = buildMenu();
    menuOpen = true;
    menu.once('menu-will-close', () => {
      menuOpen = false;
      raiseTop(); // 菜单关了再把窗口顶回去
    });
    menu.popup({ window: win });
  });

  ipcMain.handle('pet:set-size', (_e, { width, height }) => {
    if (!win || win.isDestroyed()) return;
    const [x, y] = win.getPosition();
    const [, oh] = win.getSize();
    const bottom = y + oh;

    // 夹到工作区内，再吸附到能整除物理像素的尺寸：
    // 少了这两步，setSize 的结果会被系统取整改掉，守卫永远收敛不了。
    const fitted = clampToWorkArea(width, height, { x, y: bottom - 1 });
    const w = snapToPhysical(fitted.width);
    const h = snapToPhysical(fitted.height);

    // setPosition 会让系统顺带改尺寸（见"窗口尺寸守卫"一节的注释），
    // 所以"设尺寸 + 底部锚定"这一对动作要重试几轮，直到尺寸真的对上。
    for (let attempt = 0; attempt < 4; attempt++) {
      win.setSize(w, h);
      const ah = win.getSize()[1];
      win.setPosition(x, Math.round(bottom - ah));
      const [fw, fh] = win.getSize();
      if (fw === w && fh === h) break;
    }

    // 期望值只认目标尺寸，不取实测值 —— 否则每次缩放都把漂移当成新基准，
    // 一次比一次大。剩下的几像素交给尺寸守卫在下一拍收回来。
    desiredSize = { w, h };
    restoreSoon();

    // 落盘的也用目标值，保证下次启动的初始尺寸不会跟着漂
    configStore.save({ windowSize: { width: w, height: h } });
    if (process.argv.includes('--scaletest')) {
      console.log('[set-size] 请求 ' + width + 'x' + height +
        ' → 目标 ' + w + 'x' + h + ' → 实际 ' + JSON.stringify(win.getBounds()));
    }
  });

  ipcMain.on('pet:quit', () => {
    quitting = true;
    app.quit();
  });

}

// ---------------------------------------------------------------- 生命周期
/**
 * 纯诊断命令：跑完就退，不创建窗口，也不该被单实例锁拦住。
 *
 * ★ 之前 --hourlydiag 是在 whenReady 里做的，而拿不到单实例锁就根本进不去 ——
 *   也就是说**桌宠正跑着的时候查不了**。可那恰恰是最需要查的时候
 *   （"我开着呢，但整点就是不响"）。
 */
/**
 * 从 pet.log 里翻出"现在在跑的那个实例"是哪个版本。
 *
 * 只在第二个实例里用：它拿不到单实例锁，但可以读同一个 userData 下的日志 ——
 * 每个进程启动都会写一行 `[start] v1.6.6 | ...`。
 */
function runningVersionFromLog() {
  try {
    const p = path.join(app.getPath('userData'), 'pet.log');
    const lines = fs.readFileSync(p, 'utf8').trim().split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = lines[i].match(/\[start\] v([\d.]+)/);
      if (m) return m[1];
    }
  } catch {
    /* 没有日志就是查不到，没关系 */
  }
  return '';
}

const DIAG_ONLY = process.argv.includes('--hourlydiag');
/**
 * 本项目自己的调试开关。带这些参数启动时，第二个实例照旧**静默退出**，
 * 别弹窗打断脚本。
 * ★ 为什么列白名单而不是"有 -- 就算调试"：`--user-data-dir=…` 也是 `--` 开头的
 *   Chromium 开关，用它隔离跑自检时也必须能弹窗验证这个提示本身。
 */
const DEBUG_FLAGS = [
  '--dev', '--devtools', '--selftest', '--shot', '--remindcheck', '--dragcheck',
  '--mousedragcheck', '--hourlydiag', '--menudump', '--noticeshot', '--pillshot',
  '--shotdlg', '--dlgscreen', '--pausetest', '--scaletest', '--lockcheck',
  '--randomcheck', '--calmcheck', '--displays', '--pilllive', '--top-dbg',
  '--logincheck', '--todocheck', '--shotodo', '--shotsettings', '--tomenu', '--sfxcheck', '--modelcheck',
  '--hotkeycheck', '--settingcheck', '--pomodorocheck', '--clockcheck', '--clockshot',
];
/**
 * v2.11.0：一次性自检 / 截图进程，退出时一律把 config.json 按启动前的原始字节写回。
 *
 * ★ 为什么挂 process.on('exit') 而不是 app.on('will-quit')：绝大多数自检收尾
 *   调的是 app.exit()，Electron 明确说它**不触发** before-quit / will-quit，
 *   挂那里等于没挂；exit 事件里做同步写文件是 Node 允许的，正好够用。
 * ★ 为什么列排除表：`--dev` / `--devtools` 是交互式调试，用户在这期间改的设置
 *   就该落盘；`--hourlydiag` / `--displays` / `--menudump` 是纯观察，不写盘。
 *   其余自检 / 截图 flag 一律当作「跑完不留痕」，以后新增 flag 自动纳入。
 * ★ 正常双击启动（不带任何 flag）完全不进这个分支，用户设置照常保存。
 */
const CONFIG_RESTORE_EXCLUDE = new Set([
  '--dev', '--devtools', '--top-dbg', '--hourlydiag', '--displays',
  '--menudump', '--pilllive', '--logincheck',
]);
const RESTORE_CONFIG_ON_EXIT = DEBUG_FLAGS.some(
  (f) => !CONFIG_RESTORE_EXCLUDE.has(f) && process.argv.includes(f)
);
if (RESTORE_CONFIG_ON_EXIT) process.on('exit', restoreRawConfig);
const gotLock = DIAG_ONLY ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  // ★ 双击启动时"什么也没发生"是最坑的反馈。
  //   用户会以为新版本在跑了，实际一直是旧进程在跑 —— v1.6.2 的"整点不报"
  //   就是这么查了半天的（进程比代码老 1 小时 46 分）。
  //   所以这里必须出声：告诉他现在跑的是哪个版本、怎么换掉。
  const silent = process.argv.slice(1).some((a) => DEBUG_FLAGS.includes(a.split('=')[0]));
  if (!silent) {
    app.whenReady().then(() => {
      const running = runningVersionFromLog();
      const same = !!running && running === APP_VERSION;
      let body;
      if (same) {
        body = `已经有一个 v${running} 的桌宠在跑了，不用重复启动。\n\n`
          + '想重启：先在右下角托盘图标上右键 → 退出，再双击「启动桌宠.bat」。';
      } else if (running) {
        body = `已经有一个 v${running} 的桌宠在跑，这次启动的 v${APP_VERSION} 不会接管 —— `
          + '你看到的还是旧版本的样子。\n\n'
          + '要换成新版本：先在右下角托盘图标上右键 → 退出，再双击「启动桌宠.bat」。';
      } else {
        body = '已经有一个桌宠在跑了，这次启动的不会接管。\n\n'
          + '要换成新版本：先在右下角托盘图标上右键 → 退出，再双击「启动桌宠.bat」。';
      }
      try {
        dialog.showMessageBoxSync({
          type: 'info',
          title: `桌宠 v${APP_VERSION}`,
          message: `当前运行的是 v${running || '未知版本'}`,
          detail: body,
          buttons: ['知道了'],
          noLink: true,
        });
      } catch {
        /* 弹不出来也不能卡住退出 */
      }
      app.quit();
    });
  } else {
    app.quit();
  }
} else {
  app.on('second-instance', () => {
    if (win) {
      win.showInactive();
      win.focus();
    }
  });

  app.whenReady().then(() => {
    // 调试：--hourlydiag 一次把"现在会不会报、下次什么时候报"讲清楚。
    // 排查"整点没提醒"先跑这个 —— 不用等一个小时去试。
    if (process.argv.includes('--hourlydiag')) {
      const cfg = configStore.load();
      const now = new Date();
      const range = hourlyRange();
      const nx = nextHourlyAt();
      console.log('[hourlydiag] 版本        : v' + APP_VERSION);
      console.log('[hourlydiag] 当前时间    : ' + now.toLocaleString('zh-CN'));
      console.log('[hourlydiag] 开关        : ' + (cfg.hourlyEnabled === false ? '关（关着当然不会响）' : '开'));
      console.log('[hourlydiag] 时段        : ' + (HOURLY_LABELS[cfg.hourlyChime] || 'work')
        + (range ? ' → 只在 ' + range[0] + ':00–' + range[1] + ':00 之间报' : ' → 不报'));
      console.log('[hourlydiag] 此刻        : ' + (shouldReportHour(now.getHours(), now.getMinutes())
        ? '正好是报时时刻' : '不是报时时刻（' + now.getHours() + ':'
          + String(now.getMinutes()).padStart(2, '0') + '）'));
      console.log('[hourlydiag] 勿扰        : ' + (cfg.quietMode || 'off')
        + '（现在' + (quietNow() ? '静默中，会被挡掉' : '不静默') + '）');
      console.log('[hourlydiag] 下次报时    : ' + (nx ? nx.toLocaleString('zh-CN') : '本时段内没有'));
      console.log('[hourlydiag] 本次已报    : ' + (lastHourlyKey || '（启动以来还没报过）'));
      // 正在跑的那个实例写下的记录也带上 —— 不然"上一小时到底响没响"无从查证
      try {
        const lp = path.join(app.getPath('userData'), 'pet.log');
        const lines = fs.readFileSync(lp, 'utf8').trim().split(/\r?\n/);
        console.log('[hourlydiag] 最近记录    :');
        for (const ln of lines.slice(-6)) console.log('              ' + ln);
      } catch {
        console.log('[hourlydiag] 最近记录    : （pet.log 还没有内容）');
      }
      app.exit(0);
      return;
    }

    app.setAppUserModelId('com.kevin.desktoppet');
    registerProtocol();
    registerIpc();
    createWindow();
    createTray();
    clockTick();                // 日期时钟胶囊：开着就立刻露面
    // 整点报时 + 定时提醒：每秒看一眼就够，代价可以忽略。
    // 放在主进程而不是渲染层 —— 桌宠被全屏让位藏起来的时候，提醒不能跟着一起停。
    setInterval(() => {
      clockTick();              // 日期时钟是独立挂件，不受 reminderTickEnabled 影响
      if (reminderTickEnabled) reminderTick();
    }, 1000);
    // 全屏让位的检测进程（PowerShell 常驻，只在状态翻转时打一行）。
    // 开关关着就不拉起来，省下一个常驻进程；勾上时再启。
    if (configStore.load().hideOnFullscreen !== false) startFullscreenWatch();

    // ★ 全局热键：**自检期间不注册** —— 那几分钟里 Ctrl+Alt+P 会被我们吞掉，
    //   用户在别的程序里按了没反应，只会以为键盘坏了。
    //   只有 --hotkeycheck 自己例外（它要验的就是注册这件事）。
    const otherSelfCheck = DEBUG_FLAGS.some((f) => f !== '--dev' && process.argv.includes(f));
    // ★ --shotsettings 也放行：拍照要拍"真跑起来的样子"。
    //   不放行的话，热键那三行会写着「未启用」而旁边的开关是开的 ——
    //   一张自相矛盾的图放进 README，比没有图更糟。
    if (!otherSelfCheck || process.argv.includes('--hotkeycheck')
      || process.argv.includes('--shotsettings')) applyHotkeys();

    // ★ 音效的首次询问：说一句话 + 放一声示例。只做一次。
    //   自检模式下跳过 —— 自检要的是确定性的状态，不是"桌宠在跟你说话"。
    if (!process.argv.includes('--remindcheck') && !process.argv.includes('--todocheck')
      && !process.argv.includes('--sfxcheck') && !process.argv.includes('--selftest')
      && !process.argv.includes('--settingcheck') && !process.argv.includes('--pomodorocheck')
      && !process.argv.includes('--clockcheck') && !process.argv.includes('--clockshot')) {
      maybeSfxIntro();
    }

    // 启动时记一行底账：跑的哪一版、报时什么状态、下次几点响。
    // 以后再说"没提醒"，看这行就知道是没在跑、还是时段不对、还是要等到几点。
    const bootCfg = configStore.load();
    const bootNext = nextHourlyAt();
    petLog('[start] v' + APP_VERSION
      + ' | 整点报时=' + (bootCfg.hourlyEnabled === false
        ? '关'
        : '开(' + (HOURLY_LABELS[bootCfg.hourlyChime] || 'work') + ')')
      + ' | 勿扰=' + (bootCfg.quietMode || 'off')
      + ' | 下次报时=' + (bootNext ? bootNext.toLocaleString('zh-CN') : '本时段内没有'));

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', () => {
    quitting = true;
    stopFullscreenWatch();
    stopDrag(true);
    // 全局热键要主动还回去 —— 进程退了但组合键还被占着的话，
    // 用户在别的软件里按 Ctrl+Alt+P 会毫无反应，且找不出原因
    try { globalShortcut.unregisterAll(); } catch { /* 忽略 */ }
    // 通知窗也别留在屏幕上
    if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null; }
    if (noticeWin && !noticeWin.isDestroyed()) noticeWin.destroy();
    noticeWin = null;
    noticeReady = false;
    noticeQueue = [];
    noticeShowing = false;
    // 小胶囊也别留在屏幕上
    hideAllPills();
    // 日期时钟胶囊是独立窗口，不在 pillWins 里，得单独收
    destroyClockPill();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}

/**
 * 主进程的"uncaughtException"兜底。
 *
 * ★ 为什么要装这个：定时器回调里抛出来的异常，Electron 会当成
 *   **未捕获异常**弹一个系统级的红叉对话框（"A JavaScript error occurred
 *   in the main process"）—— 那个框没法关、还会挡住桌宠，用户只能杀进程。
 *   一个 50ms 的悬停轮询、1 秒的提醒 tick，撞上一次窗口销毁的时序，
 *   就够弹一次框。
 *
 *   这里的处理原则：
 *   - **先记下来**：把完整堆栈打进日志（`pet-log.txt`），否则根本没法排查
 *   - **不弹框**：这是后台程序，不该用模态框打断用户
 *   - **不退出**：吞掉，继续跑 —— 一个周期性的空指针不至于让整个桌宠陪葬
 *
 * 真正该修的是抛出异常的那行代码；这里是兜底，不是遮羞布。
 */
process.on('uncaughtException', (err) => {
  const stack = (err && err.stack) ? err.stack : String(err);
  crashCount++;
  crashSample = `${err && err.message ? err.message : err}`;
  petLog('[crash] 未捕获异常: ' + (err && err.message ? err.message : err));
  try {
    petLog('[crash] ' + stack);
  } catch { /* 日志写不进去就算了 */ }
  console.error('[crash] 未捕获异常（已吞掉，不弹框）:', err);
});

/**
 * ★ Promise 未捕获拒绝也要兜 —— 同一个红叉框的**第二条来路**。
 *
 * 这个项目里 `await` 大量写在 `setTimeout(async () => { ... })` 回调里
 * （截图、渲染层测量、弹窗回填……）。这类回调一旦抛错，
 * 外层没有 `.catch()` 兜住，就变成 unhandledRejection ——
 * Electron 一样会弹那个没法关的红叉框，堆栈里长得像
 * "at Timeout._onTimeout"，跟 uncaughtException 几乎一模一样，
 * 光看截图根本分不出是哪条路来的。
 *
 * 所以两个都要装。
 */
process.on('unhandledRejection', (reason) => {
  const msg = (reason && reason.message) ? reason.message : String(reason);
  crashCount++;
  crashSample = `未处理的 Promise 拒绝: ${msg}`;
  petLog('[crash] 未处理的 Promise 拒绝: ' + msg);
  try {
    petLog('[crash] ' + ((reason && reason.stack) ? reason.stack : ''));
  } catch { /* 日志写不进去就算了 */ }
  console.error('[crash] 未处理的 Promise 拒绝（已吞掉，不弹框）:', reason);
});
