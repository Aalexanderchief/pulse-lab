import type { TokenPayload } from '../../server/protocol'
import type { NetEntry, Snapshot } from '../session/types'
import { PipelineView } from './PipelineView'

const KEY_LINE = /"(siteKey|ctx|deviceId|sig)":/

/** The body, indented, with the lines that bind the answer to a site, an action and a device marked. */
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

/** The claims inside a token, read without checking it (the server checks; this only shows). */
function tokenClaims(token: string | undefined): TokenPayload | null {
  if (!token) return null
  try {
    const part = token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(atob(part)) as TokenPayload
  } catch {
    return null
  }
}

/** Shows exactly what crossed the network during the check, and what did not. */
export function DataPanel({ s, deviceId }: { s: Snapshot; /** The signing device when the snapshot has none of its own (Step 1's phone). */ deviceId?: string }) {
  const sent = s.net.filter((n) => n.direction === 'sent')
  const sentBytes = sent.reduce((sum, n) => sum + n.bytes, 0)
  const claims = tokenClaims(s.server?.token)
  return (
    <details className="privacy" name="check-details">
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
          <span className="privacy-raw">
            <strong>{s.rawBytesSent}</strong> bytes of frames or pulse
          </span>
        </span>
      </summary>
      <div className="privacy-body">
        <PipelineView
          steps={s.pipeline}
          ctx={s.challenge?.ctx ?? ''}
          ctxRequested={false}
          siteKey={claims?.siteKey ?? s.challenge?.siteKey ?? 'pulse-demo'}
          deviceId={s.deviceVerdict?.deviceId ?? deviceId ?? ''}
          rawBytesSent={s.rawBytesSent}
        />
        {s.net.length === 0 ? <p className="muted">Nothing has been sent yet.</p> : s.net.map((n, i) => <Entry key={i} n={n} />)}
        {claims && (
          <details className="net">
            <summary>
              <span className="net-dir">token</span>
              <span className="net-what">What the server signed into the token</span>
            </summary>
            <pre>
              <Body text={JSON.stringify(claims)} />
            </pre>
          </details>
        )}
        <p className="muted small">
          Frames and pulse samples are analysed in this browser tab or on the device, and dropped. The server stores nothing: it has no database.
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
