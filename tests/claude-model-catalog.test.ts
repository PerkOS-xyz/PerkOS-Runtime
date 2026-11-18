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

it("resolves modelUsage and caches versions", async () => {
  vi.mocked(cliLines).mockClear()
  let version = "2.1.326"
  vi.mocked(runCli).mockImplementation(async (_binary, args) => ({ code: 0, stdout: args[0] === "--version" ? version : JSON.stringify({ loggedIn: true }), stderr: "" }))
  let failed = true
  vi.mocked(cliLines).mockImplementation(async function* (_binary, args) {
    const alias = args[2]
    if (alias === "haiku" && failed) throw new Error("failed")
    yield { modelUsage: { [`claude-${alias}-5-5`]: {} } }
  })
  const dir = mkdtempSync(join(tmpdir(), "perkos-claude-models-"))
  const ctx = new Context()
  try {
    writeFileSync(join(dir, "subscriptions.json"), JSON.stringify({ connected: ["claude-code"], ownHome: ["claude-code"] }))
    await ctx.plugin(Runtimes)
    await ctx.plugin(subscriptions, { dataDir: dir, vendors: [CLAUDE_CODE] })
    const runtime = ctx.runtimes.get("claude-code")!
    await runtime.act!("check")
    const status = await runtime.status()
    expect(status).toMatchObject({ cliVersion: version, aliasModels: { sonnet: "claude-sonnet-5-5", opus: "claude-opus-5-5" } })
    expect(resolveRuntimeIdentity({ model: "", status })).toEqual({ model: "claude-sonnet-5-5", modelSource: "default", cliVersion: version })
    expect(resolveRuntimeIdentity({ model: "opus", status })).toEqual({ model: "opus", modelSource: "flag", cliVersion: version })
    expect(cliLines).toHaveBeenCalledTimes(3)
    for (const [binary, args, options] of vi.mocked(cliLines).mock.calls) {
      expect(binary).toBe("/fake/claude")
      expect(args).toEqual(["-p", "--model", expect.any(String), "--output-format", "json", "Reply with the single word ok"])
      expect(options.env?.CLAUDE_CONFIG_DIR).toBe(join(dir, "accounts", "claude-code"))
    }
    failed = false
    await runtime.act!("check")
    expect(cliLines).toHaveBeenCalledTimes(4)
    await runtime.act!("check")
    expect(cliLines).toHaveBeenCalledTimes(4)
    vi.mocked(cliLines).mockImplementationOnce(async function* () { yield { type: "assistant", message: { model: "claude-opus-new", content: [] } } })
    const bot = { id: "test", name: "Test", runtime: "claude-code", model: "opus", instructions: "", role: "", createdAt: 0 }
    for await (const _chunk of runtime.chat({ bot, model: "opus", messages: [], signal: new AbortController().signal })) { }
    expect(await runtime.status()).toMatchObject({ aliasModels: { opus: "claude-opus-new" } })
    let finish!: () => void
    const waiting = new Promise<void>(resolve => { finish = resolve })
    vi.mocked(cliLines).mockImplementationOnce(async function* () { await waiting; yield { type: "result" } })
    const running = runtime.chat({ bot, model: "opus", messages: [], signal: new AbortController().signal })[Symbol.asyncIterator]()
    const next = running.next()
    await next
    const pending = running.next()
    await Promise.resolve()
    vi.mocked(cliLines).mockClear()
    version = "2.1.327"
    await runtime.act!("check")
    expect(cliLines).not.toHaveBeenCalled()
    finish()
    await pending
    await running.return?.()
    await runtime.act!("check")
    expect(cliLines).toHaveBeenCalledTimes(3)
    version = "2.1.328"
    vi.useFakeTimers()
    vi.mocked(cliLines).mockImplementation(async function* (_binary, _args, options) {
      await new Promise<void>(resolve => options.signal.addEventListener("abort", () => resolve(), { once: true }))
      throw new Error("timeout")
    })
    const slow = runtime.act!("check")
    await vi.advanceTimersByTimeAsync(180_000)
    await slow
    expect(await runtime.status()).toMatchObject({ aliasModels: {} })
    vi.useRealTimers()
    vi.mocked(cliLines).mockImplementation(async function* (_binary, args) { yield { modelUsage: { [`claude-${args[2]}-new`]: {} } } })
    await runtime.act!("check")
    expect(await runtime.status()).toMatchObject({ aliasModels: { opus: "claude-opus-new" } })
    const beforeDowngrade = vi.mocked(cliLines).mock.calls.length
    version = "2.1.326"
    await runtime.act!("check")
    expect(cliLines).toHaveBeenCalledTimes(beforeDowngrade)
    vi.mocked(runCli).mockResolvedValue({ code: 1, stdout: "", stderr: "missing version" })
    await runtime.act!("check")
    expect((await runtime.status()).cliVersion).toBeUndefined()
  } finally { vi.useRealTimers(); await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }) }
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
    expect(vi.mocked(cliLines).mock.calls.some(([, args]) => args.includes("Reply with the single word ok"))).toBe(false)
  } finally { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

it("status answers while an alias probe is in flight", async () => {
  const dir = mkdtempSync(join(tmpdir(), "perkos-claude-background-"))
  const ctx = new Context()
  let release!: () => void
  let entered!: () => void
  let aborted = false
  const gate = new Promise<void>(resolve => { release = resolve })
  const started = new Promise<void>(resolve => { entered = resolve })
  vi.mocked(runCli).mockImplementation(async (_binary, args) => ({ code: 0, stdout: args[0] === "--version" ? "2.1.326" : JSON.stringify({ loggedIn: true }), stderr: "" }))
  vi.mocked(cliLines).mockImplementation(async function* (_binary, args, options) {
    if (args.includes("Reply with the single word ok")) {
      entered()
      await Promise.race([gate, new Promise<void>(resolve => options.signal.addEventListener("abort", () => { aborted = true; resolve() }, { once: true }))])
      yield { modelUsage: { "claude-probed": {} } }
    } else yield { type: "result" }
  })
  try {
    writeFileSync(join(dir, "subscriptions.json"), JSON.stringify({ connected: ["claude-code"] }))
    await ctx.plugin(Runtimes)
    await ctx.plugin(subscriptions, { dataDir: dir, vendors: [CLAUDE_CODE] })
    const runtime = ctx.runtimes.get("claude-code")!
    await started
    expect(await runtime.status()).toMatchObject({ aliasModels: {} })
    const bot = { id: "test", name: "Test", runtime: "claude-code", model: "opus", instructions: "", role: "", createdAt: 0 }
    for await (const _chunk of runtime.chat({ bot, model: "opus", messages: [], signal: new AbortController().signal })) { }
    expect(aborted).toBe(true)
    expect(await runtime.status()).toMatchObject({ aliasModels: {} })
  } finally { release(); await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true }) }
})

it.each(["version", "probe"])("refreshes the new home when switching during a pending %s read", async phase => {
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
    if (hold && phase === "version") {
      hold = false
      entered()
      await pending
      return { code: 0, stdout: "2.1.327", stderr: "" }
    }
    return { code: 0, stdout: hold ? "2.1.327" : currentVersion, stderr: "" }
  })
  vi.mocked(cliLines).mockImplementation(async function* (_binary, args) {
    if (hold && phase === "probe") {
      hold = false
      entered()
      await pending
      yield { modelUsage: { "claude-stale": {} } }
    } else yield { modelUsage: { [`claude-${args[2]}-current`]: {} } }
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
      aliasModels: { sonnet: "claude-sonnet-current", opus: "claude-opus-current", haiku: "claude-haiku-current" },
    })
    const lastProbes = vi.mocked(cliLines).mock.calls.slice(-3)
    expect(lastProbes.map(([, args]) => args[2])).toEqual(["sonnet", "opus", "haiku"])
    for (const [, , options] of lastProbes) expect(options.env?.CLAUDE_CONFIG_DIR).toBe(join(dir, "accounts", "claude-code"))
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
    for await (const line of actual.cliLines(binary, ["-p", "--model", "opus", "--output-format", "json", "Reply with the single word ok"], { cwd: dir, signal: AbortSignal.timeout(60_000) })) lines.push(line)
    expect(lines).toEqual([{ modelUsage: { "claude-opus-5-5": {} } }])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
