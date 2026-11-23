import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

const renderer = join(process.cwd(), 'src/renderer/src')
const hex = /#[\da-f]{3,8}\b/gi
// Color functions may assemble channels from CSS tokens or from computed theme values.
const colorFunction = /\b(?:(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\((?!\s*(?:var\(--|from\s+\$\{))|color\(\s*(?:srgb(?:-linear)?|display-p3(?:-linear)?|a98-rgb|prophoto-rgb|rec2020|xyz(?:-d[56][05])?)\b)/gi
const derivedHue = /hsla\(\$\{\w+\},\s*\$\{\w+\},\s*\$\{\w+\}\)/g
const namedCssColor = /(?<![\w-])(?:black|white|transparent|red|green|blue|gray|grey|yellow|purple|pink|orange)(?![\w-])/gi
const namedComponentColor = /(['"`])(?:black|white|transparent|red|green|blue|gray|grey|yellow|purple|pink|orange)\1/gi

function literals(source: string, namedColor: RegExp): string[] {
  return [hex, colorFunction, namedColor].flatMap(pattern => source.match(pattern) ?? [])
}

describe('renderer color tokens', () => {
  it('keeps stylesheet color literals in theme token blocks', () => {
    const css = readFileSync(join(renderer, 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const rootTokens = /:root, \.theme-preview\s*\{[^}]*\}/
    expect(css).toMatch(rootTokens)
    expect(literals(css.replace(rootTokens, '').replace(/^(?:\[data-theme(?:-scheme)?='[\w-]+'\](?:, )?)+\s*\{[^}]*\}/gm, ''), namedCssColor)).toEqual([])
  })

  it('keeps color literals out of renderer source except for avatar art and network logos', () => {
    const files = readdirSync(renderer, { recursive: true, withFileTypes: true })
    const violations = files.flatMap(file => {
      if (!file.isFile() || !/\.(?:[cm]?[jt]sx?|svg|html|css)$/.test(file.name)) return []
      const path = join(file.parentPath, file.name)
      if ([join(renderer, 'styles.css'), join(renderer, 'avatars/AgentOrb.tsx')].includes(path)) return []
      // Other organizations' logos, kept exactly as published: their terms forbid recoloring them (see NOTICE.md there).
      if (file.parentPath === join(renderer, 'assets/theme-marks')) return []
      const source = readFileSync(path, 'utf8').replace(derivedHue, '')
      return literals(source, namedComponentColor).map(color => `${path}: ${color}`)
    })
    expect(violations).toEqual([])
  })

  it('defines every stylesheet custom property used without a fallback', () => {
    const css = readFileSync(join(renderer, 'styles.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
    const defined = new Set(Array.from(css.matchAll(/(?:^|[;{])\s*(--[\w-]+)\s*:/g), match => match[1]))
    const componentStyleProps = new Set(['--tile-hue', '--tile-hue-end', '--preset-hue', '--project-more-anchor'])
    const used = new Set(Array.from(css.matchAll(/\bvar\(\s*(--[\w-]+)\s*\)/g), match => match[1]))
    const missing = [...used].filter(name => name !== undefined && !defined.has(name) && !componentStyleProps.has(name))
    expect(missing.sort()).toEqual([])
  })
})
