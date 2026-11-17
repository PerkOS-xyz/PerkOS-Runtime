import React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { expect, it } from "vitest"
import { RuntimeSection } from "../src/renderer/src/settings/RuntimeSection"
import { RuntimeModelOptions } from "../src/renderer/src/RuntimeModelOptions"

it("labels aliases from the selected computers catalog and keeps Default", () => {
  const runtime = { models: ["sonnet", "opus", "haiku"], defaultModel: "sonnet", aliasModels: { opus: "claude-opus-5-5" } }
  const render = runtime => renderToStaticMarkup(<select><RuntimeModelOptions runtime={runtime} runtimeId="claude-code" value="opus" /></select>)
  expect(render(runtime)).toContain("opus (claude-opus-5-5)")
  expect(render(runtime)).toContain("Default (sonnet)")
  expect(render(runtime)).toContain(">haiku</option>")
  expect(render({ ...runtime, aliasModels: {} })).toContain(">opus</option>")
})

it("shows an installed CLI version in runtime details", () => {
  const runtime = { id: "claude-code", label: "Claude Code", state: "ready", detail: "Signed in.", models: [], actions: [], cliVersion: "2.1.326" }
  const render = runtime => renderToStaticMarkup(<RuntimeSection id="subscriptions" title="Subscriptions" lead="" runtimes={[runtime]} />)
  expect(render(runtime)).toContain("Claude Code 2.1.326")
  expect(render({ ...runtime, cliVersion: undefined })).not.toContain("2.1.326")
})
