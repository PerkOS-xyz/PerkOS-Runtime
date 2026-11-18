import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { expect, it } from "vitest"
import { RuntimeSection } from "../src/renderer/src/settings/RuntimeSection"
import { RuntimeModelOptions } from "../src/renderer/src/RuntimeModelOptions"

it("labels aliases from the selected computers catalog and keeps Default", () => {
  const runtime = { effortLevels: ['low', 'high'], models: ["sonnet", "opus", "haiku"], defaultModel: "sonnet", aliasModels: { opus: "claude-opus-5-5" } }
  const render = runtime => renderToStaticMarkup(<select><RuntimeModelOptions runtime={runtime} runtimeId="claude-code" value="opus" /></select>)
  expect(render(runtime)).toContain("opus (claude-opus-5-5)")
  expect(render(runtime)).toContain("Default (sonnet)")
  expect(render(runtime)).toContain(">haiku</option>")
  expect(render({ ...runtime, aliasModels: {} })).toContain(">opus</option>")
})

it("shows an installed CLI version in runtime details", () => {
  const runtime = { id: "claude-code", label: "Claude Code", state: "ready", detail: "Signed in.", models: [], actions: [], cliVersion: "2.1.326" }
  const newer = { ...runtime, cliVersion: "2.1.327" }
  const render = (runtime, computer, peer, peerRuntime) => renderToStaticMarkup(
    <RuntimeSection id="subscriptions" title="Subscriptions" lead="" runtimes={[runtime]}
      cliComparison={{ computer, peers: [{ name: peer, runtimes: [peerRuntime] }] }} />
  )
  const notice = "Claude Code 2.1.326 on Studio is older than 2.1.327 on Mini. Update it to get the newest models."
  expect(render(runtime, "Studio", "Mini", newer)).toContain(notice)
  expect(render(newer, "Mini", "Studio", runtime)).not.toContain(" is older than ")
  expect(render(runtime, "Studio", "Mini", runtime)).not.toContain(" is older than ")
  expect(render(runtime, "Studio", "Mini", { ...newer, cliVersion: undefined })).not.toContain(" is older than ")
  expect(render({ ...runtime, cliVersion: undefined }, "Studio", "Mini", newer)).not.toContain("2.1.")
})
