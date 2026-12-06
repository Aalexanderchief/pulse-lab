import { shortHash } from '../lib/ctx'
import type { PipelineStep } from '../session/types'

const STATUS_TEXT: Record<PipelineStep['status'], string> = {
  idle: 'waiting',
  active: 'running',
  done: 'done',
  fail: 'failed',
  skipped: 'skipped',
}

const STATUS_MARK: Record<PipelineStep['status'], string> = {
  idle: '○',
  active: '◉',
  done: '✓',
  fail: '✕',
  skipped: '–',
}

interface Props {
  steps: readonly PipelineStep[]
  /** Context hash bound into this run's challenge, or the one about to be requested. */
  ctx: string
  /** True while `ctx` is only what the page will ask for, not yet what the server signed. */
  ctxRequested: boolean
  siteKey: string
  deviceId: string
  rawBytesSent: number
}

/** The CAPTCHA flow, stage by stage, exactly as the session reports it. */
export function PipelineView({ steps, ctx, ctxRequested, siteKey, deviceId, rawBytesSent }: Props) {
  return (
    <section className="pipeline" aria-label="The check, step by step">
      <div className="pipeline-head">
        <h3>The check, step by step</h3>
        <span className="chip chip-ok">{rawBytesSent} B of frames or pulse sent</span>
      </div>
      <ol className="pipe">
        {steps.map((step) => (
          <li key={step.stage} className={`pipe-step pipe-${step.status}`} aria-current={step.status === 'active' ? 'step' : undefined}>
            <span className="pipe-mark" aria-hidden="true">
              {STATUS_MARK[step.status]}
            </span>
            <strong>{step.label}</strong>
            <span className="pipe-status">{STATUS_TEXT[step.status]}</span>
            {step.detail && <span className="pipe-detail">{step.detail}</span>}
          </li>
        ))}
      </ol>
      <dl className="chips">
        <div>
          <dt>siteKey</dt>
          <dd>{siteKey}</dd>
        </div>
        <div>
          <dt>{ctxRequested ? 'ctx (to request)' : 'ctx'}</dt>
          <dd title={ctx || undefined}>{shortHash(ctx)}</dd>
        </div>
        <div>
          <dt>deviceId</dt>
          <dd title={deviceId || undefined}>{deviceId ? shortHash(deviceId, 20) : 'none (browser sensors)'}</dd>
        </div>
      </dl>
    </section>
  )
}
