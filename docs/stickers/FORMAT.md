---
status: active
version: 0.1.0
stage: S0
summary: "了解清单、素材约束、包格式和兼容性检查。"
---

# 贴纸源工程与分发格式

第一次制作请从[创建工程和调试](AUTHORING.md)开始。作品目录名是稳定的包 ID，展示标题和版本都可以在清单里修改。换目录名会改变订阅指向。每张贴纸的 ID 在包内唯一。

```text
paper/
  manifest.json
  CREDITS.md
  json/bounce.json
  thumbs/bounce.svg
```

```json
{
  "version": "1.0.0",
  "title": "纸上运动",
  "groups": ["基础"],
  "primary": ["bounce"],
  "items": [
    { "id": "bounce", "group": 0, "name": "弹跳" }
  ]
}
```

## 清单和素材

| 项目 | 要求 |
| --- | --- |
| 包与条目 ID | 1 至 63 个小写英文字母、数字或连字符，以字母或数字开头。文件名大小写一致。使用跨平台可用的文件名 |
| version | 三段十进制数字，每段 1 至 5 位。交付新版时由作者更新 |
| title、groups、name | 名称非空，最多 80 个 UTF-16 码元。分组名唯一，每组至少一张。条目用从 0 开始的整数指定分组 |
| primary | 1 至 8 个互不重复的现有条目 ID，按放映室和宿主展示顺序排列 |
| items | 1 至 512 张。`symbol` 可省略，此时文字占位为方括号包住的名称。填写时为一个完整的 emoji 字素。名称、占位均可重复 |
| json | 独立矢量 Lottie，512 × 512，60 fps，`ip = 0`，`op` 为 1 至 180 的整数。空 `assets`，1 至 512 个形状图层。禁止外部引用、表达式、字体和效果。精简后的 JSON 不超过 1 MiB，TGS 不超过 64 KiB |
| thumbs | 有透明背景的 SVG，不能包含脚本、嵌入图片或外部链接。生成 160 × 160 WebP 和 24 × 24 位轮廓。透明度达到 64 的像素计入轮廓，轮廓不能全空或全满 |
| CREDITS.md | 写明作者、素材来源、许可链接、修改和分发条件。未确定授权的素材须在分发前处理 |

源文件使用 UTF-8。工具只读取清单指定的普通文件，单个源文件上限 8 MiB。归档中的每个文件须符合存储式 ZIP 读取器的 1200 KiB 上限。导出工具留下的 `frames`、`bytes` 等附加字段不会决定帧数或体积。放映室以实际压缩字节和解压数据为准。

增加一张时先放好同名 JSON 和 SVG，再向清单追加条目。删除时先调整清单、精选项和分组，再清理源文件。保留一份源工程供后续编辑，WebP 封面无法还原 SVG 源文件。

## 三种交付内容

```mermaid
flowchart LR
    Source[源工程] --> Compiler[单包编译器]
    Compiler --> Pack[按摘要命名的 ccpack]
    Compiler --> Live[热更新放映室]
    Pack --> Review[离线预览目录]
    Pack --> Reader[格式检查]
    Compiler --> Builtin[内置包索引]
    Builtin --> Host[宿主目录]
```

作者协作交换源工程，审阅动画可发送离线预览目录，交付作品使用单个 `.ccpack`。源目录与工具分别维护，作品不执行安装脚本。播放所需的网页和 lottie-web 仅出现在预览目录，放映室从归档中的 TGS 和 WebP 显示动画与封面。

[单包编译器](../../dev/sticker-kit/compiler.mjs)按清单压缩动画、回读比对、生成封面与轮廓。仅含原贴纸时写入格式 1，有回应素材时写入[格式 2](REACTIONS.md)，也可用 `build-legacy` 导出格式 1。每份 `.ccpack` 是仅存储模式 ZIP，最多 32 MiB。根目录含 `manifest.json`、`CREDITS.md` 和逐张的 `<id>.tgs`、`<id>.webp`。归档清单由源清单派生，另有包 ID、格式号、资源的 SHA-256 以及 Base64 轮廓。归档自身的 SHA-256 决定文件名。发布时同时记录摘要，接收方可对照可信发布渠道确认字节一致。

[共享格式检查](../../packages/shared/src/sticker-format.ts)和[存储式 ZIP 读取器](../../packages/shared/src/stored-zip.ts)由工具和宿主共同使用。读取时核对清单、文件数量、摘要和动画结构，不把归档内文件名解压到磁盘。通过检查只证明符合这些约束。素材授权、发布者身份、动画实际观感仍需独立确认。

内置构建在单包结果之外维护索引。单独运行 `build` 不会更新宿主索引，旧包、已安装记录和历史消息保持原状。当前未开放用户导入、管理端上架、市场发布或审核。准备社区分发时可先提供独立制品和摘要，避免把工具或源工程打进聊天端。

---

[回应环绕与中心动画](REACTIONS.md) · [从第一张贴纸开始](AUTHORING.md)
