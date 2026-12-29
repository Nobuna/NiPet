# 桌宠 DeskPet

一只能在办公室一直开着的小家伙。**不养、不签到、不联网**，只安静待着，到点提醒你一下。

![预览](preview.png)

> 下载：[GitHub Releases](https://github.com/Nobuna/NiPet/releases/latest) ·
> `deskPet-setup-2.12.1.exe`（双击装，不用 Node / .NET），源码 zip 也在那儿。
> 未签名程序首次运行如遇 SmartScreen，点「更多信息 → 仍要运行」。

## 我为什么做它

市面上的桌宠越做越花哨：背包、养成、签到、商店、云同步，开个软件都要等半天。
我想要的刚好相反——**放在办公室不碍事，还能替我记着时间**：
番茄钟 25/5、到点提醒、待办清单；开会录屏一键闭嘴，全屏看视频打游戏自动让位。
剩下就四件事：待机小动作、点它有反应、右键能设置、拖动放哪儿都行。

也**故意没做**视线跟随——余光里老有东西在动，干活反而分心。

## 它怎么陪你

- **待机**：内置一只 Canvas 手绘橘猫，开箱就能用，不加载任何模型也不空。
- **提醒**：番茄钟 25/5 + 专注陪坐、整点报时、定时提醒、待办面板、日期时钟胶囊（模板串自己写）。
- **不挡事**：全屏自动让位、勿扰四档、点击穿透、全局热键、锁定位置、Ctrl+滚轮缩放。
- **换形象**：支持 Live2D / Spine / 图片（静态、GIF、序列帧）；4 种强调色 × 3 种材质。
- **只在本机**：没有账号、没有云同步，数据不上传。

## 想用 NIKKE 的 Spine

我给它做 Spine 3.8 / 4.0 / 4.1 版本自适应，其实就是为了把《胜利女神：NIKKE》的骨骼立绘放上去
（`.skel + .atlas + .png`，它不是 Live2D）。素材**不随软件打包**，去开源数据源自己取：

- 来源说明（路线 A · 社区 Nikke-db CDN）：https://github.com/CatToCat/live2d-game-artifact-gallery/blob/main/nikke/DATASOURCE.md
- 社区数据源项目：https://github.com/Nikke-db/Nikke-db.github.io

> 版权归 **SHIFT UP / Level Infinite** 所有，仅供个人学习研究，请勿商用或公开再分发；
> Spine Runtime 亦要求使用者自行持有 Spine Editor 许可证。

## 上手

装完双击桌面「桌宠」就行，没有任务栏图标，一切在它身上**右键**。
源码运行：`npm install && npm start`，或双击 `启动桌宠.bat`。

想放模型：丢进 `{安装目录}\models\`，或在设置里「换位置…」指到已有目录，然后右键 →「重新扫描模型」。

## 更多

- [详细手册](docs/详细手册.md) —— 每个开关、自检命令、踩坑记录都在这儿
- [更新日志](CHANGELOG.md) · [路线图](docs/ROADMAP-2.0.md)

MIT © 2026 KEVIN
