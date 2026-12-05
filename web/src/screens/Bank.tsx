import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import type { SiteVerifyResult } from '../../server/protocol'
import { API_BASE } from '../api'
import { MERIDIAN_SITE_KEY, MERIDIAN_WIRE_RAW, MERIDIAN_WIRE_SUMMARY, sha256Hex, shortHash } from '../lib/ctx'

const SPENT_KEY = 'pulse-spent-nonces'

interface Outcome {
  answer: SiteVerifyResult
  /** True when this bank had already accepted the token's nonce once. */
  spent: boolean
}

function spentNonces(): string[] {
  try {
    const list: unknown = JSON.parse(sessionStorage.getItem(SPENT_KEY) ?? '[]')
    return Array.isArray(list) ? list.filter((n): n is string => typeof n === 'string') : []
  } catch {
    return []
  }
}

function peekNonce(token: string): string | null {
  try {
    const raw = token.split('.')[0]
    if (!raw) return null
    const base64 = raw.replace(/-/g, '+').replace(/_/g, '/')
    const pad = base64.length % 4 ? '='.repeat(4 - (base64.length % 4)) : ''
    const parsed = JSON.parse(atob(base64 + pad)) as { nonce?: unknown }
    return typeof parsed.nonce === 'string' ? parsed.nonce : null
  } catch {
    return null
  }
}

/** What the bank does with a token: ask the server about it, then spend its nonce, once. */
async function redeem(token: string): Promise<Outcome> {
  try {
    // Reject already-spent nonces upfront (can only decline, never approve).
    const nonce = peekNonce(token)
    const ledger = spentNonces()
    if (nonce && ledger.includes(nonce)) {
      return {
        answer: {
          success: true,
          human: true,
          level: 'strong',
          score: 0,
          nonce,
          siteKey: MERIDIAN_SITE_KEY,
          ctx: '',
          deviceId: null,
          axes: null,
          iat: 0,
          exp: 0,
        },
        spent: true,
      }
    }
    // Without the transaction hash there is nothing to compare with, so nothing is submitted.
    const expectedCtx = await sha256Hex(MERIDIAN_WIRE_RAW)
    const r = await fetch(`${API_BASE}/api/siteverify`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token, expectedSiteKey: MERIDIAN_SITE_KEY, expectedCtx }),
    })
    const answer = (await r.json()) as SiteVerifyResult
    if (!answer.success) return { answer, spent: false }
    if (ledger.includes(answer.nonce)) return { answer, spent: true }
    sessionStorage.setItem(SPENT_KEY, JSON.stringify([...ledger, answer.nonce]))
    return { answer, spent: false }
  } catch {
    return { answer: { success: false, error: 'server-unreachable' }, spent: false }
  }
}

function declineReason({ answer, spent }: Outcome): { code: string; text: string } | null {
  if (!answer.success) {
    const text: Record<string, string> = {
      'context-mismatch': 'The signature is genuine, but it approves a different transaction from this payment.',
      'site-mismatch': 'The signature was made for a different site.',
      'token-expired': 'Tokens live for 60 seconds. This one is too old.',
      'server-unreachable': 'The signature could not be checked.',
    }
    return { code: answer.error, text: text[answer.error] ?? 'The signature could not be verified.' }
  }
  if (spent) return { code: 'nonce-already-spent', text: 'This signature was already used once. It cannot approve anything again.' }
  if (!answer.human) return { code: 'no-living-person', text: 'The check found no living person.' }
  if (answer.level !== 'strong') return { code: 'level-too-low', text: 'This amount needs a device-signed Strong check.' }
  return null
}

/** The relying party's checks in the order they run; null means an earlier failure stopped it first. */
function checks({ answer, spent }: Outcome): { name: string; ok: boolean | null }[] {
  const error = answer.success ? '' : answer.error
  const pastSignature = answer.success || error === 'site-mismatch' || error === 'context-mismatch'
  return [
    { name: 'Server signature and 60 s expiry', ok: pastSignature ? true : error === 'bad-token' || error === 'token-expired' ? false : null },
    { name: `Issued for ${MERIDIAN_SITE_KEY}`, ok: answer.success || error === 'context-mismatch' ? true : error === 'site-mismatch' ? false : null },
    { name: 'Bound to this exact payment (ctx)', ok: answer.success ? true : error === 'context-mismatch' ? false : null },
    { name: 'Nonce not spent before', ok: answer.success ? !spent : null },
    { name: 'A living person', ok: answer.success ? answer.human : null },
    { name: 'Strong, device-signed check', ok: answer.success ? answer.level === 'strong' : null },
  ]
}

/** A pretend bank that uses Pulse the way a real site would: it sends the token to its own server check. */
export function Bank() {
  const [token] = useState(() => sessionStorage.getItem('pulse-token'))
  const [outcome, setOutcome] = useState<Outcome | null>(null)
  const [busy, setBusy] = useState(false)
  const [ctx, setCtx] = useState<string | null>(null)
  const submitted = useRef(false)

  useEffect(() => {
    sha256Hex(MERIDIAN_WIRE_RAW)
      .then(setCtx)
      .catch(() => setCtx(''))
  }, [])

  // The ref survives StrictMode's second pass, so one visit redeems the token once.
  useEffect(() => {
    if (!token || submitted.current) return
    submitted.current = true
    sessionStorage.removeItem('pulse-token')
    void redeem(token).then(setOutcome)
  }, [token])

  const replay = async () => {
    if (!token) return
    setBusy(true)
    setOutcome(await redeem(token))
    setBusy(false)
  }

  const declined = outcome && declineReason(outcome)
  const verifyUrl = ctx
    ? `/verify?${new URLSearchParams({ level: 'strong', return: 'bank', siteKey: MERIDIAN_SITE_KEY, ctx, summary: MERIDIAN_WIRE_SUMMARY })}`
    : ''

  return (
    <div className="bank">
      <header className="bank-bar">
        <span className="bank-name">Meridian Bank</span>
        <span className="muted">Demo site, 2080</span>
        <Link to="/">About Pulse</Link>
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
          <dt>Fingerprint</dt>
          <dd>
            <code title={ctx || undefined}>{ctx === null ? 'computing' : ctx ? `ctx ${shortHash(ctx, 16)}` : 'unavailable'}</code>
          </dd>
        </dl>

        {!token && (
          <p>
            Your agent may pay bills on its own. A payment this large needs a <strong>living signature</strong>: proof that a person is
            here and approving exactly this payment, now.
          </p>
        )}
        {token && !outcome && <p role="status">Checking the signature with the bank's server.</p>}

        {outcome && (
          <>
            {declined ? (
              <div className="verdict verdict-bad" role="status">
                <strong>PAYMENT DECLINED</strong>
                <span>{declined.text}</span>
                <code>{declined.code}</code>
              </div>
            ) : (
              <div className="verdict verdict-good" role="status">
                <strong>PAYMENT APPROVED</strong>
                <span>A device-signed living signature was verified{outcome.answer.success ? ` (score ${outcome.answer.score})` : ''}.</span>
              </div>
            )}
            <ul className="checks" aria-label="What the bank checked">
              {checks(outcome).map((c) => (
                <li key={c.name} className={c.ok === null ? '' : c.ok ? 'check-ok' : 'check-bad'}>
                  <span aria-hidden="true">{c.ok === null ? '–' : c.ok ? '✓' : '✕'}</span>
                  {c.name}
                  <span className="sr-only">{c.ok === null ? ': not reached' : c.ok ? ': passed' : ': failed'}</span>
                </li>
              ))}
            </ul>
          </>
        )}

        {ctx === '' && <p className="bank-warn">This page needs https or localhost to fingerprint the payment.</p>}

        <div className="bank-actions">
          {verifyUrl && (!token || !!declined) && (
            <Link className="button primary" to={verifyUrl}>
              {token ? 'Try again with a new signature' : 'Approve with a living signature'}
            </Link>
          )}
          {outcome?.answer.success && (
            <button className="button" disabled={busy} onClick={() => void replay()}>
              Replay last token
            </button>
          )}
          {verifyUrl && (
            <Link className="button" to={`${verifyUrl}&attack=wrong-context`}>
              Test €5 coffee wrong-context attack
            </Link>
          )}
        </div>

        <p className="muted small">
          Demo shortcut: the spent-nonce ledger lives in this tab, and this page calls /api/siteverify itself. A real bank does both on its
          own server, with its site secret.
        </p>
      </main>
    </div>
  )
}
