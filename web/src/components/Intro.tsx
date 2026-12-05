import { useEffect, useState } from 'react'
import { Wordmark } from './Wordmark'

const SHOW_MS = 1500
const LEAVE_MS = 450

/** Plays once each time the site opens: the mark comes at you, then the page appears behind it. */
export function Intro() {
  const [stage, setStage] = useState<'in' | 'out' | 'gone'>('in')

  useEffect(() => {
    const leave = window.setTimeout(() => setStage('out'), SHOW_MS)
    const gone = window.setTimeout(() => setStage('gone'), SHOW_MS + LEAVE_MS)
    return () => {
      window.clearTimeout(leave)
      window.clearTimeout(gone)
    }
  }, [])

  if (stage === 'gone') return null
  return (
    <div className={`intro intro-${stage}`} aria-hidden="true" onClick={() => setStage('gone')}>
      <div className="intro-mark">
        <Wordmark draw />
      </div>
      <p className="intro-text">Let's verify you're human.</p>
    </div>
  )
}
