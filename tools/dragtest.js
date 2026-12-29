'use strict';

/**
 * 隔离实验：移动窗口会不会导致尺寸变化，以及怎么压住。
 *
 * 用法: electron tools/dragtest.js <变体>
 *   A  setPosition，不指定尺寸（当前桌宠的做法）
 *   B  setBounds，每次都显式带上宽高（候选修复）
 *   C  setPosition，但先 setResizable(false)（另类思路，仅参考）
 *
 * 每组都同时记录 getSize() 和 getContentSize()：
 *   - 只 getSize 变大 → 是窗口边框（不可见）在涨
 *   - 两者一起变大 → 内容区真的放大了，用户看得见
 * 走完再等 800ms 复测，排除"移动过程中的临时抖动"。
 */

const { app, BrowserWindow, screen } = require('electron');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

const KEY = (process.argv[2] || 'A').toUpperCase();
const MODES = { A: 'position', B: 'bounds', C: 'position' };

function dumpDisplays() {
  log('=== 显示器 ===');
  for (const d of screen.getAllDisplays()) {
    const dipW = d.bounds.width / d.scaleFactor;
    const dipH = d.bounds.height / d.scaleFactor;
    log(`  id=${d.id} scaleFactor=${d.scaleFactor} bounds=${JSON.stringify(d.bounds)} ` +
      `→ DIP ${dipW}x${dipH}${Number.isInteger(dipW) && Number.isInteger(dipH) ? '' : '  (非整数，取整会累积误差)'}`);
  }
}

function snap(win) {
  const s = win.getSize();
  const c = win.getContentSize();
  const b = win.getBounds();
  return { size: `${s[0]}x${s[1]}`, content: `${c[0]}x${c[1]}`, bounds: b };
}

async function main() {
  await app.whenReady();
  const mode = MODES[KEY];
  if (!mode) { log('未知变体: ' + KEY); app.exit(2); return; }
  if (KEY === 'A') dumpDisplays();

  const wa = screen.getPrimaryDisplay().workArea;
  const win = new BrowserWindow({
    width: 380, height: 460,
    x: Math.round(wa.x + 120), y: Math.round(wa.y + 120),
    backgroundColor: '#00000000',
    transparent: true,
    frame: false,
    resizable: KEY !== 'C',
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    show: false,
    webPreferences: { backgroundThrottling: false },
  });

  win.loadURL('data:text/html,<body style="background:transparent"></body>');
  win.showInactive();
  await sleep(900);

  const s0 = snap(win);
  const [x0, y0] = win.getPosition();
  log(`[${KEY}/${mode}] 初始 窗口=${s0.size} 内容=${s0.content} bounds=${JSON.stringify(s0.bounds)}`);

  const steps = [];
  for (let i = 1; i <= 12; i++) steps.push([i * 25, i * 12]);
  for (let i = 1; i <= 10; i++) steps.push([300, 144 + i * 20]);
  for (let i = 1; i <= 12; i++) steps.push([300 - i * 60, 344]);
  for (let i = 1; i <= 8; i++) steps.push([-420, 344 - i * 30]);

  let firstBad = -1;
  for (let i = 0; i < steps.length; i++) {
    const [dx, dy] = steps[i];
    const nx = Math.round(x0 + dx);
    const ny = Math.round(y0 + dy);

    if (mode === 'bounds') {
      // 每次移动都把宽高一起写死，逼 OS 用我们给的尺寸
      const [cw, ch] = win.getContentSize();
      win.setContentBounds({ x: nx, y: ny, width: cw, height: ch });
    } else {
      win.setPosition(nx, ny);
    }
    await sleep(20);

    const s = snap(win);
    if (s.size !== s0.size) {
      if (firstBad < 0) firstBad = i;
      if (firstBad === i || i % 6 === 0) {
        log(`step ${String(i).padStart(2)} 窗口=${s.size} 内容=${s.content} ` +
          `(初始 窗口=${s0.size} 内容=${s0.content})`);
      }
    }
  }

  log(`[${KEY}/${mode}] 走动中 ${firstBad < 0 ? '全程稳定 ✓' : '从第 ' + firstBad + ' 步开始漂 ✗'}`);
  log(`[${KEY}/${mode}] 停稳前 窗口=${snap(win).size} 内容=${snap(win).content}`);

  await sleep(800);
  const sEnd = snap(win);
  log(`[${KEY}/${mode}] 等 800ms 后 窗口=${sEnd.size} 内容=${sEnd.content} ` +
    (sEnd.size === s0.size ? '已恢复 ✓' : '仍是变大的 ✗'));

  // setSize 还能不能用（无级缩放依赖它）
  win.setSize(600, 700);
  await sleep(150);
  const sAfter = snap(win);
  log(`[${KEY}/${mode}] setSize(600x700) → 窗口=${sAfter.size} 内容=${sAfter.content} ` +
    (Math.abs(parseInt(sAfter.size, 10) - 600) <= 8 ? '✓ 生效' : '✗ 无效'));

  win.destroy();
  app.exit(0);
}

main().catch((e) => { console.error(e); app.exit(1); });
