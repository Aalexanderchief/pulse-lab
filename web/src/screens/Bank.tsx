import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { API_BASE } from '../api'

interface SiteAnswer {
  success: boolean
  human?: boolean
  level?: 'quick' | 'strong'
  score?: number
  error?: string
}

/** A pretend bank that uses Pulse the way a real site would: it sends the token to its own server check. */
export function Bank() {
  const [answer, setAnswer] = useState<SiteAnswer | null>(null)
  const token = sessionStorage.getItem('pulse-token')

  useEffect(() => {
    if (!token) return
    sessionStorage.removeItem('pulse-token')
    fetch(`${API_BASE}/api/siteverify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token }),
    })
      .then((r) => r.json())
      .then(setAnswer)
      .catch(() => setAnswer({ success: false, error: 'server-unreachable' }))
    // The token is read once, when the page opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const approved = answer?.success && answer.human && answer.level === 'strong'

  return (
    <div className="bank">
      <header className="bank-bar">
        <span className="bank-name">Meridian Bank</span>
        <span className="muted">Demo site, 2080</span>
      </header>
      <main className="bank-card">
        <p className="muted small">Payment request from your assistant</p>
        <h1>EUR 250,000.00</h1>
        <dl>
          <dt>Requested by</dt>
          <dd>ARIA, your AI banking agent</dd>
          <dt>To</dt>
          <dd>Hartwell Property Holdings</dd>
          <dt>Reason given</dt>
          <dd>Deposit on the apartment you viewed on Tuesday</dd>
        </dl>

        {!answer && !token && (
          <>
            <p>
              Your agent may pay bills on its own. A payment this large needs a <strong>living signature</strong>: proof that a
              person is here and approving it now.
            </p>
            <Link className="button primary" to="/verify?level=strong&return=bank">
              Approve with a living signature
            </Link>
          </>
        )}
        {!answer && token && <p>Checking the signature with the bank's server.</p>}
        {answer && approved && (
          <div className="verdict verdict-good">
            <strong>PAYMENT APPROVED</strong>
            <span>A device-signed living signature was verified (score {answer.score}).</span>
          </div>
        )}
        {answer && !approved && (
          <div className="verdict verdict-bad">
            <strong>PAYMENT DECLINED</strong>
            <span>
              {!answer.success
                ? `The signature could not be verified (${answer.error}).`
                : !answer.human
                  ? 'The check found no living person.'
                  : 'A quick check is not enough for this amount. A device-signed check is required.'}
            </span>
            <Link className="button" to="/verify?level=strong&return=bank">
              Try again
            </Link>
          </div>
        )}
      </main>
    </div>
  )
}
