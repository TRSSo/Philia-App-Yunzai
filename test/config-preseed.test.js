import assert from "node:assert/strict"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import YAML from "yaml"
import {
  BRIDGE_CONNECTION_NAME,
  DEFAULT_PLUGIN_NAME,
  linkPhiliaIntoBridgePlugin,
  Project,
  preseedYunzaiConfigs,
  readYamlObject,
  redactEndpoint,
  resolveBridgeEndpoints,
  resolveBridgePluginRepoUrl,
  resolveNpmRegistryUrl,
  resolveYunzaiDir,
  resolveYunzaiPluginSpec,
  resolveYunzaiRepoUrl,
  splitCommandLine,
  stripAnsi,
  validatePluginName,
  validateYunzaiConfig,
  writeFileAtomic,
} from "../lib/index.js"

test("Project.getConfigSchema produces valid Draft 2020-12 schema matching philia.yml and adapts plugin key to directory name", async () => {
  const schema = Project.getConfigSchema()
  assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema")
  assert.deepEqual(schema.required, ["id", "name", "command", "yunzai", "philia"])
  assert.equal(schema.properties.name.default, DEFAULT_PLUGIN_NAME)
  assert.equal(schema.properties.plugin.default, DEFAULT_PLUGIN_NAME)
  assert.equal(schema.properties.yunzai.properties.mode.default, "managed")
  assert.deepEqual(schema.properties.yunzai.properties.mode.enum, ["managed", "external"])

  // Dynamic directory name passed by Philia discoverPlugins / Philia-WebUI must propagate to `plugin.default`
  const customSchema = Project.getConfigSchema("CustomYunzaiDir")
  assert.equal(customSchema.properties.name.default, "CustomYunzaiDir")
  assert.equal(customSchema.properties.plugin.default, "CustomYunzaiDir")

  const rawManifest = await fs.readFile(new URL("../philia.yml", import.meta.url), "utf8")
  const manifest = YAML.parse(rawManifest)
  assert.equal(manifest.name, "philia-app-yunzai")
  assert.deepEqual(manifest.schema, schema)
})

test("strict single-source git & registry resolvers reject unknown sources and traversal", () => {
  assert.equal(
    resolveYunzaiRepoUrl({ git_source: "github" }),
    "https://github.com/TimeRainStarSky/Yunzai.git",
  )
  assert.equal(
    resolveYunzaiRepoUrl({ git_source: "gitee" }),
    "https://gitee.com/TimeRainStarSky/Yunzai.git",
  )
  assert.equal(
    resolveBridgePluginRepoUrl({ git_source: "gitcode" }),
    "https://gitcode.com/TRSSo/Yunzai-Philia-Plugin.git",
  )
  assert.throws(() => resolveYunzaiRepoUrl({ git_source: "unknown-mirror" }), /不支持的 git_source/)

  const miao = resolveYunzaiPluginSpec("miao-plugin", "gitee")
  assert.deepEqual(miao, {
    dirName: "miao-plugin",
    repoUrl: "https://gitee.com/yoimiya-kokomi/miao-plugin.git",
  })

  // Guoba-Plugin is not mirrored on gitcode in preset table -> must throw rather than silently falling back to github
  assert.throws(() => resolveYunzaiPluginSpec("Guoba-Plugin", "gitcode"), /无镜像记录/)

  const ownerRepo = resolveYunzaiPluginSpec("someone/custom-plugin", "github")
  assert.deepEqual(ownerRepo, {
    dirName: "custom-plugin",
    repoUrl: "https://github.com/someone/custom-plugin.git",
  })

  assert.throws(() => validatePluginName("../escape"), /非法/)
  assert.throws(() => validatePluginName("a/b"), /非法/)
  assert.throws(() => resolveYunzaiDir("../escape", "/tmp/base"), /父目录穿越/)

  assert.equal(resolveNpmRegistryUrl("default"), undefined)
  assert.equal(resolveNpmRegistryUrl("official"), "https://registry.npmjs.org")
  assert.equal(resolveNpmRegistryUrl("npmmirror"), "https://registry.npmmirror.com")
  assert.throws(() => resolveNpmRegistryUrl("invalid-reg"), /不支持的 npm_registry/)
})

test("validateYunzaiConfig enforces port bounds, transport schemes, wildcard bind preservation, and server/bridge port collision", () => {
  assert.throws(
    () =>
      validateYunzaiConfig({
        mode: "managed",
        bridge_port: 2536,
        server_port: 2536,
      }),
    /不能与 Yunzai HTTP 服务端口/,
  )
  assert.throws(
    () =>
      validateYunzaiConfig({
        mode: "external",
        bridge_type: "WebSocket",
        bridge_path: "tcp://127.0.0.1:2537",
      }),
    /ws:\/\/ 或 wss:\/\//,
  )

  const valid = validateYunzaiConfig({
    mode: "managed",
    bridge_host: "0.0.0.0",
    bridge_port: 2538,
    server_port: 2536,
  })
  const endpoints = resolveBridgeEndpoints(valid)
  assert.equal(endpoints.clientTarget, "tcp://127.0.0.1:2538")
  assert.equal(endpoints.serverListenPath, "tcp://0.0.0.0:2538")
  assert.equal(
    redactEndpoint("ws://127.0.0.1:2538/?access_token=mysecret", "mysecret"),
    "ws://127.0.0.1:2538/?access_token=***",
  )
  assert.deepEqual(splitCommandLine('node --max-old-space-size=1024 "C:\\App Dir\\app.js"'), [
    "node",
    "--max-old-space-size=1024",
    "C:\\App Dir\\app.js",
  ])
  assert.equal(stripAnsi("\x1b[32m[INFO]\x1b[0m Ready"), "[INFO] Ready")
})

test("preseedYunzaiConfigs & linkPhiliaIntoBridgePlugin preserve existing user keys atomically", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "philia-yunzai-preseed-"))
  try {
    const defaultCfgDir = path.join(root, "config", "default_config")
    const activeCfgDir = path.join(root, "config", "config")
    await fs.mkdir(defaultCfgDir, { recursive: true })
    await fs.mkdir(activeCfgDir, { recursive: true })

    await fs.writeFile(path.join(defaultCfgDir, "bot.yaml"), "log_level: info\nupdate_time: 1440\n")
    await fs.writeFile(path.join(defaultCfgDir, "db.yaml"), "dialect: sqlite\n")
    await fs.writeFile(
      path.join(activeCfgDir, "other.yaml"),
      YAML.stringify({ masterQQ: ["88888"], customFlag: true }),
    )
    await fs.writeFile(
      path.join(activeCfgDir, "server.yaml"),
      YAML.stringify({ port: 9999, auth: { Authorization: "Bearer custom" } }),
    )
    await fs.writeFile(
      path.join(root, "config", "Philia.yaml"),
      YAML.stringify({
        permission: "master",
        connect: [
          { name: "Manual-Other", type: "Socket", role: "Client", path: "tcp://127.0.0.1:9000" },
        ],
      }),
    )

    const cfg = validateYunzaiConfig(
      {
        mode: "managed",
        yunzai_dir: root,
        bridge_type: "Socket",
        bridge_port: 2540,
        server_port: 2536,
        masters: ["10001", "88888"],
      },
      root,
    )

    const first = await preseedYunzaiConfigs(root, cfg)
    assert.equal(first.effectiveBridgeToken.length, 32)
    assert.equal(first.clientTarget, "tcp://127.0.0.1:2540")
    assert.deepEqual(first.serverAuth, { Authorization: "Bearer custom" })

    // Second run reuses generated token idempotently
    const second = await preseedYunzaiConfigs(root, cfg)
    assert.equal(second.effectiveBridgeToken, first.effectiveBridgeToken)

    const botYaml = YAML.parse(await fs.readFile(path.join(activeCfgDir, "bot.yaml"), "utf8"))
    assert.equal(botYaml.log_level, "info")
    assert.equal(botYaml.update_time, 0)

    const otherYaml = YAML.parse(await fs.readFile(path.join(activeCfgDir, "other.yaml"), "utf8"))
    assert.equal(otherYaml.customFlag, true)
    assert.deepEqual(otherYaml.masterQQ, ["88888", "10001"])

    const philiaYaml = YAML.parse(
      await fs.readFile(path.join(root, "config", "Philia.yaml"), "utf8"),
    )
    assert.equal(philiaYaml.connect.length, 2)
    assert.equal(philiaYaml.connect[0].name, BRIDGE_CONNECTION_NAME)
    assert.equal(philiaYaml.connect[0].access_token, first.effectiveBridgeToken)
    assert.equal(philiaYaml.connect[1].name, "Manual-Other")

    // Verify linkPhiliaIntoBridgePlugin rewrites philia link dependency cleanly
    const bridgePluginDir = path.join(root, "plugins", "Philia-Plugin")
    await fs.mkdir(bridgePluginDir, { recursive: true })
    await fs.writeFile(
      path.join(bridgePluginDir, "package.json"),
      JSON.stringify({ name: "Philia-Plugin", dependencies: { philia: "link:Philia" } }),
    )
    await linkPhiliaIntoBridgePlugin(bridgePluginDir, "/opt/PhiliaHost")
    const linkedPkg = JSON.parse(
      await fs.readFile(path.join(bridgePluginDir, "package.json"), "utf8"),
    )
    assert.equal(linkedPkg.dependencies.philia, "link:/opt/PhiliaHost")
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
})

test("readYamlObject throws on corrupted YAML, non-object roots, and non-ENOENT IO errors without overwriting configs", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "philia-yunzai-strict-yaml-"))
  try {
    const missing = path.join(root, "does-not-exist.yaml")
    assert.deepEqual(await readYamlObject(missing), {})

    const emptyFile = path.join(root, "empty.yaml")
    await fs.writeFile(emptyFile, "   \n# comment only\n", "utf8")
    assert.deepEqual(await readYamlObject(emptyFile), {})

    const corruptFile = path.join(root, "corrupt.yaml")
    await fs.writeFile(corruptFile, "server:\n  port: [unclosed", "utf8")
    await assert.rejects(() => readYamlObject(corruptFile), /解析 YAML 配置失败/)

    const arrayFile = path.join(root, "array.yaml")
    await fs.writeFile(arrayFile, "- item1\n- item2\n", "utf8")
    await assert.rejects(() => readYamlObject(arrayFile), /根节点必须为对象/)

    // Directory triggers EISDIR on readFile
    const dirPath = path.join(root, "is-a-dir.yaml")
    await fs.mkdir(dirPath)
    await assert.rejects(() => readYamlObject(dirPath), /读取 YAML 配置失败/)

    // preseedYunzaiConfigs aborts before writing when an existing config is corrupted
    const activeCfgDir = path.join(root, "config", "config")
    await fs.mkdir(activeCfgDir, { recursive: true })
    const serverPath = path.join(activeCfgDir, "server.yaml")
    const brokenContent = "auth:\n  Authorization: Bearer keep-me\n  broken: [1, 2\n"
    await fs.writeFile(serverPath, brokenContent, "utf8")
    const cfg = validateYunzaiConfig(
      { mode: "managed", yunzai_dir: root, server_port: 2536, bridge_port: 2541 },
      root,
    )
    await assert.rejects(() => preseedYunzaiConfigs(root, cfg), /解析 YAML 配置失败/)
    assert.equal(await fs.readFile(serverPath, "utf8"), brokenContent)

    // Valid server.yaml preserves auth and custom keys when port is updated
    await fs.writeFile(
      serverPath,
      YAML.stringify({
        port: 9999,
        auth: { Authorization: "Bearer custom-secret" },
        customOption: "preserve-me",
      }),
      "utf8",
    )
    const res = await preseedYunzaiConfigs(root, cfg)
    assert.deepEqual(res.serverAuth, { Authorization: "Bearer custom-secret" })
    const updatedServer = YAML.parse(await fs.readFile(serverPath, "utf8"))
    assert.equal(updatedServer.port, 2536)
    assert.deepEqual(updatedServer.auth, { Authorization: "Bearer custom-secret" })
    assert.equal(updatedServer.customOption, "preserve-me")
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
})

test("writeFileAtomic simulates win32 rename failure and rolls back backup leaving original file intact", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "philia-yunzai-atomic-"))
  try {
    const target = path.join(root, "config.yaml")
    await fs.writeFile(target, "original: true\n", "utf8")

    // Case 1: rename(tmp -> target) fails with EPERM, then backup succeeds, then rename(tmp -> target) fails again -> rollback restores original
    let renameCalls = 0
    const rollbackFs = {
      mkdir: fs.mkdir.bind(fs),
      writeFile: fs.writeFile.bind(fs),
      open: fs.open.bind(fs),
      rm: fs.rm.bind(fs),
      access: fs.access.bind(fs),
      async rename(oldPath, newPath) {
        renameCalls++
        if (renameCalls === 1 && newPath === target) {
          const err = new Error("EPERM initial replace")
          err.code = "EPERM"
          throw err
        }
        if (renameCalls === 2 && oldPath === target && newPath.includes(".bak.")) {
          return fs.rename(oldPath, newPath)
        }
        if (renameCalls === 3 && newPath === target) {
          const err = new Error("EACCES second replace failed")
          err.code = "EACCES"
          throw err
        }
        return fs.rename(oldPath, newPath)
      },
    }

    await assert.rejects(
      () => writeFileAtomic(target, "updated: false\n", { platform: "win32", fsImpl: rollbackFs }),
      /second replace failed/,
    )
    assert.equal(await fs.readFile(target, "utf8"), "original: true\n")
    const entriesAfterRollback = await fs.readdir(root)
    assert.deepEqual(entriesAfterRollback, ["config.yaml"])

    // Case 2: backup move itself fails (file locked) -> original stays untouched, tmp cleaned up
    const lockedFs = {
      mkdir: fs.mkdir.bind(fs),
      writeFile: fs.writeFile.bind(fs),
      open: fs.open.bind(fs),
      rm: fs.rm.bind(fs),
      access: fs.access.bind(fs),
      async rename(oldPath, newPath) {
        const err = new Error(oldPath === target ? "EACCES file locked" : "EPERM exists")
        err.code = oldPath === target ? "EACCES" : "EPERM"
        throw err
      },
    }

    await assert.rejects(
      () => writeFileAtomic(target, "never-written: true\n", { platform: "win32", fsImpl: lockedFs }),
      /file locked/,
    )
    assert.equal(await fs.readFile(target, "utf8"), "original: true\n")
    assert.deepEqual(await fs.readdir(root), ["config.yaml"])
  } finally {
    await fs.rm(root, { recursive: true, force: true }).catch(() => {})
  }
})

