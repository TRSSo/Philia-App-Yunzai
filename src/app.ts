import path from "node:path"
import type { Client } from "philia/connect/common"
import { App } from "philia/plugin"
import * as Philia from "philia/project/project/philia.js"
import {
  createCommandConfigSchema,
  createLoggerConfigSchema,
  createPhiliaRpcSchema,
  type PhiliaJsonSchema,
  toPlainJsonSchema,
} from "philia/project/schema"
import { renderCreateWizard, renderSettingsMenu } from "philia/project/schema/tui.js"
import { type BridgeTuning, YunzaiBridge } from "./bridge.js"
import {
  buildYunzaiSectionSchema,
  DEFAULT_YUNZAI_CONFIG,
  validateYunzaiConfig,
  type YunzaiConfig,
} from "./config.js"
import { type SupervisorTuning, YunzaiSupervisor } from "./supervisor.js"

export const DEFAULT_PLUGIN_NAME = "Philia-App-Yunzai"

function normalizeRecordPatternKeys<T>(node: T): T {
  if (!node || typeof node !== "object") return node
  if (Array.isArray(node)) return node.map(normalizeRecordPatternKeys) as unknown as T
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "patternProperties" && v && typeof v === "object" && !Array.isArray(v)) {
      const pp: Record<string, unknown> = {}
      for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
        const canonicalKey = pk === "^.*$" ? "^[\\s\\S]*$" : pk
        pp[canonicalKey] = normalizeRecordPatternKeys(pv)
      }
      out[k] = pp
    } else {
      out[k] = normalizeRecordPatternKeys(v)
    }
  }
  return out as T
}

export interface IConfig extends App.IConfig {
  /** 绑定 TypeScript 插件目录名 */
  plugin?: string
  /** TRSS-Yunzai 托管与桥接配置 */
  yunzai: Partial<YunzaiConfig> & Pick<YunzaiConfig, "mode">
  /** 自定义基准目录（未指定时默认使用当前项目实例工作目录 `process.cwd()`） */
  baseDir?: string
  /** 桥接器调优参数（主要用于测试与高级调优） */
  bridgeTuning?: BridgeTuning
  /** 守护器调优参数（主要用于测试与高级调优） */
  supervisorTuning?: SupervisorTuning
}

/** TRSS-Yunzai 应用端项目入口 */
export class Project extends App.Project {
  declare config: IConfig
  readonly yunzaiConfig: YunzaiConfig
  readonly bridge: YunzaiBridge
  readonly supervisor?: YunzaiSupervisor

  constructor(config: IConfig) {
    const baseDir = config.baseDir || process.cwd()
    const validatedYunzai = validateYunzaiConfig(config.yunzai, baseDir)
    super(config, path.join(import.meta.dirname, "app"))
    this.yunzaiConfig = validatedYunzai
    this.bridge = new YunzaiBridge(this.yunzaiConfig, this.logger, config.bridgeTuning)
    if (this.yunzaiConfig.mode === "managed") {
      this.supervisor = new YunzaiSupervisor(
        this.yunzaiConfig,
        this.logger,
        baseDir,
        config.supervisorTuning,
      )
    }
  }

  static override getConfigSchema(
    name = DEFAULT_PLUGIN_NAME,
  ): ReturnType<typeof App.Project.getConfigSchema> {
    const schema: PhiliaJsonSchema = {
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      title: `${name} TypeScript 应用插件配置`,
      required: ["id", "name", "command", "yunzai", "philia"],
      properties: {
        id: {
          type: "string",
          minLength: 1,
          format: "ulid",
          title: "项目实例 ID",
          "x-philia": {
            autoGenerate: "ulid",
            order: 1,
            readonly: true,
            title: "项目实例 ID",
            widget: "hidden",
          },
        },
        name: {
          type: "string",
          minLength: 1,
          default: name,
          title: "应用插件名称",
          "x-philia": {
            order: 2,
            readonly: true,
            skipInWizard: true,
            title: "应用插件名称",
          },
        },
        plugin: {
          type: "string",
          default: name,
          title: "绑定 TypeScript 插件目录名",
          "x-philia": {
            omitIfEmpty: true,
            order: 3,
            readonly: true,
            skipInWizard: true,
            title: "绑定 TypeScript 插件目录名",
          },
        },
        command: toPlainJsonSchema(createCommandConfigSchema()),
        yunzai: buildYunzaiSectionSchema(),
        philia: toPlainJsonSchema(createPhiliaRpcSchema("Impl")),
        logger: toPlainJsonSchema(createLoggerConfigSchema()),
      },
      "x-philia": {
        title: `${name} TypeScript 应用插件配置`,
      },
    }
    return normalizeRecordPatternKeys(schema) as unknown as ReturnType<
      typeof App.Project.getConfigSchema
    >
  }

  static override async createConfig(name = DEFAULT_PLUGIN_NAME): Promise<IConfig> {
    return renderCreateWizard<IConfig>(Project.getConfigSchema(name), {
      resolveSource: Philia.Project.resolveDynamicSource,
      initialValues: {
        name,
        plugin: name,
        yunzai: { ...DEFAULT_YUNZAI_CONFIG },
      },
    })
  }

  static async editConfig(config: IConfig): Promise<IConfig> {
    const schemaName = config.plugin || config.name || DEFAULT_PLUGIN_NAME
    return (
      (await renderSettingsMenu<IConfig>(Project.getConfigSchema(schemaName), config, {
        resolveSource: Philia.Project.resolveDynamicSource,
      })) ?? config
    )
  }

  override async start(): Promise<void> {
    // 优先加载应用子插件并连接上游实现端，使 /yunzai 管理命令在自动安装与启动阶段始终可用
    await super.start()
    for (const ctx of this.ctx_map.values()) {
      this.bridge.attachUpstream(ctx)
    }

    if (!this.supervisor) {
      this.bridge.start()
      return
    }

    if (this.yunzaiConfig.auto_install) {
      try {
        const preseed = await this.supervisor.ensureInstalled()
        this.bridge.updateCredentials(preseed.clientTarget, preseed.effectiveBridgeToken)
      } catch (err) {
        this.supervisor.failWithError(err)
        this.logger.error(
          "TRSS-Yunzai 自动安装或依赖初始化失败，实例保持在线，修复后可通过 /yunzai start 重试:",
          err,
        )
        return
      }
    } else {
      try {
        const preseed = await this.supervisor.preseedConfigs()
        this.bridge.updateCredentials(preseed.clientTarget, preseed.effectiveBridgeToken)
      } catch (err) {
        this.logger.warn("预置 Yunzai 配置失败，将按当前配置继续启动:", err)
      }
    }

    await this.supervisor.start()
    const ready = await this.supervisor.waitForReady()
    if (!ready) {
      this.logger.warn(
        `等待 TRSS-Yunzai 就绪超过 ${this.yunzaiConfig.startup_timeout_secs}s，桥接器将继续在后台自动重连`,
      )
    }
    this.bridge.start()
  }

  override async connect(client: Client): Promise<void> {
    await super.connect(client)
    const ctx = this.ctx_map.get(client)
    if (ctx) {
      this.bridge.attachUpstream(ctx)
    }
  }

  override close(client: Client) {
    this.bridge.detachUpstream(client)
    return super.close(client)
  }

  override async stop(): Promise<void> {
    await this.bridge.stop()
    if (this.supervisor) {
      await this.supervisor.stop()
    }
    await super.stop()
  }
}

export default Project
