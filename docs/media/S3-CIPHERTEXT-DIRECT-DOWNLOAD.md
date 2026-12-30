<!--
status: active
version: 0.1.0
stage: S0
summary: "私有桶的临时读取授权、密文交付和直连失败处理。"
-->

# S3 密文直连下载

> **现行**（版本 `0.1.0`，阶段 S0）
>
> 配置私有桶后，`direct` 模式允许浏览器凭短期 GET 签名读取指定变体的密文。聊天服务负责确认账号和设备的读取权限。消息只保存稳定的媒体引用，临时地址过期后重新取票。
>
> 2026-12-08 接入的直连路径（[`e330b0a`](https://github.com/kanadex/closechat/commit/e330b0a16db2bdfbee694e1a0b142b57a3703721)）要求浏览器能访问签名所指的地址。取票成功后仍需核对跨域响应和密文校验。缺少直连地址或下载失败时可以走同源密文中转，私有桶无需开放匿名读取。

默认 `direct` 模式。私有桶以 GET 预签名交付指定变体的密文，成功直连时 CloseChat 不传图片正文。

```mermaid
sequenceDiagram
  participant B as 浏览器
  participant C as CloseChat
  participant S as 私有 S3
  B->>C: 申请媒体变体票据
  C->>C: 检查会话、成员、受众、账号状态、撤回与限流
  C-->>B: 当前设备封包：预签 URL、单图密钥、对象键、长度与摘要
  B->>S: 预签 GET，无应用令牌或 Cookie
  S-->>B: 密文
  B->>B: 校验并用 AES-GCM 解密
  Note over B,C: 无直连地址或直连失败时走密文中转
```

签发使用媒体实际登记的后端，复用源站签名与 ACCESS_URL、BASE_URL 的交付机制。外显反代须还原签名 Host、路径与查询串，桶须允许聊天站点的 CORS GET。链接有效期为 60 秒，响应为不可缓存的二进制附件。

封禁、会话或设备撤销与消息撤回均拒绝新的下载授权。标准 S3 预签 URL 在有效期内可重复使用，不能保证即时撤销、绑定 IP 或单次使用。已开始的下载和已经交付的内容无法收回。不得把签名查询串写入日志、共享缓存或埋点。

签发由 Redis 做请求次数限流。未移植发布物的字节配额、下载回执和统计体系。

---

[文档索引](../index.md#媒体)　[媒体存储与配置](MEDIA-STORAGE-AND-CONFIGURATION.md)
