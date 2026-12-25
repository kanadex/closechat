/*
 * Single source for the environment template and the upgrade appender. Comments here are
 * the ones that reach .env.example and .env; nothing else may define a key or its wording.
 * Values are the working development defaults; production-only keys stay empty.
 */
import type { FieldControl } from '@closechat/shared/admin';

export interface EnvEntry {
  title?: string;
  control?: FieldControl;
  secret?: boolean;
  explicit?: boolean;
  runtime?: { control: Exclude<FieldControl, { kind: 'readonly' }>; module: string; description: string };
  key: string;
  value: string;
  /** Lines written above the key, always starting with '#'. */
  comments: string[];
}
export interface EnvSection {
  header: string;
  /** Comment lines directly under the header. */
  intro: string[];
  entries: EnvEntry[];
  /** Comment lines after the last key; a section may consist of only this. */
  outro: string[];
}

export const envSections: readonly EnvSection[] = [
  {
    "header": "# ---------- 运行时 ----------",
    "intro": [],
    "entries": [
      {
        "key": "NODE_ENV",
        title: '运行环境', control: {kind:'select',options:[{value:'development',label:'开发'},{value:'production',label:'生产'}]},
        "value": "development",
        "comments": [
          "# 从其他设备访问必须走 HTTPS：浏览器的 Web Crypto 只在安全上下文存在，明文 HTTP 仅限 localhost。"
        ]
      },
      {
        "key": "CLOSECHAT_HOST",
        title: '聊天监听地址', control: {kind:'text',format:'address',max:512},
        "value": "0.0.0.0",
        "comments": []
      },
      {
        "key": "CLOSECHAT_DEV_HTTP_PORT",
        title: '开发聊天端口', control: {kind:'integer',min:1,max:65535},
        "value": "17880",
        "comments": []
      },
      {
        "key": "CLOSECHAT_HTTP_PORT",
        title: '聊天端口', control: {kind:'integer',min:1,max:65535},
        "value": "17880",
        "comments": []
      },
      {
        "key": "CLOSECHAT_WS_PATH",
        title: '实时连接路径', control: {kind:'text',format:'path',max:512},
        "value": "/ws",
        "comments": []
      },
      {
        "key": "CLOSECHAT_ADMIN_PATH",
        title: '管理入口路径', control: {kind:'text',format:'path',max:512},
        "value": "/admin",
        "comments": []
      },
      {
        "key": "CLOSECHAT_PUBLIC_URL",
        title: '聊天主入口', control: {kind:'text',format:'url',max:512},
        "value": "",
        "comments": [
          "# 对外地址只在生产生效，origin 必须写规范：例如 https://chat.example.org(是的不带尾斜杠与路径）",
        ]
      },
      {
        "key": "CLOSECHAT_ADMIN_URL",
        title: '管理主入口', control: {kind:'text',format:'url',max:512},
        "value": "",
        "comments": []
      },
      {
        "key": "CLOSECHAT_LOGIN_PROXY_IPS",
        title: '可信反向代理', control: {kind:'text',format:'list',max:2048},
        "value": "",
        "comments": [
          "# 可选。登录来源只信任这些直接相连的代理 IP，多个地址用逗号分隔。",
          "# HTTP 和 WS 都必须覆盖 X-Real-IP。仅填写与服务相连的可信代理地址。"
        ]
      },
      {
        "key": "CLOSECHAT_LOGIN_XFF_PROXIES",
        title: '转发来源代理', control: {kind:'text',format:'list',max:2048},
        "value": "",
        "comments": [
          "# 单跳反代可选。填写与服务直接相连的代理 IP，逗号分隔。仅当所有这些代理在 HTTP 和 WS 都覆盖或追加真实来源到 X-Forwarded-For 末尾时启用。",
          "# 只取最右一项。三个登录代理配置不能重叠，留空不信任该头。"
        ]
      },
      {
        "key": "CLOSECHAT_LOGIN_CLOUDFLARE_PROXIES",
        title: '边缘代理', control: {kind:'text',format:'list',max:2048},
        "value": "",
        "comments": [
          "# 可选。仅用于 Cloudflare 边缘或专用 cloudflared 直接连接服务。填写可信 IP 或官方 CIDR，以逗号分隔。",
          "# 只接收该上一跳的 CF-Connecting-IP。经 Nginx 时请在 Nginx 还原地址并配置上面的普通代理，两项不可重叠。"
        ]
      },
      {
        "key": "CLOSECHAT_PUBLIC_ORIGINS",
        title: '聊天允许来源', control: {kind:'text',format:'list',max:2048},
        "value": "self",
        "comments": [
          "# 可选：额外允许的来源，逗号分隔的规范 origin；self 表示只允许上面的主入口。",
          "# 例：https://chat.example.com,https://m.example.com"
        ]
      },
      {
        "key": "CLOSECHAT_ADMIN_ORIGINS",
        title: '管理允许来源', control: {kind:'text',format:'list',max:2048},
        "value": "self",
        "comments": [
          "# 管理端同上：self 或逗号分隔的规范 origin。",
      "# 例：https://admin.example.com,https://ops.example.com"
        ]
      }
    ]
    ,"outro": []
  },
  {
    "header": "# ---------- 管理端 ----------",
    "intro": [],
    "entries": [
      {
        "key": "CLOSECHAT_ADMIN_HOST",
        title: '管理监听地址', control: {kind:'text',format:'address',max:512},
        "value": "0.0.0.0",
        "comments": []
      },
      {
        "key": "CLOSECHAT_DEV_ADMIN_PORT",
        title: '开发管理端口', control: {kind:'integer',min:1,max:65535},
        "value": "17883",
        "comments": []
      },
      {
        "key": "CLOSECHAT_ADMIN_PORT",
        title: '管理端口', control: {kind:'integer',min:1,max:65535},
        "value": "17883",
        "comments": []
      }
    ]
    ,"outro": []
  },
  {
    "header": "# ---------- MySQL ----------",
    "intro": [],
    "entries": [
      {
        "key": "CLOSECHAT_DB_LAYOUT",
        title: '数据库布局', control: {kind:'select',options:[{value:'single',label:'单库'},{value:'separate',label:'分库'}]},
        "value": "single",
        "comments": []
      },
      {
        "key": "CLOSECHAT_DB_MYSQL_HOST",
        title: '数据库主机', control: {kind:'text',format:'plain',max:512},
        "value": "127.0.0.1",
        "comments": []
      },
      {
        "key": "CLOSECHAT_DB_MYSQL_PORT",
        title: '数据库端口', control: {kind:'integer',min:1,max:65535},
        "value": "3306",
        "comments": []
      },
      {
        "key": "CLOSECHAT_DB_MYSQL_USER",
        title: '连接账号', control: {kind:'text',format:'plain',max:512},
        "value": "closechat",
        "comments": []
      },
      {
        "key": "CLOSECHAT_DB_MYSQL_PASSWORD",
        title: '数据库口令', secret: true, control: {kind:'password'},
        "value": "",
        "comments": []
      },
      {
        "key": "CLOSECHAT_DB_MYSQL_DATABASE",
        title: '业务库名', control: {kind:'text',format:'plain',max:512},
        "value": "",
        "comments": [
          "# 填写已创建的业务库名，例如 closechat。升级时沿用原库名，缺失时不会自动选库。"
        ]
      },
      {
        "key": "CLOSECHAT_DB_MYSQL_TLS",
        title: '数据库传输保护', control: {kind:'select',options:[{value:'',label:'自动'},{value:'verify',label:'校验证书'},{value:'off',label:'关闭'}]},
        "value": "",
        "comments": []
      }
    ]
    ,"outro": []
  },
  {
    "header": "# ---------- Redis ----------",
    "intro": [],
    "entries": [
      {
        "key": "CLOSECHAT_REDIS_URL",
        title: 'Redis 连接凭据', secret: true, control: {kind:'password'},
        "value": "redis://127.0.0.1:6379/0",
        "comments": [
          "# 限速计数、在线租约与临时凭据",
          "# 连不上时进程照常启动：注册返回 503，其余限速改用本进程窗口，在线状态显示未知。"
        ]
      },
      {
        "key": "CLOSECHAT_REDIS_PREFIX",
        title: 'Redis 命名空间', control: {kind:'text',format:'plain',max:512},
        "value": "closechat:",
        "comments": []
      }
    ]
    ,"outro": []
  },
  {
    "header": "# ---------- 媒体存储 ----------",
    "intro": [],
    "entries": [
      {
        "key": "CLOSECHAT_DATA_ROOT",
        title: '媒体数据目录', control: {kind:'text',format:'directory',max:512},
        "value": "",
        "comments": [
          "# 相对路径以部署根为准。留空使用 .local/data，生产可指定独立挂载点。"
        ]
      },
      {
        "key": "CLOSECHAT_S3_ENDPOINT",
        title: '对象存储源站', control: {kind:'text',format:'url',max:512},
        "value": "",
        "comments": [
          "# 未配置桶名和凭据时写入本地。源站只用于 SigV4 签名与后端对象操作。",
          "# 启用私有桶时填写服务商提供的源站、区域、桶名和凭据。"
        ]
      },
      {
        "key": "CLOSECHAT_S3_BASE_URL",
        title: '对象存储基础地址', control: {kind:'text',format:'url',max:512},
        "value": "",
        "comments": []
      },
      {
        "key": "CLOSECHAT_S3_ACCESS_URL",
        title: '对象外显地址', control: {kind:'text',format:'url',max:512},
        "value": "",
        "comments": []
      },
      {
        "key": "CLOSECHAT_S3_REGION",
        title: '存储区域', control: {kind:'text',format:'plain',max:512},
        "value": "",
        "comments": []
      },
      {
        "key": "CLOSECHAT_S3_FORCE_PATH_STYLE",
        title: '路径式寻址', control: {kind:'switch'},
        "value": "1",
        "comments": []
      },
      {
        "key": "CLOSECHAT_S3_BUCKET",
        title: '私有存储桶', control: {kind:'text',format:'plain',max:512},
        "value": "",
        "comments": []
      },
      {
        "key": "CLOSECHAT_S3_ACCESS_KEY",
        title: '访问凭据', secret: true, control: {kind:'password'},
        "value": "",
        "comments": []
      },
      {
        "key": "CLOSECHAT_S3_SECRET_KEY",
        title: '签名密钥', secret: true, control: {kind:'password'},
        "value": "",
        "comments": []
      }
    ]
    ,"outro": []
  },
  {
    "header": "# ---------- 媒体下载 ----------",
    "intro": [],
    "entries": [
      {
        "key": "CLOSECHAT_MEDIA_DOWNLOAD_MODE",
        title: '密文下载方式',
        runtime: {
          module: '图片和表情下载票据',
          description: '直连优先签发私有桶短时链接。中转只从同源读取密文。已签发链接在到期前仍然有效。',
          control: { kind: 'select', options: [{ value: 'direct', label: '优先直连' }, { value: 'relay', label: '同源中转' }] },
        },
        "value": "direct",
        "comments": [
          "#   direct且对象存储正常时，图片优先从 S3 直接下载密文，速度更快",
          "#  (这是因为源站也就是你部署这个项目的服务器只用于 SigV4 签名与后端对象操作，真正的带宽走桶)；",
          "#   内网桶或者只是想走源站可设置为 relay(中继)(奶奶的这些注释都是我亲自写的)",
          "#   direct  私有桶签发 60 秒 GET，浏览器直连取密文后自行解密(默认)",
          "#   relay   一律走同源密文中转，适合内网桶或桶不允许跨域读取"
        ]
      }
    ]
    ,"outro": []
  },
  {
    "header": "# ---------- 媒体传输策略 ----------",
    intro: [],
    entries: [
      {
        key: 'CLOSECHAT_MEDIA_MULTIPART', title: '允许分片上传', value: '1', explicit: true,
        comments: ['# 1 允许支持分片的客户端向私有桶分片上传大图（默认），0 使用单次上传。已开始的上传不受影响。'],
        runtime: { module: '图片和表情上传计划', description: '仅影响新申请的大图上传。关闭后仍可单次上传，正在传输的分片可继续完成。', control: { kind: 'switch' } },
      },
      {
        key: 'CLOSECHAT_MEDIA_DOWNLOAD_SOURCE', title: '每个来源的下载限额', value: '600', explicit: true,
        comments: ['# 每个来源每分钟最多申请的下载票据数，密文中转独立计数。1 至 6000，默认 600。'],
        runtime: { module: '下载限流', description: '次 / 分钟。Redis 正常时按来源限制，票据和中转分别计数。', control: { kind: 'integer', min: 1, max: 6000 } },
      },
      {
        key: 'CLOSECHAT_MEDIA_DOWNLOAD_PAIR', title: '同一来源单账号限额', value: '360', explicit: true,
        comments: ['# 每个来源下单账号每分钟的下载限额，1 至来源上限，默认 360。进程内降级时只执行这一层。'],
        runtime: { module: '下载限流', description: '次 / 分钟。不能高于来源限额。降低后沿用本窗口已使用的次数。', control: { kind: 'integer', min: 1, max: 6000 } },
      },
    ],
    outro: [],
  },
  {
    "header": "# ---------- 密钥材料 ----------",
    "intro": [],
    "entries": [],
    "outro": [
      "# 密钥只写本机，模板保持空值。"
    ]
  }
];

export const generatedBanner = '# 本文件由 packages/api-server/src/config-schema.ts 生成，请勿手改。';
export const generatedHint = '# 改 schema 后运行 node scripts/build-env-example.mjs 重新生成。';

export function renderEnvExample(): string {
  const blocks = envSections.map(section => [
    section.header,
    ...section.intro,
    ...section.entries.flatMap(entry => entry.comments.length
      ? ['# >>> closechat managed: ' + entry.key, ...entry.comments, '# <<< closechat managed', entry.key + '=' + entry.value]
      : [entry.key + '=' + entry.value]),
    ...section.outro,
  ].join('\n'));
  return [generatedBanner, generatedHint, '', blocks.join('\n\n')].join('\n') + '\n';
}
