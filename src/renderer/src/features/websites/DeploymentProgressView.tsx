import { useEffect, useState } from 'react'
import {
  CheckCircle2,
  Circle,
  ExternalLink,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  XCircle,
} from 'lucide-react'
import type { DeploymentProgress, ReadinessState } from '../../../../domain/websites/types'
import { bytes } from '../../components/ui'

export function readinessLabel(state: ReadinessState): string {
  switch (state) {
    case 'live':
      return 'Live'
    case 'ready_on_vps':
      return 'Ready on the VPS'
    case 'waiting_for_dns':
      return 'Waiting for DNS'
    case 'https_needs_attention':
      return 'HTTPS needs attention'
    case 'unhealthy':
      return 'Needs attention'
  }
}

export function DeploymentProgressView({
  operation,
  busy = false,
  onCancel,
  onRetry,
  onCheckAgain,
  onIssueAcme,
  onOpenWebsite,
  onReconcile,
  onReviewRecovery,
}: {
  operation: DeploymentProgress
  busy?: boolean
  onCancel?: () => void
  onRetry?: () => void
  onCheckAgain?: () => void
  onIssueAcme?: () => void
  onOpenWebsite?: (url: string) => void
  onReconcile?: () => void
  onReviewRecovery?: () => void
}) {
  const running = operation.state === 'running'
  const [clock, setClock] = useState(() => Date.now())
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setClock(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running])

  const elapsed = Math.max(
    1,
    Math.round(
      ((operation.finishedAt ? Date.parse(operation.finishedAt) : clock) -
        Date.parse(operation.startedAt)) /
        1000,
    ),
  )
  const readiness = operation.readiness
  const showCheckAgain =
    !running &&
    onCheckAgain &&
    readiness &&
    ['waiting_for_dns', 'https_needs_attention', 'ready_on_vps'].includes(readiness.state)
  const showIssueAcme =
    !running &&
    onIssueAcme &&
    readiness &&
    readiness.https.required &&
    readiness.https.status !== 'valid' &&
    readiness.dns.status === 'matched'
  const showOpenWebsite =
    !running &&
    onOpenWebsite &&
    operation.websiteUrl &&
    (operation.state === 'completed' || operation.state === 'restored') &&
    (!readiness || readiness.state === 'live')

  return (
    <section className="website-progress" aria-live="polite">
      <div className="website-progress-head">
        <div className="website-progress-title">
          {running && <Loader2 size={15} className="spin" />}
          <strong>{operation.stage}</strong>
          {readiness && (
            <span className={`readiness-badge ${readiness.state}`}>
              {readinessLabel(readiness.state)}
            </span>
          )}
        </div>
        <span>
          {operation.state} · {elapsed}s elapsed
        </span>
      </div>

      {operation.steps && operation.steps.length > 0 && (
        <ol className="website-progress-steps" aria-label="Deployment steps">
          {operation.steps.map((step) => (
            <li key={step.id} className={`step-${step.status}`}>
              {step.status === 'completed' ? (
                <CheckCircle2 size={14} />
              ) : step.status === 'running' ? (
                <Loader2 size={14} className="spin" />
              ) : step.status === 'failed' ? (
                <XCircle size={14} />
              ) : (
                <Circle size={14} />
              )}
              <span>
                {step.label}
                {step.detail ? ` — ${step.detail}` : ''}
              </span>
            </li>
          ))}
        </ol>
      )}

      {(operation.total > 0 || (operation.filesTotal ?? 0) > 0) && (
        <>
          <progress
            value={operation.total > 0 ? operation.transferred : (operation.filesTransferred ?? 0)}
            max={Math.max(
              1,
              operation.total > 0
                ? Math.max(operation.total, operation.transferred)
                : (operation.filesTotal ?? 1),
            )}
          />
          <small>
            {(operation.filesTotal ?? 0) > 0
              ? `${operation.filesTransferred ?? 0} / ${operation.filesTotal} files · `
              : ''}
            {operation.total > 0
              ? `${bytes(operation.transferred)} / ${bytes(operation.total)} · ${bytes(operation.transferred / Math.max(1, elapsed))}/s average`
              : ''}
          </small>
        </>
      )}

      {(operation.lastVerifiedState || operation.nextAction) && (
        <div className="website-progress-summary">
          {operation.lastVerifiedState && (
            <p>
              <strong>Live state:</strong> {operation.lastVerifiedState}
            </p>
          )}
          {operation.nextAction && (
            <p>
              <strong>Next action:</strong> {operation.nextAction}
            </p>
          )}
        </div>
      )}

      {readiness &&
        (readiness.state === 'waiting_for_dns' || readiness.dns.status !== 'matched') &&
        readiness.dns.records.length > 0 && (
          <div className="website-dns-table-wrap">
            <strong>DNS records required</strong>
            <table className="website-services">
              <thead>
                <tr>
                  <th>Type</th>
                  <th>Host</th>
                  <th>Target value</th>
                  <th>Current DNS</th>
                </tr>
              </thead>
              <tbody>
                {readiness.dns.records.map((r) => (
                  <tr key={`${r.type}-${r.host}`}>
                    <td>{r.type}</td>
                    <td>{r.host}</td>
                    <td>
                      <code>{r.value}</code>
                    </td>
                    <td>{r.matched ? 'Matched' : r.observed.join(', ') || 'Not set'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

      <div className="website-inline-actions">
        {running && onCancel && (
          <button disabled={!operation.cancellable || busy} onClick={onCancel}>
            {operation.cancellable
              ? 'Cancel before activation'
              : 'Activation / verification in progress'}
          </button>
        )}
        {showCheckAgain && (
          <button className="primary" disabled={busy} onClick={onCheckAgain}>
            <RefreshCw size={14} />
            Check again
          </button>
        )}
        {showIssueAcme && (
          <button disabled={busy} onClick={onIssueAcme}>
            <ShieldAlert size={14} />
            Issue HTTPS certificate
          </button>
        )}
        {showOpenWebsite && (
          <button
            className="primary"
            disabled={busy}
            onClick={() => onOpenWebsite(operation.websiteUrl!)}
          >
            <ExternalLink size={14} />
            Open website
          </button>
        )}
        {!running && operation.state === 'interrupted' && onReconcile && (
          <button className="primary" disabled={busy} onClick={onReconcile}>
            <RefreshCw size={14} />
            Reconcile live state
          </button>
        )}
        {!running && operation.retryable && onRetry && (
          <button disabled={busy} onClick={onRetry}>
            <RotateCcw size={14} />
            Retry
          </button>
        )}
        {!running &&
          (operation.state === 'failed' || operation.state === 'interrupted') &&
          onReviewRecovery && (
            <button onClick={onReviewRecovery}>Review backups and recovery</button>
          )}
      </div>

      <details className="website-progress-details" open={running}>
        <summary>View details</summary>
        <pre className="website-log" aria-label="Live deployment logs">
          {operation.log.join('\n') || 'Waiting for deployment output…'}
        </pre>
      </details>
    </section>
  )
}
