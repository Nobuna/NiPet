'use strict';

const { contextBridge, ipcRenderer } = require('electron');

/* -------------------------------------------------------------------- 外观
 * ★ v2.9.6 起是**两个正交维度**：
 *     data-theme   —— 强调色 4 档（amber / blue / teal / violet，v2.9.5）
 *     data-surface —— 材质 3 档（dark / acrylic / glass，v2.9.6）
 *   两者自由组合 = 12 种，换材质不会丢掉选好的强调色。
 *   六个窗口共用这一份 preload —— 把「应用外观」放在这里，
 *   六个 HTML 一行 JS 都不用加，也不会出现某个窗口漏接的情况。
 *
 * ★ 初值用 sendSync 拿，不等异步广播：preload 在页面脚本之前跑，
 *   同步拿到就能赶在首帧绘制前把两个属性写上去。走异步的话，
 *   选了非默认外观的用户每次开窗都会先闪一下默认深色琥珀。
 *
 * ★ 变更由主进程推给 BrowserWindow.getAllWindows() 里的每一个窗口，
 *   包括待办 / 提醒 / 通知 / 倒计时这些平时收不到 pet:config-changed 的窗口。
 */
const PET_THEMES = ['amber', 'blue', 'teal', 'violet'];
const SURFACES = ['dark', 'acrylic', 'glass'];
const petLook = { theme: 'amber', surface: 'dark' };

function normaliseLook(next) {
  if (!next || typeof next !== 'object') return;
  if (typeof next.theme === 'string' && PET_THEMES.includes(next.theme)) {
    petLook.theme = next.theme;
  }
  if (typeof next.surface === 'string' && SURFACES.includes(next.surface)) {
    petLook.surface = next.surface;
  }
}
try {
  normaliseLook(ipcRenderer.sendSync('pet:appearance-get-sync'));
} catch {
  /* 主进程没回就留默认 —— 别让一个外观把窗口卡成白屏 */
}

function applyPetLook(next) {
  normaliseLook(next);
  const root = document.documentElement;
  if (!root) return;
  root.setAttribute('data-theme', petLook.theme);
  root.setAttribute('data-surface', petLook.surface);
}
applyPetLook();
// preload 执行时 <html> 可能还没解析出来，DOM 就绪后再落一次（此时用的是最新值）
document.addEventListener('DOMContentLoaded', () => applyPetLook(), { once: true });
ipcRenderer.on('pet:appearance-changed', (_e, next) => applyPetLook(next));

contextBridge.exposeInMainWorld('petAPI', {
  bootstrap: () => ipcRenderer.invoke('pet:bootstrap'),

  // 上报角色的命中矩形，主进程靠它判断该不该让鼠标穿透
  updateHitbox: (box) => ipcRenderer.send('pet:update-hitbox', box),

  dragStart: () => ipcRenderer.send('pet:drag-start'),
  dragEnd: () => ipcRenderer.send('pet:drag-end'),

  // 单击（没拖动）：主进程收到后重新声明一次置顶，防止被任务栏盖住
  clicked: () => ipcRenderer.send('pet:clicked'),

  saveConfig: (partial) => ipcRenderer.send('pet:save-config', partial),

  contextMenu: () => ipcRenderer.invoke('pet:context-menu'),

  setSize: (width, height) => ipcRenderer.invoke('pet:set-size', { width, height }),

  quit: () => ipcRenderer.send('pet:quit'),
  onConfigChanged: (cb) => {
    ipcRenderer.on('pet:config-changed', (_e, payload) => cb(payload));
  },

  // 报告模型加载结果：主进程据此决定"随机切换要不要自动跳过坏模型"
  modelResult: (payload) => ipcRenderer.send('pet:model-result', payload),

  // 由主进程决定说什么（手动选模型失败、随机连试几次都失败……文案在那边统一写）
  onToast: (cb) => {
    ipcRenderer.on('pet:toast', (_e, text) => cb(text));
  },

  // 调试：导出 canvas 快照
  onTakeSnapshot: (cb) => {
    ipcRenderer.on('pet:take-snapshot', () => cb());
  },
  sendSnapshot: (dataUrl) => {
    ipcRenderer.send('pet:snapshot-data', dataUrl);
  },

  // 窗口被隐藏 / 重新显示：渲染断断续续地跑没意义，隐藏时直接停掉循环
  onPaused: (cb) => {
    ipcRenderer.on('pet:paused', (_e, isPaused) => cb(isPaused));
  },

  // v2.11.0 番茄钟「轻量陪坐」：主进程推 { active, quiet, phase }
  //   active —— 专注时段，桌宠切到安静陪坐姿态
  //   quiet  —— 整段会话（专注 / 短休 / 长休）都不自言自语
  // 跟 onPaused 一样只是转发，桌宠窗口自己不计时、也不反向问主进程。
  onCompanion: (cb) => {
    ipcRenderer.on('pet:companion', (_e, s) => cb(s));
  },

  // 主进程说"正在拖拽"：渲染层据此冻结排版，躲开 resize 事件造成的抖动
  onDragging: (cb) => {
    ipcRenderer.on('pet:dragging', (_e, on) => cb(on));
  },

  // 主进程让它说话（整点报时 / 定时提醒到点）
  // 传 { kind: 'hourly', hour } 或 { kind: 'reminder', text }
  onSay: (cb) => {
    ipcRenderer.on('pet:say', (_e, payload) => cb(payload));
  },

  // 「自定义提醒」小窗口用
  onReminderInit: (cb) => {
    ipcRenderer.on('pet:reminder-init', (_e, payload) => cb(payload));
  },
  sendReminder: (payload) => ipcRenderer.send('pet:reminder-submit', payload),

  // 「待办面板」用：主进程推数据、面板发动作
  onTodoData: (cb) => {
    ipcRenderer.on('pet:todo-data', (_e, payload) => cb(payload));
  },
  todoRequest: () => ipcRenderer.send('pet:todo-request'),
  todoDelete: (id) => ipcRenderer.send('pet:todo-delete', id),
  todoClear: () => ipcRenderer.send('pet:todo-clear'),
  todoEdit: (id) => ipcRenderer.send('pet:todo-edit', id),
  todoAdd: () => ipcRenderer.send('pet:todo-add'),
  todoClose: () => ipcRenderer.send('pet:todo-close'),
  // 面板自己的两个开关（置顶 / 锁定位置）——跟桌宠那套是分开的
  onTodoFlags: (cb) => {
    ipcRenderer.on('pet:todo-flags', (_e, payload) => cb(payload));
  },
  todoFlagsRequest: () => ipcRenderer.send('pet:todo-flags-request'),
  todoToggleTop: () => ipcRenderer.send('pet:todo-toggle-top'),
  todoToggleLock: () => ipcRenderer.send('pet:todo-toggle-lock'),
  todoCenter: () => ipcRenderer.send('pet:todo-center'),
  // 拖右下角改面板尺寸。
  // ★ 为什么不是一个"改到多少"的消息，而是一对 start/end：
  //   鼠标的**屏幕坐标**只有主进程拿得准（渲染层的 screenX 在混合 DPI 下会飘），
  //   所以由主进程每 16ms 轮询光标来算尺寸，跟拖胶囊那套是同一个做法。
  todoResizeStart: () => ipcRenderer.send('pet:todo-resize-start'),
  todoResizeEnd: () => ipcRenderer.send('pet:todo-resize-end'),

  // 「设置面板」用（v2.8.0）。
  //
  // ★ 这一组刻意做得**很薄**：渲染层只会说"把 X 改成 Y"和"执行这个动作"，
  //   它不知道任何副作用（置顶要顺带顶 z 序、音效是 muted 取反、注册表可能写不进去）。
  //   副作用全在主进程的 setter 里，菜单和面板共用同一批 ——
  //   不然两套入口迟早走偏，而走偏的地方通常就是"让改动真正生效"的那一句。
  onSettingsState: (cb) => {
    ipcRenderer.on('pet:settings-state', (_e, payload) => cb(payload));
  },
  settingsRequest: () => ipcRenderer.send('pet:settings-request'),
  settingsSet: (key, value) => ipcRenderer.send('pet:settings-set', key, value),
  // ★ v2.10.0 起动作可以带一个参数（试听 / 选文件 / 清除要指定事件）。
  //   老调用只传 name，arg 是 undefined，主进程那边照旧。
  settingsAction: (name, arg) => ipcRenderer.send('pet:settings-action', name, arg),
  settingsClose: () => ipcRenderer.send('pet:settings-close'),

  // 「通知窗」用：主进程把要显示的内容送过来，用户点一下就关掉
  onNotice: (cb) => {
    ipcRenderer.on('pet:notice', (_e, payload) => cb(payload));
  },
  closeNotice: () => ipcRenderer.send('pet:notice-close'),
  // 通知窗上的「10 分钟后」：主进程会新建一条一次性提醒（不改原项）
  snoozeNotice: () => ipcRenderer.send('pet:notice-snooze'),
  // 通知窗量完自己排了几行，报给主进程把窗口撑到正好贴着文字
  resizeNotice: (lines) => ipcRenderer.send('pet:notice-resize', lines),

  // 「倒计时小胶囊」用：主进程每秒推一次剩余时间
  // 一条提醒一个窗口，所以下面这几条都由主进程按 event.sender 认出是哪一颗
  onTimerState: (cb) => {
    ipcRenderer.on('pet:timer-state', (_e, payload) => cb(payload));
  },
  // 右键：**只关这颗胶囊**，提醒照旧（想取消提醒走托盘菜单）
  closeTimerPill: () => ipcRenderer.send('pet:timer-pill-close'),
  // 小胶囊量完真实内容宽度报上去（窗口宽度跟着内容走）
  resizePill: (width) => ipcRenderer.send('pet:timer-pill-width', width),
  // 拖动小胶囊：按下开始、松手结束（移动由主进程按光标轮询）
  dragPillStart: () => ipcRenderer.send('pet:timer-pill-drag-start'),
  dragPillEnd: () => ipcRenderer.send('pet:timer-pill-drag-end'),

  // 「日期时钟胶囊」用（v2.12.0）：独立常驻窗口，主进程每秒推一次文字 + 外观。
  //   跟倒计时胶囊分开，是因为那颗跟着 pending 走、桌宠藏起来就没了；
  //   这颗是用户自己摆的桌面挂件，藏桌宠 / 全屏都不该影响它。
  onClockState: (cb) => {
    ipcRenderer.on('pet:clock-state', (_e, payload) => cb(payload));
  },
  resizeClockPill: (size) => ipcRenderer.send('pet:clock-resize', size),
  // 锁定态：主进程用来同步光标样式（锁定 = 默认箭头，解锁 = 可拖）
  onClockLocked: (cb) => {
    ipcRenderer.on('pet:clock-locked', (_e, payload) => cb(payload));
  },
  clockDragStart: () => ipcRenderer.send('pet:clock-drag-start'),
  clockDragEnd: () => ipcRenderer.send('pet:clock-drag-end'),

  // 「音效」用：主进程说"该响一下了"，桌宠窗口自己合成播放。
  //
  // ★ 为什么音效由**桌宠窗口**播，而不是通知窗 / 待办面板自己播：
  //   用户明确选了"统一由桌宠窗口播"。除了声源统一，
  //   还有个实际好处 —— 桌宠是**常驻**窗口，AudioContext 一直活着；
  //   通知窗是弹一下就关的，每次都要重建音频上下文。
  //
  // name: 'reminder'（倒计时到点）| 'done'（待办完成）| 'hourly'（整点报时）
  onSfx: (cb) => {
    ipcRenderer.on('pet:sfx', (_e, name, opts) => cb(name, opts));
  },
  // v2.10.0 自定义提示音：主进程把三个音频文件的字节（base64）推过来，
  // 渲染层解码成 AudioBuffer 缓存，之后到点直接放 buffer。
  onSfxSounds: (cb) => {
    ipcRenderer.on('pet:sfx-sounds', (_e, payload) => cb(payload));
  },
  onSfxStop: (cb) => {
    ipcRenderer.on('pet:sfx-stop', () => cb());
  },
  onSfxVolume: (cb) => {
    ipcRenderer.on('pet:sfx-volume', (_e, value) => cb(value));
  },
  // 试听播完（或用户停止）回报主进程，好把面板上的「停止」切回「试听」
  sfxEnded: () => ipcRenderer.send('pet:sfx-ended'),

  // 把 models/ 下的相对路径转成自定义协议地址
  assetUrl: (relPath) =>
    'pet://local/' + String(relPath).split('/').map(encodeURIComponent).join('/'),
});
