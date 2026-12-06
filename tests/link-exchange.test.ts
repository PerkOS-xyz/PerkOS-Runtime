import { generateKeyPairSync } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { answerExchange, startExchange } from '../src/main/core/link-exchange'
import { NodeKey } from '../src/main/core/node-key'
import { answerExchange as answerV1, startExchange as startV1 } from './fixtures/pairing-v1'

const identity = () => new NodeKey(generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)

describe('computer pairing versions', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2027-05-31T23:59:59Z'))
  })
  afterEach(() => vi.useRealTimers())

  it.each([
    ['two v2 computers', startExchange, answerExchange, 'v2'],
    ['a v1 joiner and v2 host', startV1, answerExchange, undefined],
    ['a v2 joiner and v1 host', startExchange, answerV1, undefined],
  ] as const)('finishes pairing with %s', (_name, start, answer, version) => {
    const invited = start(identity())
    const host = answer(identity(), 'invitation', invited.hello, 3171)
    expect(host.answer).toMatchObject({ id: 'invitation' })
    expect('version' in host.answer ? host.answer.version : undefined).toBe(version)
    const joined = invited.finish(host.answer, { code: '123456' })
    expect(joined.tlsPort).toBe(3171)
    const accepted = host.finish(joined.reveal)
    expect(accepted.payload).toEqual({ code: '123456' })
    expect(joined.channel.check).toBe(accepted.channel.check)
    expect(joined.channel.poll).toBe(accepted.channel.poll)
    const grant = { token: 'fixture-grant' }
    expect(joined.channel.open('grant', accepted.channel.seal('grant', grant))).toEqual(grant)
  })

  it('refuses stripping or replacing the signed hybrid data', () => {
    const invited = startExchange(identity())
    const host = identity()
    const { version: _version, kemPublic: _kem, ...stripped } = invited.hello
    expect(() => answerExchange(host, 'invitation', stripped)).toThrow(/could not verify/i)
    expect(() => answerExchange(host, 'invitation', { ...invited.hello, kemPublic: Buffer.alloc(1184).toString('base64url') })).toThrow(/could not verify/i)
    const { answer } = answerExchange(host, 'invitation', invited.hello)
    const { version: _answerVersion, kemCiphertext: _ciphertext, ...strippedAnswer } = answer
    expect(() => invited.finish(strippedAnswer, { code: '123456' })).toThrow(/could not verify/i)
    expect(() => invited.finish({ ...answer, kemCiphertext: Buffer.alloc(1088).toString('base64url') }, { code: '123456' })).toThrow(/could not verify/i)
  })

  it('retires v1 pairing in both directions at the announced date', () => {
    vi.setSystemTime(new Date('2027-06-01T00:00:00Z'))
    const old = startV1(identity())
    const modern = startExchange(identity())
    const host = identity()
    expect(() => answerExchange(host, 'invitation', old.hello)).toThrow(/retired on 2027-06-01/)
    const { answer } = answerV1(host, 'invitation', modern.hello)
    expect(() => modern.finish(answer, { code: '123456' })).toThrow(/retired on 2027-06-01/)
    const hybrid = answerExchange(host, 'invitation', modern.hello)
    const response = modern.finish(hybrid.answer, { code: '123456' })
    expect(hybrid.finish(response.reveal).payload).toEqual({ code: '123456' })
  })
})
