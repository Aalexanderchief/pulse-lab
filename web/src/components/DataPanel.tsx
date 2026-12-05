import type { TokenPayload } from '../../server/protocol'
import type { NetEntry, Snapshot } from '../session/types'

const KEY_LINE = /"(siteKey|ctx|deviceId|sig)":/

/** The body, indented, with the lines that bind the answer to a site, a deal and a device marked. */
function Body({ text }: { text: string }) {
  let pretty = text
  try {
    pretty = JSON.stringify(JSON.parse(text), null, 2)
  } catch {
    // Not JSON: show it as it came.
  }
  return pretty.split('\n').map((line, i) => (
    <span key={i}>
      {KEY_LINE.test(line) ? <mark>{line}</mark> : line}
      {'\n'}
    </span>
  ))
}

function Entry({ n }: { n: NetEntry }) {
  const fields = Object.entries(n.fields ?? {}).filter(([, v]) => v)
  return (
    <details className="net" open={n.direction === 'sent'}>
      <summary>
        <span className={`net-dir net-${n.direction}`}>{n.direction === 'sent' ? '↑ sent' : '↓ received'}</span>
        <span className="net-what">{n.what}</span>
        <span className="muted">{n.bytes} B</span>
      </summary>
      {fields.length > 0 && (
        <dl className="chips">
          {fields.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {n.body ? (
        <pre>
          <Body text={n.body} />
        </pre>
      ) : (
        <p className="muted small">No request body.</p>
      )}
    </details>
  )
}

/** Shows exactly what crossed the network during the check, and what did not. */
export function DataPanel({ s, claims }: { s: Snapshot; claims: TokenPayload | null }) {
  const sent = s.net.filter((n) => n.direction === 'sent')
  const sentBytes = sent.reduce((sum, n) => sum + n.bytes, 0)
  return (
    <section className="panel data-panel">
      <div className="panel-head">
        <h2>What left this device</h2>
        <span className="badge badge-good">{s.rawBytesSent} B raw frames/pulse</span>
      </div>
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
          <span>bytes in request bodies</span>
        </div>
      </div>
      {s.net.length === 0 ? <p className="muted">Nothing has been sent yet.</p> : s.net.map((n, i) => <Entry key={i} n={n} />)}
      {claims && (
        <details className="net">
          <summary>
            <span className="net-dir">token</span>
            <span className="net-what">Claims inside the server-signed token</span>
          </summary>
          <pre>
            <Body text={JSON.stringify(claims)} />
          </pre>
        </details>
      )}
      <p className="muted small">
        Frames and pulse samples are analysed on your own hardware and dropped. The server stores nothing: it has no database.
      </p>
    </section>
  )
}
