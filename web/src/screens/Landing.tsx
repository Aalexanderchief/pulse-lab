import { Link } from 'react-router-dom'

export function Landing() {
  return (
    <div className="landing">
      <header className="hero">
        <p className="logo">PULSE</p>
        <h1>In 2080 a machine can do anything you do on purpose.</h1>
        <p className="lede">So Pulse tests what you cannot help doing: the blink, the glance and the heartbeat that answer before you decide to.</p>
      </header>

      <section className="tiers">
        <Link to="/verify?level=quick" className="tier">
          <h2>Quick check</h2>
          <p>A camera and about thirty seconds. For logins, comments and small payments.</p>
          <span className="go">Start</span>
        </Link>
        <Link to="/verify?level=strong" className="tier">
          <h2>Strong check</h2>
          <p>The Pulse device measures you itself and signs its verdict. For what matters.</p>
          <span className="go">Start</span>
        </Link>
        <Link to="/bank" className="tier">
          <h2>See it at a bank</h2>
          <p>An AI agent asks to move EUR 250,000. The bank asks for a living signature.</p>
          <span className="go">Open the demo</span>
        </Link>
      </section>

      <section className="how">
        <h2>How it works</h2>
        <ol>
          <li>
            <strong>It reads your pulse.</strong> Each heartbeat changes the colour of your skin slightly. A camera sees it.
          </li>
          <li>
            <strong>It surprises you.</strong> A flash and a sound arrive at a moment and on a side nobody can predict.
          </li>
          <li>
            <strong>Your body answers.</strong> Eyes dart toward it and blink within a fraction of a second. A recording cannot know when.
          </li>
        </ol>
        <p className="muted">
          Pulse does not claim a machine can never fake this. It claims that faking it needs a body, and bodies do not scale
          the way software does.
        </p>
      </section>

      <section className="how">
        <h2>Your data</h2>
        <p>
          Camera frames and pulse samples are analysed on your own device and dropped. Only a yes or no with a score is sent.
          The server has no database. Pulse tells a site that someone is alive, never who.
        </p>
      </section>
    </div>
  )
}
