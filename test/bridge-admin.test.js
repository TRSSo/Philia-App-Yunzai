import assert from "node:assert/strict"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import * as Connect from "philia/connect"
import { makeLogger } from "philia/logger"
import oicq from "philia/protocol/oicq"
import { createTestHost } from "philia/testing"
import { ulid } from "ulid"
import {
  adminPlugin,
  Project,
  validateYunzaiConfig,
  YunzaiBridge,
  YunzaiSupervisor,
} from "../lib/index.js"

const fileWatchdog = setTimeout(() => {
  console.error("[bridge-admin.test.js] Hard watchdog expired")
  process.exit(1)
}, 28000)
fileWatchdog.unref()

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer()
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address()
      const port = typeof addr === "object" && addr ? addr.port : 0
      srv.close(err => (err ? reject(err) : resolve(port)))
    })
    srv.on("error", reject)
  })
}

async function waitFor(predicate, { timeoutMs = 8000, intervalMs = 25, message = "condition timed out" } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(r => setTimeout(r, intervalMs))
  }
  assert.fail(message)
}

function createMockImplServer(selfId, selfName) {
  const subscribers = []
  const sentMessages = []
  const deletedMessages = []
  const logger = makeLogger(`MockImpl_${selfId}`, "OFF")

  const handlers = {
    getSelfInfo: () => ({ id: selfId, name: selfName }),
    getVersion: () => ({
      proto: { id: "philia", name: "Philia", version: "1.0.0" },
      impl: { id: "mock-icqq", name: "MockICQQ", version: "1.2.3" },
    }),
    getUserArray: () => [{ id: "20001", name: "Alice" }],
    getGroupArray: () => [{ id: "30001", name: "TestGroup" }],
    getGroupMemberArray: () => [
      { id: "20001", name: "Alice", card: "AliceCard", role: "member" },
    ],
    getGroupMemberInfo: ({ uid }) => ({
      id: uid,
      name: "Alice",
      card: "AliceCard",
      role: "member",
    }),
    getSelfCookie: () => ({}),
    getSelfCSRFToken: () => 123456,
    receiveEvent(req, peer) {
      subscribers.push({ req, peer })
      return req.event
    },
    sendMsg(req) {
      sentMessages.push(req)
      return { id: `msg-${sentMessages.length}`, time: Math.floor(Date.now() / 1000) }
    },
    delMsg(req) {
      deletedMessages.push(req)
      return true
    },
  }

  const server = new Connect.Socket.Server(logger, handlers)
  const close = async () => {
    for (const cli of [...server.clients]) {
      cli.forceClose?.()
    }
    if (server.socket?.address()) {
      await server.close().catch(() => {})
    }
  }
  return { server, subscribers, sentMessages, deletedMessages, close }
}

for (const bridgeType of ["Socket", "WebSocket"]) {
  test(`End-to-end multi-bot ${bridgeType} bridge with oicq (Yunzai-Philia-Plugin protocol), admin command interception, and reconnect`, async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), `philia-yunzai-bridge-${bridgeType}-`))

    const impl1Port = await getFreePort()
    const impl2Port = await getFreePort()
    const bridgePort = await getFreePort()
    const token = "bridge-secret-token-123456"

    const impl1 = createMockImplServer("10001", "BotOne")
    const impl2 = createMockImplServer("10002", "BotTwo")

    const yunzaiBots = new Map()
    const receivedMessages = []
    const yunzaiLogger = makeLogger("MockYunzai", "OFF")
    let yunzaiServer = null
    let project = null

    const closeYunzaiServer = async () => {
      for (const bot of yunzaiBots.values()) {
        bot?.client?.forceClose?.()
      }
      yunzaiBots.clear()
      if (yunzaiServer) {
        const srv = yunzaiServer
        yunzaiServer = null
        await srv.close().catch(() => {})
      }
    }

    const createYunzaiBridgeServer = async port => {
      // Mirrors Yunzai-Philia-Plugin/index.js: `await bot.login()` runs BEFORE `bot.on("message", ...)`!
      async function onPeerConnected(peer) {
        const { id } = await peer.request("getSelfInfo")
        const bot = oicq.createClient(peer, {
          cache_group_member: false,
          logger: yunzaiLogger,
        })
        await bot.login()
        bot.on("message", ev => receivedMessages.push(ev))
        yunzaiBots.set(id, bot)
      }

      const srv =
        bridgeType === "WebSocket"
          ? new Connect.WebSocket.Server(
              yunzaiLogger,
              {},
              {
                access_token: token,
                ws: { host: "127.0.0.1", port },
                connected_fn: onPeerConnected,
              },
            )
          : new Connect.Socket.Server(
              yunzaiLogger,
              {},
              {
                access_token: token,
                connected_fn: onPeerConnected,
              },
            )

      for (let attempt = 0; ; attempt++) {
        try {
          if (bridgeType === "WebSocket") {
            await srv.listen()
          } else {
            await srv.listen(`tcp://127.0.0.1:${port}`)
          }
          return srv
        } catch (err) {
          if (err?.code === "EADDRINUSE" && attempt < 12) {
            await new Promise(r => setTimeout(r, 60))
            continue
          }
          throw err
        }
      }
    }

    try {
      await impl1.server.listen(`tcp://127.0.0.1:${impl1Port}`)
      await impl2.server.listen(`tcp://127.0.0.1:${impl2Port}`)
      try {
        yunzaiServer = await createYunzaiBridgeServer(bridgePort)
      } catch (err) {
        if (err?.code !== "EADDRINUSE") throw err
        const nextPort = await getFreePort()
        yunzaiServer = await createYunzaiBridgeServer(nextPort)
        const nextTarget =
          bridgeType === "WebSocket" ? `ws://127.0.0.1:${nextPort}` : `tcp://127.0.0.1:${nextPort}`
        project.bridge.updateCredentials(nextTarget, token)
      }

      project = new Project({
        id: ulid(),
        name: "Philia-App-Yunzai",
        baseDir: tmpRoot,
        dataDir: path.join(tmpRoot, "data"),
        command: { prefix: "/", split: " " },
        bridgeTuning: {
          flushDelayMs: 120,
          reconnectDelayMs: 150,
          sendTimeoutMs: 300,
        },
        yunzai: {
          mode: "external",
          bridge_type: bridgeType,
          bridge_host: "127.0.0.1",
          bridge_port: bridgePort,
          bridge_token: token,
          masters: ["99999"],
        },
        philia: {
          name: "Philia",
          type: "Socket",
          role: "Client",
          path: [`tcp://127.0.0.1:${impl1Port}`, `tcp://127.0.0.1:${impl2Port}`],
        },
        logger: { level: "OFF" },
      })

      await project.start()

      await waitFor(
        () =>
          yunzaiBots.size === 2 &&
          project.bridge.snapshot().sessions.length === 2 &&
          project.bridge.snapshot().sessions.every(s => s.open && s.subscribed),
        { message: "Both upstream bots should be registered and subscribed in Yunzai" },
      )
      assert.ok(yunzaiBots.has("10001"))
      assert.ok(yunzaiBots.has("10002"))

      // 1. Outbound call from Yunzai Bot["10001"] -> Philia-App-Yunzai -> MockImpl 1
      const bot1 = yunzaiBots.get("10001")
      const sendRes = await bot1.sendGroupMsg("30001", "Hello from Yunzai Bot 1")
      assert.equal(sendRes.message_id, "msg-1")
      assert.equal(impl1.sentMessages.length, 1)
      assert.equal(impl1.sentMessages[0].scene, "group")
      assert.equal(impl1.sentMessages[0].id, "30001")

      const bot2 = yunzaiBots.get("10002")
      await bot2.deleteMsg("msg-xyz")
      assert.equal(impl2.deletedMessages.length, 1)

      // 2. Inbound message from MockImpl 1 -> Philia-App-Yunzai -> Yunzai Bot["10001"]
      const peer1 = impl1.subscribers[0].peer
      await peer1.request("handle", {
        id: "ev-1",
        type: "message",
        scene: "group",
        time: Math.floor(Date.now() / 1000),
        user: { id: "20001", name: "Alice", card: "AliceCard", role: "member" },
        group: { id: "30001", name: "TestGroup" },
        summary: "#帮助",
        message: [{ type: "text", data: "#帮助" }],
      })

      await waitFor(() => receivedMessages.length >= 1, {
        message: "Expected inbound group message to reach Yunzai Bot 1",
      })
      assert.equal(receivedMessages.length, 1)
      assert.equal(receivedMessages[0].self_id, "10001")
      assert.equal(receivedMessages[0].raw_message, "#帮助")

      // 3. Admin command "/yunzai status" from master 99999 must be intercepted and NOT forwarded to Yunzai
      const beforeSent = impl1.sentMessages.length
      await peer1.request("handle", {
        id: "ev-admin-1",
        type: "message",
        scene: "user",
        time: Math.floor(Date.now() / 1000),
        user: { id: "99999", name: "Master" },
        summary: "/yunzai status",
        message: [{ type: "text", data: "/yunzai status" }],
      })

      await waitFor(() => impl1.sentMessages.length > beforeSent, {
        message: "Expected /yunzai status reply from adminPlugin",
      })
      assert.equal(impl1.sentMessages.length, beforeSent + 1)
      assert.equal(receivedMessages.length, 1, "Admin command must not leak to Yunzai")
      const statusText =
        typeof impl1.sentMessages.at(-1).data === "string"
          ? impl1.sentMessages.at(-1).data
          : impl1.sentMessages.at(-1).data[0].data
      assert.match(statusText, /模式: external/)
      assert.match(statusText, /2\/2 个账号已就绪/)
      assert.ok(!statusText.includes(token), "Token must be redacted in status output")

      // 4. Simulate Yunzai restart: close Yunzai server, wait deterministically until bridge observes disconnect,
      // enqueue an event while disconnected, re-open server, and verify auto-reconnect & buffered delivery!
      await closeYunzaiServer()
      await waitFor(
        () => project.bridge.snapshot().sessions.every(s => !s.open && !s.subscribed),
        { message: "Bridge sessions must detect downstream disconnect" },
      )

      await peer1.request("handle", {
        id: "ev-buffered",
        type: "message",
        scene: "user",
        time: Math.floor(Date.now() / 1000),
        user: { id: "20001", name: "Alice" },
        summary: "buffered-during-restart",
        message: [{ type: "text", data: "buffered-during-restart" }],
      })

      assert.equal(
        project.bridge.snapshot().sessions.find(s => s.selfId === "10001")?.queuedEvents,
        1,
        "Disconnected session must buffer incoming event",
      )

      yunzaiServer = await createYunzaiBridgeServer(bridgePort)
      await waitFor(() => receivedMessages.length >= 2, {
        timeoutMs: 8000,
        message: "Buffered event must be delivered upon Yunzai reconnect",
      })
      assert.equal(receivedMessages.length, 2)
      assert.equal(receivedMessages[1].raw_message, "buffered-during-restart")
    } finally {
      // Shut down Project FIRST so upstream Philia clients do not schedule 5s reconnect timers
      await project?.stop().catch(() => {})
      await closeYunzaiServer()
      await impl1.close()
      await impl2.close()
      await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
    }
  })
}

test("adminPlugin enforces permissions and manages plugins safely via createTestHost", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "philia-yunzai-admin-"))
  const yunzaiDir = path.join(tmpDir, "Yunzai")
  await fs.mkdir(path.join(yunzaiDir, "plugins", "demo-plugin"), { recursive: true })
  await fs.mkdir(path.join(yunzaiDir, "plugins", "Philia-Plugin"), { recursive: true })
  await fs.writeFile(path.join(yunzaiDir, "package.json"), '{"name":"trss-yunzai"}\n')

  const cfg = validateYunzaiConfig(
    {
      mode: "managed",
      yunzai_dir: yunzaiDir,
      masters: ["77777"],
      auto_install: false,
    },
    tmpDir,
  )
  const logger = makeLogger("AdminTest", "OFF")
  const supervisor = new YunzaiSupervisor(cfg, logger, tmpDir)
  const bridge = new YunzaiBridge(cfg, logger)

  const host = await createTestHost(adminPlugin.plugin, {
    commandPrefix: "/",
    commandSplit: " ",
  })

  try {
    Object.assign(host.project, {
      yunzaiConfig: cfg,
      supervisor,
      bridge,
    })

    // 1. Non-admin member is rejected
    await host.sendMessage({
      scene: "group",
      userId: "12345",
      userName: "NormalUser",
      groupId: "90001",
      text: "/yunzai status",
    })
    assert.equal(host.sentMessages.length, 1)
    assert.match(String(host.sentMessages[0].raw.data), /权限不足/)

    // 1b. Group owner / group admin without host master/owner/admin config must also be rejected
    await host.sendMessage({
      scene: "group",
      userId: "54321",
      userName: "GroupAdmin",
      groupId: "90001",
      role: "admin",
      text: "/yunzai install sample-plugin",
    })
    assert.equal(host.sentMessages.length, 2)
    assert.match(String(host.sentMessages[1].raw.data), /权限不足/)

    await host.sendMessage({
      scene: "group",
      userId: "65432",
      userName: "GroupOwner",
      groupId: "90001",
      role: "owner",
      text: "/yunzai stop",
    })
    assert.equal(host.sentMessages.length, 3)
    assert.match(String(host.sentMessages[2].raw.data), /权限不足/)

    // 2. Master user can query status (including lastError when recorded), list plugins, and remove unprotected plugin
    supervisor.failWithError(new Error("模拟安装网络超时"))
    await host.sendMessage({
      scene: "user",
      userId: "77777",
      userName: "MasterUser",
      text: "/yunzai status",
    })
    assert.equal(host.sentMessages.length, 4)
    assert.match(String(host.sentMessages[3].raw.data), /最近错误: 模拟安装网络超时/)

    await host.sendMessage({
      scene: "user",
      userId: "77777",
      userName: "MasterUser",
      text: "/云崽 插件",
    })
    assert.equal(host.sentMessages.length, 5)
    assert.match(String(host.sentMessages[4].raw.data), /demo-plugin/)
    assert.match(String(host.sentMessages[4].raw.data), /Philia-Plugin/)

    await host.sendMessage({
      scene: "user",
      userId: "77777",
      userName: "MasterUser",
      text: "/yunzai remove Philia-Plugin",
    })
    assert.equal(host.sentMessages.length, 6)
    assert.match(String(host.sentMessages[5].raw.data), /受保护/)

    await host.sendMessage({
      scene: "user",
      userId: "77777",
      userName: "MasterUser",
      text: "/yunzai remove demo-plugin",
    })
    assert.equal(host.sentMessages.length, 7)
    assert.match(String(host.sentMessages[6].raw.data), /已移除 Yunzai 插件: demo-plugin/)
  } finally {
    await bridge.stop()
    await supervisor.stop()
    await host.cleanup()
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
})

test("Full-stack managed Project lifecycle: preseeds config/Philia.yaml, spawns `app.js start` managed child, bridges RPC, and stops cleanly", async () => {
  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), "philia-yunzai-fullstack-"))
  const implPort = await getFreePort()
  const bridgePort = await getFreePort()
  const serverPort = await getFreePort()

  const impl = createMockImplServer("80001", "ManagedBot")
  let project = null

  try {
    await impl.server.listen(`tcp://127.0.0.1:${implPort}`)

    const yunzaiDir = path.join(tmpRoot, "Yunzai")
    await fs.mkdir(path.join(yunzaiDir, "config", "default_config"), { recursive: true })
    await fs.writeFile(
      path.join(yunzaiDir, "package.json"),
      '{"name":"trss-yunzai","type":"module"}\n',
    )

    const philiaEntryUrl = import.meta.resolve("philia/connect")
    const oicqEntryUrl = import.meta.resolve("philia/protocol/oicq")
    const loggerEntryUrl = import.meta.resolve("philia/logger")
    const yamlEntryUrl = import.meta.resolve("yaml")

    const childScript = `
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import YAML from ${JSON.stringify(yamlEntryUrl)}
import * as Connect from ${JSON.stringify(philiaEntryUrl)}
import { makeLogger } from ${JSON.stringify(loggerEntryUrl)}
import oicq from ${JSON.stringify(oicqEntryUrl)}

fs.writeFileSync(path.join(process.cwd(), "argv.json"), JSON.stringify(process.argv.slice(2)))
const philiaCfg = YAML.parse(fs.readFileSync(path.join(process.cwd(), "config", "Philia.yaml"), "utf8"))
const entry = philiaCfg.connect[0]
const log = makeLogger("ChildYunzai", "OFF")

const bridgeSrv = new Connect.Socket.Server(log, {}, {
  access_token: entry.access_token,
  async connected_fn(peer) {
    const bot = oicq.createClient(peer, { cache_group_member: false, logger: log })
    await bot.login()
    bot.on("message", async ev => {
      if (ev.raw_message === "ping-managed") {
        await bot.sendPrivateMsg(ev.user_id, "pong-from-managed-yunzai")
      }
    })
  },
})
await bridgeSrv.listen(entry.path)

const httpSrv = http.createServer((req, res) => {
  if (req.url === "/exit") {
    res.writeHead(200, { Connection: "close" })
    res.end("bye", () => {
      httpSrv.closeAllConnections?.()
      bridgeSrv.close().finally(() => httpSrv.close(() => process.exit(255)))
    })
    return
  }
  res.writeHead(200, { "Content-Type": "application/json" })
  res.end('{"ok":true}')
})
httpSrv.listen(${serverPort}, "127.0.0.1")
`
    await fs.writeFile(path.join(yunzaiDir, "app.js"), childScript, "utf8")

    project = new Project({
      id: ulid(),
      name: "Philia-App-Yunzai",
      baseDir: tmpRoot,
      dataDir: path.join(tmpRoot, "data"),
      command: { prefix: "/", split: " " },
      bridgeTuning: {
        flushDelayMs: 80,
        reconnectDelayMs: 150,
        sendTimeoutMs: 300,
      },
      supervisorTuning: {
        redisProbeTimeoutMs: 80,
        gracefulExitWaitMs: 3000,
      },
      yunzai: {
        mode: "managed",
        yunzai_dir: "Yunzai",
        auto_install: false,
        bridge_type: "Socket",
        bridge_host: "127.0.0.1",
        bridge_port: bridgePort,
        server_port: serverPort,
        startup_timeout_secs: 15,
      },
      philia: {
        name: "Philia",
        type: "Socket",
        role: "Client",
        path: [`tcp://127.0.0.1:${implPort}`],
      },
      logger: { level: "OFF" },
    })

    await project.start()

    // Verify TRSS-Yunzai was launched with `["app.js", "start"]` (`global.start_type = "external"`)
    const spawnedArgv = JSON.parse(await fs.readFile(path.join(yunzaiDir, "argv.json"), "utf8"))
    assert.deepEqual(spawnedArgv, ["start"])

    await waitFor(
      () => {
        const snap = project.bridge.snapshot()
        return (
          impl.subscribers.length >= 1 &&
          snap.sessions.length === 1 &&
          snap.sessions[0].open &&
          snap.sessions[0].subscribed
        )
      },
      { message: "Managed Yunzai bridge session should complete subscription" },
    )

    const peer = impl.subscribers[0].peer
    await peer.request("handle", {
      id: "ev-managed-1",
      type: "message",
      scene: "user",
      time: Math.floor(Date.now() / 1000),
      user: { id: "20001", name: "Alice" },
      summary: "ping-managed",
      message: [{ type: "text", data: "ping-managed" }],
    })

    await waitFor(() => impl.sentMessages.length >= 1, {
      message: "Expected pong reply from managed Yunzai child",
    })
    assert.equal(impl.sentMessages.length, 1)
    assert.equal(impl.sentMessages[0].data[0].data, "pong-from-managed-yunzai")

    await project.stop()
    assert.equal(project.supervisor.snapshot().state, "stopped")
  } finally {
    await project?.stop().catch(() => {})
    await impl.close()
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {})
  }
})
