'use strict';

/**
 * 桌宠主控
 * 负责：渲染器调度、主循环、指针交互（点击 / 拖拽 / 右键）、鼠标穿透、对话气泡。
 */

const api = window.petAPI;

const stageEl = document.getElementById('stage');
const cvCanvas = document.getElementById('cv-canvas');
const bubbleEl = document.getElementById('bubble');
const toastEl = document.getElementById('toast');

const BASE_W = 380;
const BASE_H = 460;

// 无级缩放范围
const SCALE_MIN = 0.4;
const SCALE_MAX = 2.5;
const SCALE_STEP = 0.08;

const TAP_LINES = [
  '干嘛戳我…',
  '嗷',
  '嘿嘿',
  '摸鱼中，勿扰',
  '今天也要加油鸭',
  '要不要歇一会儿？',
  '我在看着你哦',
  '再戳我就生气了（并不会）',
  '咕噜咕噜',
  '有点困…',
  '你忙你的，我在这儿待着',
  '哼，才不是想你了',
];

const IDLE_LINES = ['…', '好安静啊', '主人去哪儿了', '伸个懒腰'];

// 整点报时的文案。小时数用中文说，"9 点"说成"九点"。
const state = {
  config: null,
  models: [],
  renderer: null,
  mouse: { x: -1, y: -1, inside: false },
  drag: null,
  dragging: false,   // 正在拖动窗口（用来冻结排版，见 freezeStage）
  lastTime: 0,
  idleClock: 0,
  nextIdleTalk: 90,
  // v2.11.0 番茄钟陪坐：主进程推来的常驻状态，换模型后要能重放
  companion: { active: false, quiet: false, phase: 'idle' },
};

// ------------------------------------------------------------------ 工具
/**
 * 桌宠窗口里的两种「一句话」：
 *   气泡 —— 点击互动 / 自言自语 / 主进程让它说话（say）
 *   回执 —— 功能开关、锁定位置、勿扰、模型加载这类状态反馈（showToast）
 *
 * ★ v2.11.1 起两者**共用同一个位置和同一套版式**：都钉在角色头顶上方 10px，
 *   都是那张圆角卡片 + 朝下的小尖角。用户原话：「开关某项功能，桌宠下面会提示
 *   功能启用关闭，把这个做到上面吧，和互动点击一样的位置和展现方式。」
 *   脚下那条细提示条又小又远，桌宠拖到屏幕哪个角落都容易漏看；
 *   两个位置两套皮，看起来也像两个软件弹的。
 *
 * ★ 仍保留两个 DOM 元素、两条通道，不合并成一个：气泡受「对话气泡」开关和
 *   勿扰约束，状态回执不吃这两条 —— 气泡关了、开会静默了，「位置已锁定」
 *   这种解释性反馈照样得看得见。调试钩子（__lastToast、takeSnapshot 里的
 *   toast / toastShown）也各自留在原来的元素上。
 * ★ 同一个位置同一时刻只显示**最新一条**，互斥在 popMessage() 里做。
 */
const POP_TIMERS = { bubble: null, toast: null };
let popSeq = 0;   // 同一帧里连着弹两条时，旧的那条不许再补 .show

function popEl(kind) {
  return kind === 'bubble' ? bubbleEl : toastEl;
}

/** 把一条消息钉在角色头顶上方 10px —— 两种消息共用这一份定位。 */
function placeAbovePet(el) {
  const b = state.renderer && state.renderer.bounds;
  const stageH = window.innerHeight;
  const topEdge = b ? b.y - 10 : stageH * 0.2;
  el.style.bottom = Math.max(0, stageH - Math.max(topEdge, 8)) + 'px';
  el.style.top = 'auto';
}

/** 收起一条消息（留 260ms 给淡出动画走完）。 */
function dismissPop(kind) {
  const el = popEl(kind);
  clearTimeout(POP_TIMERS[kind]);
  POP_TIMERS[kind] = null;
  if (el.classList.contains('hidden')) return;
  el.classList.remove('show');
  setTimeout(() => {
    if (!el.classList.contains('show')) el.classList.add('hidden');
  }, 260);
}

function popMessage(kind, text, ms) {
  const el = popEl(kind);
  dismissPop(kind === 'bubble' ? 'toast' : 'bubble');   // 同一个位置只留最新一条
  const seq = ++popSeq;
  el.textContent = text;
  el.classList.remove('hidden');
  // 两个一起按当前头顶重摆：角色待机会轻微上下弹，只摆正在显示的那一个，
  // 另一个就留着上一帧的坐标了（自检比对 bottom 会差 1~2px 的假红）。
  placeAbovePet(bubbleEl);
  placeAbovePet(toastEl);
  requestAnimationFrame(() => {
    if (seq === popSeq) el.classList.add('show');
  });
  clearTimeout(POP_TIMERS[kind]);
  POP_TIMERS[kind] = setTimeout(() => dismissPop(kind), ms);
}

function showToast(text, ms = 7000) {
  // 调试钩子：--remindcheck 靠它确认"气泡关着的时候还是有出声"
  window.__lastToast = text;
  popMessage('toast', text, ms);
}

/** 调试钩子：--settingcheck 验「两种消息同一个位置、同一套皮」。
 *  读的是真实 DOM 的 computed style，不是主进程以为写没写。 */
window.__feedbackDebug = () => {
  const snap = (el) => {
    const cs = getComputedStyle(el);
    const tail = getComputedStyle(el, '::after');
    return {
      text: el.textContent,
      shown: el.classList.contains('show'),
      hidden: el.classList.contains('hidden'),
      bottom: el.style.bottom,
      rectBottom: Math.round(el.getBoundingClientRect().bottom),
      radius: cs.borderTopLeftRadius,
      fontSize: cs.fontSize,
      padding: cs.padding,
      background: cs.backgroundColor,
      borderTop: cs.borderTopWidth,
      tailBorderBottom: tail.borderBottomWidth,
      tailBottom: tail.bottom,
    };
  };
  const b = state.renderer && state.renderer.bounds;
  return {
    bubble: snap(bubbleEl),
    toast: snap(toastEl),
    hitbox: b ? { x: b.x, y: b.y, w: b.w, h: b.h } : null,
    stageH: window.innerHeight,
  };
};

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * 是否处于勿扰时段。
 *
 * 规则跟主进程那份（main.js 的 quietNow）完全一致，但这里是自己算的 —— 不去主进程
 * 要状态。好处是「静默 1 小时」到期不需要谁来广播一次：到点这个函数自己就返回 false。
 *
 * 只拦嘴巴（气泡、自言自语、点击反应），不拦动作：勿扰期间它照样会弹一下、会跟着
 * 缩放变大小，只是不再说话。
 */
function quietNow() {
  const c = state.config;
  if (!c) return false;
  const mode = c.quietMode;
  if (!mode || mode === 'off') return false;
  if (mode === 'temp') return Date.now() < (c.quietUntil || 0);
  const d = new Date();
  const mins = d.getHours() * 60 + d.getMinutes();
  if (mode === 'work') return mins >= 9 * 60 && mins < 18 * 60;
  if (mode === 'night') return mins >= 22 * 60 || mins < 8 * 60;
  return false;
}

// 调试钩子：--calmcheck 要用它验证三档时间规则算得对不对
window.__quietNow = quietNow;

function say(text, ms = 2600) {
  if (!state.config || !state.config.bubbleEnabled) return;
  if (quietNow()) return;
  popMessage('bubble', text, ms);
}

// ------------------------------------------------------------------ 拖拽冻结
/**
 * 拖拽期间把舞台尺寸钉死，别跟着窗口变。
 *
 * 为什么会有这个：Windows 在移动透明窗口时会顺手把窗口尺寸改掉（实测每次 +2~4px）。
 * 渲染层一收到 resize 就重新排版 —— 角色的缩放系数（layout 里按窗口宽高算的 s）
 * 和脚底位置都跟着变。拖拽是每秒 60 帧，于是每秒抖 60 次，抓在手里就是明显的抖。
 *
 * 办法：拖拽期间钉住舞台的 CSS 尺寸、并且不调用 renderer.resize()。
 * 窗口多出来的那几像素是透明的，看不见。松手后尺寸守卫会把窗口按回期望值，
 * 这时再解冻重新排版 —— 那时的排版和冻结时基本一致，所以不会在松手瞬间跳一下。
 */
let frozenStage = null;
let unfreezeTimer = null;

function freezeStage() {
  if (frozenStage) return;
  const r = stageEl.getBoundingClientRect();
  frozenStage = { w: Math.round(r.width), h: Math.round(r.height) };
  stageEl.style.width = frozenStage.w + 'px';
  stageEl.style.height = frozenStage.h + 'px';
}

function unfreezeStage() {
  clearTimeout(unfreezeTimer);
  if (!frozenStage) return;
  // 尺寸守卫在松手后还会补几刀（40/120/300ms），等它按完再解冻，
  // 否则会先按着漂移的尺寸排版一次、再按正确尺寸排版一次，白抖两下。
  unfreezeTimer = setTimeout(() => {
    if (state.dragging) return;      // 又被拖起来了，别解冻
    frozenStage = null;
    stageEl.style.width = '';
    stageEl.style.height = '';
    if (state.renderer && state.renderer.resize) state.renderer.resize();
    setTimeout(reportHitbox, 60);
  }, 350);
}

/**
 * 进入 / 退出拖拽态。
 *
 * 主进程是唯一知道"拖拽开始了"的地方（鼠标拖、菜单触发、调试脚本三条路径
 * 都从那儿走），它发一条 pet:dragging 过来，渲染层就统一冻结/解冻。
 *
 * 冻结要做两件事，缺一不可：
 *   ① 钉住舞台的 CSS 尺寸 —— 窗口就算真的变大了，角色也不跟着变；
 *   ② resize 事件里不重新排版 —— 重新排版会按新的窗口宽高重算缩放系数
 *      和脚底位置，那才是肉眼看到的抖动。
 */
function setDragging(on) {
  on = !!on;
  if (state.dragging === on) return;
  state.dragging = on;
  // 调试钩子：--mousedragcheck 靠它确认"真实鼠标拖拽时确实冻结了"
  window.__dragging = on;
  if (on) {
    freezeStage();
  } else {
    unfreezeStage();
  }
}

// ------------------------------------------------------------------ 渲染器调度
function clearLayers() {
  for (const c of stageEl.querySelectorAll('canvas.layer')) {
    const ctx = c.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, c.width, c.height);
  }
}

// 换模型的令牌：连点几次菜单时，多个 loadCurrent 会并发跑，
// 先完成的那个可能把后完成的挤掉，而落败的渲染器没人销毁就泄漏了。
// 每次进来领一个号，加载完发现号码过期就自己收拾干净退出。
let loadToken = 0;

async function loadCurrent() {
  const token = ++loadToken;

  const old = state.renderer;
  state.renderer = null;
  if (old) {
    try {
      old.destroy && old.destroy();
    } catch (err) {
      console.warn('[pet] 销毁旧渲染器失败:', err);
    }
  }
  clearLayers();

  const modelId = state.config.model;
  const info = modelId ? state.models.find((m) => m.id === modelId) : null;

  let r;
  if (!info) {
    r = new window.CanvasPet(cvCanvas);
  } else if (info.type === 'live2d') {
    r = new window.Live2DPet(stageEl);
  } else if (info.type === 'spine') {
    r = new window.SpinePet(cvCanvas);
  } else {
    r = new window.ImagePet(cvCanvas);
  }

  // 已经有人接了新活儿，这个渲染器作废
  const abandon = () => {
    try { r.destroy && r.destroy(); } catch { /* ignore */ }
  };

  let failed = false;

  if (info) {
    try {
      await r.load(info);
    } catch (err) {
      if (token !== loadToken) return abandon();
      failed = true;
      console.error('[pet] 模型加载失败:', err);
      const msg = typeof err === 'string'
        ? err
        : (err && err.message) || JSON.stringify(err);
      // 交给主进程统一提示：手动选的如实报错，随机切换则自动跳下一个
      api.modelResult({ id: modelId, ok: false, error: msg });
      // 注意：不要清掉 config.model —— 否则用户每次重新选都会因为一次失败被重置，
      // 表现成"换了没反应"。这里只降级显示内置角色，选择留给用户自己改。
      try { r.destroy && r.destroy(); } catch { /* ignore */ }
      r = new window.CanvasPet(cvCanvas);
    }
  }

  if (token !== loadToken) return abandon();
  if (info && !failed) api.modelResult({ id: modelId, ok: true });

  state.renderer = r;
  if (r.resize) r.resize();
  state.mouse.inside = false;
  // ★ v2.11.0：换了模型也要把陪坐状态重新压上去，否则番茄钟跑一半
  //   切个形象，新渲染器就从「安静陪坐」跳回「蹦跶 + 自言自语」了。
  applyCompanion();
  reportHitbox();
}

// 把角色的命中矩形告诉主进程，由它决定鼠标是否穿透
function reportHitbox() {
  const r = state.renderer;
  const b = r && r.bounds;
  if (!b || !b.w) {
    api.updateHitbox({ x: -1, y: -1, w: 0, h: 0 });
    return;
  }
  api.updateHitbox({ x: b.x, y: b.y, w: b.w, h: b.h });
}

// ------------------------------------------------------------------ 主循环
// 窗口被托盘藏起来时彻底停掉 rAF。webPreferences 里关掉了 backgroundThrottling，
// 不停的话这个窗藏一整天也照样 60fps 空转，白烧 CPU 和电。
let rafId = 0;
let paused = false;

function schedule() {
  if (!paused && !rafId) rafId = requestAnimationFrame(loop);
}

function stopLoop() {
  paused = true;
  window.__petPaused = true;   // 供 --pausetest 检查，平时没人读
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
}

function resumeLoop() {
  if (!paused) return;
  paused = false;
  window.__petPaused = false;
  state.lastTime = 0;   // 别把暂停的那几分钟当成一帧，否则 dt 会算出巨大值
  schedule();
}

function loop(now) {
  rafId = 0;
  const dt = state.lastTime ? Math.min((now - state.lastTime) / 1000, 0.05) : 0.016;
  state.lastTime = now;

  const r = state.renderer;
  if (r) {
    try {
      r.update(dt);
      r.draw();
    } catch (err) {
      console.error('[pet] 渲染出错:', err);
    }
  }

  // 长时间没人理，偶尔自言自语。关掉时把计时一起清零，
  // 否则重新打开会立刻蹦一句出来。
  if (idleTalkOn()) {
    state.idleClock += dt;
    if (state.idleClock > state.nextIdleTalk) {
      state.idleClock = 0;
      state.nextIdleTalk = 80 + Math.random() * 100;
      say(pick(IDLE_LINES), 2400);
    }
  } else {
    state.idleClock = 0;
  }

  schedule();
}

// ------------------------------------------------------------------ 交互
function hitAt(x, y) {
  const r = state.renderer;
  if (!r || !r.hitTest) return false;
  try {
    return r.hitTest(x, y);
  } catch {
    return false;
  }
}

/** 位置锁定了吗 */
function isLocked() {
  return !!(state.config && state.config.locked);
}

/** 空闲自言自语开着吗？老配置里没有这个字段时按"开"处理 */
function idleTalkOn() {
  // v2.11.0：番茄钟整段会话里桌宠不自言自语 —— 人家在专注，
  // 旁边突然冒一句「好安静啊」比不说话更打扰。
  if (state.companion.quiet) return false;
  return !(state.config && state.config.idleTalk === false);
}

// 调试钩子：--pomodorocheck 用 executeJavaScript 读「自言自语到底关没关」。
// 只验 state.companion 不够 —— 那个是主进程推来的，得验它真的影响了 loop()。
window.__idleTalkOn = () => idleTalkOn();

/**
 * v2.11.0 番茄钟「轻量陪坐」：把主进程推来的状态压到渲染器和气泡上。
 *
 * ★ 为什么单独抽一个函数：loadCurrent() 换模型会重建 renderer，重建完
 *   必须重放一次，否则陪坐状态只留在被销毁的那个对象上。
 * ★ 其它渲染器（图片 / Live2D / Spine）没有 setCompanion，用类型判断兜底 ——
 *   它们至少还共享「不自言自语」这一层，视觉姿态是内置 Canvas 猫专属。
 */
function applyCompanion() {
  const c = state.companion;
  window.__companion = { ...c };   // --pomodorocheck 读它验「状态真到了渲染层」
  const r = state.renderer;
  if (r && typeof r.setCompanion === 'function') {
    try { r.setCompanion(c.active); }
    catch (err) { console.warn('[pet] 陪坐姿态设置失败:', err.message); }
  }
  // 调试钩子：--pomodorocheck 验「姿态真的切了」，而不只是 IPC 发出去了
  window.__companionMood = (r && r.mood) || null;
  // 只有内置 Canvas 猫有视觉陪坐；图片 / Live2D / Spine 只共享「安静」，
  // 自检据此分流，别拿一个必然为 null 的 mood 去误报。
  window.__companionCapable = !!(r && typeof r.setCompanion === 'function');
  if (c.quiet) {
    // 刚进入陪坐时，把还挂在屏幕上的自言自语气泡收掉
    dismissPop('bubble');
  }
}

/** 光标形状：锁定后不再提示"可以抓"，免得误导 */
function updateCursor() {
  if (isLocked()) {
    document.body.style.cursor = 'default';
    return;
  }
  document.body.style.cursor = state.mouse.inside ? 'grab' : 'default';
}

function onMove(e) {
  const x = e.clientX;
  const y = e.clientY;
  state.mouse.x = x;
  state.mouse.y = y;

  // 拖拽中：只判定是否已经该进入拖拽
  if (state.drag) {
    if (!state.drag.moved) {
      const dx = x - state.drag.startX;
      const dy = y - state.drag.startY;
      if (Math.hypot(dx, dy) > 4) {
        if (isLocked()) {
          // 锁着的时候这一拖既不移动窗口、也不算点击，直接作废
          state.drag.cancelled = true;
        } else {
          state.drag.moved = true;
          // 先冻结再通知主进程：主进程一收到就会开始移动窗口，
          // 窗口一动尺寸就会漂，冻结得比那一步早。
          setDragging(true);
          api.dragStart();
          document.body.style.cursor = 'grabbing';
        }
      }
    }
    return;
  }

  const inside = hitAt(x, y);

  if (inside !== state.mouse.inside) {
    state.mouse.inside = inside;
    updateCursor();
  }
}

function onDown(e) {
  if (e.button !== 0) return;
  if (!hitAt(e.clientX, e.clientY)) return;
  e.preventDefault();

  state.drag = {
    startX: e.clientX,
    startY: e.clientY,
    moved: false,
  };
}

function onUp(e) {
  if (!state.drag) return;
  const d = state.drag;
  state.drag = null;

  // 锁定状态下被作废的那一拖：不当作点击，也不摇
  if (d.cancelled) {
    updateCursor();
    return;
  }

  if (d.moved) {
    api.dragEnd();
    setDragging(false);
    updateCursor();
    // 落地后随便说一句
    setTimeout(() => say(pick(['呼…', '到这儿啦', '嗯？']), 1600), 220);
  } else {
    updateCursor();
    // 被点这一下最容易把置顶丢掉（任务栏会盖上来），通知主进程重新顶上
    if (api.clicked) api.clicked();
    if (state.renderer && state.renderer.react) state.renderer.react('tap');
    setTimeout(() => say(pick(TAP_LINES)), 70);
  }
}

function onContextMenu(e) {
  e.preventDefault();
  if (!hitAt(e.clientX, e.clientY)) return;
  api.contextMenu();
}

function bindEvents() {
  window.addEventListener('resize', () => {
    // 拖拽中：窗口尺寸会被系统偷偷改，一改就重新排版 → 角色抖。
    // 冻结期间一律不重新排版（见 freezeStage / setDragging）。
    // frozenStage 还没清掉时也不能排版 —— 主进程松手后还有几刀延时纠正，
    // 那几次 resize 同样会让角色跳一下。
    if (state.dragging || frozenStage) return;
    window.__relayoutCount = (window.__relayoutCount || 0) + 1;
    if (state.renderer && state.renderer.resize) state.renderer.resize();
    setTimeout(reportHitbox, 60);
  });

  stageEl.addEventListener('mousemove', onMove);
  stageEl.addEventListener('mousedown', onDown);
  stageEl.addEventListener('wheel', onWheel, { passive: false });
  window.addEventListener('mouseup', onUp);
  stageEl.addEventListener('contextmenu', onContextMenu);

  // 拖到一半失去焦点（比如切了窗口）也要收尾，避免窗口一直粘着鼠标
  window.addEventListener('blur', () => {
    if (state.drag) {
      const moved = state.drag.moved;
      state.drag = null;
      if (moved) {
        api.dragEnd();
        setDragging(false);
      }
    }
  });

  // 主进程通知"开始/结束拖拽"：这是三条拖拽入口（鼠标拖、菜单触发、
  // 调试脚本）的统一出口，冻结排版必须由它来驱动，不能只靠渲染层自己的
  // mousemove —— 那样的话脚本模拟的拖拽就冻不住，抖动照样出现。
  if (api.onDragging) {
    api.onDragging((on) => {
      if (on) {
        setDragging(true);
      } else {
        setDragging(false);
      }
    });
  }

  // 气泡文案由主进程下发，渲染层只负责显示
  if (api.onToast) {
    api.onToast((text) => {
      if (text) showToast(text, 6000);
    });
  }

  // 主进程让它说话。
  //
  // ★ 报时和定时提醒**不走这里**了 —— 它们现在弹的是独立的通知窗
  //   （主屏幕中间偏上、点击即关，见 src/main/notice.html）。
  //   那个窗自己置顶、不依赖桌宠在不在屏幕上，也不管气泡开关开没开，
  //   所以"到点该通知用户"这件事不会再被任何设置悄悄掐掉。
  //
  // 这里只剩"设置改了什么"这类小反馈，还是让桌宠自己说一声比较自然。
  if (api.onSay) {
    api.onSay((payload) => {
      if (!payload) return;
      // 调试钩子：--remindcheck 靠它确认"到点真的说了一句话"
      window.__sayCount = (window.__sayCount || 0) + 1;
      window.__lastSay = payload;
      // 气泡开着就用气泡说，气泡关着就退回提示条。
      //
      // 为什么连报时也要退回：有人嫌气泡啰嗦，会把它关掉。
      // 但"整点报时"要是也跟着哑掉，那个开关打开着也等于没开 ——
      // 到了点什么都不响，看起来就是"开关点不了"。
      // 所以凡是"到点该告诉用户"的事，一律不因为气泡关着而消失。
      const speak = (text, bubbleMs, toastMs) => {
        if (!text) return;
        if (state.config && state.config.bubbleEnabled) say(text, bubbleMs);
        else showToast(text, toastMs);
      };
      if (payload.kind === 'chat') {
        // 主进程让桌宠说指定的一句话（设置改了什么，给个明确反馈）
        speak(String(payload.text || '').trim(), 2600, 5000);
      }
    });
  }

  api.onConfigChanged(async (payload) => {
    const prevModel = state.config.model;
    const prevScale = state.config.scale;
    const prevLocked = !!state.config.locked;
    state.config = payload.config;
    state.models = payload.models;

    if (payload.config.model !== prevModel) {
      await loadCurrent();
    }
    if (Math.abs(payload.config.scale - prevScale) > 0.001) {
      api.setSize(
        Math.round(BASE_W * payload.config.scale),
        Math.round(BASE_H * payload.config.scale)
      );
      // ★ 别在这里补一个百分比气泡：上面 applyScale() 刚滚过一次，
      //   220ms 后这份广播回来会再弹一次 —— 用户看到的是数字跳两下、
      //   位置跟着窗口尺寸晃两下。缩放反馈交给角色本身，见 applyScale 注释。
    }
    if (!!payload.config.locked !== prevLocked) {
      // 锁上时如果手还在拖着，直接把本地拖拽状态断掉（主进程那边已经收尾）
      if (payload.config.locked) state.drag = null;
      updateCursor();
      showToast(payload.config.locked ? '位置已锁定，拖不动了' : '位置已解锁，可以拖了', 2000);
    }
    if (!payload.config.bubbleEnabled || quietNow()) {
      // 气泡被关掉、或者刚切进勿扰：正在说的话立刻收回去
      // （状态回执不受这两条约束，别一起收 —— 开关结果还得看得见）
      dismissPop('bubble');
    }
    // 静音状态跟着配置走 —— 用户在托盘菜单里点了"音效"，广播一过来就生效。
    // 放在这里而不是只在启动时同步，是为了**立刻生效**：
    // 刚点完菜单再收到提醒，那个提醒就该是安静的。
    if (window.sfx) {
      window.sfx.setMuted(!!payload.config.muted);
      // v2.10.0：音量滑块走 config 广播，任何一次配置变化都重同步一次
      window.sfx.setVolume(payload.config.sfxVolume);
    }
  });
}

// ------------------------------------------------------------------ 无级缩放
let scaleRaf = null;
let pendingScale = null;
let scaleSaveTimer = null;

function currentScale() {
  const s = state.config && state.config.scale;
  return typeof s === 'number' && s > 0 ? s : 1;
}

function clampScale(v) {
  return Math.min(Math.max(v, SCALE_MIN), SCALE_MAX);
}

/**
 * 调整大小。窗口尺寸跟着变，角色保持底部锚定。
 * 用 rAF 合并高频调用（滚轮会连续触发），避免每格都去改窗口尺寸。
 *
 * ★ v2.9.3 起**不再弹百分比气泡**（原来有个 flashScale()）。
 *   为什么去掉而不是修：气泡定位在 renderer.bounds 上方，而缩放期间
 *   窗口尺寸和 bounds 每帧都在变 —— 气泡必然跟着上下抖；比例小时
 *   bounds.y 贴近 0，定位算法还会把它顶到窗口最上沿，跟角色脱节。
 *   更要命的是每滚一格会弹**两次**：applyScale() 一次，220ms 后
 *   saveConfig 广播回来，onConfigChanged() 又弹一次。
 *   跟着窗口尺寸变的浮层是结构性抖动，贴哪都会晃。
 *   角色自己变大变小就是最直观的反馈，精确数值在设置面板的滑块里。
 */
function applyScale(next, { persist = true } = {}) {
  const s = clampScale(next);
  if (Math.abs(s - currentScale()) < 0.0005) return;

  state.config.scale = s;
  pendingScale = s;

  if (!scaleRaf) {
    scaleRaf = requestAnimationFrame(() => {
      scaleRaf = null;
      const v = pendingScale;
      api.setSize(Math.round(BASE_W * v), Math.round(BASE_H * v));
    });
  }
  if (persist) {
    clearTimeout(scaleSaveTimer);
    scaleSaveTimer = setTimeout(() => api.saveConfig({ scale: s }), 220);
  }
}

function onWheel(e) {
  if (!e.ctrlKey) return;         // 只在按住 Ctrl 时接管滚轮
  e.preventDefault();
  const dir = e.deltaY > 0 ? -1 : 1;
  applyScale(currentScale() + dir * SCALE_STEP);
}

// ------------------------------------------------------------------ 调试快照
function takeSnapshot() {
  const layers = Array.from(stageEl.querySelectorAll('canvas.layer'));
  const c = document.createElement('canvas');
  c.width = window.innerWidth;
  c.height = window.innerHeight;
  const ctx = c.getContext('2d');
  // 铺一层浅灰，方便看清角色边界
  ctx.fillStyle = '#dfe6ef';
  ctx.fillRect(0, 0, c.width, c.height);

  for (const l of layers) {
    if (l.classList.contains('hidden')) continue;
    try {
      ctx.drawImage(l, 0, 0, c.width, c.height);
    } catch (err) {
      console.warn('[pet] 快照绘制失败:', err.message);
    }
  }
  // 把气泡区域也画出来
  api.sendSnapshot({
    img: c.toDataURL('image/png'),
    bubble: bubbleEl.textContent,
    bubbleShown: bubbleEl.classList.contains('show'),
    // 状态回执（功能开关 / 模型加载之类）单独一块，和语音气泡不是同一个元素；
    // v2.11.1 起两者共用头顶位置与版式，见 popMessage / styles.css
    toast: toastEl.textContent,
    toastShown: toastEl.classList.contains('show'),
    mood: (state.renderer && state.renderer.mood) || null,
    // v2.11.0：--pomodorocheck 靠它确认专注时真的切到了陪坐姿态
    companion: { ...state.companion },
    hitbox: (state.renderer && state.renderer.bounds) || null,
    mouseInside: state.mouse.inside,
  });
}

// ------------------------------------------------------------------ 启动
async function init() {
  // 调试开关：URL 带 nogl=1 时强制走 Canvas2D 兜底渲染。
  // 主进程可用 `--q-nogl=1` 把它透传进来（见 main.js 的 --q- 参数）。
  window.__noGL = /(\?|&)nogl=1/.test(location.search);
  const data = await api.bootstrap();
  state.config = data.config;
  state.models = data.models;

  bindEvents();
  await loadCurrent();
  // 两种消息先按当前角色的头顶摆好：第一次弹之前 style.bottom 也有值，
  // 自检能直接比对；换模型 / 缩放后每次 popMessage() 都会重摆。
  placeAbovePet(bubbleEl);
  placeAbovePet(toastEl);
  schedule();

  // 托盘隐藏 / 显示时停启渲染循环
  if (api.onPaused) {
    api.onPaused((isPaused) => {
      if (isPaused) stopLoop();
      else resumeLoop();
    });
  }

  if (api.onTakeSnapshot) api.onTakeSnapshot(takeSnapshot);

  // ─────────────────────────────────────────── 番茄钟陪坐（v2.11.0）
  //
  // 主进程在阶段切换 / 起停时推 { active, quiet, phase }。
  // 这里不做任何计时，也不反过来问主进程 —— 桌宠窗口只管把姿态切过去。
  if (api.onCompanion) {
    api.onCompanion((s) => {
      state.companion = {
        active: !!(s && s.active),
        quiet: !!(s && s.quiet),
        phase: (s && s.phase) || 'idle',
      };
      applyCompanion();
    });
  }

  // ─────────────────────────────────────────── 音效
  //
  // 引擎在 sfx.js 里（WebAudio 现场合成，不带音频素材文件）。
  // 主进程只说"该响一下了"，具体怎么合成、什么音色，全在渲染层。
  //
  // ★ 静音状态要从配置同步过来，而且**每次配置变化都要重同步** ——
  //   用户在托盘菜单里把音效关掉，广播一过来就得立刻静音。
  if (window.sfx) {
    window.sfx.setMuted(!!(state.config && state.config.muted));
    window.sfx.setVolume(state.config && typeof state.config.sfxVolume === 'number'
      ? state.config.sfxVolume : 1);
  }
  if (api.onSfx) {
    api.onSfx((name, opts) => {
      if (!name || !window.sfx) return;
      // ★ opts 是 v2.10.0 试听标记；普通 playSfx() 不带，undefined 也安全。
      const ok = window.sfx.play(name, opts);
      // ★ 渲染层也记一行 —— 主进程记的是"派出去了"，
      //   这里记的是"真的播了"。两行对不上，就说明问题在中间那一环
      //   （IPC 没送达 / AudioContext 被 suspend 了）。
      console.log(`[sfx] ${name} → ${ok ? '已播放' : '没播（静音或 context 没就绪）'}`);
      // ★ v2.10.0：试听没播成也要回报一次「结束」。主进程的试听状态是
      //   「IPC 发出去了」就算 playing，渲染层这边一旦失败（context 没就绪、
      //   环境不支持），不回报的话面板按钮会永远卡在「停止」。
      if (!ok && opts && opts.preview && api.sfxEnded) api.sfxEnded();
    });
  }
  // v2.10.0 自定义提示音：主进程把三个音频文件的字节推过来，解码成
  // AudioBuffer 缓存。异步解码不阻塞首帧；失败时 play() 会自动回落内置音。
  if (api.onSfxSounds) {
    api.onSfxSounds((payload) => {
      if (!window.sfx || !payload) return;
      window.sfx.setVolume(payload.volume);
      const p = window.sfx.setSounds(payload.sounds);
      if (p && p.then) {
        p.then((n) => console.log(`[sfx] 自定义音频已解码 ${n} 段`))
          .catch((err) => console.log(`[sfx] 自定义音频解码失败：${err.message}`));
      }
    });
  }
  if (api.onSfxStop) {
    api.onSfxStop(() => { if (window.sfx) window.sfx.stop(); });
  }
  if (api.onSfxVolume) {
    api.onSfxVolume((v) => { if (window.sfx) window.sfx.setVolume(v); });
  }

  // 命中区域低频兜底上报，防止某些时机漏掉
  setInterval(reportHitbox, 2000);

  // 首次启动给个上手提示。
  //
  // ★ 安装版**不打包模型**（585MB 第三方素材，塞进安装包不现实），
  //   刚装好时这里一定是空的。老提示不管有没有模型都说「右键可以换形象」，
  //   用户点开菜单一看一个模型都没有，压根不知道要去哪儿放 ——
  //   得把「设置… → 模型文件夹 → 换位置…」这条路直接讲出来。
  setTimeout(() => {
    if (!state.models.length) {
      say('还没找到模型～右键「设置…」里能指到模型文件夹', 6000);
    } else {
      say('右键可以换形象～', 3600);
    }
  }, 900);
}

init().catch((err) => {
  console.error('[pet] 启动失败:', err);
  showToast('启动失败: ' + (err.message || err), 15000);
});
