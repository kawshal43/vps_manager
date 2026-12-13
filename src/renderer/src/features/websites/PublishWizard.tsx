import { useEffect, useMemo, useState } from 'react'
import { AlertTriangle, CheckCircle2, Globe, Loader2, RefreshCw } from 'lucide-react'
import type { ServerSession } from '../../../../domain/connection/types'
import type {
  DeploymentPreview,
  DeploymentProgress,
  Elevation,
  FolderInspection,
  HttpsMode,
  PublishRequest,
} from '../../../../domain/websites/types'
import { rpc, errorText } from '../../app/api'
import { useApp } from '../../app/store'
import { bytes, ErrorMessage, Loading, Modal } from '../../components/ui'
import { DeploymentProgressView } from './DeploymentProgressView'

const split = (text: string) =>
  text
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)

export function PublishWizard({
  session,
  initialPath,
  onClose,
  onOpenExistingUpdate,
  onPublished,
}: {
  session: ServerSession
  initialPath: string
  onClose: () => void
  onOpenExistingUpdate: (websiteId: string, sourcePath: string) => void
  onPublished?: (websiteId: string) => void
}) {
  const sessionId = session.id
  const allJobs = useApp((s) => s.jobs)
  const [sourcePath, setSourcePath] = useState(initialPath)
  const [sudo, setSudo] = useState(true)
  const elevation: Elevation = sudo ? 'sudo' : 'none'
  const [inspection, setInspection] = useState<FolderInspection>()
  const [inspecting, setInspecting] = useState(true)
  const [name, setName] = useState('')
  const [domain, setDomain] = useState('')
  const [aliases, setAliases] = useState('')
  const [strategy, setStrategy] = useState<'static' | 'compose'>('static')
  const [httpsMode, setHttpsMode] = useState<HttpsMode>('http')
  const [certificatePath, setCertificatePath] = useState('')
  const [certificateKeyPath, setCertificateKeyPath] = useState('')
  const [acmeEmail, setAcmeEmail] = useState('')
  const [checkRoute, setCheckRoute] = useState('/')
  const [publicIpv4, setPublicIpv4] = useState('')
  const [publicIpv6, setPublicIpv6] = useState('')
  const [spaRouting, setSpaRouting] = useState(false)
  const [releaseRoot, setReleaseRoot] = useState('')
  // Compose first-publish fields
  const [composeProject, setComposeProject] = useState('')
  const [composeFiles, setComposeFiles] = useState('compose.yml')
  const [composeServices, setComposeServices] = useState('')
  const [proxyService, setProxyService] = useState('')
  const [proxyPort, setProxyPort] = useState('3000')
  const [envFile, setEnvFile] = useState('')
  const [databaseService, setDatabaseService] = useState('')
  // Optional Cloudflare DNS integration (strictly preview-approved)
  const [useCloudflare, setUseCloudflare] = useState(false)
  const [cfZoneId, setCfZoneId] = useState('')
  const [cfToken, setCfToken] = useState('')
  const [cfProxied, setCfProxied] = useState(false)

  const [preview, setPreview] = useState<DeploymentPreview>()
  const [ack, setAck] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [activeOpId, setActiveOpId] = useState<string>()
  const [operation, setOperation] = useState<DeploymentProgress>()

  const liveFolderTransfers = useMemo(() => {
    const prefix = sourcePath.endsWith('/') ? sourcePath : `${sourcePath}/`
    const relevant = allJobs.filter(
      (j) =>
        j.sessionId === sessionId &&
        j.direction === 'upload' &&
        (j.remotePath === sourcePath || j.remotePath.startsWith(prefix)),
    )
    const active = relevant.filter((j) => !['COMPLETED', 'FAILED', 'CANCELLED'].includes(j.status))
    return {
      count: active.length,
      transferred: active.reduce((sum, j) => sum + j.transferred, 0),
      total: active.reduce((sum, j) => sum + j.size, 0),
      failed: relevant.filter((j) => j.status === 'FAILED').length,
    }
  }, [allJobs, sessionId, sourcePath])

  const applyInspection = (result: FolderInspection) => {
    setInspection(result)
    setName((old) => old || result.suggestedName)
    setStrategy(result.suggestedStrategy === 'compose' ? 'compose' : 'static')
    setCheckRoute(result.suggestedRoute || '/')
    setReleaseRoot(result.suggestedReleaseRoot)
    if (result.detectedIpv4) setPublicIpv4((old) => old || result.detectedIpv4!)
    if (result.detectedIpv6) setPublicIpv6((old) => old || result.detectedIpv6!)
    if (result.existingCertificates.length) {
      setCertificatePath((old) => old || result.existingCertificates[0].certPath)
      setCertificateKeyPath((old) => old || result.existingCertificates[0].keyPath)
    }
    if (result.suggestedCompose) {
      setComposeProject(result.suggestedCompose.project)
      setComposeFiles(result.suggestedCompose.files.join('\n'))
      setComposeServices(result.suggestedCompose.services.join(', '))
      if (result.suggestedCompose.proxyCandidates[0]) {
        setProxyService(result.suggestedCompose.proxyCandidates[0].service)
        setProxyPort(String(result.suggestedCompose.proxyCandidates[0].port))
      } else if (result.suggestedCompose.services[0]) {
        setProxyService(result.suggestedCompose.services[0])
      }
      if (result.suggestedCompose.envFile) setEnvFile(result.suggestedCompose.envFile)
      if (result.suggestedCompose.databaseServices[0])
        setDatabaseService(result.suggestedCompose.databaseServices[0])
    }
  }

  const [scanTick, setScanTick] = useState(0)
  const scan = () => {
    setInspecting(true)
    setError('')
    setScanTick((n) => n + 1)
  }

  useEffect(() => {
    let cancelled = false
    void rpc('websites.inspectFolder', {
      sessionId,
      path: sourcePath,
      elevation,
    })
      .then((result) => {
        if (!cancelled) applyInspection(result)
      })
      .catch((e) => {
        if (!cancelled) setError(errorText(e))
      })
      .finally(() => {
        if (!cancelled) setInspecting(false)
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, sourcePath, elevation, scanTick])

  useEffect(() => {
    if (!activeOpId) return
    return window.vps.onEvent((event) => {
      if (event.type === 'website-deployment' && event.operation.id === activeOpId) {
        setOperation(event.operation)
        if (event.operation.state === 'completed') onPublished?.(event.operation.websiteId)
      }
    })
  }, [activeOpId, onPublished])

  const close = () => {
    if (busy) return
    if (preview && !activeOpId)
      void rpc('websites.discard', { sessionId, token: preview.token }).catch(() => {})
    onClose()
  }

  const buildPreview = async () => {
    setBusy(true)
    setError('')
    try {
      const request: PublishRequest = {
        sourcePath,
        name: name.trim(),
        domain: domain.trim().toLowerCase(),
        aliases: split(aliases).map((a) => a.toLowerCase()),
        strategy,
        httpsMode,
        ...(httpsMode === 'existing_cert'
          ? {
              certificatePath: certificatePath.trim(),
              certificateKeyPath: certificateKeyPath.trim(),
            }
          : {}),
        ...(httpsMode === 'acme' && acmeEmail.trim() ? { acmeEmail: acmeEmail.trim() } : {}),
        checkRoute: checkRoute.trim() || '/',
        ...(publicIpv4.trim() ? { publicIpv4: publicIpv4.trim() } : {}),
        ...(publicIpv6.trim() ? { publicIpv6: publicIpv6.trim() } : {}),
        spaRouting,
        ...(strategy === 'static' && releaseRoot.trim() ? { releaseRoot: releaseRoot.trim() } : {}),
        protectedPaths: [],
        healthTimeoutSeconds: 60,
        elevation,
        ...(strategy === 'compose'
          ? {
              compose: {
                project: composeProject.trim(),
                files: split(composeFiles),
                services: split(composeServices),
                ...(envFile.trim() ? { envFile: envFile.trim() } : {}),
                proxyService: proxyService.trim(),
                proxyPort: Number(proxyPort),
                ...(databaseService.trim() ? { databaseService: databaseService.trim() } : {}),
              },
            }
          : {}),
        ...(useCloudflare && cfZoneId.trim() && cfToken.trim()
          ? {
              dnsIntegration: {
                provider: 'cloudflare' as const,
                zoneId: cfZoneId.trim(),
                apiToken: cfToken.trim(),
                proxied: cfProxied,
              },
            }
          : {}),
      }
      const nextPreview = await rpc('websites.preparePublish', { sessionId, request })
      setPreview(nextPreview)
      setAck(false)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const publish = async () => {
    if (!preview) return
    setBusy(true)
    setError('')
    try {
      const opId = await rpc('websites.deploy', {
        sessionId,
        token: preview.token,
        acknowledged: ack,
      })
      if (opId) {
        setActiveOpId(opId)
        setOperation({
          id: opId,
          sessionId,
          websiteId: preview.websiteId,
          action: 'publish',
          state: 'running',
          stage: 'Inspecting files',
          startedAt: new Date().toISOString(),
          transferred: 0,
          total: preview.bytes,
          filesTransferred: 0,
          filesTotal: preview.fileCount,
          log: [],
          cancellable: true,
          websiteUrl: `${httpsMode === 'http' ? 'http' : 'https'}://${domain.trim().toLowerCase()}${checkRoute.trim() || '/'}`,
        })
      }
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }

  const stepIndex = operation ? 3 : preview ? 2 : 1

  return (
    <Modal
      title="Deploy website from folder"
      description={`${session.profile.displayName || session.profile.host} (${session.profile.username}@${session.profile.host}:${session.profile.port}) · ${sourcePath}`}
      onClose={close}
      wide
    >
      <ol className="website-steps">
        <li className={stepIndex === 1 ? 'active' : ''}>1. Configure</li>
        <li className={stepIndex === 2 ? 'active' : ''}>2. Final preview</li>
        <li className={stepIndex === 3 ? 'active' : ''}>3. Publish & verify</li>
      </ol>

      {liveFolderTransfers.count > 0 && !operation && (
        <div className="website-transfer-banner" role="status">
          <Loader2 size={15} className="spin" />
          <div>
            <strong>Upload into this folder is still running</strong>
            <small>
              {liveFolderTransfers.count} file(s) remaining ·{' '}
              {bytes(liveFolderTransfers.transferred)} / {bytes(liveFolderTransfers.total)}
            </small>
            <progress
              value={liveFolderTransfers.transferred}
              max={Math.max(1, liveFolderTransfers.total)}
            />
          </div>
          <button disabled={inspecting} onClick={() => scan()}>
            <RefreshCw size={14} />
            Rescan
          </button>
        </div>
      )}

      {operation ? (
        <DeploymentProgressView
          operation={operation}
          busy={busy}
          onCancel={() => {
            void rpc('websites.cancel', { sessionId, operationId: operation.id }).catch((e) =>
              setError(errorText(e)),
            )
          }}
          onCheckAgain={() => {
            setBusy(true)
            void rpc('websites.checkReadiness', {
              sessionId,
              websiteId: operation.websiteId,
              elevation,
              attemptAcme: httpsMode === 'acme',
            })
              .then((readiness) =>
                setOperation((old) =>
                  old ? { ...old, readiness, lastVerifiedState: readiness.summary } : old,
                ),
              )
              .catch((e) => setError(errorText(e)))
              .finally(() => setBusy(false))
          }}
          onIssueAcme={() => {
            setBusy(true)
            void rpc('websites.checkReadiness', {
              sessionId,
              websiteId: operation.websiteId,
              elevation,
              attemptAcme: true,
            })
              .then((readiness) =>
                setOperation((old) =>
                  old ? { ...old, readiness, lastVerifiedState: readiness.summary } : old,
                ),
              )
              .catch((e) => setError(errorText(e)))
              .finally(() => setBusy(false))
          }}
          onOpenWebsite={(url) => void rpc('shell.openExternal', { url })}
          onRetry={() => {
            setOperation(undefined)
            setActiveOpId(undefined)
            setPreview(undefined)
          }}
        />
      ) : inspecting ? (
        <Loading label="Inspecting remote folder and server configuration…" />
      ) : !preview ? (
        <div className="website-form">
          {inspection?.existingWebsite && (
            <div className="website-conflict-banner" role="alert">
              <AlertTriangle size={16} />
              <div>
                <strong>
                  {inspection.existingWebsite.isLiveRoot
                    ? 'Warning: this folder is a live website root'
                    : 'This folder already belongs to a managed website'}
                </strong>
                <p>
                  {inspection.existingWebsite.name} ({inspection.existingWebsite.domain}) uses this
                  path. Use the staged update workflow instead of publishing a duplicate site.
                </p>
              </div>
              <button
                className="primary"
                onClick={() => onOpenExistingUpdate(inspection.existingWebsite!.id, sourcePath)}
              >
                Update existing website
              </button>
            </div>
          )}

          {inspection?.suggestedBuildSubdir && (
            <div className="website-note">
              Finished <code>index.html</code> found in{' '}
              <code>{inspection.suggestedBuildSubdir}</code>.{' '}
              <button
                type="button"
                onClick={() => {
                  setInspecting(true)
                  setSourcePath(inspection.suggestedBuildSubdir!)
                }}
              >
                Use {inspection.suggestedBuildSubdir}
              </button>
            </div>
          )}

          <label className="website-checkbox">
            <input
              type="checkbox"
              checked={sudo}
              onChange={(e) => {
                setInspecting(true)
                setSudo(e.target.checked)
              }}
            />
            Use existing noninteractive sudo for Nginx / Docker / Certbot
          </label>

          <div className="website-form-grid">
            <label>
              Website name
              <input value={name} onChange={(e) => setName(e.target.value)} required />
            </label>
            <label>
              Deployment type
              <select
                aria-label="Deployment type"
                value={strategy}
                onChange={(e) => setStrategy(e.target.value as 'static' | 'compose')}
              >
                <option value="static">Finished static website (Nginx)</option>
                <option value="compose">Docker Compose project (Nginx reverse proxy)</option>
              </select>
            </label>
            <label>
              Domain or subdomain
              <input
                placeholder="app.example.com"
                value={domain}
                onChange={(e) => setDomain(e.target.value)}
                required
              />
            </label>
            <label>
              Optional aliases (comma or newline)
              <input
                placeholder="www.example.com"
                value={aliases}
                onChange={(e) => setAliases(e.target.value)}
              />
            </label>
            <label>
              HTTPS configuration
              <select
                aria-label="HTTPS configuration"
                value={httpsMode}
                onChange={(e) => setHttpsMode(e.target.value as HttpsMode)}
              >
                <option value="http">HTTP only (port 80)</option>
                <option value="acme">Automatic HTTPS (Let’s Encrypt / Certbot)</option>
                <option value="existing_cert">Use existing TLS certificate on VPS</option>
              </select>
            </label>
            <label>
              First route to check
              <input
                placeholder="/"
                value={checkRoute}
                onChange={(e) => setCheckRoute(e.target.value)}
              />
            </label>
            <label>
              Intended public IPv4 (verified separately from SSH)
              <input
                placeholder="203.0.113.10"
                value={publicIpv4}
                onChange={(e) => setPublicIpv4(e.target.value)}
              />
            </label>
            <label>
              Intended public IPv6 (optional)
              <input
                placeholder="2001:db8::1"
                value={publicIpv6}
                onChange={(e) => setPublicIpv6(e.target.value)}
              />
            </label>

            {httpsMode === 'existing_cert' && (
              <>
                <label>
                  Certificate path (fullchain.pem)
                  <input
                    placeholder="/etc/letsencrypt/live/example.com/fullchain.pem"
                    value={certificatePath}
                    onChange={(e) => setCertificatePath(e.target.value)}
                  />
                </label>
                <label>
                  Private key path (privkey.pem)
                  <input
                    placeholder="/etc/letsencrypt/live/example.com/privkey.pem"
                    value={certificateKeyPath}
                    onChange={(e) => setCertificateKeyPath(e.target.value)}
                  />
                </label>
              </>
            )}

            {httpsMode === 'acme' && (
              <label className="website-wide">
                ACME contact email (optional, for renewal notices)
                <input
                  type="email"
                  placeholder="admin@example.com"
                  value={acmeEmail}
                  onChange={(e) => setAcmeEmail(e.target.value)}
                />
              </label>
            )}

            {strategy === 'static' && (
              <>
                <label className="website-wide">
                  Managed live release root (source folder stays untouched)
                  <input value={releaseRoot} onChange={(e) => setReleaseRoot(e.target.value)} />
                </label>
                <label className="website-checkbox website-wide">
                  <input
                    type="checkbox"
                    checked={spaRouting}
                    onChange={(e) => setSpaRouting(e.target.checked)}
                  />
                  Single-page app fallback (rewrite unknown page routes to /index.html while
                  returning 404 for missing assets)
                </label>
              </>
            )}

            {strategy === 'compose' && (
              <>
                <label>
                  Compose project name
                  <input
                    value={composeProject}
                    onChange={(e) => setComposeProject(e.target.value)}
                  />
                </label>
                <label>
                  Application services to publish
                  <input
                    placeholder="web, api"
                    value={composeServices}
                    onChange={(e) => setComposeServices(e.target.value)}
                  />
                </label>
                <label>
                  Compose files (relative to folder)
                  <textarea
                    rows={2}
                    value={composeFiles}
                    onChange={(e) => setComposeFiles(e.target.value)}
                  />
                </label>
                <label>
                  Environment file on VPS (optional)
                  <input
                    placeholder="/etc/myapp/settings.env"
                    value={envFile}
                    onChange={(e) => setEnvFile(e.target.value)}
                  />
                </label>
                <label>
                  Proxy target service
                  <input
                    placeholder="web"
                    value={proxyService}
                    onChange={(e) => setProxyService(e.target.value)}
                  />
                </label>
                <label>
                  Proxy loopback port (127.0.0.1)
                  <input
                    type="number"
                    min={1}
                    max={65535}
                    value={proxyPort}
                    onChange={(e) => setProxyPort(e.target.value)}
                  />
                </label>
                <label className="website-wide">
                  Database service to verify readiness (optional, never modified)
                  <input
                    placeholder="db"
                    value={databaseService}
                    onChange={(e) => setDatabaseService(e.target.value)}
                  />
                </label>
              </>
            )}
          </div>

          <details>
            <summary>Optional DNS integration (Cloudflare — only approved records applied)</summary>
            <div className="website-form-grid" style={{ marginTop: 10 }}>
              <label className="website-checkbox website-wide">
                <input
                  type="checkbox"
                  checked={useCloudflare}
                  onChange={(e) => setUseCloudflare(e.target.checked)}
                />
                Apply preview-approved DNS records via Cloudflare API
              </label>
              {useCloudflare && (
                <>
                  <label>
                    Cloudflare Zone ID
                    <input value={cfZoneId} onChange={(e) => setCfZoneId(e.target.value)} />
                  </label>
                  <label>
                    Scoped DNS API Token (session-only, never stored)
                    <input
                      type="password"
                      value={cfToken}
                      onChange={(e) => setCfToken(e.target.value)}
                    />
                  </label>
                  <label className="website-checkbox website-wide">
                    <input
                      type="checkbox"
                      checked={cfProxied}
                      onChange={(e) => setCfProxied(e.target.checked)}
                    />
                    Enable Cloudflare proxy (orange cloud)
                  </label>
                </>
              )}
            </div>
          </details>

          {inspection && inspection.conflicts.length > 0 && (
            <div className="website-blockers" role="alert">
              <strong>Conflicts found during inspection</strong>
              <ul>
                {inspection.conflicts.map((c, i) => (
                  <li key={i}>
                    <code>{c.code}</code>: {c.message}
                    {c.action ? ` — ${c.action}` : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {inspection?.warnings.map((w) => (
            <p className="website-note" key={w}>
              {w}
            </p>
          ))}

          <div className="modal-actions">
            <button disabled={busy} onClick={close}>
              Cancel
            </button>
            <button
              className="primary"
              disabled={busy || !name.trim() || !domain.trim() || liveFolderTransfers.count > 0}
              onClick={() => void buildPreview()}
            >
              {busy ? 'Inspecting release & routing…' : 'Preview publication'}
            </button>
          </div>
        </div>
      ) : (
        <div className="website-preview">
          <div className="website-preview-summary">
            <strong>
              <Globe size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              {preview.domain} · {preview.fileCount.toLocaleString()} files · {bytes(preview.bytes)}
            </strong>
            <span>
              Server: {preview.serverLabel} · Source: {preview.sourcePath} → Release:{' '}
              {preview.targetPath}
            </span>
            <span>
              Free space: {bytes(preview.freeBytes)}
              {preview.capacity?.freeInodes !== undefined
                ? ` · ${preview.capacity.freeInodes.toLocaleString()} free inodes`
                : ''}
            </span>
          </div>

          {preview.routingPlan && (
            <details open>
              <summary>Routing & TLS changes</summary>
              <ul>
                {preview.routingPlan.changesSummary.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
              {preview.routingPlan.dnsRecords.length > 0 && (
                <table className="website-services">
                  <thead>
                    <tr>
                      <th>Record</th>
                      <th>Host</th>
                      <th>Target</th>
                      <th>Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.routingPlan.dnsRecords.map((r) => (
                      <tr key={`${r.type}-${r.host}`}>
                        <td>{r.type}</td>
                        <td>{r.host}</td>
                        <td>
                          <code>{r.value}</code>
                        </td>
                        <td>{r.matched ? 'Matched' : r.observed.join(', ') || 'Pending'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </details>
          )}

          {preview.recoveryPlan && (
            <p className="website-note">
              <CheckCircle2 size={13} style={{ verticalAlign: 'middle', marginRight: 4 }} />
              <strong>Recovery behavior:</strong> {preview.recoveryPlan}
            </p>
          )}

          {preview.warnings.map((w) => (
            <p className="website-note" key={w}>
              {w}
            </p>
          ))}

          {!!preview.blocked.length && (
            <div className="website-blockers" role="alert">
              <strong>Publication blocked</strong>
              <ul>
                {preview.blocked.map((b) => (
                  <li key={b}>{b}</li>
                ))}
              </ul>
            </div>
          )}

          <label className="website-checkbox">
            <input
              type="checkbox"
              checked={ack}
              disabled={busy || !!preview.blocked.length}
              onChange={(e) => setAck(e.target.checked)}
            />
            I reviewed the source files, Nginx routing/TLS changes, and recovery behavior, and
            confirm this publication performs no automatic database migration.
          </label>

          <div className="modal-actions">
            <button
              disabled={busy}
              onClick={() => {
                setBusy(true)
                void rpc('websites.discard', { sessionId, token: preview.token })
                  .then(() => {
                    setPreview(undefined)
                    setAck(false)
                  })
                  .catch((e) => setError(errorText(e)))
                  .finally(() => setBusy(false))
              }}
            >
              Back
            </button>
            <button
              className="primary"
              disabled={busy || !ack || !!preview.blocked.length}
              onClick={() => void publish()}
            >
              {busy ? 'Waiting for confirmation…' : 'Publish website'}
            </button>
          </div>
        </div>
      )}

      {error && <ErrorMessage error={error} />}
    </Modal>
  )
}
