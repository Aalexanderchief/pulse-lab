import type { ReactNode } from 'react'
import type { AxesSummary, AxisState, Level } from '../../server/protocol'
import type { DeviceVerdict } from '../sensors/device-types'
import { LEVEL_STIMULI } from '../signal/config'
import type { PulseReading } from '../signal/peaks'
import { pupilMeasured, pupilSummary, reacted, type StimulusEvidence } from '../signal/verdict'

const STATE_TEXT: Record<AxisState | 'pending', string> = {
  pass: 'PASS',
  warn: 'WARN',
  fail: 'FAIL',
  na: 'N/A',
  pending: 'PENDING',
}

interface Props {
  level: Level
  axes: AxesSummary | null
  pulse: PulseReading | null
  stimuli: readonly StimulusEvidence[]
  deviceVerdict: DeviceVerdict | null
  /** Names of the physical sensors the Strong device reports; empty in browser-only checks. */
  physicalSensors: readonly string[]
  /** How many stimuli this stage gives, when that is not the level's own count (Step 1's camera runs the quick check's). */
  expectedStimuli?: number
  /** One reacted/total ratio over the stimuli listed, when they come from more than one source (Step 1 camera + Step 2 device). */
  reactionTotals?: { reacted: number; total: number }
  /** True when camera pulse (rPPG) is disabled for the active check stage. */
  pulseDisabled?: boolean
}

function Card({ title, state, children }: { title: string; state: AxisState | 'pending'; children: ReactNode }) {
  return (
    <article className={`axis axis-${state}`}>
      <header>
        <h3>{title}</h3>
        <span className="axis-state">{STATE_TEXT[state]}</span>
      </header>
      {children}
    </article>
  )
}

/** Live evidence on the three independent axes, and how close they are to a quorum. */
export function AxesPanel({ level, axes, pulse, stimuli, deviceVerdict, physicalSensors, expectedStimuli, reactionTotals, pulseDisabled = false }: Props) {
  const cardioDisabled = axes?.cardio === 'na' || (!axes && pulseDisabled)
  // The device's own reading is the one that counts once it has decided.
  const bpm = cardioDisabled ? 0 : deviceVerdict ? deviceVerdict.bpm : pulse && (pulse.present || pulse.rhythm === 'regular') ? pulse.bpm : 0
  const deltas = stimuli.map((s) => s.heartRateDelta).filter((d): d is number => d !== null)
  const startle = deltas.length ? Math.max(...deltas) : null
  const reactions = stimuli.filter(reacted).length
  const expected = expectedStimuli ?? LEVEL_STIMULI[level]
  const cardioState: AxisState | 'pending' = axes?.cardio ?? (pulseDisabled ? 'na' : 'pending')
  const physicalState: AxisState | 'pending' = axes?.physical ?? (level === 'strong' ? 'pending' : 'na')

  // After signing, the rhythm line follows the device too, or it could contradict the card's state.
  const rhythm = cardioDisabled
    ? 'Camera pulse is disabled (not scored)'
    : axes?.cardio === 'warn' || (!axes && pulse?.rhythm === 'regular')
      ? 'Rhythm: steady, flat HRV'
      : deviceVerdict
        ? axes?.cardio === 'pass'
          ? 'Rhythm: accepted by the device'
          : 'Rhythm: no pulse accepted by the device'
        : pulse?.present
          ? `Rhythm: variable, RMSSD ${Math.round(pulse.rmssdMs)} ms`
          : (pulse?.reason ?? 'No reading yet')

  const quickReflexOnly = level === 'quick' && (axes ? axes.cardio === 'na' && axes.physical === 'na' : pulseDisabled)
  const passed = axes ? [axes.cardio, axes.reflex, axes.physical].filter((a) => a === 'pass').length : 0
  const met = axes
    ? level === 'fast'
      ? axes.reflex === 'pass'
      : quickReflexOnly
        ? axes.reflex === 'pass' && axes.stimulusLocked
        : passed >= 2 && axes.stimulusLocked
    : false
  const quorumText =
    level === 'fast'
      ? `Fast ${axes?.reflex === 'pass' ? 1 : 0}/1 reflex`
      : quickReflexOnly
        ? `Quick ${axes?.reflex === 'pass' ? 1 : 0}/1 reflex${axes?.stimulusLocked ? ' + stimulus-locked' : ''}`
        : `${passed}/3 axes${axes?.stimulusLocked ? ' + stimulus-locked' : ''}`

  return (
    <details className="privacy axes-panel" name="check-details">
      <summary>
        <span className="privacy-title">Evidence on three axes</span>
        <span className={`chip ${!axes ? '' : met ? 'chip-ok' : 'chip-bad'}`} role="status">
          {quorumText} · {!axes ? 'awaiting evidence' : met ? 'quorum met' : 'quorum not met'}
        </span>
      </summary>
      <div className="privacy-body">
      <p className="muted small">
        {level === 'fast'
          ? 'Needed: the one unpredictable stimulus gets an involuntary answer.'
          : quickReflexOnly
            ? 'Needed: face instructions followed and at least 1 involuntary eye reflex (camera pulse disabled).'
            : 'Needed: at least 2 passing axes and at least 1 response locked to an unpredictable stimulus.'}
        {level === 'strong' && ' The device decides; what this page measures is for display only.'}
      </p>

      <div className="axes">
        <Card title="Cardiovascular" state={cardioState}>
          <p className="axis-reading">{cardioDisabled ? 'Disabled' : bpm ? `${Math.round(bpm)} BPM` : '-- BPM'}</p>
          <p>{rhythm}</p>
          {!cardioDisabled && <p>Heart-rate startle: {startle === null ? 'not read' : `${startle >= 0 ? '+' : ''}${startle.toFixed(1)} BPM`}</p>}
          {axes?.notes?.cardio && <p className="muted">{axes.notes.cardio}</p>}
        </Card>

        <Card title="Involuntary reflex" state={axes?.reflex ?? 'pending'}>
          <p className="axis-reading">
            {reactionTotals ? reactionTotals.reacted : deviceVerdict ? Math.min(deviceVerdict.reactions, stimuli.length || expected) : reactions}/
            {reactionTotals ? reactionTotals.total : stimuli.length || expected} reacted
          </p>
          {stimuli.length === 0 ? (
            <p className="muted">
              {expected === 1 ? 'One stimulus' : `${expected} stimuli`} will come at moments nobody can predict.
            </p>
          ) : (
            <ol className="evidence">
              {stimuli.map((e, i) => (
                <li key={i} className={reacted(e) ? 'hit' : 'miss'}>
                  <span className="ev-name">
                    #{i + 1} {e.side === 'L' ? 'left' : 'right'}
                  </span>
                  <span>{pupilSummary(e)}</span>
                  <span className="muted">
                    {e.blinkMs !== null
                      ? `blink ${Math.round(e.blinkMs)} ms${pupilMeasured(e) ? ' (secondary)' : ' (fallback)'}`
                      : 'no blink'}
                  </span>
                  {e.deviceMs !== null && <span>device {Math.round(e.deviceMs)} ms</span>}
                </li>
              ))}
            </ol>
          )}
          {axes?.notes?.reflex && <p className="muted">{axes.notes.reflex}</p>}
        </Card>

        <Card title="Physicality" state={physicalState}>
          <p className="axis-reading">{level === 'strong' ? 'Anti-screen + motion' : 'Hardware only'}</p>
          <p>
            {level !== 'strong'
              ? 'A browser camera cannot prove this. The Strong check can.'
              : physicalSensors.length
                ? `Sensors: ${physicalSensors.join(', ')}`
                : 'No IR or motion sensor attached.'}
          </p>
          {axes?.notes?.physical && <p className="muted">{axes.notes.physical}</p>}
        </Card>
      </div>

      {axes?.cardio === 'warn' && (
        <p className="callout callout-warn">
          <strong>2080: the augmented human.</strong> A steady rhythm with flat heart-rate variability can be a pacemaker or implant, or
          a synthetic signal. So cardio is marked WARN: it neither counts nor condemns.{' '}
          {level === 'fast' ? 'The reflex decides.' : 'The other axes and a stimulus-locked response must carry the quorum.'}
        </p>
      )}
      </div>
    </details>
  )
}
