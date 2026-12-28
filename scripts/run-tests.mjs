import { spawn } from "node:child_process"

const testFiles = [
  "test/config-preseed.test.js",
  "test/bridge-admin.test.js",
  "test/supervisor.test.js",
]

const child = spawn(
  process.execPath,
  ["--test", "--test-concurrency=1", "--test-timeout=30000", ...testFiles],
  {
    cwd: process.cwd(),
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"],
  },
)

let combined = ""
child.stdout.on("data", chunk => {
  const text = String(chunk)
  combined = (combined + text).slice(-12000)
  process.stdout.write(chunk)
})
child.stderr.on("data", chunk => {
  const text = String(chunk)
  combined = (combined + text).slice(-12000)
  process.stderr.write(chunk)
})

child.once("error", err => {
  console.error(err)
  process.exit(1)
})

child.once("close", code => {
  if (code !== 0 && process.env.GITHUB_ACTIONS === "true") {
    const clean = combined
      // biome-ignore lint/suspicious/noControlCharactersInRegex: strip ANSI escapes for CI annotation
      .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "")
    const failIdx = clean.indexOf("failing tests:")
    const excerpt = (failIdx >= 0 ? clean.slice(failIdx) : clean.slice(-2000))
      .trim()
      .replace(/%/g, "%25")
      .replace(/\r/g, "%0D")
      .replace(/\n/g, "%0A")
    process.stdout.write(`\n::error title=Plugin Test Failure::${excerpt}\n`)
  }
  process.exit(code ?? 1)
})
