'use strict';

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

const DEFAULTS = {
  // 强调色：amber | blue | teal | violet。
  //
  // ★ v2.9.5 只换**强调色这一组**，材质 / 正文 / 圆角仍是 v2.9.4 的
  //   待办面板基准 —— 不做明暗双主题，免得六个窗口的深卡片各说各话。
  // 取值由主进程白名单校验；配置里写了个不认识的词就退回 amber，
  // 不会让界面落到一个没人定义过 data-theme 的状态。
  theme: 'amber',
  // 外观材质：dark | acrylic | glass。
  //
  // ★ v2.9.6 起材质和强调色是**两个正交维度**（3 × 4 = 12 种）：
  //   dark     = v2.9.4 那套深卡片，原样保留，老用户升级后不会变样；
  //   acrylic  = 浅色磨砂亚克力（视觉模拟，不是系统 DWM 模糊）；
  //   glass    = 苹果「液态玻璃」风格：高透 + 镜面亮边 + 折射渐变。
  // 六个窗口全是 transparent:true，系统级亚克力会画出矩形不透明底板、
  // 破坏圆角卡片和桌宠的透明悬浮区，所以三套一律用纯 CSS 实现。
  // 取值同样由主进程白名单校验，不认识的词退回 dark。
  surface: 'dark',
  // 当前选中的模型；null 表示使用内置角色
  model: null,
  // 角色缩放
  scale: 1,
  // 窗口透明度
  opacity: 1,
  // 是否始终置顶
  alwaysOnTop: true,
  // 静音：**只管音效**（提示音、到点铃声）。
  //
  // ★ v2.4.0 之前这个字段是纯摆设 —— 从 v1.x 就躺在配置里，
  //   注释写着"关闭气泡与音效"，但**没有任何代码读过它**。
  //   气泡有自己独立的 bubbleEnabled（那是两件事：
  //   气泡是"桌宠说话"，音效是"到点响一下"）。
  //   现在真正接上了：主进程派发音效前看它，渲染层也同步一份。
  //
  // 名字保留 muted 不改 —— 改字段名要写迁移逻辑，
  // 而这个字段到现在为止都是 false（默认值），改名的收益抵不上风险。
  muted: false,
  // ★ v2.10.0 自定义提示音：三种事件各自可指定自己的音频文件。
  //   值是 `sounds/` 目录下的**纯文件名**（不含路径，防 ../ 逃逸），
  //   null = 留空，自动用内置合成音。
  //   ★ 不存用户原始路径：把音乐挪走 / 删掉 / 换电脑，提示音不该跟着哑，
  //     所以导入时直接复制一份进配置目录。
  sfxCustom: { reminder: null, done: null, hourly: null },
  // 提示音音量 0~1，同时作用于内置合成音与自定义音频。
  // 默认 1 = 保持 v2.9.x 的原音量，老用户升级后听感不变。
  sfxVolume: 1,
  // ★ v2.4.0：音效的「首次询问」做过了没有。
  //   桌宠第一次带音效启动时会说一句「以后到点我响一声」，
  //   并当场放一声示例给用户听 —— 用户觉得吵就自己去菜单关掉。
  //   这个标记保证**只问一次**，不是每次启动都啰嗦一遍。
  sfxIntroDone: false,
  // 是否显示对话气泡
  bubbleEnabled: true,
  // 空闲时是否自己说话（依赖 bubbleEnabled，气泡关了自然也说不出来）
  idleTalk: true,
  // 锁定位置：锁住后拖不动，避免误碰把它挪走。点击反应和缩放照常
  locked: false,
  // 模型文件夹。null = 用默认位置（开发时是项目里的 models/，
  // 安装版是 exe 旁边的 models/）。
  //
  // ★ 为什么要能改：安装版**不打包模型**（那堆 Live2D/Spine 有 585MB，
  //   塞进安装包不现实），而很多人的模型早就躺在别处了 ——
  //   让他们在设置里指过去，比复制一份省事得多。
  modelsDir: null,
  // 窗口位置记忆
  windowPos: null,
  // 窗口尺寸（随 scale 变化）
  windowSize: { width: 380, height: 460 },
  // 点击穿透：整个窗口是否让鼠标穿过去（物理桌面在下面）
  //
  // ★ v2.5.1 之前这里只管"角色以外的透明区域" —— 角色身上仍然拦得住鼠标。
  //   用户要的是**整体**穿透：让它纯粹只是看着，一根手指都不挡。
  //   代价是开着的期间**鼠标点不到桌宠**（拖不动、右键菜单也出不来），
  //   要关掉只能走托盘菜单 —— 所以菜单项被勾上时桌宠会自己说一句提醒。
  clickThrough: true,

  // 全局热键：在**任何**程序里都生效，不用先点桌宠。
  //
  // ★ 为什么非要有：v2.5.1 把穿透改成整窗之后，桌宠有了一个死胡同 ——
  //   开着穿透时鼠标点不到它，唯一的开关是托盘图标右键菜单，
  //   而 Windows 11 经常把托盘图标收进「隐藏的图标」（本机实测就是这样，
  //   `tray.getBounds()` 返回的是那个 ^ 按钮的位置）。
  //   没有热键，"关掉穿透"这件事在界面上就彻底没了入口。
  //
  // 值的写法是 Electron 的 accelerator 语法（`Control+Alt+P`）。
  // 留空字符串 = 这一条不注册。手动改这两个字段就能换键；
  // 懒得改文件的，菜单里有「换下一组热键」循环几组预设。
  // ★ 默认键为什么不是 Ctrl+Alt+P：本机实测**已被别的软件占用**
  //   （`globalShortcut.register` 返回 false）。D / T / R 三个都实测空闲。
  //   万一你机器上又撞了，菜单里「全局热键 → 换下一组热键」轮着试，
  //   或者直接改这三个字段。
  hotkeys: {
    toggle: 'Control+Alt+D',        // 藏 / 显示（D = DeskPet）
    passThrough: 'Control+Alt+T',   // 切换「点击穿透」（T = Through）
    remind5: 'Control+Alt+R',       // N 分钟后提醒（R = Remind）
  },
  // 热键总开关。跟别的软件撞了、或者想暂时全关掉时用
  hotkeysEnabled: true,
  // `remind5` 那条热键加多少分钟
  hotkeyRemindMin: 5,
  // 有窗口全屏（全屏视频 / 游戏 / 演示）时自动让开，退出全屏再出来
  hideOnFullscreen: true,
  // 勿扰：off | work（09:00-18:00）| night（22:00-08:00）| temp（到 quietUntil 为止）
  // 勿扰期间不冒泡、不自言自语，但站姿和缩放提示照常
  quietMode: 'off',
  // 仅 quietMode === 'temp' 时有效，epoch 毫秒
  quietUntil: 0,
  // 整点报时：总开关 + 时段
  //   hourlyEnabled —— 总开关。用户要的是"能开能关"，所以开关和时段要分开：
  //                  做成一个 radio 组的话，"点已选中项"只会保持选中，
  //                  看上去就像"点不了"。
  //   hourlyChime   —— 时段：work（09:00-16:00）| evening（17:00-23:00）| all（00:00-23:00）
  hourlyEnabled: true,
  hourlyChime: 'work',
  // 定时提醒队列：[{ id, at: epoch毫秒, text: 一句话, repeat?: 规则 }]
  // 存的是绝对时间戳 —— 关机过夜再开机，提醒照样按原定时间到点。
  //
  // ★ v2.0 起 `repeat` 有值就是**重复提醒**，到点后不出队，而是把 `at` 推到下一次：
  //     { kind: 'daily' }                  每天
  //     { kind: 'weekdays' }               周一到周五
  //     { kind: 'weekly',  days: [1, 3] }  每周几（0=周日 … 6=周六，可多选）
  //     { kind: 'monthly', days: [15] }    每月几号
  //     { kind: 'every', everyMin: 30, times: 5 }
  //                                        每隔 30 分钟一轮，共 5 次（times: 0 = 不限次数）
  //                                        —— 这一档的 `at` 是"按步长算的下一次"，
  //                                        不是"几点几分"；次数用尽就直接出队
  //   几点几分不单独存，从 `at` 上读（getHours/getMinutes）—— 只有一个真相来源。
  //   老数据没有 `repeat` 字段，正好就是"一次性"，不用迁移。
  reminders: [],
  // 倒计时小胶囊的位置（**绝对坐标**，跟桌宠没有任何关系）
  //   null         → 还没摆过，第一次出现时贴着桌宠头顶，然后就定在那儿
  //   { cx, cy }   → 胶囊**中心点**的屏幕坐标
  // 存中心点而不是左上角：胶囊宽度会跟着文案变，存中心的话宽度变化时
  // 它是往两边长，不会整块往右窜。
  // ★ 用户明确要求"桌宠拖动时小胶囊不要跟着动，两个要独立" ——
  //   所以这里绝不能存"相对桌宠的偏移"。
  pillPos: null,
  // ---- 待办面板（440×560 卡片）自己的三样东西 ----
  //
  // ★ 跟桌宠那套（alwaysOnTop / locked / windowPos）**完全分开** ——
  //   桌宠是常驻的，它的置顶和锁定是全局策略；
  //   面板是临时叫出来看一眼的，"我想让它浮在最上面"和
  //   "我把它挪到顺手的地方别再动了"是两回事，捆在一起会互相别扭。
  //
  // 面板位置：左上角的绝对坐标（null = 第一次打开，用屏幕中央）
  todoPos: null,
  // 面板是否置顶。关掉之后它就是普通窗口，会被别的窗盖住 ——
  //   有时候正想把它压到编辑器底下干活。
  todoAlwaysOnTop: true,
  // 面板是否锁定位置。锁上之后头部不再能拖。
  todoLocked: false,
  // 面板尺寸：{ w, h }（DIP）。null = 还没调过，用默认的 440×560
  //
  // ★ 尺寸跟位置**分开存**：`todoPos` 是左上角，这个是宽高。
  //   合在一起存的话，改尺寸的时候得连着位置一起写，容易把两者搞混
  //   （"我明明没挪它，怎么跳了"）。
  todoSize: null,
  // 面板停手时离工作区边缘够近（12px 内）就自动贴上去。
  //
  // ★ 只做给**面板**，桌宠不吸。
  //   桌宠是"我要把它摆哪儿就摆哪儿"的东西（用户明确要求能拖出屏幕外），
  //   一吸就把那点自由拽住了；面板是"叫出来看一眼"的工具卡片，
  //   贴着边放不挡事，才是它该在的位置。
  todoSnap: true,
  // ---- 番茄钟（v2.11.0 起）----
  //
  // ★ 四个值一律**拍平成顶层标量**，不存成 { focus, break, rounds } 对象：
  //   save() 是顶层浅合并（{ ...load(), ...partial }），对象一局部更新就把
  //   其余字段全抹成 undefined，倒计时当场变 NaN。
  // ★ 这里只存**用户偏好**。当前阶段 / 剩余秒 / 第几轮是「一次会话」的运行态，
  //   只放主进程内存 —— reminderTick 每秒跑一次，写进来就是每秒一次全量写盘；
  //   而且重启桌宠也不该接着上次没跑完的 17 分钟继续跑。
  pomoFocusMin: 25,       // 专注时长（分钟）
  pomoBreakMin: 5,        // 轮间短休
  pomoLongBreakMin: 15,   // 最后一轮之后的长休
  pomoRounds: 4,          // 几轮之后收工
  // ---- 日期时钟胶囊（v2.12.0 起）----
  //
  // ★ 全部拍平顶层标量：save() 是浅合并，嵌套对象局部更新会抹掉同组字段。
  //   clockPillPos 是唯一的对象，但只在拖完那一下**整体**写，不会局部更新。
  // ★ 「现在几点」不落盘：每秒写一次配置既费盘又没意义，渲染层自己按模板算。
  clockPillEnabled: false,
  // 锁定位置：锁上之后拖动失效 + 鼠标穿透（不挡下方窗口）。解锁即可重新摆位。
  clockPillLocked: false,
  // 模板串：{yyyy}/{M}/{d}/{周}/{HH}/{mm}/{ss} 等占位符自动替换，其余按字面显示
  clockPillTemplate: '{yyyy}年{M}月{d}日 {周} {HH}:{mm}:{ss}',
  clockPillOpacity: 88,        // 背景不透明度 0~100
  clockPillFontSize: 15,       // 字号 10~40
  clockPillColor: '#eef4fb',   // 字体颜色，#RRGGBB
  clockPillPos: null,          // { cx, cy } 中心点；null = 第一次贴桌宠头顶
};

let cache = null;

function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

function load() {
  if (cache) return cache;
  try {
    const raw = fs.readFileSync(configPath(), 'utf8');
    const parsed = JSON.parse(raw);
    cache = { ...DEFAULTS, ...parsed };
    // 迁移：v1.5.0 之前用 hourlyChime='off' 表示"不报"，
    // 现在拆成了 hourlyEnabled（开关）+ hourlyChime（时段）。
    // 老配置直接读的话会一直是"关着"，所以这里补一次推导。
    if (parsed.hourlyEnabled === undefined && parsed.hourlyChime === 'off') {
      cache.hourlyEnabled = false;
    }
    if (cache.hourlyChime === 'off') cache.hourlyChime = 'work';
    // v1.6.6 起小胶囊存**绝对坐标**（pillPos），旧的"相对桌宠偏移"不再使用。
    // 不迁移是故意的：那个偏移相对的是**当时**的桌宠位置，而桌宠后来多半被挪过，
    // 换算出来的绝对坐标基本是错的（实测算到了屏幕外）。
    // 直接从缓存里删掉，免得下次 save() 又把它写回磁盘、永远清不干净。
    delete cache.pillOffset;
  } catch {
    cache = { ...DEFAULTS };
  }
  return cache;
}

function save(partial) {
  const next = { ...load(), ...partial };
  cache = next;
  try {
    fs.mkdirSync(path.dirname(configPath()), { recursive: true });
    fs.writeFileSync(configPath(), JSON.stringify(next, null, 2), 'utf8');
  } catch (err) {
    console.error('[config] 保存失败:', err.message);
  }
  return next;
}

function reset() {
  cache = { ...DEFAULTS };
  try {
    fs.unlinkSync(configPath());
  } catch {
    /* 不存在就算了 */
  }
  return cache;
}

module.exports = { load, save, reset, DEFAULTS, configPath };
