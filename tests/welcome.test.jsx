// @vitest-environment jsdom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Welcome } from '../src/renderer/src/welcome/Welcome'

let container, root, play, preference

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  preference = Object.assign(new EventTarget(), { matches: false })
  vi.stubGlobal('matchMedia', vi.fn(() => preference))
  play = vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue()
  container = document.createElement('div')
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

function render(version, onSplashActive, running = true) {
  act(() => root.render(<Welcome phase="checking" duration={10000} running={running} checks={[]} version={version} onSplashActive={onSplashActive} />))
  return container.querySelector('video')
}

const stage = () => container.querySelector('.hero-team')
const picture = () => stage().querySelector('img')
const fire = (target, name) => act(() => target.dispatchEvent(new Event(name)))

it.each([
  ['0.0.42', 'sparky-splash-01-halo-arena.mp4'],
  ['0.0.43', 'sparky-splash-09-equipo.mp4'],
])('plays the video for build %s once, with the team picture as its poster', (version, asset) => {
  expect(render(version, undefined, false)).toBeNull()
  const video = render(version)
  expect(video.src).toContain(asset)
  expect(video.poster).toBe(picture().src)
  expect(picture().dataset.visible).toBe('true')
  expect(video.muted).toBe(true)
  expect(video.playsInline).toBe(true)
  expect(video.loop).toBe(false)
  expect(play).toHaveBeenCalledTimes(1)
})

it('keeps the last frame behind the picture as it fades in after playback', () => {
  const onSplashActive = vi.fn()
  const video = render('0.0.42', onSplashActive)
  fire(video, 'playing')
  expect(picture().dataset.visible).toBe('false')
  expect(onSplashActive).toHaveBeenLastCalledWith(true)
  fire(video, 'ended')
  expect(stage().dataset.splash).toBe('fading')
  expect(picture().dataset.visible).toBe('true')
  act(() => vi.advanceTimersByTime(799))
  expect(stage().querySelector('video')).toBe(video)
  expect(onSplashActive).toHaveBeenLastCalledWith(true)
  act(() => vi.advanceTimersByTime(1))
  expect(stage().dataset.splash).toBe('still')
  expect(stage().querySelector('video')).toBeNull()
  expect(onSplashActive).toHaveBeenLastCalledWith(false)
})

it('shows the picture immediately on a media error', () => {
  const video = render('0.0.43')
  fire(video, 'playing')
  fire(video, 'error')
  expect(stage().dataset.splash).toBe('still')
  expect(stage().querySelector('video')).toBeNull()
  expect(picture().dataset.visible).toBe('true')
})

it('shows the picture if playback is rejected', async () => {
  play.mockRejectedValueOnce(new Error('Playback blocked'))
  await act(async () => { render('0.0.42') })
  expect(stage().querySelector('video')).toBeNull()
  expect(picture().dataset.visible).toBe('true')
})

it('shows the picture if playback stalls', () => {
  const video = render('0.0.42')
  fire(video, 'playing')
  fire(video, 'waiting')
  act(() => vi.advanceTimersByTime(4000))
  expect(stage().querySelector('video')).toBeNull()
  expect(picture().dataset.visible).toBe('true')
})

it('shows only the picture under reduced motion', () => {
  preference.matches = true
  expect(render('0.0.42')).toBeNull()
  expect(picture().dataset.visible).toBe('true')
  expect(play).not.toHaveBeenCalled()
})

it('switches to the picture if reduced motion is requested during playback', () => {
  const video = render('0.0.43')
  fire(video, 'playing')
  preference.matches = true
  fire(preference, 'change')
  expect(stage().querySelector('video')).toBeNull()
  expect(picture().dataset.visible).toBe('true')
})
