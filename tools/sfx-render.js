'use strict';

/**
 * 音效离线渲染探针 —— 把三段音效用 OfflineAudioContext 渲染成波形，
 * 存成 WAV 文件，用来**客观**验证"真的有声音输出"。
 *
 * 为什么要这么绕：
 *   自检只能证明"代码调了 play()"，证明不了"音频设备真的动了"。
 *   OfflineAudioContext 不依赖声卡，把同样的合成逻辑跑一遍，
 *   产出的波形能直接看：振幅不是 0、时长对、峰值对得上。
 *
 * 用法：electron tools/sfx-render.js
 * 产物：.tmp/sfx/<name>.wav
 */
const { app } = require('electron');
const fs = require('fs');
const path = require('path');

const OUT_DIR = path.join(__dirname, '..', '.tmp', 'sfx');

/** 把 Float32 采样写成 16bit PCM 的 WAV */
function writeWav(file, samples, sampleRate) {
  const n = samples.length;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + n * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);          // fmt chunk 大小
  buf.writeUInt16LE(1, 20);           // PCM
  buf.writeUInt16LE(1, 22);           // 单声道
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    buf.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
  }
  fs.writeFileSync(file, buf);
  return buf.length;
}

/** 采样统计：峰值、RMS、非零采样数 */
function analyze(samples) {
  let peak = 0;
  let sum = 0;
  let nonzero = 0;
  for (const s of samples) {
    const a = Math.abs(s);
    if (a > peak) peak = a;
    sum += s * s;
    if (a > 0.0001) nonzero++;
  }
  return {
    peak,
    rms: Math.sqrt(sum / samples.length),
    nonzero,
    len: samples.length,
  };
}

app.whenReady().then(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  // 在页面里加载真正的音效模块（同一份代码，不复制粘贴）
  const w = new (require('electron').BrowserWindow)({
    show: false,
    width: 300,
    height: 200,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, '..', 'src', 'preload', 'preload.js'),
    },
  });
  await w.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'index.html'));
  await new Promise((r) => setTimeout(r, 1200));

  const sr = 48000;
  const names = ['reminder', 'done', 'hourly'];

  for (const name of names) {
    // 用 OfflineAudioContext 重放同一份音符表
    const data = await w.webContents.executeJavaScript(`(async () => {
      const SFX = window.sfx;
      if (!SFX) return { err: 'no sfx' };
      const voices = SFX.VOICES[${JSON.stringify(name)}];
      const oc = new OfflineAudioContext(1, ${sr} * 2, ${sr});
      for (const [f, at, dur, vol] of voices) {
        const t0 = at;
        const osc = oc.createOscillator();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(f, t0);
        const gain = oc.createGain();
        gain.gain.setValueAtTime(0.0001, t0);
        gain.gain.exponentialRampToValueAtTime(vol, t0 + 0.012);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
        const lp = oc.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.setValueAtTime(Math.min(8000, f * 6), t0);
        lp.Q.setValueAtTime(0.7, t0);
        osc.connect(gain); gain.connect(lp); lp.connect(oc.destination);
        osc.start(t0); osc.stop(t0 + dur + 0.05);
      }
      const buf = await oc.startRendering();
      return { samples: Array.from(buf.getChannelData(0)), sr: ${sr} };
    })()`);

    if (data.err) {
      console.log(`[sfx-render] ${name}: 失败 — ${data.err}`);
      continue;
    }
    const samples = Float64Array.from(data.samples);
    const st = analyze(samples);
    const file = path.join(OUT_DIR, `${name}.wav`);
    const size = writeWav(file, samples, data.sr);
    console.log(`[sfx-render] ${name}: 峰值=${st.peak.toFixed(4)} RMS=${st.rms.toFixed(5)} `
      + `非零采样=${st.nonzero}/${st.len} 文件=${size}字节 → ${file}`);
  }

  app.exit(0);
});
