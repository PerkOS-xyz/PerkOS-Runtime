const { readdirSync } = require('node:fs')
const { join } = require('node:path')

const viewFolder = join(__dirname, '../src/renderer/src/capture-views')

function discoverViews(folder = viewFolder) {
  const views = new Map()
  for (const file of readdirSync(folder).filter(name => name.endsWith('.shot.mjs')).sort()) {
    for (const capture of require(join(folder, file)).default) {
      if (views.has(capture.name)) throw new Error(`Duplicate capture view: ${capture.name}`)
      views.set(capture.name, capture)
    }
  }
  return views
}

function captureUsage(views) {
  return `Usage: npm run shot -- --size 1024x700 --view ${[...views.keys()].join('|')} [--chat open|closed] [--density full|compact] (--out file.png | --measure-cpu seconds [--pause-animation name] [--offscreen] | --measure-window seconds --out report.json [--contended reason] [--sample-macos-gpu])`
}

module.exports = { discoverViews, captureUsage }
