/*
 * Single source for the environment template and the upgrade appender. Comments here are
 * the ones that reach .env.example and .env; nothing else may define a key or its wording.
 * Values are the working development defaults; production-only keys stay empty.
 */
export interface EnvEntry {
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
        "value": "development",
        "comments": [
          "# 从其他设备访问必须走 HTTPS：浏览器的 Web Crypto 只在安全上下文存在，明文 HTTP 仅限 localhost。"
        ]
      },
      {
        "key": "CLOSECHAT_HOST",
        "value": "0.0.0.0",
        "comments": []
      },
      {
        "key": "CLOSECHAT_DEV_HTTP_PORT",
        "value": "17880",
        "comments": []
      },
      {
        "key": "CLOSECHAT_HTTP_PORT",
        "value": "17880",
        "comments": []
      },
      {
        "key": "CLOSECHAT_WS_PATH",
        "value": "/ws",
        "comments": []
      },
      {
        "key": "CLOSECHAT_ADMIN_PATH",
        "value": "/admin",
        "comments": []
      },
      {
        "key": "CLOSECHAT_PUBLIC_URL",
        "value": "",
        "comments": [
          "# 对外地址只在生产生效，origin 必须写规范：例如 https://chat.example.org(是的不带尾斜杠与路径）",
        ]
      },
      {
        "key": "CLOSECHAT_ADMIN_URL",
        "value": "",
        "comments": []
      },
      {
        "key": "CLOSECHAT_LOGIN_PROXY_IPS",
        "value": "",
        "comments": [
          "# 可选。登录来源只信任这些直接相连的代理 IP，多个地址用逗号分隔。",
          "# HTTP 和 WS 都必须覆盖 X-Real-IP。仅填写与服务相连的可信代理地址。"
        ]
      },
      {
        "key": "CLOSECHAT_LOGIN_XFF_PROXIES",
        "value": "",
        "comments": [
          "# 单跳反代可选。填写与服务直接相连的代理 IP，逗号分隔。仅当所有这些代理在 HTTP 和 WS 都覆盖或追加真实来源到 X-Forwarded-For 末尾时启用。",
          "# 只取最右一项。三个登录代理配置不能重叠，留空不信任该头。"
        ]
      },
      {
        "key": "CLOSECHAT_LOGIN_CLOUDFLARE_PROXIES",
        "value": "",
        "comments": [
          "# 可选。仅用于 Cloudflare 边缘或专用 cloudflared 直接连接服务。填写可信 IP 或官方 CIDR，以逗号分隔。",
          "# 只接收该上一跳的 CF-Connecting-IP。经 Nginx 时请在 Nginx 还原地址并配置上面的普通代理，两项不可重叠。"
        ]
      },
      {
        "key": "CLOSECHAT_PUBLIC_ORIGINS",
        "value": "self",
        "comments": [
          "# 可选：额外允许的来源，逗号分隔的规范 origin；self 表示只允许上面的主入口。",
          "# 例：https://chat.example.com,https://m.example.com"
        ]
      },
      {
        "key": "CLOSECHAT_ADMIN_ORIGINS",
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
        "value": "0.0.0.0",
        "comments": []
      },
      {
        "key": "CLOSECHAT_DEV_ADMIN_PORT",
        "value": "17883",
        "comments": []
      },
      {
        "key": "CLOSECHAT_ADMIN_PORT",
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
        "value": "single",
        "comments": []
      },
      {
        "key": "CLOSECHAT_DB_MYSQL_HOST",
        "value": "127.0.0.1",
        "comments": []
      },
      {
        "key": "CLOSECHAT_DB_MYSQL_PORT",
        "value": "3306",
        "comments": []
      },
      {
        "key": "CLOSECHAT_DB_MYSQL_USER",
        "value": "closechat",
        "comments": []
      },
      {
        "key": "CLOSECHAT_DB_MYSQL_PASSWORD",
        "value": "",
        "comments": []
      },
      {
        "key": "CLOSECHAT_DB_MYSQL_DATABASE",
        "value": "",
        "comments": [
          "# 填写已创建的业务库名，例如 closechat。升级时沿用原库名，缺失时不会自动选库。"
        ]
      },
      {
        "key": "CLOSECHAT_DB_MYSQL_TLS",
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
        "value": "redis://127.0.0.1:6379/0",
        "comments": [
          "# 限速计数、在线租约与临时凭据",
          "# 连不上时进程照常启动：注册返回 503，其余限速改用本进程窗口，在线状态显示未知。"
        ]
      },
      {
        "key": "CLOSECHAT_REDIS_PREFIX",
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
        "value": "",
        "comments": [
          "# 相对路径以部署根为准。留空使用 .local/data，生产可指定独立挂载点。"
        ]
      },
      {
        "key": "CLOSECHAT_S3_ENDPOINT",
        "value": "",
        "comments": [
          "# 未配置桶名和凭据时写入本地。源站只用于 SigV4 签名与后端对象操作。",
          "# 启用私有桶时填写服务商提供的源站、区域、桶名和凭据。"
        ]
      },
      {
        "key": "CLOSECHAT_S3_BASE_URL",
        "value": "",
        "comments": []
      },
      {
        "key": "CLOSECHAT_S3_ACCESS_URL",
        "value": "",
        "comments": []
      },
      {
        "key": "CLOSECHAT_S3_REGION",
        "value": "",
        "comments": []
      },
      {
        "key": "CLOSECHAT_S3_FORCE_PATH_STYLE",
        "value": "1",
        "comments": []
      },
      {
        "key": "CLOSECHAT_S3_BUCKET",
        "value": "",
        "comments": []
      },
      {
        "key": "CLOSECHAT_S3_ACCESS_KEY",
        "value": "",
        "comments": []
      },
      {
        "key": "CLOSECHAT_S3_SECRET_KEY",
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
