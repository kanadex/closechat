# 资源来源与使用范围

## 四个参考动作

贴纸 `1f923`、`1f914`、`1f60b`、`1f605` 的图形和动作根据四份 GIF 重新绘制。目前我们还没有找到原作者，也未能确认这些参考素材的授权范围。

如果你知道原作的出处、希望我们注明作者和作品链接，或认为相关内容侵犯了你的权益，请通过 [CloseChat 的问题反馈页](https://github.com/kanadex/closechat/issues) 联系我们，附上贴纸编号和原作线索。我们会核实并补充署名、更正来源或移除相关内容。请勿在公开留言中上传私人证明材料。

下文的 Twemoji 授权只覆盖相应的 Twemoji 图形。

## 录屏动作和其他表情

亲吻、爱心环绕与吐舌系列使用项目绘制的脸颊、嘴唇、爱心和舌尖曲线。眼神、呼吸和动作时序在独立的 Lottie 轨道上生成。

笑哭、五款笑脸及哭泣参考项目提供的聊天截图重绘。蓝色额头、泪滴和脸颊采用矢量渐变。骂人使用 Twemoji 的四个符号轮廓，牌面、眉眼和张嘴动作另行绘制。派对的眼睛、纸吹卷和纸帽参考第二段录屏重新设计。包中不含 Apple 字体文件或系统表情图片。

根据项目提供的手机录屏观察尖叫、爱心眼和困倦的动作顺序，在本项目中重新绘制曲线、调整时间，并把相似手法用于星星眼。未打包手机录屏、聊天界面或音频。冷汗、害怕和书呆子也采用单独绘制的表情曲线，书呆子的镜框沿用下列 Twemoji 底稿。

Twemoji graphics © Twitter, Inc. and other contributors. Licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). [Twemoji 项目](https://github.com/jdecked/twemoji) 提供矢量图形。本项目使用 [@twemoji/svg 15.0.0](https://www.npmjs.com/package/@twemoji/svg/v/15.0.0) 中的图形作为部分底稿，调整了颜色、轮廓、分层、高光和形状，增加动画和交互。挑眉的曲线单独重绘。使用这些图形或衍生动画时请保留署名、许可链接和改动说明。

如需在其他作品中使用这些改编图形，可采用以下署名。

> Emoji artwork adapted from Twemoji © Twitter, Inc. and other contributors, licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). [Source](https://github.com/jdecked/twemoji). Recolored, reshaped, layered and animated for this project.

## 工具与依赖

CloseChat 使用 lottie-web 5.13.0 的 light SVG 和 light Canvas 播放器。发布包附带 `licenses/lottie-web.md`，浏览器使用原生 DecompressionStream 解压。

以下为原动画工程的工具记录，路径相对原工程。独立贴纸归档只含清单、动画、封面和本说明。

- 播放器采用 [lottie-web](https://github.com/airbnb/lottie-web) 5.13.0 的 light SVG 构建。MIT 许可随项目保存在 `vendor/lottie.LICENSE`。
- gzip 解压采用 [pako](https://github.com/nodeca/pako) 的 inflate 构建。许可见 `vendor/pako.LICENSE`。
- 构建时的路径处理使用 [svgpath](https://github.com/fontello/svgpath) 2.6.0。许可见 `tools/svgpath/LICENSE`。SVG 包的代码许可另见 `vendor/twemoji-svg.LICENSE`。
- 本包不含 Apple Color Emoji、Segoe UI Emoji、任何系统字体文件或从系统字形提取的路径。

## 回应动画

环绕动画使用独立绘制的矢量图案和编排，部分手势及物件由上述 Twemoji 素材缩放、旋转并重新编排，沿用其 CC BY 4.0 署名。中心完整播放本包原贴纸。录屏与截图仅用于分析动作，未嵌入贴纸集。
