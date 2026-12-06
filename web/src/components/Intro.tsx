import { useEffect, useState } from 'react'
import { Wordmark } from './Wordmark'

const SHOW_MS = 1500
const LEAVE_MS = 450

/**
 * The mark comes at you from the front, a line appears under it, then the page shows behind it.
 * Plays when the site opens and again, with its own line, when a check finds a human. A click skips it.
 */
export function Intro({
  text = "Let's verify you're human.",
  showMs = SHOW_MS,
  className = '',
  onDone,
}: {
  text?: string
  showMs?: number
  className?: string
  onDone?: () => void
}) {
  const [stage, setStage] = useState<'in' | 'out' | 'gone'>('in')

  useEffect(() => {
    const leave = window.setTimeout(() => setStage('out'), showMs)
    const gone = window.setTimeout(() => setStage('gone'), showMs + LEAVE_MS)
    return () => {
      window.clearTimeout(leave)
      window.clearTimeout(gone)
    }
  }, [showMs])

  useEffect(() => {
    if (stage === 'gone') onDone?.()
  }, [stage, onDone])

  if (stage === 'gone') return null
  return (
    <div className={`intro intro-${stage} ${className}`} aria-hidden="true" onClick={() => setStage('gone')}>
      <div className="intro-mark">
        <Wordmark draw />
      </div>
      <p className="intro-text">{text}</p>
    </div>
  )
}
