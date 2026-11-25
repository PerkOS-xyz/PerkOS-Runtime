import { useEffect, useState } from 'react'
import type { PerkosApi } from '../../../shared/contract'

export function usePullRequestStates(
  urlsKey: string,
  check: PerkosApi['inbox']['pullRequestState'] | undefined,
) {
  const [states, setStates] = useState<ReadonlyMap<string, string>>(new Map())
  useEffect(() => {
    if (!check || !urlsKey) return
    const urls = urlsKey.split('\n')
    let generation = 0
    const refresh = async () => {
      const current = ++generation
      for (let i = 0; i < urls.length && current === generation; i += 4) {
        const results = await Promise.all(urls.slice(i, i + 4).map(async url => {
          const state = await check(url).catch(() => undefined)
          return [url, state ?? 'UNKNOWN'] as const
        }))
        if (current === generation) setStates(previous => {
          const next = new Map(previous)
          for (const [url, state] of results) {
            if (previous.get(url) !== 'MERGED') next.set(url, state)
          }
          return next
        })
      }
    }
    void refresh()
    window.addEventListener('focus', refresh)
    return () => {
      generation++
      window.removeEventListener('focus', refresh)
    }
  }, [check, urlsKey])
  return states
}
