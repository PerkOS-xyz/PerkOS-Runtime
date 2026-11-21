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

module.exports = { discoverViews }
