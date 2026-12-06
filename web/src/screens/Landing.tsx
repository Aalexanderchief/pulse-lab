import { Link } from 'react-router-dom'
import { Heartline } from '../components/Heartline'
import { Wordmark } from '../components/Wordmark'

const STEPS = [
  { title: 'It reads your pulse', text: 'Each heartbeat changes the colour of your skin slightly. A camera sees it.' },
  { title: 'It surprises you', text: 'A flash and a sound arrive at a moment and on a side nobody can predict.' },
  { title: 'Your body answers', text: 'Your eyes dart and blink before you decide to. A recording cannot know when.' },
]

export function Landing() {
  return (
    <div className="landing">
      <header className="topbar">
        <Link to="/" className="brand" aria-label="Pulse home">
          <Wordmark />
        </Link>
        <span className="topbar-note">Proof of body · no data kept</span>
      </header>

      <main className="hero">
        <p className="eyebrow">
          <span className="dot" aria-hidden="true" /> The CAPTCHA you can't fake
        </p>
        <h1>
          Prove there's a body <br className="wide-only" />
          behind the screen.
        </h1>
        <p className="lede">
          In 2080 a machine can do anything you do on purpose. Pulse checks what you can't help doing: the heartbeat, the blink
          and the glance that answer before you decide to.
        </p>

        <Heartline className="hero-line" />

        <div className="cta">
          <Link to="/verify?level=quick" className="button primary big">
            Start quick check
            <span className="button-sub">Camera · about 20 seconds</span>
          </Link>
          <Link to="/verify?level=fast" className="button big">
            Fast check
            <span className="button-sub">One reflex · about 5 seconds</span>
          </Link>
          <Link to="/verify?level=strong" className="button big">
            Strong check
            <span className="button-sub">Signed by the Pulse device or phone</span>
          </Link>
        </div>
      </main>

      <section className="steps-row" aria-label="How it works">
        {STEPS.map((s, i) => (
          <div key={s.title} className="step-card">
            <span className="step-num">{i + 1}</span>
            <div>
              <h2>{s.title}</h2>
              <p>{s.text}</p>
            </div>
          </div>
        ))}
      </section>

      <footer className="landing-foot">
        <p>
          Camera frames and pulse samples stay on your device: <strong>0 bytes</strong> of them reach the server. Only a yes or no
          with a score is sent, and the server has no database. Pulse tells a site that someone is alive, never who.
        </p>
      </footer>
    </div>
  )
}
