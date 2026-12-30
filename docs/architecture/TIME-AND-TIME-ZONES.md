<!--
status: active
version: 0.1.0
stage: S0
summary: "判断绝对时间、部署时区与浏览器本地日期各在何处换算。"
-->

# 时间与时区

> **现行**（版本 `0.1.0`，阶段 S0）
>
> 消息、好友请求和设备事件跨端传递 Unix 毫秒值，显示日期取浏览器的本地日历。同一条消息在两地可能分属不同日期。对账先比较原始毫秒值，再看浏览器所用的 IANA 时区。
>
> 部署活跃度在写入时已按实例时区划日去重。管理端图表、明细与导出沿用响应里的 `timeZone`。切换浏览器时区可以改变聊天里的「昨天」分隔，无法把已有的日报重新划日。

聊天消息、会话摘要、好友请求、资料加入时间和管理端的事件时间都以 Unix epoch 毫秒表示。前端只把这个绝对时刻交给浏览器的实际时区格式化；服务端不计算显示时区，也不维护固定 +8。

## 数据链

2026-12-07，将浏览器所在时区用于时间显示（[`cefd2eb`](https://github.com/kanadex/closechat/commit/cefd2eb3dc7640e6fef64437678af643d70e3c90)）。复现跨日问题时保留原始毫秒值，切换浏览器时区即可对照本地日期的变化。

1. 数据库时间列是 MySQL DATETIME，本身不带时区。业务写入使用 FROM_UNIXTIME(? / 1000) 或同一会话的 NOW()/CURRENT_TIMESTAMP，读取统一使用 UNIX_TIMESTAMP(列) * 1000。两者必须落在同一个 MySQL 会话时区里。
2. mysql2 连接使用 timezone: 'Z' 只影响驱动对 DATE 的构造，不能把 DATETIME 直接交给 new Date 再当成 UTC。那会把数据库会话墙钟再平移一次，消息气泡和资料日期因此出现偏移。
3. 服务端返回 epoch 毫秒；WebSocket、HTTP 历史、会话摘要和资料接口使用同一单位。
4. 浏览器用 Intl.DateTimeFormat 和浏览器实际 IANA 时区显示。同一 epoch 在上海显示 20:15，在 UTC 显示 12:15，在纽约显示 07:15，不需要任何服务器偏移。
5. 日期分隔、今天/昨天和列表时间同样按浏览器本地日历计算，不能把消息按服务器日期预先切好。规则集中在 `packages/shared/src/time-format.ts`，术语、阶梯与分段判据见 [时间轴分段与相对时间标签](../chat/TIME-LADDER-AND-TIMELINE-SEPARATORS.md)。

## 部署统计的自然日

[用户活跃](../operations/DEPLOYMENT-ACTIVITY.md)按部署时区聚合。跨日去重在写入时就已发生，不能把同一汇总按浏览器时区重新划日。服务端用共享日历工具确定边界，返回毫秒值和 `timeZone`，管理端图表、明细与导出用该时区标注。单条事件和设备时间仍按浏览器时区显示。

## 禁止

- 在服务端加 8 小时或按东八区格式化。
- 直接 new Date(datetimeFromMysql) 作为对外时间；必须走 UNIX_TIMESTAMP 别名。
- 用 NOW() 与 UTC_TIMESTAMP() 混在同一比较里；两者含义不同。
- 让不同设备拿到不同的墙钟字符串；跨设备同步的必须是绝对 epoch。

## 验证

tests/s0/time.test.ts 用同一瞬间检查 UTC、Asia/Shanghai、America/New_York 和 Europe/Berlin 的显示，并检查无效时区退回浏览器时钟。数据库检查使用 UNIX_TIMESTAMP 别名，不依赖本机操作系统时区。

Redis 在线状态是软信号：状态查询失败只显示未知，不阻断会话历史。

---

[文档索引](../index.md#架构)　[时间轴分段与相对时间标签](../chat/TIME-LADDER-AND-TIMELINE-SEPARATORS.md)
