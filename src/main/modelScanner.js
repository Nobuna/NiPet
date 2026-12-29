'use strict';

const fs = require('fs');
const path = require('path');

const IMAGE_EXT = new Set(['.png', '.gif', '.webp', '.jpg', '.jpeg', '.apng']);
const MAX_DEPTH = 4;

function walk(dir, depth, visit) {
  if (depth > MAX_DEPTH) return;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name === 'node_modules') continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      walk(full, depth + 1, visit);
    } else if (e.isFile()) {
      visit(full, e.name);
    }
  }
}

function rel(root, p) {
  return path.relative(root, p).split(path.sep).join('/');
}

function scanLive2D(root, base, out) {
  const dir = path.join(root, 'live2d');
  if (!fs.existsSync(dir)) return;
  walk(dir, 0, (full, name) => {
    const lower = name.toLowerCase();
    if (!lower.endsWith('.model3.json') && !lower.endsWith('.model.json')) return;
    const parent = path.dirname(full);
    out.push({
      type: 'live2d',
      id: `live2d:${rel(root, full)}`,
      name: path.basename(name).replace(/\.model3?\.json$/i, ''),
      // 路径一律相对 base（项目根），这样渲染端拼 pet:// 时能正确定位
      file: rel(base, full),
      dir: rel(base, parent),
      runtime: lower.endsWith('.model3.json') ? 'cubism4' : 'cubism2',
    });
  });
}

/**
 * 读出 Spine 数据文件的版本号。
 * 这个值很关键：4.2 起官方改了二进制格式，4.3 的 runtime 读不了 4.1 的数据，
 * 会抛 "Bone name must not be null" 这种莫名其妙的错。必须按版本挑 runtime。
 */
function readSpineVersion(absPath) {
  try {
    if (/\.json$/i.test(absPath)) {
      const obj = JSON.parse(fs.readFileSync(absPath, 'utf8'));
      return (obj.skeleton && obj.skeleton.spine) || null;
    }
    const fd = fs.openSync(absPath, 'r');
    const buf = Buffer.alloc(160);
    const n = fs.readSync(fd, buf, 0, 160, 0);
    fs.closeSync(fd);
    const head = buf.subarray(0, n).toString('latin1');
    const m = head.match(/(\d+\.\d+\.\d+)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function spineRuntimeFor(version) {
  if (!version) return '43';
  const [maj, min] = version.split('.').map((x) => parseInt(x, 10));
  if (Number.isNaN(maj)) return '43';
  // 4.2 及以上用 4.3 runtime，其余（3.8 / 4.0 / 4.1）用 4.1 runtime
  return maj > 4 || (maj === 4 && min >= 2) ? '43' : '41';
}

/**
 * 把「文件/文件夹的名字」整理成能吃的样子。
 *
 * spine 素材大多是从游戏里导出来的，名字长得像 `c170_04_cover_00_Spine38_20261102_162331_30a1d6`：
 * 一串代码 + 时间戳 + 哈希。整串塞进菜单没法看，
 * 所以这里做两件事：去掉哈希/时间戳尾巴，把下划线换成空格。
 */
function humanize(raw) {
  let s = String(raw || '');
  // 尾巴上的 `_20261102_162331_30a1d6` 这种导出痕迹（日期 + 时间 + 短哈希）
  s = s.replace(/_\d{8}_\d{6}_[0-9a-f]{6,}$/i, '');
  // 单独的 8 位日期 / 6 位以上哈希尾巴
  s = s.replace(/_\d{8}$/, '').replace(/_[0-9a-f]{8,}$/i, '');
  s = s.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s || raw;
}

function scanSpine(root, base, out) {
  const dir = path.join(root, 'spine');
  if (!fs.existsSync(dir)) return;
  const spineRoot = dir;
  walk(dir, 0, (full, name) => {
    const lower = name.toLowerCase();
    const isData = lower.endsWith('.json') || lower.endsWith('.skel');
    if (!isData) return;
    // atlas 可能和 json 同名，也可能叫 skeleton.atlas
    const parent = path.dirname(full);
    let atlasName = null;
    const sibling = path.join(parent, name.replace(/\.(json|skel)$/i, '.atlas'));
    if (fs.existsSync(sibling)) {
      atlasName = path.basename(sibling);
    } else {
      const found = fs.readdirSync(parent).find((f) => f.toLowerCase().endsWith('.atlas'));
      if (found) atlasName = found;
    }
    if (!atlasName) return; // 没有 atlas 无法渲染

    const version = readSpineVersion(full);
    // ---- 显示名：用「角色文件夹名」，不是那一串代码文件名 ----
    //
    // 素材的文件名是导出的代码名（改不了，改了就加载不了），
    // 但**文件夹**是可以改的 —— 用户把 `c170_04/` 改成 `初音未来/`，
    // 菜单里就该显示 `初音未来`。
    //
    // spine/<角色>/<变体...>/<文件>.skel 的层次约定：
    //   spineRoot 下面**第一层目录** = 角色（用户在改的就是这一层）
    //   再往下的目录 = 变体（aim / cover / 战斗动作……）
    const relParts = rel(spineRoot, full).split('/'); // ['c010','aim','c010_aim_00.skel']
    const folderParts = relParts.slice(0, -1);        // ['c010','aim']
    const fileBase = path.basename(name).replace(/\.(json|skel)$/i, '');
    const character = folderParts[0] || null;
    const variantParts = folderParts.slice(1);

    // 变体名：先去掉"角色名"这个前缀（`c010_cover_00` → `cover_00`），
    // 再走一遍人类化，免得菜单里出现 `c010 c010 cover 00` 这种废话。
    let variant = variantParts.join(' ');
    if (variant && character && variant.toLowerCase().startsWith(character.toLowerCase())) {
      variant = variant.slice(character.length).replace(/^[ _-]+/, '');
    }
    // 模型文件直接躺在角色目录里（最常见）→ 没有变体
    variant = variant ? humanize(variant) : '';

    // 目录里塞了多个模型文件时，光靠文件夹名分不开，补上文件后缀
    const displayName = character
      ? (variant ? `${character} · ${variant}` : character)
      : fileBase;

    out.push({
      type: 'spine',
      id: `spine:${rel(root, full)}`,
      name: fileBase,
      // ★ 菜单里显示的名字：角色文件夹名（用户会把代码名改成真实名字）
      displayName,
      // 分组用：同一个 character 的所有变体归到一个子菜单里
      character: character || null,
      characterLabel: character || fileBase,
      variant,
      // 菜单里显示相对 spine/ 的路径，方便区分同一套模型的多个变体
      pathLabel: rel(spineRoot, full).replace(/\.(json|skel)$/i, ''),
      file: rel(base, full),
      atlas: rel(base, path.join(parent, atlasName)),
      dir: rel(base, parent),
      binary: lower.endsWith('.skel'),
      version: version || null,
      runtime: spineRuntimeFor(version),
    });
  });
}

function scanImages(root, base, out) {
  const dir = path.join(root, 'images');
  if (!fs.existsSync(dir)) return;

  // 先按目录分组，识别「序列帧文件夹」
  const byDir = new Map();
  walk(dir, 0, (full) => {
    if (!IMAGE_EXT.has(path.extname(full).toLowerCase())) return;
    const parent = path.dirname(full);
    if (!byDir.has(parent)) byDir.set(parent, []);
    byDir.get(parent).push(full);
  });

  for (const [dirPath, files] of byDir) {
    const sorted = files.slice().sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    const numeric = sorted.every((f) => /^\d+\.\w+$/.test(path.basename(f)));
    const onlyPng = sorted.every((f) => /\.(png|apng)$/i.test(f));

    // 纯数字命名的多张 PNG → 序列帧动图
    if (sorted.length >= 2 && numeric && onlyPng) {
      out.push({
        type: 'sequence',
        id: `sequence:${rel(root, dirPath)}`,
        name: path.basename(dirPath),
        dir: rel(base, dirPath),
        frames: sorted.map((f) => rel(base, f)),
      });
      continue;
    }

    // 否则每个文件独立成一个静态模型
    for (const f of sorted) {
      out.push({
        type: 'image',
        id: `image:${rel(root, f)}`,
        name: path.basename(f).replace(/\.[^.]+$/, ''),
        file: rel(base, f),
      });
    }
  }
}

function scanAll(modelsRoot, urlBase) {
  // urlBase 是模型路径的基准（项目根），渲染端用 pet://local/<相对路径> 取文件
  const base = urlBase || path.dirname(modelsRoot);

  // 确保目录存在，方便用户直接往里丢文件
  for (const sub of ['live2d', 'spine', 'images']) {
    try {
      fs.mkdirSync(path.join(modelsRoot, sub), { recursive: true });
    } catch {
      /* ignore */
    }
  }

  const out = [];
  scanLive2D(modelsRoot, base, out);
  scanSpine(modelsRoot, base, out);
  scanImages(modelsRoot, base, out);
  return out;
}

module.exports = { scanAll };
