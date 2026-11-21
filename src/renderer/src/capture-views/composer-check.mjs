/**
 * The message box checks, shared by the project desk and Home.
 * @param context - the capture context.
 * @param box - where the box is: `home` for Home, else the desk room; the panel width and the state to leave it in.
 */
export async function checkComposer({ contents, view }, { home = false, room, width, state }) {
  const onlineModelGap = await contents.executeJavaScript(`(async () => {
    const home = ${home}
    const panel = document.querySelector(home ? '.home-sparky' : '.desk-right[data-open="true"]')
    const box = panel.querySelector('.composer-box')
    const field = box.querySelector('textarea')
    const send = box.querySelector('.send-go')
    const voice = panel.querySelector('.project-composer-voice')
    const transcript = panel.querySelector('.room-conversation > .transcript')
    const check = (ok, message) => { if (!ok) throw new Error(message) }
    const near = (a, b) => Math.abs(a - b) <= 1
    const rect = element => element.getBoundingClientRect()
    const lineHeight = parseFloat(getComputedStyle(field).lineHeight)
    const lines = count => near(rect(field).height, count * lineHeight)
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
    const write = async text => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(field, text)
      field.dispatchEvent(new Event('input', { bubbles: true }))
      await frame()
      await frame()
    }
    const draft = count => Array.from({ length: count }, (_, i) => 'Draft line ' + (i + 1)).join('\\n')
    const width = ${width}
    if (home) {
      const stage = panel.closest('.home')
      stage.style.gridTemplateColumns = 'minmax(0, 1fr) ' + width + 'px'
      if (${home && state === 'knowledge'}) {
        stage.querySelector('[aria-label="Show the knowledge graph and notes"]').click()
        await frame()
        check(stage.dataset.knowledge === 'open', 'Home Knowledge must be open beside the composer')
      }
    }
    await frame()
    check(near(rect(panel).width, width), 'Chat panel has the wrong width')
    check(!field.value && lines(3), 'An empty field must show three lines')
    check(near(rect(field).width, rect(field.parentElement).width), 'The field must use the full row')
    check(near(rect(send).right, rect(field).right) && rect(send).top >= rect(field).bottom, 'Send must sit below the field at the right')
    const buttons = Array.from(voice.querySelectorAll('button'))
    const validButtonCount = buttons.length === ${home ? 3 : 2}${room === 'sparky' ? ' || buttons.length === 1' : ''}
    check(validButtonCount && buttons.every(button => {
      const bounds = rect(button)
      return !box.contains(button) && bounds.top < rect(box).top && bounds.bottom > rect(box).top &&
        bounds.bottom < rect(field).top && Boolean(send.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING)
    }), 'Voice buttons must follow Send and float above the box')
    check(near(rect(voice).right, rect(field).right), 'Voice buttons must sit at the right')
    check(field.scrollHeight <= field.clientHeight + 1 && field.scrollWidth <= field.clientWidth + 1, 'The empty placeholder must be fully visible')
    await write(field.placeholder)
    check(lines(3) && field.scrollHeight <= field.clientHeight + 1 && field.scrollWidth <= field.clientWidth + 1, 'The full placeholder must fit')
    await write('')
    if (home) {
      const words = panel.querySelector('.home-sparky-words')
      const chips = panel.querySelector('.home-starts')
      const model = box.querySelector('select')
      const onlineStatus = box.querySelector('.model-switch[data-place="Online"] .model-switch-place')
      const checkHomeClearance = () => {
        check(rect(words).bottom <= rect(voice).top && rect(box).bottom <= rect(chips).top,
          'The greeting and chips must clear the composer')
        check(rect(model).right < rect(send).left && rect(model).top >= rect(field).bottom,
          'The model picker must fit below the field, to the left of Send')
        check(onlineStatus, 'The Home model picker must show ONLINE')
        const gap = rect(model).left - rect(onlineStatus).right
        check(gap >= 14, 'ONLINE must have at least 14px of space before the model picker, measured ' + gap + 'px')
        check(panel.scrollWidth <= panel.clientWidth + 1, 'Home must fit the column width')
        return gap
      }
      checkHomeClearance()
      const emptyGreeting = rect(words).top
      await write(draft(5))
      check(lines(5) && rect(words).top < emptyGreeting, 'The field must grow to five lines and move the greeting up')
      checkHomeClearance()
      await write(draft(12))
      check(lines(8) && field.scrollHeight > field.clientHeight && getComputedStyle(field).overflowY === 'auto', 'The field must scroll after eight lines')
      checkHomeClearance()
      await write(${state === 'empty' ? "''" : 'draft(5)'})
      return checkHomeClearance()
    }
    const messages = document.createElement('div')
    for (let i = 0; i < 30; i++) {
      const message = document.createElement('p')
      message.textContent = 'Transcript message ' + (i + 1)
      messages.append(message)
    }
    transcript.append(messages)
    await frame()
    await frame()
    const lastMessage = messages.lastElementChild
    check(transcript.scrollHeight > transcript.clientHeight, 'The regression fixture must scroll')
    const emptyTranscript = rect(transcript).height
    const checkClearance = () => {
      const viewport = rect(transcript)
      const bounds = rect(box)
      const panelBottom = rect(panel).bottom
      const voiceTop = rect(voice).top
      const panelBounds = rect(panel)
      for (const element of [transcript, box, voice]) {
        const bounds = rect(element)
        check(bounds.left >= panelBounds.left && bounds.right <= panelBounds.right + 1 &&
          element.scrollWidth <= element.clientWidth + 1, 'The transcript, composer and voice controls must fit the panel width')
      }
      check(viewport.height >= 3 * lineHeight && viewport.bottom <= voiceTop + 1 && bounds.bottom <= panelBottom + 1,
        'The composer must leave a scrollable transcript above its controls and stay inside the panel' +
        ' (transcript height ' + viewport.height + ', transcript bottom ' + viewport.bottom + ', voice top ' + voiceTop +
        ', composer bottom ' + bounds.bottom + ', panel bottom ' + panelBottom + ')')
      check(transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight <= 1, 'The last message must stay in view when following the transcript')
      if (lastMessage.isConnected) {
        check(rect(lastMessage).top >= viewport.top && rect(lastMessage).bottom <= viewport.bottom + 1,
          'The last message must fit entirely above the composer')
      }
    }
    checkClearance()
    const chips = Array.from(panel.querySelectorAll('.sparky-starters button'))
    for (const chip of chips) {
      check(rect(chip).right < rect(voice).left && rect(chip).bottom <= rect(box).top, 'Starter chips must wrap beside the voice buttons')
    }
    if (chips.length) {
      const lastChip = rect(chips.at(-1))
      check(lastChip.bottom > rect(voice).top && lastChip.top < rect(voice).bottom, 'The bottom chip row must line up with the voice buttons')
    }
    await write(draft(5))
    check(lines(5), 'The field must grow to five lines')
    checkClearance()
    await write(draft(12))
    check(lines(8) && field.scrollHeight > field.clientHeight && getComputedStyle(field).overflowY === 'auto', 'The field must scroll after eight lines')
    checkClearance()
    check(near(emptyTranscript - rect(transcript).height, 5 * lineHeight), 'The transcript viewport must make room for every added composer line')
    await write('')
    check(lines(3) && near(rect(transcript).height, emptyTranscript), 'The transcript must reclaim the space when the field is cleared')
    messages.remove()
    await write(${state === 'draft' ? 'draft(5)' : "''"})
    checkClearance()
  })()`)
  if (home && typeof onlineModelGap === 'number') console.log(`${view} ONLINE to model picker gap: ${onlineModelGap}px`)
}
