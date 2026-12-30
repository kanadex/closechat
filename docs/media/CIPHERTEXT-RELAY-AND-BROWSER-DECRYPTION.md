---
status: active
version: 0.1.0
stage: S0
summary: "核对未配置 S3 或直连失败时的同源回退路径。"
---

# 密文中转与浏览器解密

未配置 S3、启用 `relay` 或直连失败时，浏览器走同源中转。下载接口不提供明文 WebP 或 GIF。

```mermaid
flowchart TD
  A[浏览器获取并打开设备封包票据] --> B[请求同源媒体变体]
  B --> C{授权与限流}
  C -->|拒绝| D[终止读取]
  C -->|通过| E[从登记后端读取并验证密文]
  E --> F[复查账号、消息受众与撤回状态]
  F --> G[返回二进制密文]
  G --> H[浏览器验证摘要并 AES-GCM 解密]
  H --> I[按票据 MIME 生成内存 WebP 或 GIF Blob]
```

当前中转在图片上限内缓冲密文后校验，没有边读边转。浏览器按票据限制读取字节数，并用对象键作为 GCM 附加认证数据。票据不可缓存，组件卸载时取消请求并回收 Blob URL。

此功能不是端到端加密。服务端可以解封单图密钥，上传完成也仍按原契约执行图片检查。真正 E2EE 还需要客户端生成密钥，并在端到端会话密文中分发。

旧版服务端回退上传使用部署派生密钥，不能把它发给客户端。更新前备份库和媒体卷或桶，先只读盘点，再显式轮换。轮换将历史对象按单图密钥重封到新键，保留原媒体 ID 和原密文。未轮换旧图返回 409，不会走明文回退。

```powershell
node packages/api-server/src/media/rekey-cli.ts
node packages/api-server/src/media/rekey-cli.ts --apply
```

前后端须同版，旧页面需刷新。没有新增数据库结构。

---

[文档索引](../index.md#媒体) · [S3 密文直连下载](S3-CIPHERTEXT-DIRECT-DOWNLOAD.md)
