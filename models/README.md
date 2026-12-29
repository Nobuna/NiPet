# models/ — 放模型的地方

三种模型分别放在三个子目录里，放好后 **右键桌宠 → 重新扫描模型**（或重启）就会出现。

```
models/
  live2d/     Live2D 模型（Cubism 2 / 4）
  spine/      Spine 骨骼动画
  images/     静态图 / GIF / 序列帧
```

---

## 1. Live2D → `models/live2d/`

把一个完整模型文件夹整体丢进来，结构大致是：

```
models/live2d/haru/
  haru.model3.json      ← 入口文件
  haru.moc3
  haru.physics3.json
  haru.pose3.json
  haru.4096/
    texture_00.png
    texture_01.png
```

只要 `*.model3.json` 在，就会被自动识别（支持最多 4 层子目录）。

> ⚠️ 需要先准备 `vendor/live2dcubismcore.min.js`，见 [vendor/README.md](../vendor/README.md)。

---

## 2. Spine → `models/spine/`

需要 **数据文件 + atlas + 贴图** 三样齐全：

```
models/spine/mycat/
  mycat.json        ← 或 mycat.skel（二进制）
  mycat.atlas
  mycat.png
```

- `.json` 和 `.skel` 都支持
- atlas 必须和数据文件在**同一个目录**
- 贴图路径按 atlas 里写的相对路径来，别改
- **版本自动识别**：程序会读文件头里的版本号，4.2 及以上用 4.3 运行时，
  3.8 / 4.0 / 4.1 用 4.1 运行时，不需要你手动选
- 同一个模型的多套动作（比如站立 / 瞄准 / 换装）分目录放就行

### ★ 菜单里显示的是「文件夹名」，不是文件名

从游戏里导出来的素材，文件名基本是代码名（`c170_04_00.skel`），
**改名就加载不了**。所以菜单**不读文件名**，读的是**文件夹名**：

```
models/spine/
  初音未来/              ← 菜单里显示「初音未来」
    c170_04_00.skel        （文件名保持原样，不要动）
    c170_04_00.atlas
    c170_04.png
    aim/                 ← 子目录 = 变体，菜单里显示「初音未来 · aim」
      c170_04_aim_00.skel
    cover/               ← 「初音未来 · cover」
      c170_04_cover_00.skel
```

改完文件夹名，**右键桌宠 → 重新扫描模型**即可，不用重启。

- 一个角色有多个变体时，菜单里收成**一条**，点开是子菜单（主体 / aim / cover…），
  不用在一百多行里翻
- 排序按文件夹名，`c10` 会排在 `c9` 后面（按数字比，不是按字符比）
- 名字里的导出痕迹（`_20261102_162331_30a1d6` 这种时间戳+哈希）会自动去掉

> 已经选中的模型，文件夹改名后**不会丢**：程序会用「去掉角色文件夹之后的路径尾巴」
> 重新匹配一次，接上了会自动更新存档（日志里有一行 `[model] 文件夹改过名，自动接上`）。
> 只有**唯一命中**才会改，配不上就保持原样 —— 不会把你的角色猜成别的。

> ⚠️ Spine Runtime 的授权要求「每个使用者自行持有 Spine Editor 许可证」，
> 个人测试没问题，商用前请确认授权。

### NIKKE Spine 素材来源（个人学习研究）

本软件支持《胜利女神：NIKKE》的 Spine 骨骼立绘（`.skel + .atlas + .png`，非 Live2D）。
素材**不随软件分发**，需要自行从公开数据源获取：

- GitHub 开源项目的数据源说明（路线 A · 社区 Nikke-db CDN）：
  https://github.com/CatToCat/live2d-game-artifact-gallery/blob/main/nikke/DATASOURCE.md
- 社区数据源项目：https://github.com/Nikke-db/Nikke-db.github.io
- CDN：`https://nikke-db-legacy.pages.dev/l2d`（按角色 id 取 `fb` / `cover` / `aim` 三姿态）

下载后把 `.skel` / `.atlas` / `.png` 三件套放在同一目录，按上面的「文件夹名 = 菜单名」规则命名即可。

> **版权声明**：NIKKE 的 Spine 立绘 / 模型版权归 **SHIFT UP / Level Infinite** 所有，
> 上述数据源仅供个人学习研究，**请勿商用或公开再分发**。

---

## 3. 图片 → `models/images/`

三种玩法：

| 类型 | 放法 | 说明 |
|---|---|---|
| 静态图 | `models/images/cat.png` | 一张 PNG（建议带透明背景），程序会给它补呼吸和弹跳 |
| 动图 | `models/images/cat.gif` | GIF 直接循环播放 |
| 序列帧 | `models/images/cat/001.png`、`002.png`… | 文件夹内**纯数字命名**的多张 PNG，按 12 fps 播放 |

建议尺寸 **400×400 到 800×800**，透明背景 PNG，角色脚底贴着图片下边缘
（程序会把图片底边对齐到桌面底部）。

---

## 小提示

- 文件名可以用中文，程序能正常读取
- 模型不合适时右键换回「内置角色」即可
- 改完文件不用重启，右键 → 重新扫描模型
