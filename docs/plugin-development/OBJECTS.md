<!--
status: active
version: 0.1.0
stage: S0
summary: "声明账号私有对象，核对分段写入、配额与提交可见性。"
-->

# 插件对象桶

> **现行**（版本 `0.1.0`，阶段 S0）
>
> 对象桶按插件和账号隔离，适合超过声明表单值限制的二进制数据。2026-12-20 引入的对象接口（[`63686eb`](https://github.com/kanadex/closechat/commit/63686ebbe2550250654cdc8e903a6c3fe48119cf)）保留了旧桶的单对象格式。显式声明 `maxObjectBytes` 才启用分段写入，管理员还需先同步相应结构。
>
> 中断后从 `pending` 回执的原始字节偏移续写，提交前读者仍看到旧版本。单对象声明上限为 16 MiB，容量准入和跨段读写分别验证。进程骤停遗留的对象需另行巡检，尚缺 16 MiB 满载传输和远程存储故障演练。

适合账号私有的二进制数据。每条命令以已验证账号执行，单值超过声明表的 64 KiB 限制时可以分段写入。插件对象独立计量，不改变聊天附件、个人云空间或全站媒体的读取规则。

## 与聊天图片的边界

[GIF 和静图](../media/ANIMATED-IMAGES.md)在 `ValidateMessage` 与 `MessageHookFacts` 中都按一张图片计数。展示上下文沿用附件标记，普通消息、受保护消息及临时查看的判据仍由宿主执行。表情库是账号资源，物化后的图片才进入消息钩子。插件不能持有下载票据、变体密钥、媒体桶地址、宿主缓存索引或临时查看产生的 Blob URL。声明独立对象桶不会增加上述权限，也没有从聊天图片直接复制到插件桶的宿主命令。

账号表情的轮廓属于表情库预览数据。它随账号设备封包到宿主，不能进入插件事件、对象读写接口或消息附件。物化产生的 `presentation` 用于宿主区分图片与动画表情，不新增插件权限。引用失去查看权时，宿主同时移除引用正文和附件类型。插件桶与账号表情库没有互访授权。

## 申请与部署

```json
{
  "permissions": ["message.validate.v1","server.command.v1","storage.schema.v1","storage.objects.v1"],
  "storage": { "buckets": [{ "name": "files", "quotaBytes": 8388608 }] },
  "server": { "commands": [
    {"name":"read","label":"读取"},
    {"name":"save","label":"保存","mutates":true}
  ] }
}
```

这是清单片段。桶名是 1 至 33 位小写标识符，首位为字母，允许数字和下划线。一个插件最多 4 个桶，每个作用域每桶最多 64 个对象、64 MiB 逻辑配额，每对象默认最多 1 MiB，可显式声明 `maxObjectBytes`，上限 16 MiB 且不得超过桶配额。服务端生成账号隔离的 `cc_buckets` 表，随插件结构计划展示给管理员。缺表时拒绝执行。管理员核对包、操作权限、配额与计划摘要，显式同步后才可用。该表名保留，普通表接口不能操作。卸载保留数据，重装同一标识前应核实发布来源。

## 命令接口

使用 [CommandHost](../../plugins/sdk/index.d.ts) 的同步 JSON 调用 `host.objects.request(input)`。以下例子写入三个字节。

```ts
const receipt = host.objects.request({
  op:'write', bucket:'files', key:'sample.bin', offset:0, final:true, data:'AQID'
});
```

| op | 除 bucket 外的输入 | 返回及拒绝条件 |
| --- | --- | --- |
| list | 无 | 只列已提交的 key、size、version |
| write | key、offset、data、final，续传另传 upload | 标准 Base64，最多 7168 字符，偏移按原始字节计。首段从零开始，非末段返回 upload 与下一 offset。每桶同时暂存一份。末段成功返回新版本 |
| pending | 无 | 暂存的 key、upload 与 offset，没有则 null |
| abort | upload | 放弃对应暂存，保留原对象 |
| read | key、offset、版本 version | 首段可省略版本。返回元数据、至多 8192 字节的 Base64 数据、下一 offset 与 done。续读需匹配版本 |
| delete | key、version | 仅删除匹配版本，旧版本请求失败 |

对象名最多 96 个 ASCII 字符，以字母或数字起头，其后允许字母、数字、下划线、点与短横线。物理路径、存储端点、签名和密钥不会进入插件。写、删和中止要求 `mutates:true`。无账号任务、公开路由与消息钩子不能访问桶。每次命令的桥调用、耗时和载荷仍受 QuickJS 预算限制，大对象分多次命令完成。遇到中断先查 pending，版本冲突重新读元数据，禁止盲目重放写入。

## 作为其他插件的存储服务

提供方可以声明 `server.provides:[{service:"objects.v1",version:"1.0.0",command:"save"}]`，追加 `server.rpc.provide.v1`。其命令在校验业务输入后调用桶接口。消费方声明提供方依赖、匹配的 `server.uses` 与 `server.rpc.v1`，在命令内调用 `host.rpc.call("example.store","objects.v1",input)`。示例中的服务名可自行约定。对方程序能读取显式传给它的参数，只应传递获准共享的数据。

宿主按提供方、账号、调用链和桶名隔离目录，配额也按该作用域计算。提供方直接调用和不同消费方各有独立空间。只读上游不能委托桶写入。RPC 与外层命令共用事务，外层失败会回滚目录。提供者可以封装对象服务，不能接管全站聊天媒体驱动。

## 存储与故障边界

[桶实现](../../packages/api-server/src/plugins/buckets.ts) 用数据库行锁串行化发布，目录和暂存内容经宿主封装。新对象以随机路径写入 [本地或 S3 路由](../../packages/api-server/src/media/storage.ts)，保存后端标识、密文长度和摘要。读取校验摘要、账号、插件、桶及对象版本。提交后再回收旧对象，回滚时清理新对象。远程对象与 SQL 无法原子提交，进程崩溃、提交结果未知或历史只读桶可能留下孤立密文。应监控卷与桶的实际用量、清理错误和暂存空间。不要仅按逻辑配额估算磁盘。备份与恢复须包含索引表、对象及宿主密钥。

[隔离集成](../../packages/api-server/tests/identity.mysql.integration.test.ts) 的 private object bucket 用例覆盖缺表、分段、取消、跨账号拒绝、只读和越额拒绝、外层回滚、版本读与删除。真实第三方 S3 需要部署方单独验证。


## 大对象与断点

在桶声明中设置 `"maxObjectBytes": 4194304` 可接收至多 4 MiB。首次 write 后持有回执，重试先读 pending，按服务器返回的原始字节偏移继续。每次调用仍须遵守小块上限。显式声明启用 64 KiB 独立封装分段，目录中保留已写段与不足一段的尾部。最终提交才替换可见版本，读取按范围拼接命中的段。未声明的旧桶延续旧格式，既有单对象可读。

abort 丢弃暂存，删除与替换在提交后回收旧段，回滚清理新段。过期暂存由后续写入触发清理，期限 24 小时。无人再写的桶、进程骤停时的孤儿以及对象后端失败需要另行巡检。容量准入与跨段读写分别验证，尚无 16 MiB 满载或远程存储故障演练。

---

[插件开发索引](../index.md#插件开发)　[宿主接口与能力边界](HOST-API.md)
