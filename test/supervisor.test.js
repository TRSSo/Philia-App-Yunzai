import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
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

async function waitFor(predicate, { timeoutMs = 6000, intervalMs = 25, message = "condition timed out" } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(r => setTimeout(r, intervalMs))
  }
  assert.fail(message)
}

test("YunzaiSupervisor starts mock Yunzai (`app.js start`), captures logs, passes HTTP /status readiness probe, restarts, and stops cleanly via HTTP /exit", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "philia-yunzai-sup-"))
  const serverPort = await getFreePort()
  const bridgePort = await getFreePort()

  const mockAppJs = `
import http from "node:http"
console.log("\x1b[36m[TRSSYz]\x1b[0m Mock Yunzai booting on port ${serverPort} args=" + process.argv.slice(2).join(","))
const srv = http.createServer((req, res) => {
  if (req.url === "/exit") {
    console.log("Received /exit graceful shutdown")
    res.writeHead(200, { Connection: "close" })
    res.end("ok", () => {
      srv.closeAllConnections?.()
      srv.close(() => process.exit(255))
    })
    return
  }
  res.writeHead(200, { "Content-Type": "application/json" })
  res.end('{"ready":true}')
})
srv.on("error", err => {
  if (err?.code === "EADDRINUSE") {
    setTimeout(() => srv.listen(${serverPort}, "127.0.0.1"), 60)
    return
  }
  throw err
})
srv.listen(${serverPort}, "127.0.0.1", () => {
  console.log("Mock Yunzai HTTP ready")
})
`
  await fs.writeFile(path.join(tmpDir, "package.json"), '{"type":"module"}\n', "utf8")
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
    gracefulExitWaitMs: 3000,
    redisProbeTimeoutMs: 80,
  })

  try {
    assert.deepEqual(sup.resolveSpawnSpec().args, ["app.js", "start"])
    await sup.start()
    const ready = await sup.waitForReady(6000)
    assert.equal(ready, true, "Supervisor should detect HTTP /status readiness")
    assert.equal(sup.snapshot().running, true)
    const firstPid = sup.snapshot().pid
    assert.ok(firstPid && firstPid > 0)

    await waitFor(() => sup.recentLogs(10).length >= 2, {
      message: "Expected captured stdout log lines",
    })
    const logs = sup.recentLogs(10).join("\n")
    assert.match(logs, /\[TRSSYz\] Mock Yunzai booting.*args=start/)
    assert.ok(!logs.includes("\x1b["), "ANSI codes must be stripped from ring buffer")

    // Trigger manual restart and confirm new PID comes up ready
    await sup.restart()
    const readyAfterRestart = await sup.waitForReady(6000)
    assert.equal(readyAfterRestart, true)
    const secondPid = sup.snapshot().pid
    assert.ok(secondPid && secondPid !== firstPid, "Restart must spawn a fresh process")

    // Graceful stop via /exit
    await sup.stop()
    assert.equal(sup.snapshot().state, "stopped")
    assert.equal(sup.snapshot().running, false)
  } finally {
    await sup.stop().catch(() => {})
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
})

test("YunzaiSupervisor honors exit code 0 in-app restart, exit code 255 stop, and crash-loop circuit breaker on repeated crashes", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "philia-yunzai-crash-"))
  const serverPort = await getFreePort()
  const bridgePort = await getFreePort()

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

  try {
    await fs.writeFile(path.join(tmpDir, "package.json"), '{"type":"module"}\n', "utf8")
    // 1. Exit 0 on run 1 (simulating Windows `#重启`) -> respawns cleanly on run 2 -> exits 255 (`#停止`) -> stops cleanly without tripping crash-loop!
    const counterFile0Then255 = path.join(tmpDir, "runs0_255.txt")
    await fs.writeFile(
      path.join(tmpDir, "app.js"),
      `
import fs from "node:fs"
const file = ${JSON.stringify(counterFile0Then255)}
const next = (fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0) + 1
fs.writeFileSync(file, String(next))
process.exit(next === 1 ? 0 : 255)
`,
    )

    const sup255 = new YunzaiSupervisor(cfg, makeLogger("Sup255", "OFF"), tmpDir, {
      initialBackoffMs: 40,
      maxBackoffMs: 100,
      maxCrashesInWindow: 2,
      gracefulExitWaitMs: 500,
      redisProbeTimeoutMs: 80,
    })
    await sup255.start()
    await waitFor(
      async () =>
        sup255.snapshot().state === "stopped" &&
        (await fs.readFile(counterFile0Then255, "utf8").catch(() => "")) === "2",
      { message: "Exit 0 should respawn once and exit 255 should stop cleanly" },
    )
    assert.equal(sup255.snapshot().state, "stopped")
    assert.equal(sup255.snapshot().lastExitCode, 255)
    assert.equal(sup255.snapshot().crashLoopTripped, false)

    // 2. Repeated crash (exit 1) trips circuit breaker after maxCrashesInWindow (3)
    const counterFileCrash = path.join(tmpDir, "runsCrash.txt")
    await fs.writeFile(
      path.join(tmpDir, "app.js"),
      `
import fs from "node:fs"
const file = ${JSON.stringify(counterFileCrash)}
const next = (fs.existsSync(file) ? Number(fs.readFileSync(file, "utf8")) : 0) + 1
fs.writeFileSync(file, String(next))
process.exit(1)
`,
    )

    const supCrash = new YunzaiSupervisor(cfg, makeLogger("SupCrash", "OFF"), tmpDir, {
      initialBackoffMs: 30,
      maxBackoffMs: 60,
      maxCrashesInWindow: 3,
      crashWindowMs: 10_000,
      gracefulExitWaitMs: 500,
      redisProbeTimeoutMs: 80,
    })
    await supCrash.start()
    await waitFor(() => supCrash.snapshot().crashLoopTripped, {
      message: "Repeated exit 1 should trip crash-loop circuit breaker",
    })
    assert.equal(supCrash.snapshot().crashLoopTripped, true)
    assert.equal(supCrash.snapshot().state, "failed")
    assert.ok(supCrash.snapshot().lastError)
    assert.equal(await fs.readFile(counterFileCrash, "utf8"), "3")
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
})

test("YunzaiSupervisor.ensureInstalled clones local git fixtures, links host philia, and updates idempotently across Linux & Windows", async () => {
  const rawTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "philia-yunzai-install-"))
  const tmpDir = await fs.realpath(rawTmpDir)
  try {
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    }

    const fakeYunzaiSrc = path.join(tmpDir, "src-yunzai")
    await fs.mkdir(path.join(fakeYunzaiSrc, "config", "default_config"), { recursive: true })
    await fs.writeFile(
      path.join(fakeYunzaiSrc, "package.json"),
      '{"name":"trss-yunzai","type":"module"}\n',
    )
    await fs.writeFile(path.join(fakeYunzaiSrc, "app.js"), "export default {}\n")
    await fs.writeFile(
      path.join(fakeYunzaiSrc, "config", "default_config", "bot.yaml"),
      "log_level: info\n",
    )
    execFileSync("git", ["init", "-b", "main"], { cwd: fakeYunzaiSrc, env: gitEnv })
    execFileSync("git", ["add", "."], { cwd: fakeYunzaiSrc, env: gitEnv })
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "init"], {
      cwd: fakeYunzaiSrc,
      env: gitEnv,
    })

    const fakeBridgeSrc = path.join(tmpDir, "src-bridge")
    await fs.mkdir(fakeBridgeSrc, { recursive: true })
    await fs.writeFile(
      path.join(fakeBridgeSrc, "package.json"),
      '{"name":"Philia-Plugin","type":"module","dependencies":{"philia":"link:Philia"}}\n',
    )
    await fs.writeFile(path.join(fakeBridgeSrc, "index.js"), "export default {}\n")
    execFileSync("git", ["init", "-b", "main"], { cwd: fakeBridgeSrc, env: gitEnv })
    execFileSync("git", ["add", "."], { cwd: fakeBridgeSrc, env: gitEnv })
    execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "init"], {
      cwd: fakeBridgeSrc,
      env: gitEnv,
    })

    // Cross-platform idempotent mock pnpm script (safe on repeated invocations in Windows cmd.exe!)
    const fakePnpm = path.join(tmpDir, process.platform === "win32" ? "fake-pnpm.cmd" : "fake-pnpm")
    if (process.platform === "win32") {
      await fs.writeFile(
        fakePnpm,
        [
          "@echo off",
          'if not exist "node_modules" mkdir "node_modules"',
          'if not exist "plugins\\Philia-Plugin\\node_modules\\philia" mkdir "plugins\\Philia-Plugin\\node_modules\\philia"',
          "exit /b 0",
          "",
        ].join("\r\n"),
      )
    } else {
      await fs.writeFile(
        fakePnpm,
        "#!/usr/bin/env sh\nmkdir -p node_modules plugins/Philia-Plugin/node_modules/philia\nexit 0\n",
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
      await fs.readFile(
        path.join(installDest, "plugins", "Philia-Plugin", "package.json"),
        "utf8",
      ),
    )
    assert.equal(bridgePkg.dependencies.philia, "link:/mock/philia/host")

    // Test updateTarget("core") cleanly resets package.json, pulls, re-links philia, and re-runs pnpm idempotently
    const updated = await sup.updateTarget("core")
    assert.deepEqual(updated, ["Yunzai", "Philia-Plugin"])
    const relinkedPkg = JSON.parse(
      await fs.readFile(
        path.join(installDest, "plugins", "Philia-Plugin", "package.json"),
        "utf8",
      ),
    )
    assert.equal(relinkedPkg.dependencies.philia, "link:/mock/philia/host")
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {})
  }
})
