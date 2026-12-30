<!--
status: active
version: 0.1.0
stage: S0
summary: "制作中心与环绕素材，核对回退行为和播放时序。"
-->

# 回应环绕与中心动画

> **现行**（版本 `0.1.0`，阶段 S0）
>
> 中心动画和环绕动画共用时间轴，结束时间可以不同。中心先结束就保持停姿，环绕先结束就让中心继续。`restFrame` 从零计数，取自实际使用的中心动画，不能拿环绕的末帧替代。
>
> 2026-12-30 加入的轨道预览（[`88e7365`](https://github.com/kanadex/closechat/commit/88e7365a58bc17f71484fca491c665392ab4c9bf)）按专属环绕、包级兜底、内置星屑的顺序选择效果。缺少可选文件可以回退，文件损坏应修复后再制包。预览只验证作品呈现，消息触发与计数同步由宿主处理。

Telegram 在 [availableReaction](https://core.telegram.org/constructor/availableReaction) 中把点击已有回应的中心图形与环绕特效称为 `center_icon`、`around_animation`。首次激活另有 `activate_animation` 和 `effect_animation`。通用特效见 [Message reactions](https://core.telegram.org/api/reactions)。这里采用「回应环绕动画」一词，简称「环绕」。以下格式与时钟是本 SDK 的实现约定。

## 一张贴纸的素材

```text
paper/
  manifest.json
  CREDITS.md
  json/bounce.json
  thumbs/bounce.svg
  around/bounce.json
  around/_default.json
  center/bounce.json
```

最后三项分别为可选的专属环绕、包级兜底、作者专门制作的中心动画。只放其中任意一项也可以。文件名沿用清单条目 ID，大小写须完全一致。作品源里用 Lottie JSON，编译后是 gzip TGS。与原片共用 [格式约束](FORMAT.md)，512 × 512，60 fps，最多 180 帧，压缩前精简 JSON ≤ 1 MiB，压缩后 ≤ 64 KiB，独立形状层。每张环绕应在首尾透明，中心留空。环绕由宿主单次触发。无须把原贴纸复制进环绕。

默认选择顺序为专属环绕、包级兜底、SDK 内置星屑。删除专属文件即回退，拼错 ID 或写入错误动画会报出问题文件。文件监听线程在编辑后合并短时连续保存，按内容摘要复用未变素材。编译失败时页面保留上次成功的快照，修复文件即可恢复。切换贴纸时清除手动选择的通用对照模式。

## 尾帧由中心决定

原动画可能故意出画。一次回应有两条同步轨道和一个稳定停姿。外层先消失就让中心继续，中心先结束就保持定格。移动端重新绘制、调速、逐帧和进度拖动都按同一条时间轴求值。

清单条目可选填 `restFrame`，**从 0 开始**，必须在所用中心 TGS 内。这里选择第 180 帧的清晰姿势。

```json
{ "id": "1f914", "symbol": "🤔", "name": "思考", "group": 3, "restFrame": 179 }
```

若提供 `center/<id>.json` 就播放作者的独立中心动画，未指定停姿时保持其最后一帧。其他情况直接播完整原贴纸，未指定停姿时回到第 0 帧。当前随附的 215 张全部使用原片。

```js
const rest = item.restFrame ?? (item.center ? center.op - 1 : 0)
const end = Math.max(center.op, around.op)
function sample(t) {
  if (t < around.op) showAround(t)
  else hideAround()
  showCenter(t < center.op ? t : rest)
  if (t >= end) stopClock()
}
```

`op` 是排他上界。放映室提供 `0 … end` 共 `end + 1` 个可定位位置，最后一个只提交停姿，编码文件的长度保持不变。不要把环绕的最后一帧当成中心帧或从中间截断中心。宿主可在结束后释放环绕实例并缓存稳定姿势，列表占位可使用封面。关闭动效时可直接显示该停姿。

## 归档约定

源工程只有原贴纸时仍写格式 1。加入环绕、中心或停姿配置会写格式 2。两种格式都能在本工具中读取。旧宿主用 `build-legacy` 跳过扩展资源与字段，保留原贴纸、封面和署名。

| 清单字段 | 归档条目 | 用途 |
| --- | --- | --- |
| `item.original` | `<id>.tgs` | 原动画摘要 |
| `item.preview` | `<id>.webp` | 封面摘要 |
| `manifest.aroundDefault` | `defaults/around.tgs` | 格式 2 必有，来自包内定义或 SDK 内置文件 |
| `item.around` | `around/<id>.tgs` | 可选专属动画摘要 |
| `item.center` | `center/<id>.tgs` | 可选独立中心摘要 |
| `item.restFrame` | 无额外文件 | 只影响停止姿势的整数 |

归档使用原存储式 ZIP，最多 32 MiB、2051 项。摘要按文件原始字节计算 SHA-256。读取时逐项核对摘要、数量、动画约束和停姿范围。文件夹名 `defaults` 避免与名为 `around` 的原贴纸冲突。格式 1 的通用效果由放映室提供，归档中没有附加数据。

## 开发与宿主接入

开发模式由同一编译器输出完整快照，通过 SSE 更新清单。离线模式把同一批 TGS 字节写成 data URL。两者都用 DecompressionStream 与 lottie-web light SVG 播放。画面中原贴纸画板占短边 34%，透明环绕画板占满短边，二者中心重合。

接入端可用 `readArchive(bytes)` 的 `assets`。按 `item.id` 取条目，中心用 `asset.center`，已回退到原片。外圈用 `asset.around`，格式 2 已回退到包内通用。格式 1 若无环绕可用宿主通用资源。是否有专属可直接检查 `item.around`。CloseChat 在目录中提供中心与环绕的资源引用，播放时沿用贴纸的设备授权和媒体缓存。其他宿主可使用自己的加载器。用户快速切换时取消上一条轨道对界面的写入。

主仓库的 `tests/s0/sticker-kit.test.ts` 使用临时工程核对格式兼容、轨道回退、摘要与定格范围。`scripts/check-sticker-kit.mjs` 在浏览器中验证放映室、修改后恢复与离线回读。独立工具包的使用者可以用同一作品分别构建和离线打开，核对主片、中心、环绕和最终停姿。

---

[从第一张贴纸开始](AUTHORING.md)　[贴纸源工程与分发格式](FORMAT.md)
