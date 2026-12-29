# vendor/ — Live2D 运行时

这个目录用来放 **Live2D Cubism Core**。

## 为什么需要手动放

`live2dcubismcore.min.js` 是 Live2D 公司的专有运行时，授权条款不允许随第三方软件分发，
所以它不在 npm 依赖里，也不能打包进这个项目。

好消息是：**只有用 Live2D 模型时才需要它**。内置角色、图片、Spine 都不受影响。

## 怎么获取

1. 打开 <https://www.live2d.com/en/sdk/download/web/>
2. 下载 **Cubism SDK for Web**
3. 解压后找到 `Core/live2dcubismcore.min.js`
4. 把它复制到本目录，最终路径是：

```
vendor/live2dcubismcore.min.js
```

放好后重启桌宠，右键菜单里选中 Live2D 模型即可。

## Cubism 2 的老模型

如果你要用的是 Cubism 2 时代的模型（`.model.json`），还需要 `live2d.min.js`：

```
vendor/live2d.min.js
```

这个文件来自 Live2D 的旧版 SDK（`CubismSdkForWeb-2.x`），现在官方已不再提供，
可以从旧版 SDK 压缩包里找到。

## 许可提醒

- **Live2D Cubism Core** — 遵循 Live2D 的授权协议，个人使用免费，商用有营收门槛，详见官网。
- **Live2D 模型** — 模型自带使用条款（尤其是官方示例模型），二次分发前请确认授权。
