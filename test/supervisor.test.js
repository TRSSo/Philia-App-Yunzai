import assert from "node:assert/strict"
import fs from "node:fs/promises"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { test } from "node:test"
import { pathToFileURL } from "node:url"
import { makeLogger } from "philia/logger"
import { validateYunzaiConfig, YunzaiSupervisor } from "../lib/index.js"

const fileWatchdog = setTimeout(() => {
  console.error("[supervisor.test.js] Hard watchdog expired")
  process.exit(1)
}, 25000)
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

test("YunzaiSupervisor starts mock Yunzai, captures logs, passes readiness probe, restarts, and stops cleanly via HTTP /exit", async t => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "philia-yunzai-sup-"))
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }))

  const serverPort = await getFreePort()
  const bridgePort = await getFreePort()

  // Mock app.js implementing HTTP server on serverPort with /exit endpoint
  const mockAppJs = `
import http from "node:http"
console.log("\x1b[36m[TRSSYz]\x1b[0m Mock Yunzai booting on port ${serverPort}")
const srv = http.createServer((req, res) => {
  if (req.url === "/exit") {
    console.log("Received /exit graceful shutdown")
    res.writeHead(200)
    res.end("ok", () => {
      srv.close(() => process.exit(0))
    })
    return
  }
  res.writeHead(200)
  res.end("ready")
})
srv.listen(${serverPort}, "127.0.0.1", () => {
  console.log("Mock Yunzai HTTP ready")
})
`
  await fs.writeFile(path.join(tmpDir, "app.js"), mockAppJs, "utf8")

  const cfg = validateYunzaiConfig(
    {
      mode: "managed",
      yunzai_dir: tmpDir,
      bridge_port: bridgePort,
      server_port: serverPort,
      auto_install: false,
      startup_timeout_secs: 10,
    },
    tmpDir,
  )

  const sup = new YunzaiSupervisor(cfg, makeLogger("SupTest", "OFF"), tmpDir, {
    initialBackoffMs: 100,
    maxBackoffMs: 300,
  })
  t.after(async () => {
    await sup.stop()
  })

  await sup.start()
  const ready = await sup.waitForReady(5000)
  assert.equal(ready, true, "Supervisor should detect HTTP readiness")
  assert.equal(sup.snapshot().running, true)
  const firstPid = sup.snapshot().pid
  assert.ok(firstPid && firstPid > 0)

  // Verify ANSI-stripped log capture
  for (let i = 0; i < 40 && sup.recentLogs(10).length < 2; i++) {
    await new Promise(r => setTimeout(r, 25))
  }
  const logs = sup.recentLogs(10).join("\n")
  assert.match(logs, /\[TRSSYz\] Mock Yunzai booting/)
  assert.ok(!logs.includes("\x1b["), "ANSI codes must be stripped from ring buffer")

  // Trigger manual restart and confirm new PID comes up ready
  await sup.restart()
  const readyAfterRestart = await sup.waitForReady(5000)
  assert.equal(readyAfterRestart, true)
  const secondPid = sup.snapshot().pid
  assert.ok(secondPid && secondPid !== firstPid, "Restart must spawn a fresh process")

  // Graceful stop via /exit
  await sup.stop()
  assert.equal(sup.snapshot().state, "stopped")
  assert.equal(sup.snapshot().running, false)
})

test("YunzaiSupervisor honors exit code 255 stop and trips crash-loop circuit breaker on repeated failures", async t => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "philia-yunzai-crash-"))
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }))

  const serverPort = await getFreePort()
  const bridgePort = await getFreePort()

  // 1. Exit 255 should stop cleanly without respawning
  const counterFile255 = path.join(tmpDir, "runs255.txt")
  await fs.writeFile(
    path.join(tmpDir, "app.js"),
    `
import fs from "node:fs"
const prev = fs.existsSync(${JSON.stringify(counterFile255)}) ? Number(fs.readFileSync(${JSON.stringify(counterFile255)}, "utf8")) : 0
fs.writeFileSync(${JSON.stringify(counterFile255)}, String(prev + 1))
process.exit(255)
`,
  )

  const cfg = validateYunzaiConfig(
    {
      mode: "managed",
      yunzai_dir: tmpDir,
      bridge_port: bridgePort,
      server_port: serverPort,
      auto_install: false,
    },
    tmpDir,
  )

  const sup255 = new YunzaiSupervisor(cfg, makeLogger("Sup255", "OFF"), tmpDir, {
    initialBackoffMs: 50,
    maxBackoffMs: 100,
    maxCrashesInWindow: 3,
  })
  await sup255.start()
  for (let i = 0; i < 60 && sup255.snapshot().state !== "stopped"; i++) {
    await new Promise(r => setTimeout(r, 25))
  }
  assert.equal(sup255.snapshot().state, "stopped")
  assert.equal(sup255.snapshot().lastExitCode, 255)
  assert.equal(sup255.snapshot().crashLoopTripped, false)
  assert.equal(await fs.readFile(counterFile255, "utf8"), "1")

  // 2. Repeated crash (exit 1) trips circuit breaker after maxCrashesInWindow (3)
  const counterFileCrash = path.join(tmpDir, "runsCrash.txt")
  await fs.writeFile(
    path.join(tmpDir, "app.js"),
    `
import fs from "node:fs"
const prev = fs.existsSync(${JSON.stringify(counterFileCrash)}) ? Number(fs.readFileSync(${JSON.stringify(counterFileCrash)}, "utf8")) : 0
fs.writeFileSync(${JSON.stringify(counterFileCrash)}, String(prev + 1))
process.exit(1)
`,
  )

  const supCrash = new YunzaiSupervisor(cfg, makeLogger("SupCrash", "OFF"), tmpDir, {
    initialBackoffMs: 30,
    maxBackoffMs: 60,
    maxCrashesInWindow: 3,
    crashWindowMs: 10_000,
  })
  await supCrash.start()
  for (let i = 0; i < 100 && !supCrash.snapshot().crashLoopTripped; i++) {
    await new Promise(r => setTimeout(r, 30))
  }
  assert.equal(supCrash.snapshot().crashLoopTripped, true)
  assert.equal(supCrash.snapshot().state, "failed")
  assert.equal(await fs.readFile(counterFileCrash, "utf8"), "3")
})

test("YunzaiSupervisor.ensureInstalled clones local bare git fixtures and links host philia", async t => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "philia-yunzai-install-"))
  t.after(() => fs.rm(tmpDir, { recursive: true, force: true }))

  // Create minimal local git repos for Yunzai & Yunzai-Philia-Plugin so ensureInstalled runs 100% offline in tests
  const { execFileSync } = await import("node:child_process")
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  }

  const fakeYunzaiSrc = path.join(tmpDir, "src-yunzai")
  await fs.mkdir(path.join(fakeYunzaiSrc, "config", "default_config"), { recursive: true })
  await fs.writeFile(path.join(fakeYunzaiSrc, "package.json"), '{"name":"trss-yunzai","type":"module"}\n')
  await fs.writeFile(path.join(fakeYunzaiSrc, "app.js"), "export default {}\n")
  await fs.writeFile(path.join(fakeYunzaiSrc, "config", "default_config", "bot.yaml"), "log_level: info\n")
  execFileSync("git", ["init", "-b", "main"], { cwd: fakeYunzaiSrc, env: gitEnv })
  execFileSync("git", ["add", "."], { cwd: fakeYunzaiSrc, env: gitEnv })
  execFileSync("git", ["commit", "-m", "init"], { cwd: fakeYunzaiSrc, env: gitEnv })

  const fakeBridgeSrc = path.join(tmpDir, "src-bridge")
  await fs.mkdir(fakeBridgeSrc, { recursive: true })
  await fs.writeFile(
    path.join(fakeBridgeSrc, "package.json"),
    '{"name":"Philia-Plugin","type":"module","dependencies":{"philia":"link:Philia"}}\n',
  )
  await fs.writeFile(path.join(fakeBridgeSrc, "index.js"), "export default {}\n")
  execFileSync("git", ["init", "-b", "main"], { cwd: fakeBridgeSrc, env: gitEnv })
  execFileSync("git", ["add", "."], { cwd: fakeBridgeSrc, env: gitEnv })
  execFileSync("git", ["commit", "-m", "init"], { cwd: fakeBridgeSrc, env: gitEnv })

  // Mock pnpm executable that creates node_modules/philia marker instead of hitting network
  const fakePnpm = path.join(tmpDir, process.platform === "win32" ? "fake-pnpm.cmd" : "fake-pnpm")
  if (process.platform === "win32") {
    await fs.writeFile(fakePnpm, "@echo off\r\nmkdir node_modules 2>nul\r\nmkdir plugins\\Philia-Plugin\\node_modules\\philia 2>nul\r\n")
  } else {
    await fs.writeFile(
      fakePnpm,
      "#!/usr/bin/env sh\nmkdir -p node_modules plugins/Philia-Plugin/node_modules/philia\n",
    )
    await fs.chmod(fakePnpm, 0o755)
  }

  const installDest = path.join(tmpDir, "managed-yunzai")
  const serverPort = await getFreePort()
  const bridgePort = await getFreePort()
  const cfg = validateYunzaiConfig(
    {
      mode: "managed",
      yunzai_dir: installDest,
      yunzai_repo_url: pathToFileURL(fakeYunzaiSrc).href,
      bridge_plugin_repo_url: pathToFileURL(fakeBridgeSrc).href,
      pnpm_bin: fakePnpm,
      bridge_port: bridgePort,
      server_port: serverPort,
      masters: ["55555"],
    },
    tmpDir,
  )

  const sup = new YunzaiSupervisor(cfg, makeLogger("SupInstall", "OFF"), tmpDir, {
    philiaRoot: "/mock/philia/host",
  })
  const res = await sup.ensureInstalled()
  assert.equal(res.effectiveBridgeToken.length, 32)

  const bridgePkg = JSON.parse(
    await fs.readFile(path.join(installDest, "plugins", "Philia-Plugin", "package.json"), "utf8"),
  )
  assert.equal(bridgePkg.dependencies.philia, "link:/mock/philia/host")

  // Test updateTarget("core") cleanly resets package.json, pulls, and re-links philia
  const updated = await sup.updateTarget("core")
  assert.deepEqual(updated, ["Yunzai", "Philia-Plugin"])
  const relinkedPkg = JSON.parse(
    await fs.readFile(path.join(installDest, "plugins", "Philia-Plugin", "package.json"), "utf8"),
  )
  assert.equal(relinkedPkg.dependencies.philia, "link:/mock/philia/host")
})
