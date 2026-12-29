'use strict';

/**
 * 音效引擎（WebAudio 现场合成，不带音频素材文件）
 *
 * ─────────────────────────────────────────────────────────────────────
 * 为什么是「合成」而不是「放 mp3/wav」
 *
 *   · 桌宠是个绿色小工具，包体积敏感 —— 两个音效的 wav 加起来几百 KB，
 *     而合成出来是**几十行代码、零字节**。
 *   · 音量、时长、音色都能在代码里调，不用重新导出素材再打包。
 *   · 没有素材文件 = 没有「素材丢了」这种破事。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 三种音效
 *
 *   reminder  倒计时到点 —— 「叮—咚」双音，从高到低。
 *             为什么要两个音：单音「叮」在嘈杂环境里很容易被当成
 *             别的提示（微信、键盘），**两个音的组合**辨识度高得多。
 *             高→低是"事情落定"的语感；低→高会显得像提问。
 *
 *   done      待办完成 —— 「叮—叮」同高双音，脆、短。
 *             跟 reminder 明显不同（音高一样但节奏更密），
 *             用户闭着眼睛也能分出"提醒到点"和"我刚划掉一件事"。
 *
 *   hourly    整点报时 —— 单音「当」，比 reminder 低八度、更长。
 *             报时是"背景事件"，不该跟"你有一件事到期了"抢注意力。
 *
 * ─────────────────────────────────────────────────────────────────────
 * ★ 一个必须处理的坑：AudioContext 的自动播放策略
 *
 *   浏览器规定：AudioContext 在**用户有过交互之前**是 suspended 状态，
 *   调 start() 也不会出声 —— 这是防止网页滥用音频逼用户听广告。
 *
 *   但 **Electron 不受这个限制**。实测（探针跑出来的）：
 *   `new AudioContext()` 之后 state 直接就是 `running`，采样率 48000。
 *   所以这里不需要等用户交互。
 *
 *   那为什么还留着 resume()？
 *   · 保险：万一某个 Electron 版本 / 某些系统上策略更严，resume() 还能救回来；
 *   · 静音开关打开时我们会 suspend() context，关掉之后得 resume() 才能再响。
 *   两条路径都留着，但**不指望**它 —— 主路径是「创建即 running」。
 *
 * ★ 另一个坑：窗口被 hide() 的时候
 *
 *   全屏让位时桌宠窗口是 `win.hide()`（不是销毁），渲染进程还活着，
 *   AudioContext 也就还活着 —— 声音照常出。这一点很关键：
 *   用户全屏打游戏时提醒**必须能听见**，不然提醒就白设了。
 *
 * ─────────────────────────────────────────────────────────────────────
 * 静音
 *
 *   `muted` 是配置里早就存在但从来没被用过的字段（注释写着"关闭气泡与音效"，
 *   实际上气泡有自己独立的 bubbleEnabled，这个字段一直是个摆设）。
 *   现在把它真正接上：静音时**连 AudioContext 都不创建**，
 *   省一次初始化，也省得它在后台占着音频设备。
 */

const SFX = (() => {
  /** 唯一的 AudioContext。懒创建 —— 用到才建。 */
  let ctx = null;

  /** context 是否已经能出声（resume 成功过）。 */
  let ready = false;

  /** 静音开关的当前值。跟主进程配置同步。 */
  let muted = false;

  /** 最近一次播放的音效名。自检用来看"到底播了没有"。 */
  let lastPlayed = '';

  /** 播放次数。自检用来验证"静音时确实一次都没播"。 */
  let playCount = 0;

  // ──────────────────────────────────── v2.10.0 自定义提示音
  /**
   * 自定义音频解码后的 AudioBuffer 缓存，键是事件名。
   * ★ 为什么缓存 buffer 而不是每次现读文件：解码一次几百毫秒，
   *   到点提醒要的是"立刻响"，不能让用户等解码。
   */
  const customBuffers = {};
  const customNames = {};
  /** 正在发声的节点（自定义 AudioBufferSourceNode + 合成的 OscillatorNode）。 */
  let activeSources = [];
  /**
   * 正在发声的**自定义音频** GainNode：拖音量滑块要能立刻改到已开播的那一段。
   * ★ 合成音不在此列 —— 它的 gain 走 exponentialRamp 包络自动化，
   *   直接改 .value 会被曲线覆盖，反而把包络弄坏。合成音最长 0.75s，
   *   下次播放自然用上新音量，不值得为它破例。
   */
  let activeGains = [];
  /** 提示音音量 0~1，默认 1 = 保持 v2.9.x 的听感。 */
  let volume = 1;
  /** 试听结束的兜底定时器（合成音没有 onended 可用，得自己算总时长）。 */
  let previewTimer = null;
  /**
   * 静音状态下试听专用的临时 AudioContext。
   * ★ 试听**故意**绕过静音（用户点它就是想听一下音色），但 setMuted(true)
   *   已经把主 ctx suspend 了。这里另开一个短命的 context，用完 close：
   *   既不打破「静音时不占音频设备」的约定，也不用把主 ctx 叫醒再挂回去。
   */
  let previewCtx = null;
  /** 最近一次播的是自定义音频还是内置合成音，自检用。 */
  let lastSourceKind = '';

  /**
   * 解码用的 context。
   * ★ 静音时 ensureContext() 故意不创建 AudioContext（省一次设备占用），
   *   但用户在静音状态下导入自定义音频也得能解码、存好缓存，
   *   等他取消静音就能直接响。所以用 OfflineAudioContext ——
   *   它继承 BaseAudioContext、能 decodeAudioData，却不占音频设备。
   *   解出来的 AudioBuffer 是通用的，可以拿到正式 ctx 上播。
   */
  function decodeContext() {
    if (ctx) return ctx;
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    if (OAC) {
      try { return new OAC(1, 1, 44100); } catch { /* 退回普通 context */ }
    }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try { return new AC(); } catch { return null; }
  }

  /** base64 → Uint8Array。不用 fetch，绕开 file:// 的 CSP 与跨目录限制。 */
  function fromBase64(b64) {
    const bin = atob(String(b64));
    const arr = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  /**
   * 把主进程推来的 { event: {name, data} | null } 解码进缓存。
   * 留空 / 文件丢了的事件直接清掉缓存 —— play() 会自动回落内置合成音，
   * 绝不会出现"设过自定义却一声不响"。
   * @returns {Promise<number>} 成功解码了几个
   */
  async function setSounds(sounds) {
    const names = ['reminder', 'done', 'hourly'];
    for (const n of names) {
      if (!sounds || !sounds[n] || !sounds[n].data) {
        delete customBuffers[n];
        delete customNames[n];
      }
    }
    const dc = decodeContext();
    if (!dc) return 0;
    let ok = 0;
    for (const n of names) {
      const item = sounds && sounds[n];
      if (!item || !item.data) continue;
      try {
        const buf = await dc.decodeAudioData(fromBase64(item.data).buffer);
        customBuffers[n] = buf;
        customNames[n] = item.name || '自定义提示音';
        ok++;
      } catch (err) {
        delete customBuffers[n];
        delete customNames[n];
        console.log(`[sfx] ${n} 解码失败，回落内置音：${err && err.message}`);
      }
    }
    return ok;
  }

  function setVolume(v) {
    const n = Number(v);
    volume = Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1;
    for (const g of activeGains) {
      try { g.gain.value = volume; } catch { /* 节点已结束 */ }
    }
    return volume;
  }

  /** 停掉当前所有正在发声的节点。试听一整首歌时的「出路」。 */
  function stopActive() {
    for (const s of activeSources) {
      // ★ 主动停止不算「播完」：先摘掉 onended，否则它会回报一次结束，
      //   把刚点开的第二段试听的按钮又切回「试听」。
      try { s.onended = null; s.stop(); } catch { /* 已经停过了 */ }
    }
    activeSources = [];
    activeGains = [];
  }

  function stop() {
    stopActive();
    if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }
    releasePreviewCtx();
    return true;
  }

  /** 关掉静音试听用的临时 context。close() 是异步的，不用等。 */
  function releasePreviewCtx() {
    if (!previewCtx) return;
    const pc = previewCtx;
    previewCtx = null;
    try {
      const p = pc.close();
      if (p && p.catch) p.catch(() => { });
    } catch { /* 已经关过了 */ }
  }

  /** 试听播完 → 回报主进程，把面板上的「停止」切回「试听」。 */
  function reportEnded() {
    if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }
    releasePreviewCtx();
    try {
      if (window.petAPI && window.petAPI.sfxEnded) window.petAPI.sfxEnded();
    } catch { /* 窗口正在退出 */ }
  }

  /** 播一段自定义 AudioBuffer。 */
  function playBuffer(ac, buf, preview) {
    const src = ac.createBufferSource();
    src.buffer = buf;
    const gain = ac.createGain();
    gain.gain.value = volume;
    src.connect(gain);
    gain.connect(ac.destination);
    activeSources.push(src);
    activeGains.push(gain);
    src.onended = () => {
      activeSources = activeSources.filter((s) => s !== src);
      activeGains = activeGains.filter((g) => g !== gain);
      if (preview) reportEnded();
    };
    src.start();
    // 自定义音有 onended，但某些格式 / 提前 stop 会不触发，兜一道总时长
    if (preview) {
      previewTimer = setTimeout(reportEnded, Math.ceil(buf.duration * 1000) + 250);
    }
  }

  // ───────────────────────────────────────────────────────── 音符表
  //
  // 频率用 A4 = 440Hz 的十二平均律算出来。写成公式而不是魔数字，
  // 是为了让人一眼看出"这是 C5"而不是"这串数字哪来的"。
  //
  //   freq(音名, 半音偏移) = 440 * 2^((半音偏移) / 12)
  //
  const A4 = 440;
  const semitone = (n) => A4 * Math.pow(2, n / 12);

  // ★ 半音偏移量必须算准 —— 写错了音名和实际频率对不上，
  //   代码注释就会开始骗人（第一版就踩过：写着 A5=880，
  //   偏移量却是 2，实际发出来的是 D5=587）。
  //   十二平均律里，A4 上面的半音数：
  //     C5=+3  D5=+5  E5=+7  F5=+8  G5=+10  A5=+12
  //     C6=+15 D6=+17
  //     G4=-10（低八度的 G）
  const NOTE = {
    G5: semitone(10),     // 784 Hz
    A5: semitone(12),     // 880 Hz
    C6: semitone(15),     // 1046 Hz
    D6: semitone(17),     // 1175 Hz
  };

  /** 每种音效的音符表：[频率, 相对起始时刻(秒), 时长(秒), 音量] */
  const VOICES = {
    // 叮—咚：高音在前，低音在后。间隔 0.16s，第二个音拖得长一点（余韵）
    reminder: [
      [NOTE.A5, 0.00, 0.26, 0.30],
      [NOTE.D6, 0.16, 0.42, 0.26],
    ],
    // 叮—叮：同高双音，更短更脆 —— "清掉一件事"的手感
    done: [
      [NOTE.C6, 0.00, 0.11, 0.26],
      [NOTE.C6, 0.13, 0.17, 0.22],
    ],
    // 当：单音，正好比 reminder 的第一个音（A5）低八度（G5），拖得久 —— 背景事件。
    // ★ 别再往下低了：第一版用 G4（247Hz），比 A5 低了将近两个八度，
    //   听着发闷，反而不像"报时"像"没电了"。低八度就够区分了。
    //
    // ★ 时长 0.75s：比 reminder 的总长（0.58s）还长。
    //   整点报时是"敲一下钟"，余韵要拖得住 —— 短了就像"滴"了一声，
    //   跟提醒音混在一起分不出来。
    hourly: [
      [NOTE.G5, 0.00, 0.75, 0.24],
    ],
  };

  /** 拿到（必要时创建）AudioContext，并保证它是 running 状态。 */
  function ensureContext(allowMuted) {
    if (muted && !allowMuted) return null;

    // 静音 + 试听：单开一个临时 context，不动被 suspend 的主 ctx。
    // ★ 不能简单 resume 主 ctx 了事 —— 试听结束后还得记得挂回去，
    //   而那一刻可能被用户新的操作打断，静音状态就说不清了。
    if (muted && allowMuted) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try {
        if (!previewCtx || previewCtx.state === 'closed') previewCtx = new AC();
        if (previewCtx.state === 'suspended') {
          const p = previewCtx.resume();
          if (p && p.catch) p.catch(() => { });
        }
        return previewCtx;
      } catch { return null; }
    }

    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      try {
        ctx = new AC();
      } catch {
        return null;                 // 环境不支持，安静地不响
      }

      // 保险：万一这个版本/系统上创建出来是 suspended，就 resume 一下。
      // 实测 Electron 里创建即 running，但别把「能用」押在这一条上。
      const kick = () => {
        if (ctx && ctx.state === 'suspended') {
          const p = ctx.resume();
          if (p && p.then) {
            p.then(() => { ready = ctx.state === 'running'; })
              .catch(() => { ready = false; });
          }
        } else if (ctx) {
          ready = ctx.state === 'running';
        }
      };
      kick();
      // 首次交互时再补拉一次 —— 万一上面那次没成功
      const once = () => {
        kick();
        window.removeEventListener('pointerdown', once);
        window.removeEventListener('keydown', once);
      };
      window.addEventListener('pointerdown', once, { once: true });
      window.addEventListener('keydown', once, { once: true });
    }
    return ctx;
  }

  /**
   * 播一个音符。
   *
   * 用三角波 + 低通，而不是正弦：正弦太"电子"，三角波有一点点奇次谐波，
   * 听着更像实体铃铛一点。再过低通把刺耳的高频削掉。
   */
  function playNote(ac, freq, at, dur, vol) {
    const t0 = ac.currentTime + at;

    const osc = ac.createOscillator();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(freq, t0);

    const gain = ac.createGain();
    // 包络：几乎立刻冲到峰值，再指数衰减 —— 铃铛的"敲一下然后余音散去"
    gain.gain.setValueAtTime(0.0001, t0);
    // ★ v2.10.0：音量滑块同时作用于内置合成音。exponentialRamp 不能到 0，
    //   所以音量拉到底时用 0.0001（听不见），别让它抛异常。
    gain.gain.exponentialRampToValueAtTime(Math.max(0.0001, vol * volume), t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);

    // 低通：削掉三角波的高次谐波，听着更圆润、不刺耳
    const lp = ac.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.setValueAtTime(Math.min(8000, freq * 6), t0);
    lp.Q.setValueAtTime(0.7, t0);

    osc.connect(gain);
    gain.connect(lp);
    lp.connect(ac.destination);

    osc.start(t0);
    osc.stop(t0 + dur + 0.05);
    // 合成音也要能被 stop() 掐掉，播完自己从列表里摘掉
    activeSources.push(osc);
    osc.onended = () => {
      activeSources = activeSources.filter((s) => s !== osc);
    };
  }

  /**
   * 播一段音效。
   * @param {string} name  reminder | done | hourly
   * @returns {boolean}   真的发出去了没有
   */
  function play(name, opts) {
    const preview = !!(opts && opts.preview);
    // ★ 试听绕过静音：主进程派发试听时本来就故意不看 muted / 勿扰，
    //   渲染层要是还挡着，用户关了音效就是「点了没反应」，只会以为功能坏了。
    if (muted && !preview) return false;
    const voices = VOICES[name];
    const buf = customBuffers[name];
    // ★ 有自定义 buffer 就放它，没有（或文件丢了 / 解码失败）自动回落内置合成音。
    //   "设了自定义却一声不响"是这类功能最糟的失败方式，宁可退回老声音。
    if (!voices && !buf) return false;

    const ac = ensureContext(preview);
    if (!ac) return false;

    // context 还 suspended —— 这一次先不发，等 resume 好了再发。
    // （不做"排队等它 ready"，因为用户可能在这期间已经关掉了提醒，
    //   过几百毫秒突然响一声反而吓人。）
    if (ac.state !== 'running') {
      const p = ac.resume();
      if (p && p.then) p.then(() => { ready = ac.state === 'running'; }).catch(() => { });
      return false;
    }

    ready = true;
    // ★ 播新的一段前先停掉上一段：自定义音可能是一整首歌，
    //   连续试听 / 连续到点叠在一起会变成一团噪音。
    stopActive();
    if (previewTimer) { clearTimeout(previewTimer); previewTimer = null; }

    if (buf) {
      playBuffer(ac, buf, preview);
      lastSourceKind = 'custom';
    } else {
      for (const [f, at, dur, vol] of voices) {
        try {
          playNote(ac, f, at, dur, vol);
        } catch {
          /* 单个音符失败不该影响整段音效 */
        }
      }
      lastSourceKind = 'synth';
      if (preview) {
        const total = Math.max(...voices.map((v) => v[1] + v[2]));
        previewTimer = setTimeout(reportEnded, Math.ceil(total * 1000) + 150);
      }
    }
    lastPlayed = name;
    playCount++;
    return true;
  }

  /**
   * 设置静音。
   *
   * 静音时把 context **suspend** 掉 —— 不只是"不发"，是真的把音频设备放掉，
   * 省得后台一直占着。代价是：取消静音时必须 resume 回来，
   * 否则会出现"关掉再打开还是没声音" —— 这个坑踩过一次。
   */
  function setMuted(on) {
    muted = !!on;
    if (!ctx) return muted;
    try {
      if (muted) {
        ctx.suspend();
        ready = false;
      } else if (ctx.state === 'suspended') {
        // 取消静音：把 context 叫醒。resume() 是异步的，
        // 这里不等它 —— play() 里还有一道 state 检查兜着。
        const p = ctx.resume();
        if (p && p.then) {
          p.then(() => { ready = ctx.state === 'running'; })
            .catch(() => { ready = false; });
        }
      }
    } catch {
      /* 环境不支持就算了 */
    }
    return muted;
  }

  /** 自检钩子：当前状态一览。 */
  function state() {
    return {
      muted,
      ready,
      playCount,
      lastPlayed,
      hasContext: !!ctx,
      ctxState: ctx ? ctx.state : 'none',
      previewCtxState: previewCtx ? previewCtx.state : 'none',
      // 把音符表也报出去 —— 自检要验"两段音效的音高确实不一样"
      voices: Object.keys(VOICES),
      reminder: VOICES.reminder.map((v) => v[0]),
      done: VOICES.done.map((v) => v[0]),
      hourly: VOICES.hourly.map((v) => v[0]),
      // v2.10.0 自定义音：自检据此验"真的走了 buffer 分支 / 音量生效 / stop 有效"
      volume,
      custom: Object.keys(customBuffers),
      customNames: { ...customNames },
      activeCount: activeSources.length,
      lastSourceKind,
    };
  }

  return {
    play,
    setMuted,
    state,
    setSounds,
    setVolume,
    stop,
    // 自检直接调内部方法用
    _reset() {
      lastPlayed = '';
      playCount = 0;
      lastSourceKind = '';
    },
    VOICES,
  };
})();

// 挂到 window 上：主进程自检要能通过 executeJavaScript 读到状态
window.sfx = SFX;
