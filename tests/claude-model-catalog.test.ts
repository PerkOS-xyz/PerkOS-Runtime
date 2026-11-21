import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Context } from "@deepseek-ai/cordis"
import { expect, it, vi } from "vitest"
import { resolveRuntimeIdentity } from "../src/main/core/runtime"
import { Runtimes } from "../src/main/core/runtimes"
import * as subscriptions from "../src/main/plugins/runtime-subscriptions"
import { CLAUDE_CODE } from "../src/main/plugins/runtime-subscriptions/vendors"
import { olderCliNotice } from "../src/shared/cli-version"
import { runCli, cliLines } from "../src/main/core/cli"

vi.mock("../src/main/core/cli", () => ({
  findCli: () => "/fake/claude",
  runCli: vi.fn(),
  cliLines: vi.fn(),
}))

it("learns aliases from normal turns and keeps the cache by CLI version", async () => {
  vi.mocked(cliLines).mockReset()
  let version = "2.1.326"
  vi.mocked(runCli).mockImplementation(async (_binary, args) => ({ code: 0, stdout: args[0] === "--version" ? version : JSON.stringify({ loggedIn: true }), stderr: "" }))
  vi.mocked(cliLines).mockImplementation(async function* () {
    yield { type: "result", modelUsage: { "claude-sonnet-5-5": {} } }
  })
  const dir = mkdtempSync(join(tmpdir(), "perkos-claude-models-"))
  const ctx = new Context()
  try {
    writeFileSync(join(dir, "subscriptions.json"), JSON.stringify({ connected: ["claude-code"], ownHome: ["claude-code"] }))
    await ctx.plugin(Runtimes)
    await ctx.plugin(subscriptions, { dataDir: dir, vendors: [CLAUDE_CODE] })
    const runtime = ctx.runtimes.get("claude-code")!
    await runtime.act!("check")
    expect(await runtime.status()).toMatchObject({ cliVersion: version, aliasModels: {} })
    expect(cliLines).not.toHaveBeenCalled()

    const bot = { id: "test", name: "Test", runtime: "claude-code", model: "", instructions: "", role: "", createdAt: 0 }
    const chunks = []
    for await (const chunk of runtime.chat({ bot, model: "sonnet", messages: [{ role: "user", content: "Summarize the changes", at: 0 }], signal: new AbortController().signal })) chunks.push(chunk)
    expect(chunks).toContainEqual({ type: "identity", identity: { model: "claude-sonnet-5-5", modelSource: "reported" } })
    expect(cliLines).toHaveBeenCalledTimes(1)
    expect(vi.mocked(cliLines).mock.calls[0]?.[2].env?.CLAUDE_CONFIG_DIR).toBe(join(dir, "accounts", "claude-code"))
    const status = await runtime.status()
    expect(status).toMatchObject({ cliVersion: version, aliasModels: { sonnet: "claude-sonnet-5-5" } })
    expect(resolveRuntimeIdentity({ model: "", status })).toEqual({ model: "claude-sonnet-5-5", modelSource: "expected", cliVersion: version })
    expect(resolveRuntimeIdentity({ model: "opus", status })).toEqual({ model: "opus", modelSource: "flag", cliVersion: version })

    version = "2.1.327"
    await runtime.act!("check")
    expect(await runtime.status()).toMatchObject({ cliVersion: version, aliasModels: {} })
    version = "2.1.326"
    await runtime.act!("check")
    expect(await runtime.status()).toMatchObject({ cliVersion: version, aliasModels: { sonnet: "claude-sonnet-5-5" } })
    expect(cliLines).toHaveBeenCalledTimes(1)
    vi.mocked(runCli).mockResolvedValue({ code: 1, stdout: "", stderr: "missing version" })
    await runtime.act!("check")
    expect((await runtime.status()).cliVersion).toBeUndefined()
  } finally { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

it("does not probe aliases while Claude Code is not connected", async () => {
  vi.mocked(cliLines).mockClear()
  vi.mocked(runCli).mockResolvedValue({ code: 0, stdout: "2.1.326", stderr: "" })
  const dir = mkdtempSync(join(tmpdir(), "perkos-claude-disconnected-"))
  const ctx = new Context()
  try {
    await ctx.plugin(Runtimes)
    await ctx.plugin(subscriptions, { dataDir: dir, vendors: [CLAUDE_CODE] })
    const runtime = ctx.runtimes.get("claude-code")!
    expect(await runtime.status()).toMatchObject({ cliVersion: "2.1.326", cli: { connected: false } })
    await runtime.act!("check")
    expect(cliLines).not.toHaveBeenCalled()
  } finally { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

it("refreshes the new home when switching during a pending version read", async () => {
  vi.mocked(cliLines).mockClear()
  const dir = mkdtempSync(join(tmpdir(), "perkos-claude-switch-"))
  const ctx = new Context()
  let release!: () => void
  let entered!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  let hold = false
  let currentVersion = "2.1.326"
  vi.mocked(runCli).mockImplementation(async (_binary, args) => {
    if (args[0] !== "--version") return { code: 0, stdout: JSON.stringify({ loggedIn: true }), stderr: "" }
    if (hold) {
      hold = false
      entered()
      await pending
      return { code: 0, stdout: "2.1.327", stderr: "" }
    }
    return { code: 0, stdout: currentVersion, stderr: "" }
  })
  try {
    writeFileSync(join(dir, "subscriptions.json"), JSON.stringify({ connected: ["claude-code"] }))
    await ctx.plugin(Runtimes)
    await ctx.plugin(subscriptions, { dataDir: dir, vendors: [CLAUDE_CODE] })
    const runtime = ctx.runtimes.get("claude-code")!
    await runtime.act!("check")
    currentVersion = "2.1.328"
    hold = true
    const refresh = runtime.act!("check")
    await started
    const switching = runtime.act!("own-home")
    release()
    await Promise.all([refresh, switching])
    expect(await runtime.status()).toMatchObject({
      cliVersion: "2.1.328",
      aliasModels: {},
    })
    expect(cliLines).not.toHaveBeenCalled()
  } finally { release(); await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

it("shows the notice only for an older valid CLI version", () => {
  const runtime = { id: "claude-code", label: "Claude Code", cliVersion: "2.1.126" } as any
  const peers = [{ name: "Mini", runtimes: [{ ...runtime, cliVersion: "2.1.319" }] }]
  expect(olderCliNotice(runtime, "Studio", peers)).toBe("Claude Code 2.1.126 on Studio is older than 2.1.319 on Mini. Update it to get the newest models.")
  expect(olderCliNotice({ ...runtime, cliVersion: "2.1.319" }, "Mini", peers)).toBeUndefined()
  expect(olderCliNotice({ ...runtime, cliVersion: undefined }, "Studio", peers)).toBeUndefined()
})

it("reads modelUsage from a fake executable with the agent line reader", async () => {
  const actual = await vi.importActual<typeof import("../src/main/core/cli")>("../src/main/core/cli")
  const dir = mkdtempSync(join(tmpdir(), "perkos-fake-claude-"))
  const binary = join(dir, "claude")
  try {
    writeFileSync(binary, "#!/bin/sh\nprintf " + String.fromCharCode(39) + "%s\\n" + String.fromCharCode(39) + " " + String.fromCharCode(39) + JSON.stringify({ modelUsage: { "claude-opus-5-5": {} } }) + String.fromCharCode(39) + "\n")
    chmodSync(binary, 0o755)
    const lines: unknown[] = []
    for await (const line of actual.cliLines(binary, ["-p", "--model", "opus", "--output-format", "json", "Summarize the changes"], { cwd: dir, signal: AbortSignal.timeout(60_000) })) lines.push(line)
    expect(lines).toEqual([{ modelUsage: { "claude-opus-5-5": {} } }])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
