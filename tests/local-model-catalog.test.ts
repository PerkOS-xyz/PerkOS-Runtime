import { describe, expect, it } from 'vitest'
import { LEAST_MEMORY, LOCAL_MODELS, SMALLEST_MODEL, fitsDisk, fitsMemory, offerFor, runsOn, sizeLabel, type Computer } from '../src/main/plugins/runtime-builtin/catalog'

const GIB = 1024 ** 3
const GB = 1e9
/** An Apple Silicon computer with this much memory and plenty of disk. */
const mac = (memoryGb: number, over: Partial<Computer> = {}): Computer => ({ platform: 'darwin', arch: 'arm64', memory: memoryGb * GIB, freeDisk: 500 * GB, ...over })
const provenRegular = LOCAL_MODELS.filter(model => model.section === 'regular').map(model => ({ ...model, proven: true }))
const offered = (computer: Computer, all = true): string | undefined => offerFor(computer, all ? provenRegular : undefined).model?.label

describe('the pinned models', () => {
  it('are each one file at one commit, with a size and a checksum', () => {
    for (const model of LOCAL_MODELS) {
      expect(model.url, model.id).toMatch(/^https:\/\/huggingface\.co\/[\w.-]+\/[\w.-]+\/resolve\/[0-9a-f]{40}\/[\w.-]+\.gguf$/)
      expect(['regular', 'heretic', 'uncensored', 'custom']).toContain(model.section)
      expect(model.url, model.id).toContain(`https://huggingface.co/${model.source}/resolve/`)
      expect(model.url.endsWith(`/${model.file}`), model.id).toBe(true)
      expect(model.sha256, model.id).toMatch(/^[0-9a-f]{64}$/)
      expect(model.bytes, model.id).toBeGreaterThan(1e9)
    }
    expect(new Set(LOCAL_MODELS.map(model => model.id)).size).toBe(LOCAL_MODELS.length)
    expect(new Set(LOCAL_MODELS.map(model => model.file)).size).toBe(LOCAL_MODELS.length)
    expect(new Set(LOCAL_MODELS.map(model => model.sha256)).size).toBe(LOCAL_MODELS.length)
    // Smallest first, which is the order the rule and the lists rely on.
    expect(LOCAL_MODELS.map(model => model.bytes)).toEqual([...LOCAL_MODELS.map(model => model.bytes)].sort((a, b) => a - b))
  })

  it('pins the Heretic and Uncensored variants with their publisher metadata', () => {
    expect(LOCAL_MODELS.filter(model => model.section === 'regular')).toHaveLength(9)
    expect(LOCAL_MODELS.filter(model => model.section !== 'regular')).toMatchObject([
      {
        id: 'qwen3.8-27b-abliterated', label: 'Qwen3.8 27B abliterated', section: 'heretic', base: 'Qwen3.8 27B', proven: true, thinks: true, usesGb: 17.5,
        source: 'huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF',
        file: 'Huihui-Qwen3.8-27B-abliterated-UD-DW-Q4_K_M.gguf',
        url: 'https://huggingface.co/huihui-ai/Huihui-Qwen3.8-27B-abliterated-GGUF/resolve/c4b90228246aef7ecc6cb2be9d80575a911a0f3a/Huihui-Qwen3.8-27B-abliterated-UD-DW-Q4_K_M.gguf',
        bytes: 16551316384, sha256: '0c7cfe3060493485bb9a6a51195897b0c1d347a49929206adb9a52170183ea03',
      },
      {
        id: 'qwen3.8-27b-uncensored', label: 'Qwen3.8 27B Uncensored', section: 'uncensored', base: 'Qwen3.8 27B', proven: true, thinks: true, usesGb: 22.8,
        source: 'JonathanColetti/Qwen3.8-27B-Uncensored-GGUF',
        file: 'Qwen3.8-27B-Uncensored-Q4_K_M.gguf',
        url: 'https://huggingface.co/JonathanColetti/Qwen3.8-27B-Uncensored-GGUF/resolve/45d0fc0ad6cfcf9eeee6008ddaea925536409b18/Qwen3.8-27B-Uncensored-Q4_K_M.gguf',
        bytes: 16810714528, sha256: '4c5e2db039e9325ac7724c8846c71356a24ad1cdfa28002d73ecb6be645f9675',
      },
      {
        id: 'qwen3.6-35b-a3b-uncensored', label: 'Qwen3.6 35B A3B Uncensored', section: 'uncensored', base: 'Qwen3.6 35B A3B', proven: true, thinks: true,
        source: 'HauhauCS/Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive',
        file: 'Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf',
        url: 'https://huggingface.co/HauhauCS/Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive/resolve/f12a584fecbeb5f20001130d8ecd66c9327ae685/Qwen3.6-35B-A3B-Uncensored-HauhauCS-Aggressive-Q4_K_M.gguf',
        bytes: 21166758016, sha256: 'bbef58c37ce88820be9d98b6437f1cf4bac890c947bd55fc7b68e22098574231',
      },
    ])
    expect(LOCAL_MODELS.find(model => model.id === 'qwen3.6-35b-a3b-uncensored')).not.toHaveProperty('usesGb')
  })

  it('filters explicit candidates by both section and proof before making an offer', () => {
    const nonRegular = LOCAL_MODELS.filter(model => model.section !== 'regular').map(model => ({ ...model, proven: true }))
    const custom = { ...SMALLEST_MODEL, section: 'custom' as const }
    const offer = offerFor(mac(96), [...LOCAL_MODELS, ...nonRegular, custom])
    expect([offer.model?.id, ...offer.smaller.map(model => model.id)]).toEqual(['qwen3-coder-30b-a3b', 'gpt-oss-20b', 'qwen3.5-4b'])
    expect(offerFor(mac(96, { freeDisk: 0 }), [...nonRegular, custom])).toEqual({ smaller: [] })
    expect(offerFor(mac(96, { platform: 'linux', arch: 'x64' }), [custom])).toEqual({ smaller: [] })
  })

  it('start with the model every installation already has, under the same id and file name', () => {
    // An installation finds its model by this file name, and its agents by this id: neither may change.
    expect(SMALLEST_MODEL).toMatchObject({ id: 'qwen3.5-4b', label: 'Qwen3.5 4B', file: 'Qwen3.5-4B-Q4_K_M.gguf', sha256: '00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4' })
    expect(sizeLabel(SMALLEST_MODEL)).toBe('2.7 GB')
    expect(SMALLEST_MODEL.proven).toBe(true)
  })

  it('marks all six models tested on the pinned engine', () => {
    expect(LOCAL_MODELS.filter(model => model.proven).map(model => model.id)).toEqual([
      'qwen3.5-4b', 'gpt-oss-20b', 'qwen3.8-27b-abliterated', 'qwen3.8-27b-uncensored',
      'qwen3-coder-30b-a3b', 'qwen3.6-35b-a3b-uncensored',
    ])
  })

  it('offers only tested Regular models even when all models fit', () => {
    expect(offered(mac(96), false)).toBe('Qwen3-Coder 30B A3B')
    expect(offerFor(mac(96)).smaller.map(model => model.label)).toEqual(['GPT-OSS 20B', 'Qwen3.5 4B'])
    expect(offered(mac(36), false)).toBe('Qwen3-Coder 30B A3B')
    expect(offered(mac(24), false)).toBe('GPT-OSS 20B')
    // 16 GB has room for the 9B and the 12B, which nobody has seen work yet: it gets the small one.
    expect(offered(mac(16), false)).toBe('Qwen3.5 4B')
    expect(offered(mac(8), false)).toBe('Qwen3.5 4B')
  })

  it('defaults to tested Regular models when checking what runs', () => {
    expect(runsOn(mac(96)).map(model => model.id)).toEqual(['qwen3-coder-30b-a3b', 'gpt-oss-20b', 'qwen3.5-4b'])
  })

  it('say which ones always reason before answering, so the app can say so', () => {
    expect(LOCAL_MODELS.filter(model => model.thinks).map(model => model.id)).toEqual([
      'gpt-oss-20b', 'qwen3.8-27b-abliterated', 'qwen3.8-27b-uncensored', 'qwen3.6-35b-a3b-uncensored',
    ])
  })
})

describe('the model a computer is offered', () => {
  it.each([
    [8, 'Qwen3.5 4B'],
    [16, 'Gemma 4 12B'],
    [18, 'Gemma 4 12B'],
    [24, 'GPT-OSS 20B'],
    [32, 'Mistral Small 3.2 24B'],
    [36, 'Qwen3-Coder 30B A3B'],
    [48, 'Qwen3.6 35B A3B'],
    [64, 'Qwen3.6 35B A3B'],
    [96, 'Qwen3.6 35B A3B'],
  ])('with %i GB of memory is %s', (memory, label) => {
    expect(offered(mac(memory))).toBe(label)
  })

  it('is the largest that fits, with the smaller ones that fit to choose from', () => {
    const offer = offerFor(mac(24), provenRegular)
    expect(offer.model?.label).toBe('GPT-OSS 20B')
    expect(offer.smaller.map(model => model.label)).toEqual(['Gemma 4 12B', 'Qwen3.5 9B', 'Qwen3.5 4B'])
    expect(offer.note).toBeUndefined()
    // The three computers this was measured on.
    expect(offered(mac(24))).toBe('GPT-OSS 20B')
    expect(offered(mac(36))).toBe('Qwen3-Coder 30B A3B')
    expect(offered(mac(96))).toBe('Qwen3.6 35B A3B')
  })

  it('leaves 40% of the memory alone, and room for the context beside the file', () => {
    const coder = LOCAL_MODELS.find(model => model.id === 'qwen3-coder-30b-a3b')!
    // 18.6 GB of file and 3 GB of reserve are 21.6 GB: exactly the budget of a 36 GB computer.
    expect(fitsMemory(coder, 36 * GIB)).toBe(true)
    expect(fitsMemory(coder, 35 * GIB)).toBe(false)
    // A file under 16 GB keeps 2 GB aside, a larger one 3 GB.
    const mistral = LOCAL_MODELS.find(model => model.id === 'mistral-small-3.2-24b')!
    expect(fitsMemory(mistral, 28 * GIB)).toBe(true) // 14.3 + 2 = 16.3 of 16.8
    expect(fitsMemory(mistral, 27 * GIB)).toBe(false) // 16.3 of 16.2
    const qwen27 = LOCAL_MODELS.find(model => model.id === 'qwen3.8-27b')!
    expect(fitsMemory(qwen27, 32 * GIB)).toBe(false) // 16.6 + 3 = 19.6 of 19.2
    expect(fitsMemory(qwen27, 33 * GIB)).toBe(true)
  })

  it('offers nothing under 8 GB, and says why', () => {
    expect(LEAST_MEMORY).toBe(8 * GIB)
    expect(offerFor(mac(7.5), provenRegular)).toEqual({ smaller: [], note: 'A local model needs at least 8 GB of memory; this computer has 7.5 GB.' })
    expect(offered(mac(8))).toBe('Qwen3.5 4B')
  })

  it('offers only the small model off Apple Silicon, whatever the memory', () => {
    for (const computer of [mac(64, { arch: 'x64' }), mac(64, { platform: 'linux', arch: 'x64' }), mac(64, { platform: 'win32', arch: 'arm64' }), mac(64, { platform: 'linux' })]) {
      const offer = offerFor(computer, provenRegular)
      expect(offer.model?.label, `${computer.platform} ${computer.arch}`).toBe('Qwen3.5 4B')
      expect(offer.smaller).toEqual([])
    }
  })

  it('offers a smaller one when the disk is short, and says which one the memory allowed', () => {
    const gemma = LOCAL_MODELS.find(model => model.id === 'gemma-4-12b')!
    expect(fitsDisk(gemma, gemma.bytes + 2 * GB)).toBe(true)
    expect(fitsDisk(gemma, gemma.bytes + 2 * GB - 1)).toBe(false)
    expect(fitsDisk(gemma, undefined)).toBe(true)

    const offer = offerFor(mac(36, { freeDisk: 10 * GB }), provenRegular)
    expect(offer.model?.label).toBe('Gemma 4 12B')
    expect(offer.smaller.map(model => model.label)).toEqual(['Qwen3.5 9B', 'Qwen3.5 4B'])
    expect(offer.note).toBe('This computer has the memory for Qwen3-Coder 30B A3B (18.6 GB), but not the free disk. Gemma 4 12B fits.')

    // No room even for the smallest: nothing is offered, and the reason is the disk.
    expect(offerFor(mac(36, { freeDisk: 3 * GB }), provenRegular)).toEqual({ smaller: [], note: 'There is not enough free disk for a local model: Qwen3-Coder 30B A3B needs 18.6 GB plus 2 GB free.' })
    // Free space that could not be read is not a reason to refuse.
    const unknown = { platform: 'darwin', arch: 'arm64', memory: 36 * GIB }
    expect(offerFor(unknown, provenRegular).model?.label).toBe('Qwen3-Coder 30B A3B')
  })
})
