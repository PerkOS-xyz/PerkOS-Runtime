/**
 * Whether a vendor error says the CLI's sign-in no longer works: revoked, expired or missing.
 * Its own status check still reads "signed in" then, because that check only looks at the
 * login kept on this computer; the vendor's answer is what tells.
 */
export const signedOut = (message: string): boolean =>
  /authentication_error|authentication_failed|token has been revoked|token (has )?expired|expired token|invalid_grant|refresh_token_reused|not (logged|signed) in|please run \/login|\b401\b|unauthori[sz]ed/i.test(message)

/** How long a subscription rests when the vendor says its limit was reached and not until when. */
export const LIMIT_REST_MS = 15 * 60_000

/**
 * Whether a vendor error says the plan's usage limit was reached, and until when if it says.
 *
 * The vendors word it in their own ways and change the wording: "usage limit reached", "5-hour limit reached",
 * "you've hit your usage limit", "rate limit", "quota exceeded", "too many requests". When it is free again
 * comes as a moment in seconds since 1970 after a bar, as "try again in 2 hours 13 minutes", or as a clock time
 * ("resets 3pm", "try again at 9:41 PM"), which is taken as the next time the clock reads that here. A date
 * further away than tomorrow is not read: the subscription then rests for the usual time and is tried again.
 *
 * @param message - what the vendor's CLI said when it failed.
 * @param now - the time, in milliseconds since 1970.
 * @returns undefined when it says nothing of a limit; otherwise when it is free again, when it says.
 */
export function usageLimit(message: string, now: number = Date.now()): { until?: number } | undefined {
  if (!/usage limit|limit reached|hit your [a-z0-9 -]*limit|rate.?limit|quota (exceeded|reached)|too many requests|\b429\b/i.test(message)) return undefined
  const later = (at: number): { until?: number } => (at > now ? { until: at } : {})
  const stamp = /\|\s*(\d{10})\b/.exec(message)
  if (stamp?.[1] !== undefined) return later(Number(stamp[1]) * 1000)
  const wait = /\bin\s+((?:\d+\s*(?:days?|hours?|hrs?|minutes?|mins?|seconds?|secs?)(?:\s*,?\s*(?:and\s+)?)?)+)/i.exec(message)
  if (wait?.[1] !== undefined) {
    let ms = 0
    for (const [, amount = '0', unit = ''] of wait[1].matchAll(/(\d+)\s*(day|hour|hr|minute|min|second|sec)/gi)) {
      const size = /^d/i.test(unit) ? 86_400_000 : /^h/i.test(unit) ? 3_600_000 : /^m/i.test(unit) ? 60_000 : 1000
      ms += Number(amount) * size
    }
    return ms > 0 ? { until: now + ms } : {}
  }
  const clock = /\b(?:resets?|again)\s*(?:at\s*)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i.exec(message)
  if (clock?.[1] !== undefined && clock[3] !== undefined) {
    const hour = Number(clock[1]) % 12 + (/pm/i.test(clock[3]) ? 12 : 0)
    const at = new Date(now)
    at.setHours(hour, Number(clock[2] ?? '0'), 0, 0)
    // That time already passed today: it is tomorrow's.
    if (at.getTime() <= now) at.setDate(at.getDate() + 1)
    return { until: at.getTime() }
  }
  return {}
}

export const RECONNECT_LINE = /^(?:Error:\s*)?Reconnecting(?:\.{3}|…)\s+[1-5]\/5(?:\s*\(.*\))?$/i

const CONNECTION_DROPS = [
  ['server-error', /^(?:Error:\s*)?(?:500|502|503|504|529)(?:$|\s*[:(])|\b(?:unexpected status(?: code)?|HTTP(?:\/\d(?:\.\d)?| error| status(?: code)?)?|server error|status(?: code)?)[: \t]+(?:500|502|503|504|529)\b|\b(?:500 Internal Server Error|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout|529 Overloaded)\b/i],
  ['rate-limited', /^(?:Error:\s*)?429(?:$|\s*[:(])|\b(?:unexpected status(?: code)?|HTTP(?:\/\d(?:\.\d)?| error| status(?: code)?)?|status(?: code)?|API error)[: \t]+429\b|\b429 Too Many Requests\b/i],
  ['stream-disconnected', /\bstream disconnected\b/i],
  ['connection-reset', /\bconnection reset\b|\bECONNRESET\b/i],
  ['connect-timeout', /\b(?:connect(?:ion|ing)? (?:attempt )?(?:has )?(?:timed out|timeout)|timed out (?:while connecting|(?:trying )?to connect)|timeout (?:while connecting|connecting|(?:trying )?to connect)|trying to connect: .*timed out|ETIMEDOUT)\b/i],
  ['reconnecting', RECONNECT_LINE],
] as const

export type ConnectionDrop = typeof CONNECTION_DROPS[number][0]

/** Classify a terminal runtime error or the last nonblank line of CLI output. */
export function connectionDrop(output: string): ConnectionDrop | undefined {
  const last = output.trimEnd().split(/\r?\n/).at(-1)?.trim() ?? ''
  return CONNECTION_DROPS.find(([, match]) => match.test(last))?.[0]
}

export const CONNECTION_RETRY_MS = [2, 5, 15].map(minutes => minutes * 60_000)
export const CONNECTION_TRIES = CONNECTION_RETRY_MS.length

export function connectionRetryNotice(at: number, tryNumber: number): string {
  const time = new Date(at).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return 'The model service dropped the connection. Trying again at ' + time + ' (' + tryNumber + ' of ' + CONNECTION_TRIES + ')'
}
