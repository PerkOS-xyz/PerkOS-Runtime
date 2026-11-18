import { useEffect, useState } from 'react'
import type { Bot } from '../../../shared/contract'

export function CommandStatus({ bot, map = false }: { bot: Bot; map?: boolean }) {
  const until = Math.max(0, ...Object.values(bot.commandDeniedUntil ?? {}))
  const [expiredAt, setExpiredAt] = useState(0)
  useEffect(() => {
    if (until <= Date.now()) return
    const timer = setTimeout(() => setExpiredAt(until), until - Date.now())
    return () => clearTimeout(timer)
  }, [until])
  if (until <= Math.max(Date.now(), expiredAt)) return null
  return map
    ? <span className="netmap-doing">Cannot run commands</span>
    : <p className="agent-card-doing">Cannot run commands</p>
}
