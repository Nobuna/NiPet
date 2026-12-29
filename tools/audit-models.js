'use strict';

/**
 * 离线体检 models/spine 下的每个模型：能不能被 spine runtime 解析成 SkeletonData。
 *
 * 为什么要单独干这件事：渲染端加载失败时只会打一行日志然后回退到内置橘猫，
 * 表面上看不出哪几个模型是坏的。模型多了以后（一百多个）根本没法一个个点着试。
 *
 * 用的是和渲染端同一份 iife runtime，所以报的错和实际运行时的错完全一致，
 * 比如 "Region not found in atlas: acc_12" —— 骨架引用了 atlas 里不存在的区域。
 *
 *   node tools/audit-models.js
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const MODELS = path.join(ROOT, 'models');

const IIFE = {
  41: 'node_modules/spine-canvas-41/dist/iife/spine-canvas.min.js',
  43: 'node_modules/@esotericsoftware/spine-canvas/dist/iife/spine-canvas.min.js',
};

const cache = {};

/** 把 iife 包进函数作用域单独取一份命名空间，和渲染端的加载方式一致 */
function loadRuntime(ver) {
  if (cache[ver]) return cache[ver];
  const file = path.join(ROOT, IIFE[ver]);
  const code = fs.readFileSync(file, 'utf8');
  const ns = new Function(`${code}\n;return spine;`)();
  if (!ns) throw new Error('运行时没有导出 spine 命名空间: ' + file);
  cache[ver] = ns;
  return ns;
}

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
    const m = buf.subarray(0, n).toString('latin1').match(/(\d+\.\d+\.\d+)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

function runtimeFor(version) {
  if (!version) return 43;
  const [maj, min] = version.split('.').map((x) => parseInt(x, 10));
  if (Number.isNaN(maj)) return 43;
  return maj > 4 || (maj === 4 && min >= 2) ? 43 : 41;
}

/** 只需要一个占位的 Texture，解析 atlas 区域名用不到真实像素 */
function fakeTexture() {
  const img = { width: 2048, height: 2048, getContext: () => ({}) };
  return {
    getImage: () => img,
    setFilters() {},
    setWraps() {},
    dispose() {},
  };
}

function tryLoad(file, atlasFile, stripBom) {
  const ver = runtimeFor(readSpineVersion(file));
  const spine = loadRuntime(ver);

  let atlasText = fs.readFileSync(path.join(ROOT, atlasFile), 'utf8');
  const hadBom = atlasText.charCodeAt(0) === 0xfeff;
  if (stripBom) atlasText = atlasText.replace(/^\uFEFF/, '');

  const atlas = new spine.TextureAtlas(atlasText, fakeTexture);
  // 4.1 的 TextureAtlas 构造时不会去调纹理加载器，得自己把每页贴上图（渲染端也是这么做的）
  for (const page of atlas.pages) {
    if (!page.texture) page.setTexture(fakeTexture());
  }
  const loader = new spine.AtlasAttachmentLoader(atlas);

  let data;
  if (/\.json$/i.test(file)) {
    const json = JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
    data = new spine.SkeletonJson(loader).readSkeletonData(json);
  } else {
    const bytes = new Uint8Array(fs.readFileSync(path.join(ROOT, file)));
    data = new spine.SkeletonBinary(loader).readSkeletonData(bytes);
  }

  return {
    version: ver,
    hadBom,
    bones: data.bones.length,
    slots: data.slots.length,
    skins: data.skins.length,
    animations: data.animations.length,
    width: data.width,
    height: data.height,
  };
}

function main() {
  const { scanAll } = require(path.join(ROOT, 'src/main/modelScanner.js'));
  const models = scanAll(MODELS, ROOT);
  const spineModels = models.filter((m) => m.type === 'spine');

  const ok = [];       // 原样就能加载
  const bomOnly = [];  // 仅因为 atlas 带 BOM 才失败
  const bad = [];      // 去掉 BOM 依然失败 → 素材本身有问题

  for (const m of spineModels) {
    let firstErr = null;
    try {
      ok.push(Object.assign({ m }, tryLoad(m.file, m.atlas, false)));
      continue;
    } catch (err) {
      firstErr = (err && err.message) || String(err);
    }

    let clean = null;
    try {
      clean = tryLoad(m.file, m.atlas, true);
    } catch (err) {
      bad.push({ m, err: (err && err.message) || String(err), firstErr });
      continue;
    }
    bomOnly.push(Object.assign({ m }, clean, { firstErr }));
  }

  console.log(`共 ${spineModels.length} 个 Spine 模型：`);
  console.log(`  原样可加载   ${ok.length}`);
  console.log(`  仅 BOM 问题  ${bomOnly.length}`);
  console.log(`  素材真有问题 ${bad.length}`);

  const usable = ok.length + bomOnly.length;
  console.log(`  → 修掉 BOM 解析后可用 ${usable} 个`);

  if (ok.length) {
    const byVer = {};
    for (const r of ok) byVer[r.version] = (byVer[r.version] || 0) + 1;
    console.log('  原样可用模型运行时分布: ' + JSON.stringify(byVer));
  }

  if (bomOnly.length) {
    console.log('\n仅 BOM 问题（atlas 首字节带 EF BB BF，第一页名被读成 "\\uFEFFxxx.png"，区域名整体错位）：');
    for (const b of bomOnly.slice(0, 10)) {
      console.log('  ⚠ ' + b.m.displayName + '  —— ' + b.firstErr);
    }
    if (bomOnly.length > 10) console.log(`  …… 另外 ${bomOnly.length - 10} 个`);
  }

  if (bad.length) {
    console.log('\n素材真有问题（去掉 BOM 也报错）：');
    for (const b of bad) console.log('  ✗ ' + b.m.displayName + '  —— ' + b.err);
    const reasons = {};
    for (const b of bad) reasons[b.err] = (reasons[b.err] || 0) + 1;
    console.log('\n失败原因归类：');
    for (const [r, n] of Object.entries(reasons).sort((x, y) => y[1] - x[1])) {
      console.log(`  ${n} 个  ${r}`);
    }
  }

  const others = models.filter((m) => m.type !== 'spine');
  if (others.length) console.log(`\n另有 ${others.length} 个非 Spine 模型（未检查）`);

  process.exit(bad.length ? 2 : 0);
}

main();
