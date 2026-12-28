import { type ChildProcess, spawn } from "node:child_process"
import fs from "node:fs/promises"
import path from "node:path"
import readline from "node:readline"
import type { Logger } from "philia/logger"
import {
  resolveBridgeEndpoints,
  resolveBridgePluginRepoUrl,
  resolveConnectHost,
  resolveNpmRegistryUrl,
  resolveYunzaiDir,
  resolveYunzaiPluginSpec,
  resolveYunzaiRepoUrl,
  type YunzaiConfig,
} from "./config.js"
import {
  linkPhiliaIntoBridgePlugin,
  type PreseedResult,
  preseedYunzaiConfigs,
  resolveHostPhiliaRoot,
} from "./preseed.js"
import {
  PROTECTED_YUNZAI_PLUGINS,
  probeTcpPort,
  splitCommandLine,
  stripAnsi,
  validatePluginName,
} from "./util.js"

/** Yunzai 主动停止约定退出码（不触发自动重启） */
export const YUNZAI_EXIT_STOP = 255

const DEFAULT_CRASH_WINDOW_MS = 120_000
const DEFAULT_MAX_CRASHES_IN_WINDOW = 5
const DEFAULT_INITIAL_BACKOFF_MS = 1_000
const DEFAULT_MAX_BACKOFF_MS = 30_000
const MAX_LOG_LINES = 200

export type SupervisorState =
  "stopped" | "installing" | "starting" | "running" | "updating" | "stopping" | "failed"

export interface SupervisorSnapshot {
  state: SupervisorState
  running: boolean
  pid?: number
  yunzaiDir: string
  crashLoopTripped: boolean
  lastExitCode: number | null
  logLineCount: number
}

export interface SupervisorTuning {
  crashWindowMs?: number
  maxCrashesInWindow?: number
  initialBackoffMs?: number
  maxBackoffMs?: number
  philiaRoot?: string
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

/**
 * TRSS-Yunzai 自动安装、插件管理与跨平台进程守护器
 */
export class YunzaiSupervisor {
  readonly yunzaiDir: string
  state: SupervisorState = "stopped"
  crashLoopTripped = false
  lastExitCode: number | null = null
  lastPreseed?: PreseedResult

  private child?: ChildProcess
  private loopPromise?: Promise<void>
  private stopRequested = false
  private restartRequested = false
  private wakeWaiter?: () => void
  private readonly logBuffer: string[] = []
  private opChain: Promise<unknown> = Promise.resolve()

  private readonly crashWindowMs: number
  private readonly maxCrashesInWindow: number
  private readonly initialBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly philiaRoot: string

  constructor(
    public config: YunzaiConfig,
    public logger: Logger,
    baseDir = process.cwd(),
    tuning: SupervisorTuning = {},
  ) {
    this.yunzaiDir = resolveYunzaiDir(config.yunzai_dir, baseDir)
    this.crashWindowMs = tuning.crashWindowMs ?? DEFAULT_CRASH_WINDOW_MS
    this.maxCrashesInWindow = tuning.maxCrashesInWindow ?? DEFAULT_MAX_CRASHES_IN_WINDOW
    this.initialBackoffMs = tuning.initialBackoffMs ?? DEFAULT_INITIAL_BACKOFF_MS
    this.maxBackoffMs = tuning.maxBackoffMs ?? DEFAULT_MAX_BACKOFF_MS
    this.philiaRoot = tuning.philiaRoot ?? resolveHostPhiliaRoot()
  }

  /** 串行化所有安装/更新/插件变更操作，防止并发 git 或 pnpm 竞态 */
  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.opChain.then(fn, fn)
    this.opChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private pushLogLine(stream: "stdout" | "stderr", rawLine: string): void {
    const clean = stripAnsi(rawLine).trimEnd()
    if (!clean) return
    const ts = new Date().toISOString().slice(11, 19)
    const entry = `[${ts}] ${clean}`
    this.logBuffer.push(entry)
    if (this.logBuffer.length > MAX_LOG_LINES) {
      this.logBuffer.splice(0, this.logBuffer.length - MAX_LOG_LINES)
    }
    if (stream === "stderr") {
      this.logger.warn(`[Yunzai] ${clean}`)
    } else {
      this.logger.info(`[Yunzai] ${clean}`)
    }
  }

  /** 获取最近 N 行 Yunzai 进程输出日志 */
  recentLogs(limit = 15): string[] {
    const n = Math.max(1, Math.min(MAX_LOG_LINES, Math.floor(limit)))
    return this.logBuffer.slice(-n)
  }

  snapshot(): SupervisorSnapshot {
    const pid = this.child?.pid
    return {
      state: this.state,
      running: Boolean(this.child && this.state === "running"),
      ...(pid ? { pid } : {}),
      yunzaiDir: this.yunzaiDir,
      crashLoopTripped: this.crashLoopTripped,
      lastExitCode: this.lastExitCode,
      logLineCount: this.logBuffer.length,
    }
  }

  private buildCommandEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = { ...process.env }
    if (this.config.puppeteer_skip_download) {
      env.PUPPETEER_SKIP_DOWNLOAD = "true"
      env.PUPPETEER_SKIP_CHROMIUM_DOWNLOAD = "true"
    }
    const registry = resolveNpmRegistryUrl(this.config.npm_registry)
    if (registry) {
      env.npm_config_registry = registry
    }
    return env
  }

  /** 执行外部命令（自动处理 Windows `.cmd` 包装与输出捕获） */
  private runCheckedCommand(cmd: string, args: string[], cwd: string): Promise<void> {
    const isKnownPkgMgr = /^(pnpm|npm|npx|yarn|corepack)$/i.test(path.basename(cmd, ".exe"))
    const isWinBatch = process.platform === "win32" && (isKnownPkgMgr || /\.(cmd|bat)$/i.test(cmd))
    const rawBin =
      process.platform === "win32" && isKnownPkgMgr && !/\.(cmd|bat|exe)$/i.test(cmd)
        ? `${cmd}.cmd`
        : cmd
    const bin =
      isWinBatch && rawBin.includes(" ") && !rawBin.startsWith('"') ? `"${rawBin}"` : rawBin

    return new Promise((resolve, reject) => {
      const proc = spawn(bin, args, {
        cwd,
        env: this.buildCommandEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        shell: isWinBatch,
        windowsHide: true,
      })

      let stderrTail = ""
      if (proc.stdout) {
        const rl = readline.createInterface({ input: proc.stdout })
        rl.on("line", line => this.pushLogLine("stdout", line))
      }
      if (proc.stderr) {
        const rl = readline.createInterface({ input: proc.stderr })
        rl.on("line", line => {
          stderrTail = `${stderrTail}\n${stripAnsi(line)}`.slice(-1200)
          this.pushLogLine("stderr", line)
        })
      }

      proc.once("error", err => {
        reject(new Error(`执行 ${cmd} ${args.join(" ")} 失败: ${err.message}`))
      })
      proc.once("close", code => {
        if (code === 0) resolve()
        else {
          const detail = stderrTail.trim() ? `: ${stderrTail.trim()}` : ""
          reject(new Error(`命令 ${cmd} ${args.join(" ")} 退出码 ${code}${detail}`))
        }
      })
    })
  }

  /** 检查并预置配置 */
  async preseedConfigs(): Promise<PreseedResult> {
    const res = await preseedYunzaiConfigs(this.yunzaiDir, this.config)
    this.lastPreseed = res
    return res
  }

  /** 确保 TRSS-Yunzai、Yunzai-Philia-Plugin、预装插件与 workspace 依赖已安装就绪 */
  async ensureInstalled(): Promise<PreseedResult> {
    return this.runExclusive(async () => {
      const prevState = this.state
      this.state = "installing"
      try {
        const pkgPath = path.join(this.yunzaiDir, "package.json")
        const hasYunzai = await pathExists(pkgPath)

        if (!hasYunzai) {
          const repoUrl = resolveYunzaiRepoUrl(this.config)
          this.logger.info(`正在从 ${repoUrl} 克隆 TRSS-Yunzai -> ${this.yunzaiDir}`)
          await fs.mkdir(path.dirname(this.yunzaiDir), { recursive: true })
          await this.runCheckedCommand(
            "git",
            ["clone", "--depth", "1", repoUrl, this.yunzaiDir],
            path.dirname(this.yunzaiDir),
          )
        }

        // 确保 plugins/Philia-Plugin 桥接插件存在并链接宿主 philia
        const bridgePluginDir = path.join(this.yunzaiDir, "plugins", "Philia-Plugin")
        const bridgeEntry = path.join(bridgePluginDir, "index.js")
        let needPnpmInstall =
          !hasYunzai || !(await pathExists(path.join(this.yunzaiDir, "node_modules")))

        if (!(await pathExists(bridgeEntry))) {
          const bridgeRepoUrl = resolveBridgePluginRepoUrl(this.config)
          this.logger.info(`正在从 ${bridgeRepoUrl} 安装桥接插件 plugins/Philia-Plugin`)
          await fs.mkdir(path.join(this.yunzaiDir, "plugins"), { recursive: true })
          await fs.rm(bridgePluginDir, { recursive: true, force: true })
          await this.runCheckedCommand(
            "git",
            ["clone", "--depth", "1", bridgeRepoUrl, bridgePluginDir],
            this.yunzaiDir,
          )
          needPnpmInstall = true
        }

        if (await pathExists(path.join(bridgePluginDir, "package.json"))) {
          await linkPhiliaIntoBridgePlugin(bridgePluginDir, this.philiaRoot)
          if (!(await pathExists(path.join(bridgePluginDir, "node_modules", "philia")))) {
            needPnpmInstall = true
          }
        }

        // 安装缺失的 preload_plugins（失败仅告警，不阻断主流程）
        for (const spec of this.config.preload_plugins) {
          try {
            const { dirName, repoUrl } = resolveYunzaiPluginSpec(spec, this.config.git_source)
            const targetDir = path.join(this.yunzaiDir, "plugins", dirName)
            if (!(await pathExists(targetDir))) {
              this.logger.info(`正在预装 Yunzai 插件 ${dirName} (${repoUrl})`)
              await fs.mkdir(path.dirname(targetDir), { recursive: true })
              await this.runCheckedCommand(
                "git",
                ["clone", "--depth", "1", repoUrl, targetDir],
                this.yunzaiDir,
              )
              if (await pathExists(path.join(targetDir, "package.json"))) {
                needPnpmInstall = true
              }
            }
          } catch (err) {
            this.logger.warn(`预装插件 ${spec} 失败，已跳过:`, err)
          }
        }

        if (needPnpmInstall) {
          this.logger.info("正在执行 pnpm install 安装 TRSS-Yunzai 及插件依赖...")
          await this.runCheckedCommand(
            this.config.pnpm_bin,
            ["install", "--no-frozen-lockfile"],
            this.yunzaiDir,
          )
        }

        return await this.preseedConfigs()
      } finally {
        if (this.state === "installing") {
          this.state = prevState === "installing" ? "stopped" : prevState
        }
      }
    })
  }

  /** 列出已安装的自定义 Yunzai 插件 */
  async listInstalledPlugins(): Promise<string[]> {
    const pluginsDir = path.join(this.yunzaiDir, "plugins")
    const entries = await fs.readdir(pluginsDir, { withFileTypes: true }).catch(() => [])
    const names: string[] = []
    for (const entry of entries) {
      if (!entry.isDirectory()) continue
      if (entry.name.startsWith(".") || entry.name.startsWith("_")) continue
      if (["system", "adapter", "other", "example"].includes(entry.name)) continue
      names.push(entry.name)
    }
    return names.sort((a, b) => a.localeCompare(b))
  }

  /** 安装单个 Yunzai 插件 */
  async installPlugin(nameOrUrl: string): Promise<string> {
    return this.runExclusive(async () => {
      if (!(await pathExists(path.join(this.yunzaiDir, "package.json")))) {
        throw Error("TRSS-Yunzai 尚未安装，请先启动自动安装")
      }
      const { dirName, repoUrl } = resolveYunzaiPluginSpec(nameOrUrl, this.config.git_source)
      const targetDir = path.join(this.yunzaiDir, "plugins", dirName)
      if (await pathExists(targetDir)) {
        throw Error(`插件目录已存在: ${dirName}`)
      }
      await fs.mkdir(path.dirname(targetDir), { recursive: true })
      await this.runCheckedCommand(
        "git",
        ["clone", "--depth", "1", repoUrl, targetDir],
        this.yunzaiDir,
      )
      if (dirName === "Philia-Plugin" && (await pathExists(path.join(targetDir, "package.json")))) {
        await linkPhiliaIntoBridgePlugin(targetDir, this.philiaRoot)
      }
      if (await pathExists(path.join(targetDir, "package.json"))) {
        await this.runCheckedCommand(
          this.config.pnpm_bin,
          ["install", "--no-frozen-lockfile"],
          this.yunzaiDir,
        )
      }
      return dirName
    })
  }

  /** 更新 Yunzai 本体或插件（target: "core" | "all" | 具体插件名） */
  async updateTarget(target = "all"): Promise<string[]> {
    return this.runExclusive(async () => {
      if (!(await pathExists(path.join(this.yunzaiDir, "package.json")))) {
        throw Error("TRSS-Yunzai 尚未安装")
      }
      const prevState = this.state
      this.state = "updating"
      try {
        const trimmed = (target || "all").trim()
        const bridgePluginDir = path.join(this.yunzaiDir, "plugins", "Philia-Plugin")

        if (trimmed.toLowerCase() === "core") {
          const updated: string[] = []
          if (await pathExists(path.join(this.yunzaiDir, ".git"))) {
            await this.runCheckedCommand("git", ["pull", "--ff-only"], this.yunzaiDir)
            updated.push("Yunzai")
          }
          if (await pathExists(path.join(bridgePluginDir, ".git"))) {
            await this.runCheckedCommand(
              "git",
              ["checkout", "--", "package.json"],
              bridgePluginDir,
            ).catch(() => {})
            await this.runCheckedCommand("git", ["pull", "--ff-only"], bridgePluginDir)
            await linkPhiliaIntoBridgePlugin(bridgePluginDir, this.philiaRoot)
            updated.push("Philia-Plugin")
          }
          await this.runCheckedCommand(
            this.config.pnpm_bin,
            ["install", "--no-frozen-lockfile"],
            this.yunzaiDir,
          )
          return updated
        }

        const pluginsDir = path.join(this.yunzaiDir, "plugins")
        const candidates: string[] = []
        if (!trimmed || trimmed.toLowerCase() === "all") {
          const entries = await fs.readdir(pluginsDir, { withFileTypes: true }).catch(() => [])
          for (const entry of entries) {
            if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name.startsWith("_")) {
              continue
            }
            if (await pathExists(path.join(pluginsDir, entry.name, ".git"))) {
              candidates.push(entry.name)
            }
          }
        } else {
          const safe = validatePluginName(trimmed)
          const dir = path.join(pluginsDir, safe)
          if (!(await pathExists(path.join(dir, ".git")))) {
            throw Error(`未找到基于 Git 安装的插件: ${safe}`)
          }
          candidates.push(safe)
        }

        let needInstall = false
        const updated: string[] = []
        for (const name of candidates) {
          const dir = path.join(pluginsDir, name)
          if (name === "Philia-Plugin") {
            await this.runCheckedCommand("git", ["checkout", "--", "package.json"], dir).catch(
              () => {},
            )
          }
          await this.runCheckedCommand("git", ["pull", "--ff-only"], dir)
          if (name === "Philia-Plugin" && (await pathExists(path.join(dir, "package.json")))) {
            await linkPhiliaIntoBridgePlugin(dir, this.philiaRoot)
          }
          if (await pathExists(path.join(dir, "package.json"))) {
            needInstall = true
          }
          updated.push(name)
        }

        if (needInstall) {
          await this.runCheckedCommand(
            this.config.pnpm_bin,
            ["install", "--no-frozen-lockfile"],
            this.yunzaiDir,
          )
        }
        return updated
      } finally {
        if (this.state === "updating") {
          this.state = prevState === "updating" ? "stopped" : prevState
        }
      }
    })
  }

  /** 移除指定 Yunzai 插件（保护核心目录与 Philia-Plugin 桥接目录） */
  async removePlugin(name: string): Promise<string> {
    return this.runExclusive(async () => {
      const safe = validatePluginName(name)
      if (PROTECTED_YUNZAI_PLUGINS.has(safe)) {
        throw Error(`核心或桥接组件 "${safe}" 受保护，禁止删除`)
      }
      const targetDir = path.join(this.yunzaiDir, "plugins", safe)
      if (!(await pathExists(targetDir))) {
        throw Error(`插件不存在: ${safe}`)
      }
      await fs.rm(targetDir, { recursive: true, force: true })
      return safe
    })
  }

  /** 等待 Yunzai 桥接端口或 HTTP 服务端口就绪 */
  async waitForReady(timeoutMs = this.config.startup_timeout_secs * 1000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs
    const endpoints = resolveBridgeEndpoints(this.config)
    const host = resolveConnectHost(this.config.bridge_host)
    const checkBridgePort =
      typeof endpoints.serverListenPath === "number"
        ? endpoints.serverListenPath
        : typeof endpoints.serverListenPath === "string" &&
            endpoints.serverListenPath.startsWith("tcp://")
          ? this.config.bridge_port
          : undefined

    while (Date.now() < deadline && !this.stopRequested) {
      if (!this.child && this.state === "failed") return false
      if (checkBridgePort && (await probeTcpPort(host, checkBridgePort, 500))) {
        return true
      }
      if (await probeTcpPort("127.0.0.1", this.config.server_port, 500)) {
        return true
      }
      await this.sleepInterruptible(200)
    }
    return false
  }

  private sleepInterruptible(ms: number): Promise<void> {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.wakeWaiter = undefined
        resolve()
      }, ms)
      this.wakeWaiter = () => {
        clearTimeout(timer)
        this.wakeWaiter = undefined
        resolve()
      }
    })
  }

  private wake(): void {
    this.wakeWaiter?.()
  }

  /** 启动托管守护循环 */
  async start(): Promise<void> {
    if (this.loopPromise) return
    this.stopRequested = false
    this.restartRequested = false
    this.crashLoopTripped = false

    const redisReachable = await probeTcpPort(
      resolveConnectHost(this.config.redis_host),
      this.config.redis_port,
      1200,
    )
    if (!redisReachable) {
      const isLoopback = ["127.0.0.1", "localhost", "::1"].includes(
        this.config.redis_host.trim().toLowerCase(),
      )
      if (isLoopback) {
        this.logger.info(
          `本地 Redis (${this.config.redis_host}:${this.config.redis_port}) 尚未监听，将交由 TRSS-Yunzai 按配置尝试拉起 ${this.config.redis_path}`,
        )
      } else {
        this.logger.warn(
          `远端 Redis (${this.config.redis_host}:${this.config.redis_port}) 当前无法连接，TRSS-Yunzai 启动可能会退出`,
        )
      }
    }

    this.state = "starting"
    this.loopPromise = this.superviseLoop().finally(() => {
      this.loopPromise = undefined
    })
  }

  /** 请求重启托管进程（若已熔断或停止则重新拉起） */
  async restart(): Promise<void> {
    this.crashLoopTripped = false
    if (!this.loopPromise) {
      await this.start()
      return
    }
    this.restartRequested = true
    this.wake()
    await this.terminateChild()
  }

  /** 停止托管进程与守护循环 */
  async stop(): Promise<void> {
    this.stopRequested = true
    this.restartRequested = false
    this.state = "stopping"
    this.wake()
    await this.terminateChild()
    if (this.loopPromise) {
      await this.loopPromise.catch(() => {})
    }
    this.state = "stopped"
  }

  private resolveSpawnSpec(): { command: string; args: string[] } {
    const custom = this.config.node_cmd?.trim()
    if (custom) {
      const tokens = splitCommandLine(custom)
      if (tokens.length === 0) throw TypeError("node_cmd 解析结果为空")
      return { command: tokens[0], args: tokens.slice(1) }
    }
    return { command: process.execPath, args: ["app.js"] }
  }

  private async superviseLoop(): Promise<void> {
    const crashTimestamps: number[] = []
    let backoffMs = this.initialBackoffMs

    while (!this.stopRequested) {
      const { command, args } = this.resolveSpawnSpec()
      this.state = "starting"
      const spawnTime = Date.now()

      let exitCode: number | null = null
      try {
        exitCode = await this.spawnAndWait(command, args)
      } catch (err) {
        this.logger.error("启动 TRSS-Yunzai 进程失败:", err)
        if (this.stopRequested) break
        await this.sleepInterruptible(backoffMs)
        backoffMs = Math.min(this.maxBackoffMs, backoffMs * 2)
        continue
      }

      this.lastExitCode = exitCode

      if (this.stopRequested) break

      if (this.restartRequested) {
        this.restartRequested = false
        backoffMs = this.initialBackoffMs
        await this.sleepInterruptible(250)
        continue
      }

      // 正常退出（0 或 Yunzai 外部守护退出码 255）不再自动重启
      if (exitCode === 0 || exitCode === YUNZAI_EXIT_STOP) {
        this.logger.info(`TRSS-Yunzai 进程已正常退出 (code=${exitCode})`)
        this.state = "stopped"
        return
      }

      const now = Date.now()
      // 若稳定运行超过崩溃窗口时长，重置退避时间
      if (now - spawnTime > this.crashWindowMs) {
        backoffMs = this.initialBackoffMs
      }

      crashTimestamps.push(now)
      while (crashTimestamps.length > 0 && now - crashTimestamps[0] > this.crashWindowMs) {
        crashTimestamps.shift()
      }

      if (crashTimestamps.length >= this.maxCrashesInWindow) {
        this.crashLoopTripped = true
        this.state = "failed"
        this.logger.error(
          `TRSS-Yunzai 在 ${Math.round(this.crashWindowMs / 1000)}s 内连续异常退出 ${crashTimestamps.length} 次（最后退出码 ${exitCode}），已触发崩溃熔断；修复后可执行 /yunzai start 恢复`,
        )
        return
      }

      this.logger.warn(
        `TRSS-Yunzai 进程异常退出 (code=${exitCode})，将在 ${backoffMs}ms 后自动重启...`,
      )
      await this.sleepInterruptible(backoffMs)
      backoffMs = Math.min(this.maxBackoffMs, backoffMs * 2)
    }

    this.state = "stopped"
  }

  private spawnAndWait(command: string, args: string[]): Promise<number | null> {
    return new Promise((resolve, reject) => {
      const child = spawn(command, args, {
        cwd: this.yunzaiDir,
        env: this.buildCommandEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      })

      let spawned = false
      child.once("spawn", () => {
        spawned = true
        this.child = child
        this.state = "running"
        this.logger.info(`托管 TRSS-Yunzai 进程已启动 (PID=${child.pid})`)
      })

      if (child.stdout) {
        const rl = readline.createInterface({ input: child.stdout })
        rl.on("line", line => this.pushLogLine("stdout", line))
      }
      if (child.stderr) {
        const rl = readline.createInterface({ input: child.stderr })
        rl.on("line", line => this.pushLogLine("stderr", line))
      }

      child.once("error", err => {
        if (this.child === child) this.child = undefined
        if (!spawned) reject(err)
      })

      child.once("close", code => {
        if (this.child === child) this.child = undefined
        resolve(code)
      })
    })
  }

  /**
   * 优雅关闭 TRSS-Yunzai 子进程树：
   * 1. 优先请求 Yunzai `GET /exit` 触发 `Bot.exitEvent()` 与 `redis.save()`；
   * 2. 超时后在 Unix 发送进程组 `-pid` SIGTERM -> SIGKILL，在 Windows 执行 `taskkill /T /F /PID`。
   */
  private async terminateChild(): Promise<void> {
    const child = this.child
    if (!child || child.exitCode !== null) return
    const pid = child.pid

    const waitExit = (ms: number) =>
      new Promise<boolean>(resolve => {
        if (child.exitCode !== null) {
          resolve(true)
          return
        }
        const timer = setTimeout(() => {
          child.off("close", onClose)
          resolve(false)
        }, ms)
        const onClose = () => {
          clearTimeout(timer)
          resolve(true)
        }
        child.once("close", onClose)
      })

    // 1. 尝试调用 Yunzai HTTP /exit 优雅退出钩子
    try {
      const headers = this.lastPreseed?.serverAuth
      await fetch(`http://127.0.0.1:${this.config.server_port}/exit`, {
        ...(headers ? { headers } : {}),
        signal: AbortSignal.timeout(1200),
      })
    } catch {}

    if (await waitExit(2500)) return

    // 2. 平台级进程树终止
    if (process.platform === "win32" && pid) {
      await new Promise<void>(resolve => {
        const killer = spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
          stdio: "ignore",
          windowsHide: true,
        })
        killer.once("error", () => resolve())
        killer.once("close", () => resolve())
      })
      try {
        child.kill()
      } catch {}
      await waitExit(2000)
      return
    }

    if (pid) {
      try {
        process.kill(-pid, "SIGTERM")
      } catch {
        try {
          child.kill("SIGTERM")
        } catch {}
      }
      if (await waitExit(2500)) return
      try {
        process.kill(-pid, "SIGKILL")
      } catch {
        try {
          child.kill("SIGKILL")
        } catch {}
      }
      await waitExit(1500)
    }
  }
}
