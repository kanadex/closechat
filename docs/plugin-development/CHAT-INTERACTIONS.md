<!--
status: active
version: 0.1.0
stage: S0
summary: "声明聊天入口，区分查看与操作授权，核对选区、回调和失败路径。"
-->

# 从聊天操作到受控验证

> **现行**（版本 `0.1.0`，阶段 S0）
>
> 聊天菜单、气泡和多选入口使用同一套交互声明。只需要消息类型时，声明相应的目标信息就够了。宿主从当前会话和选区构造上下文，显示了菜单项不代表插件可以读取消息正文或直接改写消息。
>
> 2026-12-20 开放的聊天扩展（[`2b1f11b`](https://github.com/kanadex/closechat/commit/2b1f11b2e280a538b0d5270d56befacee9badf20)）与 2026-12-30 增加的操作授权（[`06e7dfb`](https://github.com/kanadex/closechat/commit/06e7dfb7a4640054840e9dd2413b3086e5af3607)）有不同的验收条件。受保护的转发、删除和撤回需要按本次请求取得许可。临时查看不能代替许可，多提供者中任一方拒绝或取消，整批停止。

## 最小客户端

只取消息类型时，在作者清单中加入下列字段。完整清单还需身份、版本、兼容范围和依赖，见[清单说明](MANIFEST.md)。

```json
{
  "permissions": ["ui.interaction.v1", "ui.message.menu.v1"],
  "client": {"slots":["message.context"], "interactions":true}
}
```

在独立工程的 `src/client.ts` 中实现两个同步入口。每次进入全新的 QuickJS 上下文，返回值须能序列化。

```ts
import type { Interactions, InteractionEvent, InteractionReply } from '@closechat/plugin-sdk';

export function activate(): { interactions:Interactions } {
  return { interactions:{ idle:'info', items:[
    { slot:'message.context', id:'describe', label:'查看类型', icon:'info', target:'normal' }
  ] } };
}

export function interact({phase,context}: InteractionEvent):InteractionReply {
  if (phase==='open') return {
    kind:'dialog', title:'消息类型', hint:context.rows[0]!.kind,
    field:'备注', confirm:'确认'
  };
  return {kind:'notice', text:phase==='confirm' ? context.value?.slice(0,200).trim() || '已确认' : '已取消'};
}
```

安装时同时审批槽位与交互权限。停用后菜单应消失。测试见[独立交互夹具](../../packages/api-server/tests/plugins.browser-fixture.ts)和[回调负例](../../tests/s0/plugins.test.ts)。

## 选择与事件

| 声明 | 宿主行为 |
| --- | --- |
| `chat.toolbar`、`selection.toolbar`、`message.context`、`message.bubble` | 分别使用当前已加载窗口、多选、单条、被点击的气泡。每组最多 32 项，同一槽位 ID 唯一 |
| `normal` | 仅可用的未保护消息。排除未发送、撤回和系统行 |
| `owned`、`visible` | 仅当前保护者的行和其中已获限时展示的行。普通插件不能声明 |
| `none` | 顶栏或多选栏使用空选择，例如打开设置 |
| `collection:true` | 仅限 `chat.toolbar` 的 owned 查看动作，需声明 `access.collection` 和 `message.collection.v1`，不可与 recent 同用。宿主展示服务端计数，交互回调收到空选择，验证成功后宿主分批读取当前会话，不向回调交付明文 |
| `limit`、`recent` | 最多 100 条。默认超量禁用。显式 recent 才截取最后一批，菜单显示实际条数 |
| `client.text:true` | 另需 `message.text.v1`。仅未保护正文，按选择顺序合计最多 4096 个 UTF-16 单元 |
| `client.blurPreference` | 保护插件指定本机布尔偏好键。启用后失焦清理并阻止本机通行密钥调用 |

`event` 含 `id`、`slot`、`phase`、`context`。上下文含会话 ID、`rows`、本插件本机偏好、通行密钥可用性与是否支持会话设置。每行只含 `seq`、`own`、`kind` 和获准的可选 `text`。类型为 text、attachment、record、protected。受保护行即使已显示也不把原类型、正文、附件地址、票据、引用或嵌套记录交给回调。保护程序另导出 `selection({id,rows})`，宿主逐一复核返回的序号和归属。

- `open` 在点击时调用。若声明 `interactions.status`，打开 owned 操作前请求同包的 status 操作，结果放入 `context.status`。
- 返回 `notice` 显示短提示。返回 `settings` 打开本插件设置，`scoped:true` 还要求会话权限和设置页。可选 `page` 直达清单声明的设置子页，验证对话框的 `shortcutPage` 也按此规则检查。返回 `conceal` 只允许从 visible 入口撤销展示。
- 普通 `dialog` 可声明一个文本字段。确认触发 `confirm` 并带 `context.value`。取消通知 `cancel`，结果直接丢弃。返回 `command` 只可调用同包已声明普通命令，成功后触发一次 `result`，结果在 `context.output`。result 和 cancel 只接受 notice，禁止递归执行命令。
- 凭据对话框在 `dialog.operation` 指定清单操作名。normal 只可 mark，owned 只可 view 或 release。后两者必须声明 `field` 标签，宿主绘制凭据框。可选 `key` 指向 challenge 和匹配的 viewKey 或 releaseKey。确认直接交宿主执行设备封包请求，口令、断言与票据不进入 interact。服务端 protect 仍负责请求宿主核验。可用 `blur:true` 要求失焦清理。宿主最多保留展示 60 秒。
- `errors` 把稳定错误码映射为本插件提示。插件不能传入 DOM、脚本或回调函数。常规入口输入上限 32768 字符，输出 16384 字符，包含上下文和程序返回的全部字段。

## 保护清单与普通服务共存

完整可运行例子见[消息锁清单](../../plugins/builtin/veil/manifest.json)、[插件协议](../../plugins/builtin/veil/src/protocol.ts)及[独立导出练习](VIEW-AND-PROTECTION.md)。以下是协议片段，动作名由作者选择。

```json
{
  "access": {
    "table":"vault", "passwordField":"proof",
    "operations":[
      {"name":"readPolicy","kind":"open","outputs":["filters","revision"]},
      {"name":"savePolicy","kind":"manage","fields":{"filters":"json","revision":"integer"},"outputs":["revision"]},
      {"name":"pin","kind":"mark"}
    ]
  }
}
```

`server.guard:true` 须声明 access、services、账号密封表及匹配权限。密封表仅含非空 slot、settings、revision 三列，主键 slot。账号列由宿主添加。表名和账号文档的口令校验字段可变，文档 owner 必须是当前账号。备用凭据通过 alternateField 与 alternateInput 配对，通行密钥列表用 credentialsField 指定。

| kind | 允许范围 |
| --- | --- |
| 集合读取 | 开启 `access.collection` 需要 view 和选择服务。保留 `guardCount`、`guardRead`、`guardPage` 与 whole 字段。前两项由宿主根据交互声明调用，第三项由 [设置页桥](HOST-API.md) 代管轮换票据。原生列表另需 `access.nativeCollection` 和客户端特性 `ui.collection.v1`。普通保护回调不得伪造计数、列表、授权或展示结果 |
| status、create | 查询公开状态、首次建档。建档要求口令，已有设置不得覆盖 |
| open、manage、end | 设置入口最多一个。用口令开启后，设置请求可使用一次性轮换票据。end 成功不再续票 |
| alternate | 校验已存备用凭据，使用新口令恢复 |
| openChallenge、openKey | 为设置申请挑战与消费断言。两项必须配对，业务操作名由作者声明 |
| enroll、attest、challenge | 申请注册参数、核验注册、申请认证挑战。需声明 WebAuthn 服务 |
| scan | 仅已验证的设置或口令，作用于指定范围的历史窗口 |
| mark、view、release | 标记、经口令查看或移除标记。请求绑定会话与 1 至 100 个不同序号 |
| viewKey、releaseKey | 由服务端核验断言，作用范围同上。不能以设置票据代替 |

最多 48 个操作。每项至多 16 个额外输入和 16 个自有输出。fields 支持 string、integer、boolean、password、json、optional-json。作者程序须再验证 JSON 内部结构与业务范围。outputs 列自有输出键，不能申请宿主授权、变更回执或凭据选项。仅暴露调用方应见的字段，尤其不要在 status 返回校验值、恢复码或私有规则。保留命令 closeSettings 和 closeDisplay 不得重命名或覆盖。

普通命令与保护操作分开声明，名字不得冲突。可以同时声明发送钩子、HTTP、任务、RPC、受限出网、KV、普通表、私有对象桶及可选界面。保护程序需要额外发送校验时用 server.validateSend、message.validate.v1 并导出 activate。普通服务沿用[命令桥](HOST-API.md)，不能从表桥读取密封表，不能调用保护事务的凭据、历史或标记方法。保护程序也没有普通命令的出网或对象桥。

## 升级与排查

旧版保护包须显式增加 access，迁移原保护绑定到 interactions，更新反馈事件为 marked、displayed、cleared，可选 released，重新构建并复核权限。保留原 ID、密封表名、凭据字段和动作名可复用同一实例的数据。更名示例只用于隔离验证。换 ID 不会转移保护标记，改表名不会搬运旧数据。升级前备份已安装包、注册表和插件表，先在副本验证旧数据、回滚与受保护投影。普通快捷入口、普通命令和无动作的气泡仍走原协议。

装载失败先检查权限差集、槽位与 activate 返回值。交互失败检查目标归属、返回结构、JSON 预算和命令是否公开。服务端拒绝时核对当前修订、授权用途、设备和声明表。不得在日志打印口令、票据或消息。

## 设置验证与挑战

1. 在 access.operations 分别声明 openChallenge 和 openKey，开启 credentials.webauthn.v1 及其权限。保留口令 open 作为未登记、设备受限或系统验证不可用时的入口。
2. 用户点击后由宿主调用申请动作。保护程序检查当前设备和账号凭据，调用 assertionOptions。提交时宿主设置 begin，保护程序调用 assert，按返回计数保存更新后的密封文档，返回已声明的设置输出。未验签或未写回不能签发授权。
3. 宿主分别维护设置、登记、消息选择和[消息操作](HOST-API.md#受保护消息的操作)挑战。登记另绑定设置授权族。换登录、来源、设备、修订、插件版本或目录后均应重新申请。挑战被消费、取消或失效后从申请步骤重新开始。
4. 用真实宿主复测口令与系统验证能否进入同一子页、轮换旧票、离页锁定及拒绝跨用途重放。聊天回调收不到设置凭据。详见[准入预算](../plugin-loader/PROTOCOL.md#保护操作准入)。

聊天交互与操作预审共用[验证弹窗](../../packages/frontend/src/plugins/interaction-dialog.tsx)。交互可以提供设置快捷入口，操作预审使用 [操作提示中的登记入口](HOST-API.md#受保护消息的操作)。分别检查有可用密钥、尚可登记和受限设备。用户取消或转去登记后，既不应显示消息内容，也不应自动重试原操作。

交互反馈可使用[图形场景与模态回执](../plugin-loader/UI-SURFACES.md#声明图形场景)。作者导出 motion 并在清单声明，按 clip 计算图形帧。只有收到服务端结果后才显示成功回执，业务不能等待用户关闭回执才提交。

## 退场与列表定位

聊天对话框在关闭当次就清空输入值和选择，宿主保留标题、提示、字段和按钮的声明到 Fluent 发出退出完成。插件不用发延迟关闭请求，也不要靠计时器清理凭据。回执等待时拒绝重复提交。若最后请求失败，恢复可重试交互且输入为空。

改变显示内容时不用自己计算高度、操作滚动容器或请求一次跳转。列表用下一条存活消息保持阅读位置，具体优先级和边界见[聊天列表](../ui/CHAT-LIST-RENDERING.md)。测试长文本应分别记录变短、展开和再收起后下一条消息的位置，并验证离开后没有临时内容。

---

[插件开发索引](../index.md#插件开发)　[宿主接口与能力边界](HOST-API.md)
