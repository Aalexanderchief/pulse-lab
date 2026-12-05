/** The Pulse wordmark: "p", one heartbeat in place of the "u", then "lse". Sized by font-size. */
export function Wordmark({ draw = false, className = '' }: { draw?: boolean; className?: string }) {
  return (
    <span className={`wordmark ${draw ? 'wordmark-draw' : ''} ${className}`} role="img" aria-label="pulse">
      <span aria-hidden="true">p</span>
      <svg className="wordmark-beat" viewBox="0 0 44 34" aria-hidden="true">
        <path pathLength={1} d="M2 22 L12 22 L16 30 L23 4 L28 22 L42 22" />
      </svg>
      <span aria-hidden="true">lse</span>
    </span>
  )
}
