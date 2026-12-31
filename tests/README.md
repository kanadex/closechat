# 统一测试区

统一测试按机制首次纳入的阶段归档。旧行为在 S1 修正时，回归用例仍随原机制维护。多阶段用例按主要验收对象定位，包内依赖特定运行环境的测试维持原位。

`pnpm run test:install` 运行 S1 离线用例，并已进入 `pnpm run test`。已有管理端构建和 Playwright Chromium 时，`pnpm run test:install:browser` 运行[管理面板首次配置测试](../packages/api-server/tests/installation.browser.ts)。在目标平台执行 `pnpm run test:install:package <归档路径>` 走实际引导、校验、安装、重装和覆盖升级，使用独立临时目录与冻结锁文件，不注册系统服务。平台门禁加 `--cold`，对初装和修复子进程隐藏 Node.js 和 pnpm，实际下载专用运行时并复核密钥保留。仅验证拒绝损坏运行时使用 `pnpm -s run install:download --cold`，见[本地试装](../docs/operations/CLI.md#本地试装)。

命令测试优先检查退出码、输出通道、JSON 字段和实际副作用。终端交互检查步骤顺序、标题分行、动态地址、密钥及恢复命令。展示文案允许调整，避免把欢迎语或整屏输出写成断言。

| 目录 | 覆盖 | 证据类型 |
| --- | --- | --- |
| [s1 双服务](s1/instance.mjs) | 从 HTTPS 脚本取得归档并安装，核对双服务 PID、页面、根账号、验证码登录与会话 | `pnpm install:live` 交互测试。CI 在独立三库与 Redis 15 下追加 `--smoke` |
| [s1 下载](s1/download.mjs) | 发布脚本、HTTPS 进度、回退、截断、镜像内容校验、临时目录清理 | 各平台真实归档与系统 curl，`pnpm -s run install:download --all` |
| [s1](s1/installation.test.ts) | 命令分发、实例隔离、权限、健康响应、发行摘要 | 临时目录与回环 HTTP |
| `s0` | 工作区布局、环境契约、端口与路径 | 不联网的配置检查 |
| `s0` | 绑定地址校验、网卡可达性判定与启动地址行 | 固定网卡夹具，不联网 |
| `s0` | 用户名规则、资料投影、邀请码事务注册、登录/刷新/退出与 Cookie | 真实 Koa 路由 + 假端口 |
| `s0` | AES-256-IGE 双向向量、MTProto 封包、DH 握手与浏览器互操作 | 已知向量与篡改负例 |
| `s0` | 协议帧校验、设备在线租约 | 纯逻辑 |
| `s0` | 权限矩阵、口令策略、TOTP 与票据、管理服务与 HTTP 边界 | 假端口 + 真实 Koa 路由 |

约定：

- 测试只使用隔开的内存夹具或明确标注的隔离数据库。
- 命名 `<机制>.test.ts`；一个文件只测一个机制，失败时能直接定位。
- 引入真实 MySQL/Redis 的测试放 `*.mysql.integration.test.ts`，用 `pnpm test:integration` 单独运行，默认跳过。
- 新功能同轮补测试；没有测试的能力不得在交接里写成已完成。
