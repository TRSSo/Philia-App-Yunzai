import { createPlugin } from "philia/plugin"
import type * as Philia from "philia/protocol/type"
import type { Project as YunzaiProject } from "../app.js"
import { PRESET_YUNZAI_PLUGINS } from "../config.js"
import { hasAdminPermission } from "../util.js"

const USAGE_TEXT =
  "用法: /yunzai <status|start|stop|restart|logs [行数]|plugins|install <插件名或Git地址>|update [core|all|插件名]|remove <插件名>>"

/**
 * TRSS-Yunzai 聊天管理指令插件（高优先级 -50，避免管理命令透传至下游 Yunzai）
 */
export const adminPlugin = new createPlugin(
  "Yunzai 管理",
  "管理托管或外部连接的 TRSS-Yunzai 实例、桥接会话与插件",
  -50,
).command<Philia.Event.Message>(/^(?:yunzai|云崽)(?:\s+([\s\S]+))?$/i, async (ctx, match) => {
  const hostProject = ctx.project as unknown as Partial<YunzaiProject>
  const yunzaiCfg = hostProject.yunzaiConfig
  const masters = yunzaiCfg?.masters ?? []

  if (!hasAdminPermission(ctx, masters)) {
    await ctx.reply("权限不足：仅主人或管理员可执行 /yunzai 命令。")
    return
  }

  const rawArgs = (match[1] ?? "").trim()
  const tokens = rawArgs ? rawArgs.split(/\s+/) : []
  const sub = (tokens[0] ?? "status").toLowerCase()
  const restArg = tokens.slice(1).join(" ").trim()

  const bridge = hostProject.bridge
  const supervisor = hostProject.supervisor

  if (sub === "status" || sub === "状态") {
    const lines: string[] = [`模式: ${yunzaiCfg?.mode ?? "unknown"}`]
    if (bridge) {
      const snap = bridge.snapshot()
      const onlineCount = snap.sessions.filter(s => s.open && s.subscribed).length
      lines.push(
        `桥接状态: ${onlineCount}/${snap.sessions.length} 个账号已就绪 (${snap.bridgeType} -> ${snap.endpoint})`,
      )
      lines.push(
        `桥接统计: 出站事件=${snap.metrics.txEvents} 入站API=${snap.metrics.rxApiCalls} 重连=${snap.metrics.reconnects} 丢弃=${snap.metrics.droppedEvents}`,
      )
    }
    if (supervisor) {
      const sup = supervisor.snapshot()
      const pidLabel = sup.pid ? String(sup.pid) : "-"
      const exitLabel = sup.lastExitCode !== null ? String(sup.lastExitCode) : "-"
      lines.push(
        `托管进程: ${sup.state} (PID: ${pidLabel}, 熔断: ${sup.crashLoopTripped ? "是" : "否"}, 上次退出码: ${exitLabel})`,
      )
      if (sup.lastError) {
        lines.push(`最近错误: ${sup.lastError}`)
      }
      const installed = await supervisor.listInstalledPlugins()
      lines.push(
        `已安装 Yunzai 插件 (${installed.length}): ${installed.length > 0 ? installed.join(", ") : "无"}`,
      )
    }
    await ctx.reply(lines.join("\n"))
    return
  }

  if (sub === "start" || sub === "启动") {
    if (!supervisor) {
      await ctx.reply("当前为外部模式 (external)，无需启动托管进程。")
      return
    }
    if (yunzaiCfg?.auto_install) {
      await supervisor.ensureInstalled()
      if (supervisor.lastPreseed && bridge) {
        bridge.updateCredentials(
          supervisor.lastPreseed.clientTarget,
          supervisor.lastPreseed.effectiveBridgeToken,
        )
      }
    }
    await supervisor.start()
    await ctx.reply("已触发托管 TRSS-Yunzai 进程启动。")
    return
  }

  if (sub === "stop" || sub === "停止") {
    if (!supervisor) {
      await ctx.reply("当前为外部模式 (external)，不支持停止外部 Yunzai 进程。")
      return
    }
    await supervisor.stop()
    await ctx.reply("已停止托管 TRSS-Yunzai 进程。")
    return
  }

  if (sub === "restart" || sub === "重启") {
    if (supervisor) {
      await supervisor.restart()
      await ctx.reply("已触发托管 TRSS-Yunzai 进程重启。")
    } else if (bridge) {
      bridge.reconnectAll()
      await ctx.reply("已触发外部 TRSS-Yunzai 桥接重连。")
    } else {
      await ctx.reply("桥接器尚未初始化。")
    }
    return
  }

  if (sub === "logs" || sub === "log" || sub === "日志") {
    if (!supervisor) {
      await ctx.reply("当前为外部模式 (external)，无法读取托管进程日志。")
      return
    }
    const count = restArg ? Math.min(50, Math.max(1, Number.parseInt(restArg, 10) || 15)) : 15
    const logs = supervisor.recentLogs(count)
    await ctx.reply(logs.length > 0 ? logs.join("\n") : "暂无托管进程日志输出。")
    return
  }

  if (sub === "plugins" || sub === "插件") {
    const presets = Object.keys(PRESET_YUNZAI_PLUGINS).join(", ")
    if (!supervisor) {
      await ctx.reply(`仅托管模式支持扫描本地插件目录。\n内置预设插件: ${presets}`)
      return
    }
    const installed = await supervisor.listInstalledPlugins()
    await ctx.reply(
      `已安装插件 (${installed.length}): ${installed.length > 0 ? installed.join(", ") : "无"}\n内置预设插件: ${presets}`,
    )
    return
  }

  if (sub === "install" || sub === "安装") {
    if (!supervisor) {
      await ctx.reply("仅托管模式 (managed) 支持自动安装 Yunzai 插件。")
      return
    }
    if (!restArg) {
      await ctx.reply("用法: /yunzai install <预设名 | owner/repo | 完整Git地址>")
      return
    }
    try {
      const dirName = await supervisor.installPlugin(restArg)
      await ctx.reply(`已安装 Yunzai 插件: ${dirName}（执行 /yunzai restart 生效）`)
    } catch (err) {
      await ctx.reply(`安装失败: ${err instanceof Error ? err.message : String(err)}`)
    }
    return
  }

  if (sub === "update" || sub === "更新") {
    if (!supervisor) {
      await ctx.reply("仅托管模式 (managed) 支持自动更新 TRSS-Yunzai 与插件。")
      return
    }
    try {
      const target = restArg || "all"
      const updated = await supervisor.updateTarget(target)
      if (updated.length === 0) {
        await ctx.reply("没有找到可更新的 Git 插件仓库。")
      } else {
        await ctx.reply(`已更新 (${updated.length}): ${updated.join(", ")}`)
      }
    } catch (err) {
      await ctx.reply(`更新失败: ${err instanceof Error ? err.message : String(err)}`)
    }
    return
  }

  if (sub === "remove" || sub === "卸载" || sub === "删除") {
    if (!supervisor) {
      await ctx.reply("仅托管模式 (managed) 支持移除 Yunzai 插件。")
      return
    }
    if (!restArg) {
      await ctx.reply("用法: /yunzai remove <插件目录名>")
      return
    }
    try {
      const removed = await supervisor.removePlugin(restArg)
      await ctx.reply(`已移除 Yunzai 插件: ${removed}（执行 /yunzai restart 生效）`)
    } catch (err) {
      await ctx.reply(`移除失败: ${err instanceof Error ? err.message : String(err)}`)
    }
    return
  }

  await ctx.reply(USAGE_TEXT)
})
