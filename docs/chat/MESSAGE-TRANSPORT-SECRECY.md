<!--
status: active
version: 0.1.0
stage: S0
summary: "核对正文、摘要、引用和头像的设备封包与解包边界。"
-->

# 消息与会话元数据的传输保密

> **现行**（版本 `0.1.0`，阶段 S0）
>
> 云聊服务端可以解密。消息正文、会话摘要、引用快照、系统行和头像出站时统一按目标设备封包。即使是同一账号的两台设备，也要分别检查读取权限并生成各自可用的封包。这里没有端到端加密保证。
>
> 从 2026-12-08 的设备投影改动（[`e330b0a`](https://github.com/kanadex/closechat/commit/e330b0a16db2bdfbee694e1a0b142b57a3703721)）核对旧接口时，列表和详情都要检查。设备已退出时先拒绝失效的会话。封包失败必须返回错误并保留请求 ID，不能改发明文。

服务端在云聊模式下可以解密，但传输格式只允许是设备封包。会话摘要、引用快照、系统事件与头像都按同一条规则处理：服务端投影出站数据时逐设备封包，浏览器用同一把设备密钥打开。

## 一条消息的完整链路

```mermaid
flowchart TD
  A[仓储读出明文状态] --> B[投影：按 deviceId 封包]
  B --> C{通道}
  C -->|WebSocket| D[message.new / sync.response / conversation.update]
  C -->|HTTP| E[会话列表 / 历史 / 资料]
  D --> F[浏览器设备密钥解包]
  E --> F
  F --> G[内存中的明文视图]
  G --> H[渲染；不写 localStorage]
```

失败出口：设备密钥缺失或封包失败时返回错误并记录请求 ID，不退回明文、不静默降级。

## 线上字段

| 字段 | 线上形态 | 说明 |
| --- | --- | --- |
| 消息正文、引用、系统行 | 设备封包 | 与普通消息同一投递队列 |
| `last_message` | `{ seq, at, sender_account_id, ciphertext }` | 会话列表摘要，逐设备封包 |
| `peer_avatar` / `avatar` | `{ ciphertext }` 或 `null` | 解密后得到 data URL，只在内存 |
| 媒体字节 | 密文 | 预签 GET 或同源中转，浏览器解密 |

## 实现位置

- **仓储状态（明文，内部）**　`packages/shared/src/chat-store.ts` 的 `StoredConversationState`
- **线上状态（密文）**　`packages/shared/src/protocol.ts` 的 `ConversationState`
- **唯一投影实现**　`packages/shared/src/projection.ts`
- **唯一解包实现**　`packages/frontend/src/secure-projection.ts`
- **WebSocket 投影**　`packages/ws-server/src/gateway.ts`
- **HTTP 投影**　`packages/api-server/src/social.ts` 与 `server.ts`

## 多设备

同账号每台设备各自封包，换设备登录后由新设备密钥重新封包，因此历史消息、图片、引用与撤回状态都能解开。这是云聊的预期行为，不是端到端加密。实现端到端加密时只替换"谁持有密钥"，线上仍然只有封包。

## 撤回与系统广播

撤回、好友接受、发送失败这类系统行不是"提示特例"：它们走同一条消息写入、同一投递队列、同一封包路径，因此实时、补偿与历史三处看到的一致。撤回提示落在被撤回消息的位置，靠 `anchor_seq` 定位，同样以封包下发。

## 判据

- **投影不含明文**　`tests/s0/transport-secrecy.test.ts`
- **WS 帧不含明文**　`packages/ws-server/tests/gateway.test.ts`
- **会话列表原始 JSON 不含明文**　浏览器夹具截取 `GET /api/v1/conversations`
- **媒体响应为密文**　集成夹具断言 `application/octet-stream` 且解密后才得到 WebP

相关纪律见前置文档 `_audit/01-消息传输安全与保密边界.md`（维护者本机文档，不入库）。

---

[文档索引](../index.md#聊天)　[架构、部署与安全](../architecture/01-ARCHITECTURE-DEPLOYMENT-SECURITY.md)
