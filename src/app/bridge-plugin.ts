import { createPlugin } from "philia/plugin"
import type * as Philia from "philia/protocol/type"
import type { Project as YunzaiProject } from "../app.js"

/**
 * TRSS-Yunzai 原生协议事件转发插件（优先级 100，位于管理指令之后）
 */
export const bridgePlugin = new createPlugin(
  "Yunzai 桥接",
  "将上游实现端消息、通知与请求事件转发至 TRSS-Yunzai",
  100,
)
  .event<Philia.Event.Message>({ type: "message" }, ctx => {
    const hostProject = ctx.project as unknown as Partial<YunzaiProject>
    hostProject.bridge?.forwardEvent(ctx.client, ctx.event, ctx)
  })
  .event<Philia.Event.Notice>({ type: "notice" }, ctx => {
    const hostProject = ctx.project as unknown as Partial<YunzaiProject>
    hostProject.bridge?.forwardEvent(ctx.client, ctx.event, ctx)
  })
  .event<Philia.Event.Request>({ type: "request" }, ctx => {
    const hostProject = ctx.project as unknown as Partial<YunzaiProject>
    hostProject.bridge?.forwardEvent(ctx.client, ctx.event, ctx)
  })
