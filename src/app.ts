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
import { getProjectDir } from "philia/util"
import { YunzaiBridge } from "./bridge.js"
import {
  buildYunzaiSectionSchema,
  DEFAULT_YUNZAI_CONFIG,
  validateYunzaiConfig,
  type YunzaiConfig,
} from "./config.js"
import { YunzaiSupervisor } from "./supervisor.js"

export interface IConfig extends App.IConfig {
  /** 绑定 TypeScript 插件目录名 */
  plugin?: string
  /** TRSS-Yunzai 托管与桥接配置 */
  yunzai: Partial<YunzaiConfig> & Pick<YunzaiConfig, "mode">
  /** 自定义基准目录（主要用于测试隔离，未指定时使用 Project/App/<name>） */
  baseDir?: string
}

/** TRSS-Yunzai 应用端项目入口 */
export class Project extends App.Project {
  declare config: IConfig
  readonly yunzaiConfig: YunzaiConfig
  readonly bridge: YunzaiBridge
  readonly supervisor?: YunzaiSupervisor

  constructor(config: IConfig) {
    const baseDir = config.baseDir || getProjectDir("App", config.name || "Yunzai")
    const validatedYunzai = validateYunzaiConfig(config.yunzai, baseDir)
    super(config, path.join(import.meta.dirname, "app"))
    this.yunzaiConfig = validatedYunzai
    this.bridge = new YunzaiBridge(this.yunzaiConfig, this.logger)
    if (this.yunzaiConfig.mode === "managed") {
      this.supervisor = new YunzaiSupervisor(this.yunzaiConfig, this.logger, baseDir)
    }
  }

  static override getConfigSchema(name = "Yunzai"): ReturnType<typeof App.Project.getConfigSchema> {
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
          default: "philia-app-yunzai",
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
    return schema as unknown as ReturnType<typeof App.Project.getConfigSchema>
  }

  static override async createConfig(name = "Yunzai"): Promise<IConfig> {
    return renderCreateWizard<IConfig>(Project.getConfigSchema(name), {
      resolveSource: Philia.Project.resolveDynamicSource,
      initialValues: {
        name,
        plugin: "philia-app-yunzai",
        yunzai: { ...DEFAULT_YUNZAI_CONFIG },
      },
    })
  }

  static async editConfig(config: IConfig): Promise<IConfig> {
    return (
      (await renderSettingsMenu<IConfig>(Project.getConfigSchema(config.name || "Yunzai"), config, {
        resolveSource: Philia.Project.resolveDynamicSource,
      })) ?? config
    )
  }

  override async start(): Promise<void> {
    if (this.supervisor) {
      if (this.yunzaiConfig.auto_install) {
        const preseed = await this.supervisor.ensureInstalled()
        this.bridge.updateCredentials(preseed.clientTarget, preseed.effectiveBridgeToken)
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
    }

    this.bridge.start()
    await super.start()
    for (const ctx of this.ctx_map.values()) {
      this.bridge.attachUpstream(ctx)
    }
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
    this.bridge.stop()
    if (this.supervisor) {
      await this.supervisor.stop()
    }
    await super.stop()
  }
}

export default Project
