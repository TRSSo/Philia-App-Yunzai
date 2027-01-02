import crypto from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import YAML from "yaml"
import { resolveBridgeEndpoints, type YunzaiConfig } from "./config.js"

export const BRIDGE_CONNECTION_NAME = "Philia-App-Yunzai"

let atomicSeq = 0

export interface AtomicFsImpl {
  mkdir(dir: string, options: { recursive: true }): Promise<unknown>
  writeFile(
    filePath: string,
    data: string,
    options?: { encoding?: BufferEncoding; mode?: number },
  ): Promise<void>
  open?(
    filePath: string,
    flags: string,
    mode?: number,
  ): Promise<{
    writeFile(data: string, encoding: BufferEncoding): Promise<void>
    sync(): Promise<void>
    close(): Promise<void>
  }>
  rename(oldPath: string, newPath: string): Promise<void>
  rm(filePath: string, options?: { force?: boolean }): Promise<void>
  access?(filePath: string): Promise<void>
}

export interface WriteFileAtomicOptions {
  platform?: NodeJS.Platform
  fsImpl?: AtomicFsImpl
  mode?: number
}

const WIN32_REPLACE_ERR_CODES = new Set(["EEXIST", "EPERM", "EACCES"])

/** 原子写入文件（先写临时文件并刷盘再 rename，Windows 覆盖失败时先备份再替换并在失败后回滚） */
export async function writeFileAtomic(
  filePath: string,
  content: string,
  opts?: WriteFileAtomicOptions,
): Promise<void> {
  const platform = opts?.platform ?? process.platform
  const fsImpl: AtomicFsImpl = opts?.fsImpl ?? fs
  const mode = opts?.mode ?? 0o600
  const dir = path.dirname(filePath)
  await fsImpl.mkdir(dir, { recursive: true })
  const seq = ++atomicSeq
  const tmpPath = `${filePath}.tmp.${process.pid}.${seq}`
  if (typeof fsImpl.open === "function") {
    const handle = await fsImpl.open(tmpPath, "w", mode)
    try {
      await handle.writeFile(content, "utf8")
      await handle.sync()
    } finally {
      await handle.close()
    }
  } else {
    await fsImpl.writeFile(tmpPath, content, { encoding: "utf8", mode })
  }

  try {
    await fsImpl.rename(tmpPath, filePath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code
    if (platform === "win32" && code && WIN32_REPLACE_ERR_CODES.has(code)) {
      const backupPath = `${filePath}.bak.${process.pid}.${seq}`
      let movedToBackup = false
      let targetExists = false
      if (typeof fsImpl.access === "function") {
        try {
          await fsImpl.access(filePath)
          targetExists = true
        } catch (accessErr) {
          if ((accessErr as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
            targetExists = true
          }
        }
      } else {
        targetExists = true
      }

      if (targetExists) {
        try {
          await fsImpl.rename(filePath, backupPath)
          movedToBackup = true
        } catch (backupErr) {
          if ((backupErr as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
            await fsImpl.rm(tmpPath, { force: true }).catch(() => {})
            throw backupErr
          }
        }
      }

      try {
        await fsImpl.rename(tmpPath, filePath)
      } catch (replaceErr) {
        if (movedToBackup) {
          await fsImpl.rename(backupPath, filePath).catch(() => {})
        }
        await fsImpl.rm(tmpPath, { force: true }).catch(() => {})
        throw replaceErr
      }

      if (movedToBackup) {
        await fsImpl.rm(backupPath, { force: true }).catch(() => {})
      }
      return
    }

    await fsImpl.rm(tmpPath, { force: true }).catch(() => {})
    throw err
  }
}

/** 读取并校验 YAML 映射对象；仅文件不存在或内容为空时返回 {}，其他错误直接抛出以避免覆盖用户配置 */
export async function readYamlObject(filePath: string): Promise<Record<string, unknown>> {
  let raw: string
  try {
    raw = await fs.readFile(filePath, "utf8")
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return {}
    }
    const reason = err instanceof Error ? err.message : String(err)
    throw new Error(`读取 YAML 配置失败 (${filePath}): ${reason}`, { cause: err })
  }

  if (raw.trim() === "") {
    return {}
  }

  let parsed: unknown
  try {
    parsed = YAML.parse(raw)
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    throw new Error(`解析 YAML 配置失败 (${filePath}): ${reason}`, { cause: err })
  }

  if (parsed == null) {
    return {}
  }
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `YAML 配置根节点必须为对象 (${filePath})，实际类型为 ${Array.isArray(parsed) ? "array" : typeof parsed}`,
    )
  }
  return parsed as Record<string, unknown>
}

/** 定位当前宿主 Philia 根目录，用于为 plugins/Philia-Plugin 配置 link: 依赖 */
export function resolveHostPhiliaRoot(): string {
  const pkgUrl = import.meta.resolve("philia/package.json")
  return path.dirname(fileURLToPath(pkgUrl))
}

/**
 * 将 `plugins/Philia-Plugin/package.json` 中的 `philia` 依赖指向宿主 Philia 目录，
 * 避免在 `plugins/` 内创建软链接触发 Yunzai `pnpm-workspace.yaml` (`plugins/**`) 递归扫描。
 */
export async function linkPhiliaIntoBridgePlugin(
  bridgePluginDir: string,
  philiaRoot = resolveHostPhiliaRoot(),
): Promise<void> {
  const pkgPath = path.join(bridgePluginDir, "package.json")
  const raw = await fs.readFile(pkgPath, "utf8")
  const pkg = JSON.parse(raw) as {
    dependencies?: Record<string, string>
    [key: string]: unknown
  }
  const normalizedTarget = philiaRoot.replace(/\\/g, "/")
  pkg.dependencies = {
    ...(pkg.dependencies ?? {}),
    philia: `link:${normalizedTarget}`,
  }
  await writeFileAtomic(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`)
}

export interface PreseedResult {
  effectiveBridgeToken: string
  clientTarget: string
  serverListenPath: string | number
  serverAuth?: Record<string, string>
}

/**
 * 幂等预置 TRSS-Yunzai 无交互启动配置与 `config/Philia.yaml` 桥接配置，保留用户已有自定义字段
 */
export async function preseedYunzaiConfigs(
  yunzaiDir: string,
  cfg: YunzaiConfig,
): Promise<PreseedResult> {
  const defaultCfgDir = path.join(yunzaiDir, "config", "default_config")
  const activeCfgDir = path.join(yunzaiDir, "config", "config")
  await fs.mkdir(activeCfgDir, { recursive: true })

  // 1. 将缺失的 default_config/*.yaml 补齐到 config/config/
  const defaultEntries = await fs.readdir(defaultCfgDir).catch(() => [] as string[])
  for (const name of defaultEntries) {
    if (!name.endsWith(".yaml") && !name.endsWith(".yml")) continue
    const src = path.join(defaultCfgDir, name)
    const dst = path.join(activeCfgDir, name)
    try {
      await fs.access(dst)
    } catch {
      await fs.copyFile(src, dst)
    }
  }

  // 2. bot.yaml：按配置关闭内部定时自动更新，避免与监督器冲突
  const botYamlPath = path.join(activeCfgDir, "bot.yaml")
  const botObj = await readYamlObject(botYamlPath)
  if (cfg.disable_internal_auto_update) {
    botObj.update_time = 0
  }
  await writeFileAtomic(botYamlPath, YAML.stringify(botObj))

  // 3. redis.yaml：同步 Redis 连接信息
  const redisYamlPath = path.join(activeCfgDir, "redis.yaml")
  const redisObj = await readYamlObject(redisYamlPath)
  redisObj.host = cfg.redis_host
  redisObj.port = cfg.redis_port
  redisObj.db = cfg.redis_db
  redisObj.path = cfg.redis_path
  if (cfg.redis_password !== undefined) {
    redisObj.password = cfg.redis_password
  } else if (redisObj.password === undefined) {
    redisObj.password = ""
  }
  if (redisObj.username === undefined) {
    redisObj.username = ""
  }
  await writeFileAtomic(redisYamlPath, YAML.stringify(redisObj))

  // 4. server.yaml：同步 HTTP 端口并读取已有鉴权头（用于优雅 /exit 请求）
  const serverYamlPath = path.join(activeCfgDir, "server.yaml")
  const serverObj = await readYamlObject(serverYamlPath)
  serverObj.port = cfg.server_port
  let serverAuth: Record<string, string> | undefined
  if (serverObj.auth && typeof serverObj.auth === "object" && !Array.isArray(serverObj.auth)) {
    serverAuth = Object.fromEntries(
      Object.entries(serverObj.auth as Record<string, unknown>).map(([k, v]) => [k, String(v)]),
    )
  }
  await writeFileAtomic(serverYamlPath, YAML.stringify(serverObj))

  // 5. other.yaml：合并主人账号列表（保留已有主人）
  const otherYamlPath = path.join(activeCfgDir, "other.yaml")
  const otherObj = await readYamlObject(otherYamlPath)
  const existingMasterQQ = Array.isArray(otherObj.masterQQ)
    ? otherObj.masterQQ.map(v => String(v))
    : []
  for (const m of cfg.masters) {
    const trimmed = m.trim()
    if (trimmed && !existingMasterQQ.includes(trimmed)) {
      existingMasterQQ.push(trimmed)
    }
  }
  otherObj.masterQQ = existingMasterQQ
  if (!Array.isArray(otherObj.master)) {
    otherObj.master = []
  }
  await writeFileAtomic(otherYamlPath, YAML.stringify(otherObj))

  // 6. config/Philia.yaml：更新或插入托管桥接 Server 条目，保留用户手工添加的其他连接
  const philiaYamlPath = path.join(yunzaiDir, "config", "Philia.yaml")
  const philiaObj = await readYamlObject(philiaYamlPath)
  if (!philiaObj.tips) {
    philiaObj.tips = [
      "欢迎使用 TRSS-Yunzai Philia Plugin ! 作者：时雨🌌星空",
      "参考：https://github.com/TRSSo/Yunzai-Philia-Plugin",
    ]
  }
  if (!philiaObj.permission) philiaObj.permission = "master"
  if (!philiaObj.bot || typeof philiaObj.bot !== "object" || Array.isArray(philiaObj.bot)) {
    philiaObj.bot = {}
  }

  const rawConnectList = Array.isArray(philiaObj.connect) ? philiaObj.connect : []
  const existingManaged = rawConnectList.find((item): item is Record<string, unknown> =>
    Boolean(
      item &&
        typeof item === "object" &&
        (item as { name?: unknown }).name === BRIDGE_CONNECTION_NAME,
    ),
  )
  const existingToken =
    typeof existingManaged?.access_token === "string" && existingManaged.access_token.trim()
      ? existingManaged.access_token.trim()
      : undefined
  const effectiveBridgeToken =
    cfg.bridge_token?.trim() || existingToken || crypto.randomBytes(16).toString("hex")

  const endpoints = resolveBridgeEndpoints(cfg)
  const managedEntry: Record<string, unknown> = {
    name: BRIDGE_CONNECTION_NAME,
    type: cfg.bridge_type,
    role: "Server",
    path: endpoints.serverListenPath,
    access_token: effectiveBridgeToken,
  }
  if (cfg.bridge_type === "WebSocket" && endpoints.wsBindHost) {
    managedEntry.opts = {
      ws: {
        host: endpoints.wsBindHost,
      },
    }
  }

  const otherEntries = rawConnectList.filter(
    item =>
      !(
        item &&
        typeof item === "object" &&
        (item as { name?: unknown }).name === BRIDGE_CONNECTION_NAME
      ),
  )
  philiaObj.connect = [managedEntry, ...otherEntries]
  await writeFileAtomic(philiaYamlPath, YAML.stringify(philiaObj))

  return {
    effectiveBridgeToken,
    clientTarget: endpoints.clientTarget,
    serverListenPath: endpoints.serverListenPath,
    serverAuth,
  }
}
