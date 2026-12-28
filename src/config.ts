import path from "node:path"
import type { PhiliaJsonSchema } from "philia/project/schema"
import { validatePluginName } from "./util.js"

export type YunzaiMode = "managed" | "external"
export type BridgeTransportType = "Socket" | "WebSocket"

/** 托管或外部连接的 TRSS-Yunzai 配置 */
export interface YunzaiConfig {
  /** 运行模式：managed（自动安装与进程守护）或 external（连接外部已运行的 Yunzai） */
  mode: YunzaiMode
  /** 桥接传输协议：Socket（默认 TCP/本地套接字）或 WebSocket */
  bridge_type: BridgeTransportType
  /** 桥接主机地址 */
  bridge_host: string
  /** 桥接端口（1-65535） */
  bridge_port: number
  /** 自定义桥接地址覆盖（例如 tcp://127.0.0.1:2537、file:///path/yunzai.sock 或 ws://127.0.0.1:2537） */
  bridge_path?: string
  /** 桥接访问令牌（留空时在托管模式下自动生成并写入 config/Philia.yaml） */
  bridge_token?: string
  /** 主人账号 ID 列表（同步写入 Yunzai other.yaml 并授予 /yunzai 管理命令权限） */
  masters: string[]
  /** 托管模式下 Yunzai 安装目录（相对项目目录或绝对路径，禁止包含 ..） */
  yunzai_dir: string
  /** Git 仓库源预设（github / gitee / gitcode）或自定义 Git 基础地址；严格直连所选源，不静默跨源回退 */
  git_source: string
  /** 自定义 Yunzai 核心仓库完整克隆地址覆盖 */
  yunzai_repo_url?: string
  /** 自定义 Yunzai-Philia-Plugin 桥接插件完整克隆地址覆盖 */
  bridge_plugin_repo_url?: string
  /** npm 镜像源预设（default / official / npmmirror / tencent）或自定义 http(s):// 地址 */
  npm_registry: string
  /** pnpm 可执行文件名或路径 */
  pnpm_bin: string
  /** 自定义 Yunzai 启动命令覆盖（默认使用当前 Node.js 运行 app.js） */
  node_cmd?: string
  /** Yunzai 内置 HTTP 服务端口（写入 config/config/server.yaml，用于健康检查与优雅退出） */
  server_port: number
  /** Redis 主机地址 */
  redis_host: string
  /** Redis 端口 */
  redis_port: number
  /** Redis 密码 */
  redis_password?: string
  /** Redis 数据库编号 */
  redis_db: number
  /** 本地自动拉起 Redis 时的可执行文件路径 */
  redis_path: string
  /** 托管模式启动时若未安装则自动克隆并安装依赖 */
  auto_install: boolean
  /** 自动安装依赖时跳过 Puppeteer Chromium 下载 */
  puppeteer_skip_download: boolean
  /** 禁用 Yunzai 内部定时自动更新（交由监督器统一管理） */
  disable_internal_auto_update: boolean
  /** 启动就绪等待超时秒数 */
  startup_timeout_secs: number
  /** 首次启动前预装的 Yunzai 插件列表（预设名、owner/repo 或完整 Git URL） */
  preload_plugins: string[]
}

export const DEFAULT_YUNZAI_CONFIG: YunzaiConfig = {
  mode: "managed",
  bridge_type: "Socket",
  bridge_host: "127.0.0.1",
  bridge_port: 2537,
  masters: [],
  yunzai_dir: "Yunzai",
  git_source: "github",
  npm_registry: "default",
  pnpm_bin: "pnpm",
  server_port: 2536,
  redis_host: "127.0.0.1",
  redis_port: 6379,
  redis_db: 0,
  redis_path: "redis-server",
  auto_install: true,
  puppeteer_skip_download: true,
  disable_internal_auto_update: true,
  startup_timeout_secs: 90,
  preload_plugins: [],
}

/** 常用 TRSS-Yunzai 插件预设表（按用户所选源严格解析） */
export const PRESET_YUNZAI_PLUGINS: Readonly<
  Record<string, { dir: string; repos: Partial<Record<"github" | "gitee" | "gitcode", string>> }>
> = {
  "miao-plugin": {
    dir: "miao-plugin",
    repos: {
      github: "yoimiya-kokomi/miao-plugin",
      gitee: "yoimiya-kokomi/miao-plugin",
      gitcode: "yoimiya-kokomi/miao-plugin",
    },
  },
  "Guoba-Plugin": {
    dir: "Guoba-Plugin",
    repos: {
      github: "guoba-yunzai/guoba-plugin",
      gitee: "guoba-yunzai/guoba-plugin",
    },
  },
  "yenai-plugin": {
    dir: "yenai-plugin",
    repos: {
      github: "yeyang52/yenai-plugin",
      gitee: "yeyang52/yenai-plugin",
    },
  },
  "TRSS-Plugin": {
    dir: "TRSS-Plugin",
    repos: {
      github: "TimeRainStarSky/TRSS-Plugin",
      gitee: "TimeRainStarSky/TRSS-Plugin",
      gitcode: "TimeRainStarSky/TRSS-Plugin",
    },
  },
  "Philia-Plugin": {
    dir: "Philia-Plugin",
    repos: {
      github: "TRSSo/Yunzai-Philia-Plugin",
      gitee: "TRSSo/Yunzai-Philia-Plugin",
      gitcode: "TRSSo/Yunzai-Philia-Plugin",
    },
  },
}

function isFullGitUrl(value: string): boolean {
  return (
    value.startsWith("https://") ||
    value.startsWith("http://") ||
    value.startsWith("git@") ||
    value.startsWith("ssh://") ||
    value.startsWith("file://")
  )
}

/** 规范化连接主机（0.0.0.0 / :: / all / 空串 统一转为 127.0.0.1） */
export function resolveConnectHost(host: string): string {
  const trimmed = (host || "").trim()
  const lower = trimmed.toLowerCase()
  if (!trimmed || lower === "0.0.0.0" || lower === "::" || lower === "[::]" || lower === "all") {
    return "127.0.0.1"
  }
  return trimmed
}

function formatConnectHostForUrl(host: string): string {
  const resolved = resolveConnectHost(host)
  if (resolved.includes(":") && !resolved.startsWith("[")) {
    return `[${resolved}]`
  }
  return resolved
}

function resolveBindHost(host: string): string {
  const trimmed = (host || "").trim()
  const lower = trimmed.toLowerCase()
  if (!trimmed) return "127.0.0.1"
  if (lower === "all") return "0.0.0.0"
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function formatBindHostForUrl(host: string): string {
  const bindHost = resolveBindHost(host)
  if (bindHost.includes(":") && !bindHost.startsWith("[")) {
    return `[${bindHost}]`
  }
  return bindHost
}

/**
 * 解析客户端连接的桥接地址及托管模式下写入 `config/Philia.yaml` 的服务端监听地址
 */
export function resolveBridgeEndpoints(cfg: YunzaiConfig): {
  clientTarget: string
  serverListenPath: string | number
  wsBindHost?: string
} {
  const custom = cfg.bridge_path?.trim()
  const connectHost = formatConnectHostForUrl(cfg.bridge_host)
  const bindHostUrl = formatBindHostForUrl(cfg.bridge_host)
  const bindHostRaw = resolveBindHost(cfg.bridge_host)

  if (cfg.bridge_type === "WebSocket") {
    if (custom) {
      const parsed = new URL(custom)
      const port = parsed.port ? Number(parsed.port) : cfg.bridge_port
      const customHost = parsed.hostname.replace(/^\[|\]$/g, "")
      return {
        clientTarget: custom,
        serverListenPath: port,
        wsBindHost: customHost || bindHostRaw,
      }
    }
    return {
      clientTarget: `ws://${connectHost}:${cfg.bridge_port}`,
      serverListenPath: cfg.bridge_port,
      wsBindHost: bindHostRaw,
    }
  }

  // Socket transport
  if (custom) {
    if (custom.startsWith("file://")) {
      const rawFile = custom.slice("file://".length)
      return {
        clientTarget: rawFile,
        serverListenPath: rawFile,
      }
    }
    return {
      clientTarget: custom,
      serverListenPath: custom,
    }
  }

  return {
    clientTarget: `tcp://${connectHost}:${cfg.bridge_port}`,
    serverListenPath: `tcp://${bindHostUrl}:${cfg.bridge_port}`,
  }
}

/**
 * 解析 Git 源主机（严格遵循用户所选单一仓库源，绝不静默跨源回退）
 */
export function resolveGitBaseUrl(gitSource: string): {
  preset?: "github" | "gitee" | "gitcode"
  baseUrl: string
} {
  const raw = (gitSource || "").trim().replace(/\/+$/, "")
  const lower = raw.toLowerCase()
  if (lower === "github") return { preset: "github", baseUrl: "https://github.com" }
  if (lower === "gitee") return { preset: "gitee", baseUrl: "https://gitee.com" }
  if (lower === "gitcode") return { preset: "gitcode", baseUrl: "https://gitcode.com" }
  if (isFullGitUrl(raw)) return { baseUrl: raw }
  throw TypeError(
    `不支持的 git_source "${gitSource}"（可选预设: github / gitee / gitcode，或完整 https:// / git@ 基础地址）`,
  )
}

/** 解析 TRSS-Yunzai 核心仓库克隆地址 */
export function resolveYunzaiRepoUrl(
  cfg: Pick<YunzaiConfig, "git_source" | "yunzai_repo_url">,
): string {
  const override = cfg.yunzai_repo_url?.trim()
  if (override) {
    if (!isFullGitUrl(override) && !path.isAbsolute(override)) {
      throw TypeError(`yunzai_repo_url 必须为完整 Git URL 或绝对路径: ${override}`)
    }
    return override
  }
  const { baseUrl } = resolveGitBaseUrl(cfg.git_source)
  if (baseUrl.endsWith(".git")) return baseUrl
  return `${baseUrl}/TimeRainStarSky/Yunzai.git`
}

/** 解析 Yunzai-Philia-Plugin 桥接插件克隆地址 */
export function resolveBridgePluginRepoUrl(
  cfg: Pick<YunzaiConfig, "git_source" | "bridge_plugin_repo_url">,
): string {
  const override = cfg.bridge_plugin_repo_url?.trim()
  if (override) {
    if (!isFullGitUrl(override) && !path.isAbsolute(override)) {
      throw TypeError(`bridge_plugin_repo_url 必须为完整 Git URL 或绝对路径: ${override}`)
    }
    return override
  }
  const { baseUrl } = resolveGitBaseUrl(cfg.git_source)
  if (baseUrl.endsWith(".git")) {
    throw TypeError("当 git_source 指向单个 .git 仓库地址时，请同时显式指定 bridge_plugin_repo_url")
  }
  return `${baseUrl}/TRSSo/Yunzai-Philia-Plugin.git`
}

/** 解析 Yunzai 业务插件克隆地址与目标目录名（严格遵循单一 git_source） */
export function resolveYunzaiPluginSpec(
  nameOrUrl: string,
  gitSource: string,
): { dirName: string; repoUrl: string } {
  const raw = (nameOrUrl || "").trim()
  if (!raw) throw TypeError("插件名称或 Git 地址不能为空")

  if (isFullGitUrl(raw)) {
    const cleaned = raw.replace(/\/+$/, "").replace(/\.git$/i, "")
    const lastSeg = cleaned.split(/[/:]/).pop() || ""
    const dirName = validatePluginName(lastSeg)
    return { dirName, repoUrl: raw }
  }

  // 查找不区分大小写的预设插件
  const presetEntry = Object.entries(PRESET_YUNZAI_PLUGINS).find(
    ([key]) => key.toLowerCase() === raw.toLowerCase(),
  )
  const { preset, baseUrl } = resolveGitBaseUrl(gitSource)
  if (presetEntry) {
    const [canonicalName, spec] = presetEntry
    if (preset) {
      const repoPath = spec.repos[preset]
      if (!repoPath) {
        throw TypeError(
          `预设插件 ${canonicalName} 在所选源 ${preset} 上无镜像记录，请切换源或直接传入完整 Git URL`,
        )
      }
      return { dirName: spec.dir, repoUrl: `${baseUrl}/${repoPath}.git` }
    }
    const defaultRepoPath = spec.repos.github ?? `${canonicalName}/${canonicalName}`
    return { dirName: spec.dir, repoUrl: `${baseUrl}/${defaultRepoPath}.git` }
  }

  // owner/repo 简写
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(raw)) {
    const repoName = raw.split("/")[1].replace(/\.git$/i, "")
    const dirName = validatePluginName(repoName)
    return { dirName, repoUrl: `${baseUrl}/${raw.replace(/\.git$/i, "")}.git` }
  }

  const safeName = validatePluginName(raw)
  throw TypeError(
    `未知的预设插件 "${safeName}"，请传入 owner/repo（例如 yoimiya-kokomi/miao-plugin）或完整 Git URL`,
  )
}

/** 解析 npm registry 地址（返回 undefined 表示沿用 Yunzai 自带 .npmrc 配置） */
export function resolveNpmRegistryUrl(npmRegistry: string): string | undefined {
  const raw = (npmRegistry || "").trim()
  const lower = raw.toLowerCase()
  if (!raw || lower === "default") return undefined
  if (lower === "official") return "https://registry.npmjs.org"
  if (lower === "npmmirror" || lower === "taobao") return "https://registry.npmmirror.com"
  if (lower === "tencent") return "https://mirrors.cloud.tencent.com/npm/"
  if (raw.startsWith("https://") || raw.startsWith("http://")) return raw
  throw TypeError(
    `不支持的 npm_registry "${npmRegistry}"（可选: default / official / npmmirror / tencent 或 http(s):// 地址）`,
  )
}

/** 解析并校验托管目录路径（拒绝 .. 父目录穿越） */
export function resolveYunzaiDir(yunzaiDir: string, baseDir = process.cwd()): string {
  const raw = (yunzaiDir || "").trim()
  if (!raw) throw TypeError("yunzai_dir 不能为空")
  const segments = raw.split(/[\\/]/)
  if (segments.includes("..")) {
    throw TypeError(`yunzai_dir 不允许包含父目录穿越 "..": ${yunzaiDir}`)
  }
  return path.isAbsolute(raw) ? path.normalize(raw) : path.resolve(baseDir, raw)
}

/** 合并默认值并规范化配置 */
export function normalizeYunzaiConfig(input?: Partial<YunzaiConfig> | null): YunzaiConfig {
  const merged: YunzaiConfig = {
    ...DEFAULT_YUNZAI_CONFIG,
    ...(input ?? {}),
    masters: Array.isArray(input?.masters)
      ? input.masters.map(v => String(v).trim()).filter(Boolean)
      : [...DEFAULT_YUNZAI_CONFIG.masters],
    preload_plugins: Array.isArray(input?.preload_plugins)
      ? input.preload_plugins.map(v => String(v).trim()).filter(Boolean)
      : [...DEFAULT_YUNZAI_CONFIG.preload_plugins],
  }
  if (typeof merged.bridge_path === "string" && !merged.bridge_path.trim()) {
    delete merged.bridge_path
  }
  if (typeof merged.bridge_token === "string" && !merged.bridge_token.trim()) {
    delete merged.bridge_token
  }
  if (typeof merged.node_cmd === "string" && !merged.node_cmd.trim()) {
    delete merged.node_cmd
  }
  if (typeof merged.redis_password === "string" && !merged.redis_password.trim()) {
    delete merged.redis_password
  }
  if (typeof merged.yunzai_repo_url === "string" && !merged.yunzai_repo_url.trim()) {
    delete merged.yunzai_repo_url
  }
  if (typeof merged.bridge_plugin_repo_url === "string" && !merged.bridge_plugin_repo_url.trim()) {
    delete merged.bridge_plugin_repo_url
  }
  return merged
}

/** 校验 YunzaiConfig 合法性 */
export function validateYunzaiConfig(
  rawConfig?: Partial<YunzaiConfig> | null,
  baseDir = process.cwd(),
): YunzaiConfig {
  const cfg = normalizeYunzaiConfig(rawConfig)

  if (cfg.mode !== "managed" && cfg.mode !== "external") {
    throw TypeError(`yunzai.mode 必须为 "managed" 或 "external"，当前为: ${String(cfg.mode)}`)
  }
  if (cfg.bridge_type !== "Socket" && cfg.bridge_type !== "WebSocket") {
    throw TypeError(
      `yunzai.bridge_type 必须为 "Socket" 或 "WebSocket"，当前为: ${String(cfg.bridge_type)}`,
    )
  }

  for (const [label, port] of [
    ["bridge_port", cfg.bridge_port],
    ["server_port", cfg.server_port],
    ["redis_port", cfg.redis_port],
  ] as const) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw TypeError(`yunzai.${label} 必须为 1-65535 的整数，当前为: ${String(port)}`)
    }
  }

  if (!Number.isInteger(cfg.redis_db) || cfg.redis_db < 0) {
    throw TypeError(`yunzai.redis_db 必须为非负整数，当前为: ${String(cfg.redis_db)}`)
  }

  if (
    typeof cfg.startup_timeout_secs !== "number" ||
    !Number.isFinite(cfg.startup_timeout_secs) ||
    cfg.startup_timeout_secs < 1
  ) {
    throw TypeError("yunzai.startup_timeout_secs 必须 >= 1")
  }

  if (cfg.bridge_path) {
    if (cfg.bridge_type === "WebSocket") {
      if (!cfg.bridge_path.startsWith("ws://") && !cfg.bridge_path.startsWith("wss://")) {
        throw TypeError(
          `WebSocket 模式下 bridge_path 必须以 ws:// 或 wss:// 开头: ${cfg.bridge_path}`,
        )
      }
      new URL(cfg.bridge_path)
    } else if (cfg.bridge_path.startsWith("ws://") || cfg.bridge_path.startsWith("wss://")) {
      throw TypeError(`Socket 模式下 bridge_path 不能使用 WebSocket 地址: ${cfg.bridge_path}`)
    }
  }

  if (cfg.mode === "managed") {
    resolveYunzaiDir(cfg.yunzai_dir, baseDir)
    resolveYunzaiRepoUrl(cfg)
    resolveBridgePluginRepoUrl(cfg)
    resolveNpmRegistryUrl(cfg.npm_registry)
    if (!cfg.pnpm_bin.trim()) {
      throw TypeError("yunzai.pnpm_bin 不能为空")
    }
    if (!cfg.redis_host.trim()) {
      throw TypeError("yunzai.redis_host 不能为空")
    }
    if (!cfg.redis_path.trim()) {
      throw TypeError("yunzai.redis_path 不能为空")
    }
    const usesTcpOrWsPort =
      !cfg.bridge_path ||
      cfg.bridge_path.startsWith("tcp://") ||
      cfg.bridge_path.startsWith("ws://") ||
      cfg.bridge_path.startsWith("wss://")
    if (usesTcpOrWsPort) {
      const endpoints = resolveBridgeEndpoints(cfg)
      const bridgePort =
        typeof endpoints.serverListenPath === "number"
          ? endpoints.serverListenPath
          : cfg.bridge_port
      if (bridgePort === cfg.server_port) {
        throw TypeError(
          `托管模式下桥接端口 (${bridgePort}) 不能与 Yunzai HTTP 服务端口 (${cfg.server_port}) 相同`,
        )
      }
    }
    for (const item of cfg.preload_plugins) {
      resolveYunzaiPluginSpec(item, cfg.git_source)
    }
  }

  return cfg
}

/** 生成 Draft 2020-12 JSON Schema（含 x-philia TUI/WebUI 动态表单注解） */
export function buildYunzaiSectionSchema(): PhiliaJsonSchema {
  return {
    type: "object",
    title: "TRSS-Yunzai 连接与托管配置",
    required: ["mode", "bridge_type", "bridge_host", "bridge_port"],
    properties: {
      mode: {
        type: "string",
        enum: ["managed", "external"],
        default: "managed",
        title: "运行模式",
        description: "managed 由 Philia 自动克隆安装并守护进程；external 连接外部已运行的 Yunzai",
        "x-philia": {
          group: "TRSS-Yunzai 基础桥接",
          order: 20,
          title: "运行模式",
          widget: "select",
          options: [
            {
              label: "托管模式 (managed) — 自动安装并守护 TRSS-Yunzai",
              value: "managed",
            },
            {
              label: "外部模式 (external) — 连接已运行的 TRSS-Yunzai",
              value: "external",
            },
          ],
        },
      },
      bridge_type: {
        type: "string",
        enum: ["Socket", "WebSocket"],
        default: "Socket",
        title: "桥接传输协议",
        "x-philia": {
          group: "TRSS-Yunzai 基础桥接",
          order: 21,
          title: "桥接传输协议",
          widget: "select",
          options: [
            { label: "Socket (TCP / 本地套接字)", value: "Socket" },
            { label: "WebSocket", value: "WebSocket" },
          ],
        },
      },
      bridge_host: {
        type: "string",
        default: "127.0.0.1",
        minLength: 1,
        title: "桥接主机地址",
        "x-philia": {
          group: "TRSS-Yunzai 基础桥接",
          order: 22,
          title: "桥接主机地址",
          widget: "text",
        },
      },
      bridge_port: {
        type: "integer",
        default: 2537,
        minimum: 1,
        maximum: 65535,
        title: "桥接端口",
        "x-philia": {
          group: "TRSS-Yunzai 基础桥接",
          order: 23,
          title: "桥接端口",
          widget: "port",
        },
      },
      bridge_path: {
        type: "string",
        title: "自定义桥接地址覆盖",
        description:
          "可选覆盖，如 tcp://127.0.0.1:2537、file:///tmp/yunzai.sock 或 ws://127.0.0.1:2537",
        "x-philia": {
          group: "TRSS-Yunzai 基础桥接",
          omitIfEmpty: true,
          order: 24,
          skipInWizard: true,
          title: "自定义桥接地址覆盖",
          widget: "text",
        },
      },
      bridge_token: {
        type: "string",
        title: "桥接访问令牌",
        description: "托管模式留空时将自动生成密码学随机令牌并同步至 config/Philia.yaml",
        "x-philia": {
          group: "TRSS-Yunzai 基础桥接",
          omitIfEmpty: true,
          order: 25,
          secret: true,
          skipInWizard: true,
          title: "桥接访问令牌",
          widget: "password",
        },
      },
      masters: {
        type: "array",
        items: { type: "string" },
        default: [],
        title: "主人账号列表",
        description: "允许执行 /yunzai 管理指令并同步至 Yunzai config/config/other.yaml",
        "x-philia": {
          group: "TRSS-Yunzai 基础桥接",
          order: 26,
          title: "主人账号列表",
          widget: "tags",
        },
      },
      yunzai_dir: {
        type: "string",
        default: "Yunzai",
        minLength: 1,
        title: "Yunzai 安装目录",
        "x-philia": {
          group: "TRSS-Yunzai 托管与自动安装",
          order: 30,
          title: "Yunzai 安装目录",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "text",
        },
      },
      git_source: {
        type: "string",
        default: "github",
        minLength: 1,
        title: "Git 仓库源",
        description:
          "支持 github / gitee / gitcode 预设或自定义 Git 基础地址（严格单源直连，不跨源静默回退）",
        "x-philia": {
          allowCustom: true,
          group: "TRSS-Yunzai 托管与自动安装",
          order: 31,
          title: "Git 仓库源",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "select",
          options: [
            { label: "GitHub (国外推荐)", value: "github" },
            { label: "Gitee (国内推荐)", value: "gitee" },
            { label: "GitCode", value: "gitcode" },
          ],
        },
      },
      yunzai_repo_url: {
        type: "string",
        title: "自定义 Yunzai 仓库地址",
        "x-philia": {
          group: "TRSS-Yunzai 托管与自动安装",
          omitIfEmpty: true,
          order: 32,
          skipInWizard: true,
          title: "自定义 Yunzai 仓库地址",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "text",
        },
      },
      bridge_plugin_repo_url: {
        type: "string",
        title: "自定义桥接插件仓库地址",
        "x-philia": {
          group: "TRSS-Yunzai 托管与自动安装",
          omitIfEmpty: true,
          order: 33,
          skipInWizard: true,
          title: "自定义桥接插件仓库地址",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "text",
        },
      },
      npm_registry: {
        type: "string",
        default: "default",
        title: "npm 镜像源",
        "x-philia": {
          allowCustom: true,
          group: "TRSS-Yunzai 托管与自动安装",
          order: 34,
          skipInWizard: true,
          title: "npm 镜像源",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "select",
          options: [
            { label: "沿用仓库默认 (.npmrc)", value: "default" },
            { label: "npm 官方源 (npmjs.org)", value: "official" },
            { label: "npmmirror 镜像", value: "npmmirror" },
            { label: "腾讯云镜像", value: "tencent" },
          ],
        },
      },
      pnpm_bin: {
        type: "string",
        default: "pnpm",
        minLength: 1,
        title: "pnpm 可执行文件",
        "x-philia": {
          group: "TRSS-Yunzai 托管与自动安装",
          order: 35,
          skipInWizard: true,
          title: "pnpm 可执行文件",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "text",
        },
      },
      node_cmd: {
        type: "string",
        title: "自定义启动命令",
        description: "留空时默认使用当前 Node.js 进程执行 app.js",
        "x-philia": {
          group: "TRSS-Yunzai 托管与自动安装",
          omitIfEmpty: true,
          order: 36,
          skipInWizard: true,
          title: "自定义启动命令",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "text",
        },
      },
      server_port: {
        type: "integer",
        default: 2536,
        minimum: 1,
        maximum: 65535,
        title: "Yunzai HTTP 服务端口",
        "x-philia": {
          group: "TRSS-Yunzai 托管与自动安装",
          order: 37,
          skipInWizard: true,
          title: "Yunzai HTTP 服务端口",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "port",
        },
      },
      redis_host: {
        type: "string",
        default: "127.0.0.1",
        minLength: 1,
        title: "Redis 主机地址",
        "x-philia": {
          group: "TRSS-Yunzai Redis 配置",
          order: 40,
          skipInWizard: true,
          title: "Redis 主机地址",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "text",
        },
      },
      redis_port: {
        type: "integer",
        default: 6379,
        minimum: 1,
        maximum: 65535,
        title: "Redis 端口",
        "x-philia": {
          group: "TRSS-Yunzai Redis 配置",
          order: 41,
          skipInWizard: true,
          title: "Redis 端口",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "port",
        },
      },
      redis_password: {
        type: "string",
        title: "Redis 密码",
        "x-philia": {
          group: "TRSS-Yunzai Redis 配置",
          omitIfEmpty: true,
          order: 42,
          secret: true,
          skipInWizard: true,
          title: "Redis 密码",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "password",
        },
      },
      redis_db: {
        type: "integer",
        default: 0,
        minimum: 0,
        title: "Redis 数据库编号",
        "x-philia": {
          group: "TRSS-Yunzai Redis 配置",
          order: 43,
          skipInWizard: true,
          title: "Redis 数据库编号",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "number",
        },
      },
      redis_path: {
        type: "string",
        default: "redis-server",
        minLength: 1,
        title: "redis-server 可执行路径",
        "x-philia": {
          group: "TRSS-Yunzai Redis 配置",
          order: 44,
          skipInWizard: true,
          title: "redis-server 可执行路径",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "text",
        },
      },
      auto_install: {
        type: "boolean",
        default: true,
        title: "启动时自动安装 TRSS-Yunzai",
        "x-philia": {
          group: "TRSS-Yunzai 托管与自动安装",
          order: 45,
          skipInWizard: true,
          title: "启动时自动安装 TRSS-Yunzai",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "checkbox",
        },
      },
      puppeteer_skip_download: {
        type: "boolean",
        default: true,
        title: "安装时跳过 Puppeteer 浏览器下载",
        "x-philia": {
          group: "TRSS-Yunzai 托管与自动安装",
          order: 46,
          skipInWizard: true,
          title: "安装时跳过 Puppeteer 浏览器下载",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "checkbox",
        },
      },
      disable_internal_auto_update: {
        type: "boolean",
        default: true,
        title: "禁用 Yunzai 内部定时自动更新",
        "x-philia": {
          group: "TRSS-Yunzai 托管与自动安装",
          order: 47,
          skipInWizard: true,
          title: "禁用 Yunzai 内部定时自动更新",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "checkbox",
        },
      },
      startup_timeout_secs: {
        type: "integer",
        default: 90,
        minimum: 1,
        title: "启动就绪等待超时（秒）",
        "x-philia": {
          group: "TRSS-Yunzai 托管与自动安装",
          order: 48,
          skipInWizard: true,
          title: "启动就绪等待超时（秒）",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "number",
        },
      },
      preload_plugins: {
        type: "array",
        items: { type: "string" },
        default: [],
        title: "预装 Yunzai 插件列表",
        description: "如 miao-plugin、Guoba-Plugin、owner/repo 或完整 Git URL",
        "x-philia": {
          group: "TRSS-Yunzai 托管与自动安装",
          order: 49,
          skipInWizard: true,
          title: "预装 Yunzai 插件列表",
          when: { path: "/yunzai/mode", equals: "managed" },
          widget: "tags",
        },
      },
    },
    "x-philia": {
      group: "TRSS-Yunzai 连接与托管配置",
      order: 20,
      title: "TRSS-Yunzai 连接与托管配置",
    },
  }
}
