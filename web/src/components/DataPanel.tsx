import type { Snapshot } from '../session/session'

/** Shows exactly what crossed the network during the check, and what did not. */
export function DataPanel({ s }: { s: Snapshot }) {
  const sent = s.net.filter((n) => n.direction === 'sent')
  const sentBytes = sent.reduce((sum, n) => sum + n.bytes, 0)
  return (
    <details className="privacy">
      <summary>
        <span className="privacy-title">
          <LockIcon />
          What left this device
        </span>
        <span className="privacy-counts">
          <span>
            <strong>{s.framesAnalysed}</strong> frames analysed here
          </span>
          <span>
            <strong>{sent.length}</strong> requests sent
          </span>
          <span>
            <strong>{sentBytes}</strong> bytes sent
          </span>
        </span>
      </summary>
      <div className="privacy-body">
        {sent.length === 0 ? (
          <p className="muted">Nothing has been sent yet.</p>
        ) : (
          sent.map((n, i) => (
            <pre key={i} className="net">
              <span className="muted">POST {n.what}</span>
              {'\n'}
              {n.body}
            </pre>
          ))
        )}
        <p className="muted small">
          Frames and pulse samples are analysed in this browser tab and dropped. The server stores nothing: it has no database.
        </p>
      </div>
    </details>
  )
}

function LockIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <rect x="5" y="11" width="14" height="9" rx="2.5" />
      <path d="M8 11V8a4 4 0 0 1 8 0v3" />
    </svg>
  )
}
