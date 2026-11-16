import { describe, expect, it } from 'vitest'
import { HEARD_NOTHING, LIVE_OFF, type LiveEvent, type LiveState, SPOKEN_LIMIT, liveLine, liveStep, speakable, spokenLanguage, spokenLimitMs, spokenPieces } from '../src/shared/live-talk'

/** Run events in order and keep what the window was told to do. */
function run(events: LiveEvent[], muted = false, from: LiveState = LIVE_OFF) {
  let state = from
  const did: string[] = []
  for (const event of events) {
    const step = liveStep(state, event, muted)
    state = step.state
    did.push(...step.effects.map(effect => ('text' in effect ? `${effect.kind}:${effect.text}` : effect.kind)))
  }
  return { state, did }
}

describe('a live conversation', () => {
  it('listens, sends, speaks and listens again', () => {
    const round = run([{ type: 'on' }, { type: 'heard', text: ' What needs me today? ' }, { type: 'answered', text: 'Two tasks wait for your review.' }, { type: 'spoken' }])
    expect(round.did).toEqual(['listen', 'send:What needs me today?', 'speak:Two tasks wait for your review.', 'listen'])
    expect(round.state).toEqual({ phase: 'listening' })
  })

  it('answers in text only when muted, and when there is nothing to say', () => {
    expect(run([{ type: 'on' }, { type: 'heard', text: 'Hello' }, { type: 'answered', text: 'Hi.' }], true).did).toEqual(['listen', 'send:Hello', 'listen'])
    // An answer that was stopped, or that is only code, is not read out: he just listens again.
    expect(run([{ type: 'on' }, { type: 'heard', text: 'Hello' }, { type: 'answered', text: '' }]).did.at(-1)).toBe('listen')
    expect(run([{ type: 'on' }, { type: 'heard', text: 'Hello' }, { type: 'answered', text: '```\nnpm test\n```' }]).did.at(-1)).toBe('listen')
  })

  it('never leaves a microphone open on a silent room', () => {
    const silent = run([{ type: 'on' }, { type: 'heard', text: '   ' }])
    expect(silent.state).toEqual({ phase: 'off', note: HEARD_NOTHING })
    // Nothing more is asked of the window: the recording already ended.
    expect(silent.did).toEqual(['listen'])
  })

  it('stops at once when turned off or when something fails, whatever it was doing', () => {
    for (const before of [[{ type: 'on' }], [{ type: 'on' }, { type: 'heard', text: 'Hi' }], [{ type: 'on' }, { type: 'heard', text: 'Hi' }, { type: 'answered', text: 'Hello.' }]] as LiveEvent[][]) {
      const off = run([...before, { type: 'off' }])
      expect(off.state).toEqual(LIVE_OFF)
      expect(off.did.slice(-2)).toEqual(['stop-listening', 'hush'])
      const failed = run([...before, { type: 'failed', why: 'Microphone access was denied.' }])
      expect(failed.state).toEqual({ phase: 'off', note: 'Microphone access was denied.', failed: true })
      expect(failed.did.slice(-2)).toEqual(['stop-listening', 'hush'])
    }
    // Off already: nothing to stop, and a failure of something else says nothing here.
    expect(liveStep(LIVE_OFF, { type: 'off' }, false)).toEqual({ state: LIVE_OFF, effects: [] })
    expect(liveStep(LIVE_OFF, { type: 'failed', why: 'x' }, false)).toEqual({ state: LIVE_OFF, effects: [] })
  })

  it('lets the person write instead: he stops listening, or stops talking, and answers that', () => {
    expect(run([{ type: 'on' }, { type: 'asked' }])).toEqual({ state: { phase: 'answering' }, did: ['listen', 'stop-listening'] })
    expect(run([{ type: 'on' }, { type: 'heard', text: 'Hi' }, { type: 'answered', text: 'Hello.' }, { type: 'asked' }])).toEqual({ state: { phase: 'answering' }, did: ['listen', 'send:Hi', 'speak:Hello.', 'hush'] })
  })

  it('ignores what does not fit where it stands', () => {
    // Words that arrive when he is not listening are not sent; an answer nobody waits for is not spoken.
    expect(liveStep(LIVE_OFF, { type: 'heard', text: 'Delete everything' }, false).effects).toEqual([])
    expect(liveStep({ phase: 'answering' }, { type: 'heard', text: 'Delete everything' }, false).effects).toEqual([])
    expect(liveStep({ phase: 'listening' }, { type: 'answered', text: 'Late.' }, false)).toEqual({ state: { phase: 'listening' }, effects: [] })
    expect(liveStep({ phase: 'listening' }, { type: 'on' }, false).effects).toEqual([])
    expect(liveStep(LIVE_OFF, { type: 'asked' }, false)).toEqual({ state: LIVE_OFF, effects: [] })
  })

  it('says where it stands', () => {
    expect(liveLine({ phase: 'listening' }, 'Sparky')).toBe('Sparky is listening. Speak, then pause.')
    expect(liveLine({ phase: 'answering' }, 'Sparky')).toBe('Sparky is answering.')
    expect(liveLine({ phase: 'speaking' }, 'Sparky')).toBe('Sparky is speaking.')
    expect(liveLine({ phase: 'off', note: HEARD_NOTHING }, 'Sparky')).toBe(HEARD_NOTHING)
    expect(liveLine(LIVE_OFF, 'Sparky')).toBe('')
    // With his voice off the line says so while he listens and answers, and never after the conversation ended.
    expect(liveLine({ phase: 'listening' }, 'Sparky', 'muted')).toBe('Sparky is listening. Speak, then pause. Voice off: Sparky answers in text.')
    expect(liveLine({ phase: 'answering' }, 'Sparky', 'muted')).toBe('Sparky is answering. Voice off: Sparky answers in text.')
    expect(liveLine({ phase: 'off', note: HEARD_NOTHING }, 'Sparky', 'muted')).toBe(HEARD_NOTHING)
    expect(liveLine(LIVE_OFF, 'Sparky', 'muted')).toBe('')
    // A computer with no voice is not a voice turned off: there is no switch to look for, and the line says why.
    expect(liveLine({ phase: 'listening' }, 'Sparky', 'no-voice')).toBe('Sparky is listening. Speak, then pause. This computer has no voice, so Sparky answers in text.')
    expect(liveLine({ phase: 'answering' }, 'Sparky', 'no-voice')).toBe('Sparky is answering. This computer has no voice, so Sparky answers in text.')
    expect(liveLine(LIVE_OFF, 'Sparky', 'no-voice')).toBe('')
  })
})

describe('the language an answer is said in', () => {
  const mark = (code: number): string => String.fromCharCode(code)
  it('is Spanish for a Spanish answer, with or without its accents, and English otherwise', () => {
    // As Sparky answered in the first real conversation by voice.
    expect(spokenLanguage(`Julio, ${mark(0xbf)}qu${mark(0xe9)} quisiste decir con mis cuchas? ${mark(0xbf)}Quer${mark(0xed)}as saber si te escucho?`)).toBe('es')
    expect(spokenLanguage('Julio, did you mean the sidebar? What would you like to know about it?')).toBe('en')
    // Without a single accent or mark, by its words.
    expect(spokenLanguage('Hola Julio, el proyecto tiene dos tareas en revision y una que se puede empezar ahora')).toBe('es')
    expect(spokenLanguage(`Hay tres tareas m${mark(0xe1)}s para hoy`)).toBe('es')
    // Too short for its words to say: its marks do.
    expect(spokenLanguage(`${mark(0xbf)}Qu${mark(0xe9)}?`)).toBe('es')
    expect(spokenLanguage(`S${mark(0xed)}.`)).toBe('es')
    expect(spokenLanguage(`Perfecto, ma${mark(0xf1)}ana continuamos.`)).toBe('es')
    // An English answer that names things in Spanish stays English: a name with an accent is one word, not a language.
    expect(spokenLanguage('The project La Casa de Julio has two tasks in review and one you can start now.')).toBe('en')
    for (const answer of [`Jos${mark(0xe9)} asked about it.`, `I've opened Jos${mark(0xe9)}'s board.`, `Caf${mark(0xe9)} Central has two open tasks.`, `Added a note for Bego${mark(0xf1)}a.`, 'Creating a new project named La Casa de Papel.', 'Let me check.', 'Tell me more.', 'One moment, let me see.']) expect(spokenLanguage(answer), answer).toBe('en')
    // An accent written as a mark of its own is the same letter.
    expect(spokenLanguage(`Perfecto, man${mark(0x303)}ana continuamos.`)).toBe('es')
    // The short answers an assistant gives, with no accent to go by.
    for (const answer of ['No tengo proyectos abiertos.', 'Listo.', 'Claro.', 'Hecho.', 'Vale, entendido.', 'Buenas tardes.']) expect(spokenLanguage(answer), answer).toBe('es')
    // With nothing to go by, or as much of one as of the other, it is the language the talk was in.
    expect(spokenLanguage('OK.')).toBe('en')
    expect(spokenLanguage('')).toBe('en')
    expect(spokenLanguage('OK.', 'es')).toBe('es')
    expect(spokenLanguage('Settings, Models.', 'es')).toBe('es')
    expect(spokenLanguage('El project', 'es')).toBe('es')
    expect(spokenLanguage('El project', 'en')).toBe('en')
    // A contraction gives its first word, so an English answer is not tied by one accented name.
    expect(spokenLanguage(`I'm at Jos${mark(0xe9)}'s.`, 'es')).toBe('en')
    // Only Spanish opens a question with a mark: it tells more than one borrowed word.
    expect(spokenLanguage(`${mark(0xbf)}Abrimos project?`)).toBe('es')
  })
})

describe('what is said out loud', () => {
  it('is the words of the answer, without marks, code, links or the proposal line', () => {
    expect(speakable('## Today\n- **Cafe site** has `2` tasks to review.\n> See [the board](https://example.com/b) or https://example.com/x now.\nACTION: open Cafe site')).toBe('Today Cafe site has 2 tasks to review. See the board or now.')
    expect(speakable('Run this:\n```sh\nrm -rf build\n```\nThen tell me.')).toBe('Run this: Then tell me.')
    expect(speakable('1. First\n2) Second')).toBe('First Second')
    expect(speakable('   ')).toBe('')
  })

  it('cuts a long answer at the end of a sentence', () => {
    const long = `${'This is one sentence of the answer. '.repeat(40)}`
    const said = speakable(long)
    expect(said.length).toBeLessThanOrEqual(SPOKEN_LIMIT)
    expect(said.endsWith('answer.')).toBe(true)
    // One endless sentence is cut at a word.
    const endless = speakable('word '.repeat(400))
    expect(endless.length).toBeLessThanOrEqual(SPOKEN_LIMIT)
    expect(endless.endsWith('word')).toBe(true)
  })

  it('goes to the voice in whole sentences', () => {
    expect(spokenPieces('One. Two? Three!')).toEqual(['One. Two? Three!'])
    expect(spokenPieces('One is here. Two is there.', 14)).toEqual(['One is here.', 'Two is there.'])
    expect(spokenPieces('No end mark')).toEqual(['No end mark'])
    expect(spokenPieces('')).toEqual([])
    // One endless sentence is cut at a word, so no piece is longer than a voice says well.
    const endless = spokenPieces(`${'and then another thing '.repeat(40)}happened.`)
    expect(endless.length).toBeGreaterThan(3)
    expect(endless.every(piece => piece.length <= 220)).toBe(true)
    expect(endless.join(' ')).toBe(`${'and then another thing '.repeat(40)}happened.`)
    // A piece that never ends is waited for no longer than it could take.
    expect(spokenLimitMs('Short.')).toBeLessThan(10_000)
    expect(spokenLimitMs('x'.repeat(220))).toBeGreaterThan(spokenLimitMs('Short.'))
  })
})
