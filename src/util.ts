import net from "node:net"
import type { Context } from "philia/plugin/context.js"
import type * as Philia from "philia/protocol/type"

export type CrossLangGroupEvent = Partial<Philia.Event.GroupMessage> & {
  user?: Partial<Philia.Event.GroupMessage["user"]> | null
  member?: Partial<Philia.Contact.GroupMember> | null
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI CSI/OSC stripping
const ANSI_REGEX = /\x1b(?:\[[0-9;?]*[A-Za-z]|\][^\x07]*(?:\x07|\x1b\\))/g

const SAFE_PLUGIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/

/** Yunzai 核心自带目录与桥接目录保护列表（禁止通过 /yunzai remove 误删） */
export const PROTECTED_YUNZAI_PLUGINS = new Set([
  "system",
  "adapter",
  "other",
  "example",
  "Philia-Plugin",
])

function pickNonEmptyString(...candidates: unknown[]): string {
  for (const value of candidates) {
    if (typeof value === "string") {
      const trimmed = value.trim()
      if (trimmed) return trimmed
    }
  }
  return ""
}

/** 提取消息事件中的纯文本内容（兼容 TS 与 philia-rs 跨语言载荷） */
export function extractMessageText(event?: Partial<Philia.Event.Message> | null): string {
  if (!event || typeof event !== "object") return ""
  if (Array.isArray(event.message)) {
    let buf = ""
    for (const seg of event.message) {
      if (seg && typeof seg === "object" && seg.type === "text" && typeof seg.data === "string") {
        buf += seg.data
      }
    }
    return buf
  }
  return typeof event.summary === "string" ? event.summary : ""
}

/** 解析发送者展示名 */
export function resolveDisplayName(event?: CrossLangGroupEvent | null): string {
  if (!event || typeof event !== "object") return ""
  const user = event.user && typeof event.user === "object" ? event.user : undefined
  const member = event.member && typeof event.member === "object" ? event.member : undefined
  const display = pickNonEmptyString(user?.card, member?.card, user?.name, member?.name)
  if (display) return display
  for (const id of [user?.id, member?.id]) {
    if (typeof id === "string" && id.trim()) return id.trim()
    if (typeof id === "number" && Number.isFinite(id)) return String(id)
  }
  return ""
}

/** 去除终端 ANSI 转义序列 */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "")
}

/** 校验 Yunzai 插件目录名称，拒绝路径穿越与非法字符 */
export function validatePluginName(name: string): string {
  const trimmed = name.trim()
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0") ||
    !SAFE_PLUGIN_NAME_RE.test(trimmed)
  ) {
    throw TypeError(`非法的 Yunzai 插件目录名称: ${name}`)
  }
  return trimmed
}

/** 跨平台命令行分词（支持单引号、双引号及 Windows 反斜杠路径） */
export function splitCommandLine(input: string): string[] {
  const args: string[] = []
  let current = ""
  let quote: "'" | '"' | null = null

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < input.length && input[i + 1] === '"') {
        current += '"'
        i++
      } else if (ch === quote) {
        quote = null
      } else {
        current += ch
      }
      continue
    }

    if (ch === "'" || ch === '"') {
      quote = ch
    } else if (ch === "\\" && i + 1 < input.length && input[i + 1] === '"') {
      current += '"'
      i++
    } else if (/\s/.test(ch)) {
      if (current.length > 0) {
        args.push(current)
        current = ""
      }
    } else {
      current += ch
    }
  }

  if (quote) {
    throw TypeError(`命令行包含未闭合引号: ${input}`)
  }
  if (current.length > 0) {
    args.push(current)
  }
  return args
}

/** 脱敏 URL 或地址中的 token 参数 */
export function redactEndpoint(endpoint: string, secret?: string): string {
  let out = endpoint.replace(/([?&](?:token|access_token)=)[^&#\s]+/gi, "$1***")
  if (secret && secret.trim().length > 0) {
    out = out.split(secret.trim()).join("***")
  }
  return out
}

/** 判断消息触发者是否具备管理权限（主人列表、Philia 权限配置或群主/管理员） */
export function hasAdminPermission(
  ctx: Context<Philia.Event.Message>,
  masters: readonly string[] = [],
): boolean {
  const uid = String(ctx.event.user?.id ?? "").trim()
  if (!uid) return false
  const perm = ctx.project.config.permission
  if (perm?.banned?.map(String).includes(uid)) return false
  if (masters.map(s => s.trim()).includes(uid)) return true
  if (perm?.owners?.map(String).includes(uid)) return true
  if (perm?.admins?.map(String).includes(uid)) return true

  const userRole = (ctx.event.user as { role?: string } | undefined)?.role
  const memberRole = (ctx.event as { member?: { role?: string } }).member?.role
  const role = userRole || memberRole
  return role === "owner" || role === "admin"
}

/** 探测 TCP 端口连通性 */
export function probeTcpPort(host: string, port: number, timeoutMs = 1500): Promise<boolean> {
  return new Promise(resolve => {
    const socket = net.createConnection({ host, port })
    let settled = false
    const finish = (ok: boolean) => {
      if (settled) return
      settled = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(timeoutMs)
    socket.once("connect", () => finish(true))
    socket.once("timeout", () => finish(false))
    socket.once("error", () => finish(false))
  })
}
