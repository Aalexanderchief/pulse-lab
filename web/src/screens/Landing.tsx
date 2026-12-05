import { Link } from 'react-router-dom'

const TIERS = [
  {
    to: '/verify?level=fast',
    time: '2-3 s',
    name: 'Fast reflex',
    text: 'One unpredictable flash and beep. Your eyes answer before you decide to. The everyday CAPTCHA.',
    go: 'Start',
  },
  {
    to: '/verify?level=quick',
    time: 'about 12 s',
    name: 'Quick check',
    text: 'A camera reads your pulse and three surprises test your reflexes. For logins and small payments.',
    go: 'Start',
  },
  {
    to: '/verify?level=strong',
    time: '15 s or less',
    name: 'Strong enclave',
    text: 'A trusted device measures three axes and signs its verdict with its own key. Runs on a simulated enclave without hardware.',
    go: 'Start',
  },
  {
    to: '/bank',
    time: 'demo',
    name: 'Meridian Bank',
    text: 'An AI agent asks to move EUR 250,000. The bank wants a living signature bound to exactly that payment.',
    go: 'Open the demo',
  },
]

export function Landing() {
  return (
    <div className="landing">
      <header className="hero">
        <p className="logo">PULSE</p>
        <h1>In 2080 a machine can do anything you do on purpose.</h1>
        <p className="lede">So Pulse tests what you cannot help doing: the blink, the glance and the heartbeat that answer before you decide to.</p>
      </header>

      <section className="tiers" aria-label="Choose a check">
        {TIERS.map((t) => (
          <Link key={t.to} to={t.to} className="tier">
            <span className="tier-time">{t.time}</span>
            <h2>{t.name}</h2>
            <p>{t.text}</p>
            <span className="go">{t.go} →</span>
          </Link>
        ))}
      </section>

      <section className="routes">
        <article className="panel">
          <h2>Route A · today</h2>
          <h3>A human against software AI</h3>
          <p>
            Agents now pay, post and sign up. A site needs to know a person approved this particular action. The server issues a one-off
            challenge, the check answers it, and a hardware enclave signs the result together with a fingerprint of the transaction.
          </p>
        </article>
        <article className="panel">
          <h2>Route B · 2080</h2>
          <h3>Robots and augmented humans</h3>
          <p>
            One signal is no longer enough. Pulse asks for a quorum across the heart, involuntary reflexes and physical presence. Someone
            with a pacemaker has a flat rhythm and can still pass on the other two. A replayed recording has a pulse but cannot react on
            time.
          </p>
        </article>
      </section>

      <section className="how">
        <h2>How it works</h2>
        <ol>
          <li>
            <strong>The server challenges.</strong> A fresh nonce, a 90-second life, bound to the site and the transaction.
          </li>
          <li>
            <strong>It reads your pulse.</strong> Each heartbeat changes the colour of your skin slightly. A camera or sensor sees it.
          </li>
          <li>
            <strong>It surprises you.</strong> A flash and a sound arrive at a moment and on a side nobody can predict.
          </li>
          <li>
            <strong>The answer is checked.</strong> In a Strong check the device signs it; the site then verifies the server's token and
            uses it once.
          </li>
        </ol>
        <p className="muted">
          Pulse does not claim a machine can never fake this. It claims that faking it needs a body, and bodies do not scale the way
          software does.
        </p>
      </section>

      <section className="how">
        <h2>Your data</h2>
        <p>
          <span className="badge badge-good">0 B raw frames or pulse to the server</span>
        </p>
        <p>
          Camera frames and pulse samples are analysed on your own hardware and dropped. The server receives summary numbers or a signed
          verdict. It has no database. Pulse tells a site that someone is alive, never who.
        </p>
      </section>
    </div>
  )
}
