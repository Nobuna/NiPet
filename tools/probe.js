'use strict';

/**
 * 找根因：换几个窗口属性，看哪个能让"移动时尺寸漂移"消失。
 * 用法: electron tools/probe.js <键>
 *
 *  baseline     current config (transparent+frameless+resizable+alwaysOnTop)
 *  nolayered    transparent:false / frame:false
 *  notop        alwaysOnTop:false
 *  usecontent   useContentSize:true
 *  noresize     resizable:false
 *  fixeddpi     disableHardwareAcceleration + 高 dpi 相关开关
 */

const { app, BrowserWindow, screen } = require('electron');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);
const KEY = process.argv[2] || 'baseline';

const OPTS = {
  baseline: {},
  nolayered: { transparent: false, backgroundColor: '#203040' },
  notop: { alwaysOnTop: false },
  usecontent: { useContentSize: true },
  noresize: { resizable: false },
  fixeddpi: { _cmd: ['--force-device-scale-factor=1'] },
};

async function main() {
  const o = OPTS[KEY];
  if (!o) { log('未知: ' + KEY); app.exit(2); return; }
  if (o._cmd) app.commandLine.appendSwitch(o._cmd[0].replace('--', ''), o._cmd[0].split('=')[1] || '');

  await app.whenReady();

  const wa = screen.getPrimaryDisplay().workArea;
  const win = new BrowserWindow({
    width: 380, height: 460,
    x: Math.round(wa.x + 120), y: Math.round(wa.y + 120),
    backgroundColor: '#00000000',
    transparent: true, frame: false, resizable: true, alwaysOnTop: true,
    skipTaskbar: true, hasShadow: false, show: false,
    ...Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith('_'))),
    webPreferences: { backgroundThrottling: false },
  });

  win.loadURL('data:text/html,<body style="background:transparent"></body>');
  win.showInactive();
  await sleep(900);

  const [w0, h0] = win.getSize();
  const [x0, y0] = win.getPosition();
  const rounds = [];
  const steps = [];
  for (let i = 1; i <= 12; i++) steps.push([i * 40, i * 18]);

  for (let r = 0; r < 3; r++) {
    const [rx, ry] = win.getPosition();
    for (const [dx, dy] of steps) {
      win.setPosition(Math.round(rx + dx), Math.round(ry + dy));
      await sleep(20);
    }
    await sleep(150);
    rounds.push(win.getSize());
  }

  log(`[${KEY}] 初始 ${w0}x${h0} → ` + rounds.map((s) => `${s[0]}x${s[1]}`).join(' → ') +
    (rounds.every((s) => s[0] === w0 && s[1] === h0) ? '   ✓ 稳定' : '   ✗ 漂移'));

  win.destroy();
  app.exit(0);
}

main().catch((e) => { console.error(e); app.exit(1); });
