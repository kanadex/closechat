<!--
status: active
version: 0.1.0
stage: S0
summary: "创建贴纸工程，预览、构建并排查首个贴纸包。"
-->

# 从第一张贴纸开始

> **现行**（版本 `0.1.0`，阶段 S0）
>
> 制作贴纸集可以单独使用 `closechat-sticker-kit`，无需启动聊天服务。工具和作品分目录保存，清单、署名、动画与透明封面随作品管理。工具要求 Node.js 22.18 以上且低于 25，推荐使用 24。
>
> 2026-12-27 加入的放映室和制包工具（[`6d50d34`](https://github.com/kanadex/closechat/commit/6d50d340d629396646f9df2648f87e1f0c8caacf)）能分别检查源工程与生成的 `.ccpack`。发布前还要从归档核对包 ID、封面、署名和授权。离线预览与安装包如何选用见[交付格式](FORMAT.md)。

制作贴纸周围的一次性动效，参见[回应环绕与中心动画](REACTIONS.md)。已有贴纸集可以从一张开始添加，放映室也能预览通用效果。

贴纸集可以放在自己的 Git 仓库里。把开发工具和作品放在相邻目录，升级工具时只换工具目录。作品由一份清单、一份署名说明、逐张动画和透明封面组成。交付时按用途选择 [源工程、离线预览或贴纸包](FORMAT.md)。

## 独立开发

在仓库的 CI 运行记录中下载名为 `closechat-sticker-kit` 的构件并解开外层归档，或直接取得维护者导出的 `closechat-sticker-kit.zip`，解压后进入含 `START.md` 的目录。需要 Node.js 22.18 以上且低于 25，推荐 Node.js 24 和 pnpm 10.24.0。首次安装需要从软件源下载依赖。工具使用本机的 sharp 生成 WebP，跨系统时在目标机器重新安装依赖。

以下命令在 PowerShell 7 和 Linux 终端通用。逐条执行，某一步失败时先处理终端报错。

```sh
pnpm install --frozen-lockfile
pnpm run init ../paper
pnpm run dev ../paper
```

`paper` 是示例包 ID，可换成自己的名称。`init` 只创建新目录，包含一张会弹跳的圆球。已有作品从第三条开始。整个过程无须克隆 CloseChat、准备数据库或登录聊天账号。

打开终端打印的 `http://127.0.0.1:<端口>/`。系统为本次预览分配一个空闲端口，按 Ctrl+C 即可结束。希望保留同一个书签时可自行指定空闲端口，例如 `pnpm run dev ../paper --port 4178`。开发服务只接受本机回环地址。多个包可以各自启动一次，互不占用宿主的聊天和管理端口。

### 检查一次修改

1. 在放映室暂停，按左右方向键或拖动时间轴查看落地前后的帧。用背景按钮切换暖色、透明格、深色和白色，检查透明边缘。系统启用减少动态效果时，初次打开需要手动点播放。
2. 把 `../paper/manifest.json` 中的「弹跳」改成「小球」，保存后观察标题和快速预览。修改 `json/bounce.json` 中的填充颜色，只会改变动画。再修改 `thumbs/bounce.svg` 的填充颜色，核对网格内的静态封面。
3. 将动画的 `op` 暂时改成 181。放映室会指出文件名，保留上次有效画面并暂停整包下载。改回 60 后应自动恢复。同一张贴纸保留当前帧和播放状态，缩短动画后帧号最多到新的末帧。移除当前条目后会选中新的第一张精选贴纸。
4. 用 `#bounce` 直达单张。按名称、分组、ID 或表情搜索，鼠标停在另一张封面上可短暂预览。主画面播放的是包内 TGS。下载的 JSON 为该 TGS 解压后的内容，源文件里的缩进会被移除。

### 检查、打包与离线送审

在工具目录另开一个终端。下面的 `--out` 指向工具目录旁的输出位置。首次执行时 `paper-review` 须为尚不存在的目录。

```sh
pnpm run check ../paper
pnpm run build ../paper --out ../packs
pnpm run preview ../paper --out ../paper-review
```

- `check` 完整编译并回读归档，仅报告结果。`build` 另写入 `<SHA-256>.ccpack`。成功时两条命令均打印包 ID、版本、张数和摘要。提交前把示例署名改为作品实际来源和许可。
- `preview` 生成可拷贝的静态目录。双击 `index.html` 即可离线播放，不需要 Node.js 或端口。发送时保留整个目录，其中有可下载的贴纸包、动画数据、播放器和许可。工具拒绝覆盖已有预览，重做时选一个新目录。
- 核对交付版本时，`check` 和 `preview` 也可以直接读取 `.ccpack`。例如将 `pnpm run check` 后的参数换成上一步打印的文件路径。检查归档时不会读取作者正在编辑的源文件。只打开可信来源的离线网页。

## 在 CloseChat 工作区维护

从仓库根执行。首次准备工作区时运行 `pnpm install --frozen-lockfile`，全新的源码副本只做贴纸开发时，可用 `pnpm --dir dev/sticker-kit install --ignore-workspace --frozen-lockfile` 单独安装工具依赖。以下入口共用独立套件的命令行。

```sh
pnpm run stickers:dev stickers/builtin/smileys-people
pnpm run sticker check stickers/builtin/smileys-people
pnpm run sticker build stickers/builtin/smileys-people --out .local/packs
pnpm run sticker preview stickers/builtin/smileys-people --out .local/smileys-review
pnpm run stickers:export
```

第一条命令常驻。其余命令可以在另一个终端执行。`pnpm run sticker init ../paper` 同样可以创建独立作品。导出的工具位于 `.local/closechat-sticker-kit.zip`，其中只含工具源码、共享格式、依赖声明与锁文件、本文档与许可。工作区未发布的命令和机器上的配置不会成为作品的依赖。

维护套件依赖时，从仓库根更新工作区锁文件，再进入 `dev/sticker-kit` 执行 `pnpm install --ignore-workspace --lockfile-only`，更新随独立套件分发的锁文件。CI 在工作区外按该锁文件安装并逐包构建。`node scripts/check-sticker-kit.mjs` 使用本机已安装的 Playwright Chromium 和 WebKit 验证预览，末尾可加解压后的工具目录。

需要检查聊天内实际显示时，将已审阅的源目录放入 `stickers/builtin/<包 ID>/`，从根目录运行 `pnpm run stickers:build` 并核对 `stickers/dist/index.json`。宿主开发流程仍按既有方式生成和装载目录。放映室不改正在运行的实例，不模拟账号订阅、消息气泡、发送或权限。发布和导入的边界见[文件格式与分发](FORMAT.md)。

## 排查

| 现象 | 检查和恢复 |
| --- | --- |
| 端口已占用 | 取消 `--port` 后重启自己的预览，打开新地址 |
| 页面显示连接中断 | 确认开发命令仍在运行。相同端口恢复后页面自动重连并接收最新版本。端口改变时改用新地址 |
| 保存后没有变化 | 核对是否打开了离线快照、是否编辑了清单引用的文件。网络盘未转发文件事件时，将工程移到本机文件系统并重新启动 |
| 报错指向具体文件 | 按[格式限制](FORMAT.md)修复后保存。初次读取就出错时尚无可供显示的上一版 |
| 页面播放顺畅，聊天端仍是旧图 | 检查宿主索引及实际装载的摘要。独立预览不会替换宿主的归档或已发送的聊天附件 |

---

[贴纸源工程与分发格式](FORMAT.md)　[回应环绕与中心动画](REACTIONS.md)
