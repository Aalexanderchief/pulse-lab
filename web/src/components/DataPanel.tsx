import type { Snapshot } from '../session/session'

/** Shows exactly what crossed the network during the check, and what did not. */
export function DataPanel({ s }: { s: Snapshot }) {
  const sent = s.net.filter((n) => n.direction === 'sent')
  const sentBytes = sent.reduce((sum, n) => sum + n.bytes, 0)
  return (
    <section className="panel data-panel">
      <h2>What left this device</h2>
      <div className="data-counts">
        <div>
          <strong>{s.framesAnalysed}</strong>
          <span>camera frames analysed here</span>
        </div>
        <div>
          <strong>{sent.length}</strong>
          <span>requests sent to the server</span>
        </div>
        <div>
          <strong>{sentBytes}</strong>
          <span>bytes sent to the server</span>
        </div>
      </div>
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
        Frames and pulse samples are analysed in this browser tab and dropped. The server stores nothing: it has no
        database.
      </p>
    </section>
  )
}
