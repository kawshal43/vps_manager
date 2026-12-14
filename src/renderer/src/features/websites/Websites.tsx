import { useEffect, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Globe,
  RefreshCw,
  Plus,
  FolderOpen,
  Terminal,
  ExternalLink,
  Upload,
  RotateCcw,
  Search,
  Activity,
} from 'lucide-react'
import type { ServerSession } from '../../../../domain/connection/types'
import {
  defaultProtectedPaths,
  websiteInputSchema,
  type WebsiteView,
  type WebsiteInput,
  type WebsiteRecord,
  type DeploymentPreview,
  type DeploymentProgress,
  type DeploymentHistory,
  type HealthResult,
  type ReadinessReport,
  type ReconciliationResult,
  type Elevation,
  type UpdateSource,
  type UpdateMethod,
} from '../../../../domain/websites/types'
import { rpc, errorText } from '../../app/api'
import { bytes, Empty, ErrorMessage, Loading, Modal, PageHeading } from '../../components/ui'
import { DeploymentProgressView, readinessLabel } from './DeploymentProgressView'
import './websites.css'

const split = (text: string) =>
  text
    .split(/[,\n]/)
    .map((s) => s.trim())
    .filter(Boolean)
const runtimeState = (site: WebsiteView) =>
  !site.services.length
    ? 'unknown'
    : site.services.every((s) => s.state === 'running')
      ? 'running'
      : site.services.every((s) => s.state !== 'running')
        ? 'stopped'
        : 'mixed'
const date = (value?: string) => (value ? new Date(value).toLocaleString() : 'Not recorded')

function WebsiteForm({
  site,
  sessionId,
  onClose,
  onSaved,
}: {
  site?: WebsiteView
  sessionId: string
  onClose: () => void
  onSaved: (id: string) => void
}) {
  const saved = site?.record?.config,
    c = saved ?? site?.detectedImport?.config,
    suggested = site?.suggestedCompose
  const [name, setName] = useState(c?.name ?? site?.name ?? '')
  const [domain, setDomain] = useState(c?.domain ?? site?.domain ?? '')
  const [path, setPath] = useState(c?.projectPath ?? site?.projectPath ?? '')
  const [strategy, setStrategy] = useState<WebsiteInput['strategy']>(
    c?.strategy ?? (suggested ? 'compose' : 'manual'),
  )
  const [project, setProject] = useState(c?.compose?.project ?? suggested?.project ?? '')
  const [files, setFiles] = useState(
    c?.compose?.files.join('\n') ?? suggested?.files.join('\n') ?? 'compose.yml',
  )
  const [services, setServices] = useState(
    c?.compose?.services.join(', ') ??
      suggested?.services.filter((s) => /^(web|api|app|frontend|backend)$/.test(s)).join(', ') ??
      '',
  )
  const [env, setEnv] = useState(c?.compose?.envFile ?? suggested?.envFile ?? '')
  const [health, setHealth] = useState(
    c?.healthUrl ?? (site?.domain ? `${site.https ? 'https' : 'http'}://${site.domain}/` : ''),
  )
  const [publicUrl, setPublicUrl] = useState(
    c?.publicUrl ?? (site?.domain ? `${site.https ? 'https' : 'http'}://${site.domain}/` : ''),
  )
  const [healthTimeout, setHealthTimeout] = useState(c?.healthTimeoutSeconds ?? 60)
  const [protectedPaths, setProtectedPaths] = useState(
    (c?.protectedPaths ?? defaultProtectedPaths).join('\n'),
  )
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  return (
    <Modal
      title={saved ? 'Configure website' : 'Import website'}
      description="Register a verified application directory in this server/account workspace. Importing does not change the server."
      onClose={() => {
        if (!busy) onClose()
      }}
      wide
    >
      <form
        className="website-form"
        onSubmit={(event) => {
          event.preventDefault()
          setError('')
          const parsed = websiteInputSchema.safeParse({
            name,
            domain,
            ...(c?.domain === domain && c.aliases ? { aliases: c.aliases } : {}),
            ...(c?.domain === domain && c.nginxConfigPath
              ? { nginxConfigPath: c.nginxConfigPath }
              : {}),
            ...(strategy === 'static' && c?.projectPath === path && c.staticEntryFiles
              ? { staticEntryFiles: c.staticEntryFiles }
              : {}),
            projectPath: path,
            strategy,
            healthUrl: health,
            publicUrl,
            healthTimeoutSeconds: healthTimeout,
            protectedPaths: split(protectedPaths),
            ...(strategy === 'compose'
              ? {
                  compose: {
                    project,
                    files: split(files),
                    services: split(services),
                    ...(env ? { envFile: env } : {}),
                  },
                }
              : {}),
          })
          if (!parsed.success) {
            setError(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join(' '))
            return
          }
          setBusy(true)
          void rpc('websites.save', { sessionId, websiteId: site?.record?.id, config: parsed.data })
            .then((record) => onSaved(record.id))
            .catch((e) => setError(errorText(e)))
            .finally(() => setBusy(false))
        }}
      >
        <div className="website-form-grid">
          <label>
            Website name
            <input
              required
              maxLength={100}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label>
            Domain
            <input
              required
              placeholder="example.com"
              value={domain}
              onChange={(e) => setDomain(e.target.value)}
            />
          </label>
          <label className="website-wide">
            Project directory
            <input
              required
              placeholder="/home/ubuntu/my-website"
              value={path}
              onChange={(e) => setPath(e.target.value)}
            />
          </label>
          <label>
            Deployment adapter
            <select
              aria-label="Deployment adapter"
              value={strategy}
              onChange={(e) => setStrategy(e.target.value as WebsiteInput['strategy'])}
            >
              <option value="compose">Docker Compose</option>
              <option value="static">Prebuilt static website</option>
              <option value="manual">Manual runtime · inspection only</option>
            </select>
          </label>
          <label>
            Application health endpoint
            <input
              required
              placeholder="http://127.0.0.1:3000/health"
              value={health}
              onChange={(e) => setHealth(e.target.value)}
            />
          </label>
          <label>
            Public website URL
            <input
              required
              placeholder="https://example.com/"
              value={publicUrl}
              onChange={(e) => setPublicUrl(e.target.value)}
            />
          </label>
          <label>
            Health readiness timeout (seconds)
            <input
              required
              type="number"
              min={10}
              max={300}
              value={healthTimeout}
              onChange={(e) => setHealthTimeout(Number(e.target.value))}
            />
          </label>
          {strategy === 'compose' && (
            <>
              <label>
                Existing Compose project name
                <input required value={project} onChange={(e) => setProject(e.target.value)} />
              </label>
              <label>
                Application services to build/restart
                <input
                  required
                  placeholder="web, api"
                  value={services}
                  onChange={(e) => setServices(e.target.value)}
                />
              </label>
              <label>
                Compose files, relative to project
                <textarea
                  required
                  rows={2}
                  value={files}
                  onChange={(e) => setFiles(e.target.value)}
                />
              </label>
              <label>
                Existing environment file (optional)
                <input
                  placeholder="/etc/myapp/settings.env"
                  value={env}
                  onChange={(e) => setEnv(e.target.value)}
                />
                <small>Its contents are never shown or replaced.</small>
              </label>
            </>
          )}
          <label className="website-wide">
            Additional protected paths, relative to project
            <textarea
              rows={2}
              value={protectedPaths}
              onChange={(e) => setProtectedPaths(e.target.value)}
            />
          </label>
        </div>
        <p className="website-note">
          Environment files, keys, certificates, database files and common media/data directories
          are always excluded. Native Node.js, Spring Boot and PHP deployment scripts are not
          supported; containerized builds can use the Compose adapter. Static sites must contain
          prebuilt assets without persistent data.
        </p>
        {saved && (
          <p className="website-note">
            Mappings with deployment history are retained for safe recovery and cannot be changed.
            Import a separate website for a different runtime mapping.
          </p>
        )}
        {!saved && site?.discoveryIssue && <p className="website-note">{site.discoveryIssue}</p>}
        {error && <ErrorMessage error={error} />}
        <div className="modal-actions">
          <button type="button" disabled={busy} onClick={onClose}>
            Cancel
          </button>
          <button className="primary" disabled={busy}>
            {busy ? 'Validating directory…' : 'Save website'}
          </button>
        </div>
      </form>
    </Modal>
  )
}

function DetectedWebsiteReview({
  site,
  sessionId,
  onClose,
  onSaved,
}: {
  site: WebsiteView
  sessionId: string
  onClose: () => void
  onSaved: (record: WebsiteRecord) => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const detected = site.detectedImport
  if (!detected?.revision) return null
  const { config, revision } = detected
  return (
    <Modal
      title={`Update ${site.name}`}
      description="Review the detected deployment settings before choosing your update source."
      onClose={() => {
        if (!busy) onClose()
      }}
      wide
    >
      <dl className="website-facts">
        <div>
          <dt>Website</dt>
          <dd>{config.publicUrl}</dd>
        </div>
        <div>
          <dt>Deployment adapter</dt>
          <dd>{config.compose ? 'Docker Compose' : 'Prebuilt static website'}</dd>
        </div>
        {!!config.aliases?.length && (
          <div className="website-wide">
            <dt>Domain aliases</dt>
            <dd>{config.aliases.join(', ')}</dd>
          </div>
        )}
        <div className="website-wide">
          <dt>Project directory</dt>
          <dd>{config.projectPath}</dd>
        </div>
        {detected.staticLinkTarget && (
          <div className="website-wide">
            <dt>Current static release</dt>
            <dd>{detected.staticLinkTarget}</dd>
          </div>
        )}
        {!!config.staticEntryFiles?.length && (
          <div className="website-wide">
            <dt>Required pages</dt>
            <dd>{config.staticEntryFiles.join(', ')}</dd>
          </div>
        )}
        {config.compose && (
          <>
            <div>
              <dt>Compose project</dt>
              <dd>{config.compose.project}</dd>
            </div>
            <div>
              <dt>Application services</dt>
              <dd>{config.compose.services.join(', ')}</dd>
            </div>
            <div className="website-wide">
              <dt>Compose files</dt>
              <dd>{config.compose.files.join(', ')}</dd>
            </div>
            {config.compose.envFile && (
              <div className="website-wide">
                <dt>Existing environment file</dt>
                <dd>{config.compose.envFile}</dd>
              </div>
            )}
          </>
        )}
        <div className="website-wide">
          <dt>Health endpoint</dt>
          <dd>{config.healthUrl}</dd>
        </div>
      </dl>
      {error && <ErrorMessage error={error} />}
      <div className="modal-actions">
        <button disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button
          className="primary"
          disabled={busy}
          onClick={() => {
            setBusy(true)
            setError('')
            void rpc('websites.importDiscovered', {
              sessionId,
              siteId: site.id,
              revision,
            })
              .then(onSaved)
              .catch((cause) => setError(errorText(cause)))
              .finally(() => setBusy(false))
          }}
        >
          {busy ? 'Rechecking deployment settings…' : 'Use detected settings'}
        </button>
      </div>
    </Modal>
  )
}

function UpdateWizard({
  site,
  sessionId,
  elevation: initialElevation,
  dockerElevation,
  initialRemotePath,
  onClose,
  onStarted,
}: {
  site: WebsiteView
  sessionId: string
  elevation: Elevation
  dockerElevation?: Elevation
  initialRemotePath?: string
  onClose: () => void
  onStarted: () => void
}) {
  const [elevation, setElevation] = useState(initialElevation)
  const [method, setMethod] = useState<UpdateMethod>('full')
  const [kind, setKind] = useState<'folder' | 'zip' | 'remote' | 'git'>(
    initialRemotePath ? 'remote' : 'folder',
  )
  const [local, setLocal] = useState<{ token: string; name: string }>()
  const [remote, setRemote] = useState(initialRemotePath ?? site.sourcePath ?? ''),
    [url, setUrl] = useState(''),
    [revision, setRevision] = useState(''),
    [paths, setPaths] = useState('')
  const [diffCandidates, setDiffCandidates] = useState<string[]>([])
  const [pickedPaths, setPickedPaths] = useState<string[]>([])
  const [selectedServices, setSelectedServices] = useState<string[]>()
  const [preview, setPreview] = useState<DeploymentPreview>(),
    [ack, setAck] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const close = () => {
    if (busy) return
    if (preview) void rpc('websites.discard', { sessionId, token: preview.token }).catch(() => {})
    onClose()
  }
  const buildSource = (): UpdateSource => {
    if (method === 'rebuild') return { kind: 'current' }
    if (kind === 'remote') return { kind: 'remote', path: remote }
    if (kind === 'git') return { kind: 'git', url, revision }
    if (!local) throw new Error('Select a project source first.')
    return { kind: 'local', token: local.token }
  }
  const scanDiffForPatch = async () => {
    setBusy(true)
    setError('')
    try {
      const source = buildSource()
      const scanPreview = await rpc('websites.prepare', {
        sessionId,
        websiteId: site.id,
        method: 'full',
        source,
        elevation,
        paths: [],
      })
      await rpc('websites.discard', { sessionId, token: scanPreview.token }).catch(() => {})
      const candidates = [
        ...scanPreview.changes.added,
        ...scanPreview.changes.changed,
        ...(scanPreview.changes.permissionChanged ?? []),
      ]
      setDiffCandidates(candidates)
      setPickedPaths(candidates)
      setPaths(candidates.join('\n'))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const inspect = async (overrideMethod?: UpdateMethod, overrideServices?: string[]) => {
    setBusy(true)
    setError('')
    try {
      const activeMethod = overrideMethod ?? method
      const source = activeMethod === 'rebuild' ? ({ kind: 'current' } as const) : buildSource()
      if (preview)
        await rpc('websites.discard', { sessionId, token: preview.token }).catch(() => {})
      const chosenServices = overrideServices ?? selectedServices
      const result = await rpc('websites.prepare', {
        sessionId,
        websiteId: site.id,
        method: activeMethod,
        source,
        elevation,
        paths: activeMethod === 'partial' ? split(paths) : [],
        ...(chosenServices?.length ? { selectedServices: chosenServices } : {}),
      })
      setPreview(result)
      if (result.composeScope && !overrideServices) {
        setSelectedServices(result.composeScope.selectedServices)
      }
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal
      title={`Update ${site.name}`}
      description={`${site.domain} · ${site.projectPath} · ${site.record?.config.strategy} · ${elevation === 'sudo' ? 'Explicit existing sudo for Docker' : 'Current SSH account'}`}
      onClose={close}
      wide
    >
      <ol className="website-steps">
        <li>1. Website selected</li>
        <li className={!preview ? 'active' : ''}>2. Source & method</li>
        <li className={preview ? 'active' : ''}>3. Inspect & approve</li>
      </ol>
      {!preview ? (
        <div className="website-form">
          {site.record?.config.strategy === 'compose' && (
            <>
              <label className="website-checkbox">
                <input
                  type="checkbox"
                  checked={elevation === 'sudo'}
                  disabled={busy}
                  onChange={(e) => setElevation(e.target.checked ? 'sudo' : 'none')}
                />
                Use existing sudo for Docker during this update
              </label>
              {dockerElevation === 'sudo' && elevation === 'none' && (
                <p className="website-note">
                  Docker inspection required sudo on this server. Choose access for this update
                  above.
                </p>
              )}
            </>
          )}
          <label>
            Update method
            <select
              aria-label="Update method"
              value={method}
              disabled={busy}
              onChange={(e) => setMethod(e.target.value as UpdateMethod)}
            >
              <option value="full">Complete build (Full project update)</option>
              <option value="partial">Patch · selected files/directories</option>
              <option value="rebuild">Rebuild current deployed source</option>
            </select>
          </label>
          {method !== 'rebuild' && (
            <>
              <label>
                Update source
                <select
                  aria-label="Update source"
                  value={kind}
                  disabled={busy}
                  onChange={(e) => {
                    setKind(e.target.value as typeof kind)
                    setLocal(undefined)
                    setDiffCandidates([])
                  }}
                >
                  <option value="folder">Local Windows project folder</option>
                  <option value="zip">ZIP archive</option>
                  <option value="remote">Existing remote source directory</option>
                  <option value="git">Git revision · new isolated checkout</option>
                </select>
              </label>
              {(kind === 'folder' || kind === 'zip') && (
                <div className="website-source-picker">
                  <button
                    disabled={busy}
                    onClick={() => {
                      setBusy(true)
                      setError('')
                      void rpc('websites.pickSource', { sessionId, kind })
                        .then((v) => {
                          if (v) setLocal(v)
                        })
                        .catch((e) => setError(errorText(e)))
                        .finally(() => setBusy(false))
                    }}
                  >
                    <FolderOpen size={15} />
                    Select {kind === 'folder' ? 'folder' : 'ZIP archive'}
                  </button>
                  <span>{local?.name || 'No source selected'}</span>
                </div>
              )}
              {kind === 'remote' && (
                <label>
                  Source directory on this server
                  <input
                    disabled={busy}
                    value={remote}
                    placeholder="/home/ubuntu/new-source"
                    onChange={(e) => setRemote(e.target.value)}
                  />
                </label>
              )}
              {kind === 'git' && (
                <>
                  <label>
                    Repository URL
                    <input
                      disabled={busy}
                      placeholder="https://github.com/owner/project.git"
                      value={url}
                      onChange={(e) => setUrl(e.target.value)}
                    />
                  </label>
                  <label>
                    Exact Git commit (40 hexadecimal characters)
                    <input
                      disabled={busy}
                      value={revision}
                      onChange={(e) => setRevision(e.target.value)}
                    />
                  </label>
                  <p className="website-note">
                    Uses existing repository access on the VPS and a new checkout. It never pulls
                    into your development directory or pushes changes. HTTPS credentials in URLs are
                    rejected. Preparing a Git preview creates an isolated source checkout on the
                    server.
                  </p>
                </>
              )}
              {method === 'partial' && (
                <>
                  <div className="website-inline-actions">
                    <button type="button" disabled={busy} onClick={() => void scanDiffForPatch()}>
                      Scan diff to pick files
                    </button>
                    {diffCandidates.length > 0 && (
                      <small>
                        {pickedPaths.length} of {diffCandidates.length} changed files selected
                      </small>
                    )}
                  </div>
                  {diffCandidates.length > 0 && (
                    <div className="website-service-picker">
                      {diffCandidates.slice(0, 100).map((file) => (
                        <label className="website-checkbox" key={file}>
                          <input
                            type="checkbox"
                            checked={pickedPaths.includes(file)}
                            onChange={(e) => {
                              const next = e.target.checked
                                ? [...pickedPaths, file]
                                : pickedPaths.filter((p) => p !== file)
                              setPickedPaths(next)
                              setPaths(next.join('\n'))
                            }}
                          />
                          <code>{file}</code>
                        </label>
                      ))}
                    </div>
                  )}
                  <label>
                    Relative files/directories to include
                    <textarea
                      disabled={busy}
                      rows={3}
                      placeholder={'src/frontend\npublic/assets'}
                      value={paths}
                      onChange={(e) => setPaths(e.target.value)}
                    />
                  </label>
                </>
              )}
            </>
          )}
          <p className="website-note">
            A verified application backup is required before activation. Environment files,
            persistent data, certificates, shared routing and unselected services stay in place. ZIP
            archives with one top-level folder use that folder as the source root.
          </p>
          <div className="modal-actions">
            <button disabled={busy} onClick={close}>
              Cancel
            </button>
            <button className="primary" disabled={busy} onClick={() => void inspect()}>
              {busy ? 'Inspecting source and runtime…' : 'Inspect deployment'}
            </button>
          </div>
        </div>
      ) : (
        <div className="website-preview">
          <div className="website-preview-summary">
            <strong>
              {preview.fileCount.toLocaleString()} files · {bytes(preview.bytes)}
              {preview.noChanges ? ' · No changes' : ''}
            </strong>
            <span>
              {preview.services.length
                ? `Rebuild/recreate: ${preview.services.join(', ')}`
                : 'Publish static assets'}{' '}
              · {bytes(preview.freeBytes)} free
              {preview.capacity?.freeInodes !== undefined
                ? ` · ${preview.capacity.freeInodes.toLocaleString()} free inodes`
                : ''}
            </span>
          </div>

          {preview.noChanges && (
            <div className="website-inline-actions">
              <p className="website-note">
                <strong>No changes:</strong> The source manifest matches the active release.
              </p>
              <button
                disabled={busy}
                onClick={() => {
                  setMethod('rebuild')
                  void inspect('rebuild')
                }}
              >
                Switch to Rebuild
              </button>
            </div>
          )}

          {preview.composeScope && preview.composeScope.availableServices.length > 0 && (
            <div className="website-service-picker">
              <strong>Compose services for this deployment</strong>
              {preview.composeScope.uncertain && (
                <p className="website-note">
                  <strong>Decision required:</strong> {preview.composeScope.uncertainReason}
                </p>
              )}
              {preview.composeScope.databaseReadiness && (
                <p className="website-note">{preview.composeScope.databaseReadiness.detail}</p>
              )}
              <div className="website-inline-actions">
                {preview.composeScope.availableServices.map((svc) => {
                  const checked = (
                    selectedServices ?? preview.composeScope!.selectedServices
                  ).includes(svc)
                  return (
                    <label className="website-checkbox" key={svc}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={busy}
                        onChange={(e) => {
                          const current = selectedServices ?? preview.composeScope!.selectedServices
                          const next = e.target.checked
                            ? [...new Set([...current, svc])]
                            : current.filter((s) => s !== svc)
                          setSelectedServices(next)
                        }}
                      />
                      {svc}
                      {preview.composeScope!.suggestedServices.includes(svc) ? ' (suggested)' : ''}
                    </label>
                  )
                })}
                <button
                  type="button"
                  disabled={busy || !selectedServices?.length}
                  onClick={() => void inspect(method, selectedServices)}
                >
                  Confirm service selection
                </button>
              </div>
            </div>
          )}

          <div className="website-diff-grid">
            {(['added', 'changed', 'removed'] as const).map((key) => (
              <details key={key}>
                <summary>
                  {key[0].toUpperCase() + key.slice(1)} · {preview.changes[key].length}
                </summary>
                <ul>
                  {preview.changes[key].slice(0, 200).map((path) => (
                    <li key={path}>{path}</li>
                  ))}
                </ul>
                {preview.changes[key].length > 200 && <p>First 200 paths shown.</p>}
              </details>
            ))}
          </div>

          {!!preview.changes.permissionChanged?.length && (
            <details>
              <summary>
                Permission-only changes · {preview.changes.permissionChanged.length}
              </summary>
              <ul>
                {preview.changes.permissionChanged.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </details>
          )}

          {!!preview.changes.retainedAssets?.length && (
            <details>
              <summary>
                Retained hashed previous assets (compatibility window) ·{' '}
                {preview.changes.retainedAssets.length}
              </summary>
              <ul>
                {preview.changes.retainedAssets.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </details>
          )}

          <details>
            <summary>Protected resources · {preview.protected.length}</summary>
            <ul>
              {preview.protected.map((path) => (
                <li key={path}>{path}</li>
              ))}
            </ul>
          </details>

          {preview.recoveryPlan && (
            <p className="website-note">
              <strong>Recovery:</strong> {preview.recoveryPlan}
            </p>
          )}

          {preview.warnings.map((w) => (
            <p className="website-note" key={w}>
              {w}
            </p>
          ))}
          {!!preview.blocked.length && (
            <div className="website-blockers" role="alert">
              <strong>Deployment blocked</strong>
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
            I reviewed the source/startup code and confirm this update performs no database
            migration. I understand application rollback does not restore databases or media.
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
              onClick={() => {
                setBusy(true)
                setError('')
                void rpc('websites.deploy', { sessionId, token: preview.token, acknowledged: ack })
                  .then((id) => {
                    if (id) onStarted()
                  })
                  .catch((e) => setError(errorText(e)))
                  .finally(() => setBusy(false))
              }}
            >
              {busy ? 'Waiting for confirmation…' : 'Back up & deploy'}
            </button>
          </div>
        </div>
      )}
      {error && <ErrorMessage error={error} />}
    </Modal>
  )
}

export function Websites({
  session,
  active,
  openFolder,
  openTerminal,
  openEditor,
  request,
}: {
  session: ServerSession
  active: boolean
  openFolder: (path: string) => void
  openTerminal: (path: string) => void
  openEditor: (path: string) => void
  request?: { id: string; websiteId?: string; sourcePath?: string; openUpdate?: boolean }
}) {
  const sessionId = session.id,
    client = useQueryClient()
  const [sudo, setSudo] = useState(false),
    elevation: Elevation = sudo ? 'sudo' : 'none'
  const [search, setSearch] = useState(''),
    [statusFilter, setStatusFilter] = useState('all'),
    [technologyFilter, setTechnologyFilter] = useState('all'),
    [deploymentFilter, setDeploymentFilter] = useState('all')
  const [selected, setSelected] = useState<string>(),
    [tab, setTab] = useState<'overview' | 'logs' | 'history' | 'configuration'>('overview')
  const [form, setForm] = useState<{ site?: WebsiteView }>(),
    [update, setUpdate] = useState<{ site: WebsiteView; sourcePath?: string }>(),
    [restore, setRestore] = useState<DeploymentHistory>(),
    [restoreAck, setRestoreAck] = useState(false)
  const [operations, setOperations] = useState<Record<string, DeploymentProgress>>({}),
    [manualHealth, setHealth] = useState<Record<string, HealthResult>>({}),
    [manualReadiness, setReadiness] = useState<Record<string, ReadinessReport>>({}),
    [reconciled, setReconciled] = useState<ReconciliationResult>()
  const [error, setError] = useState(''),
    [notice, setNotice] = useState(''),
    [busy, setBusy] = useState(false),
    [liveLogs, setLiveLogs] = useState(false)
  const [historyLog, setHistoryLog] = useState<DeploymentHistory>()
  const query = useQuery({
    queryKey: ['websites', sessionId],
    queryFn: () => rpc('websites.discover', { sessionId }),
    enabled: active,
  })
  const [handledRequest, setHandledRequest] = useState<string>()
  const allSites = query.data?.websites ?? []
  if (request && request.id !== handledRequest && (!request.openUpdate || allSites.length > 0)) {
    setHandledRequest(request.id)
    if (request.websiteId) setSelected(request.websiteId)
    if (request.openUpdate && request.websiteId) {
      const target = allSites.find((s) => s.id === request.websiteId)
      if (target) setUpdate({ site: target, sourcePath: request.sourcePath })
    }
  }
  const site = allSites.find((s) => s.id === selected) ?? allSites[0]
  const registered = !!site?.record
  const staticSite =
    site?.record?.config.strategy === 'static' || site?.technology === 'Static assets'
  const healthQuery = useQuery({
    queryKey: ['website-health', sessionId, site?.id],
    queryFn: () => rpc('websites.health', { sessionId, websiteId: site!.id }),
    enabled: active && registered,
    staleTime: 60000,
  })
  const health =
    site && healthQuery.data ? { [site.id]: healthQuery.data, ...manualHealth } : manualHealth
  const readiness = site ? (manualReadiness[site.id] ?? site.readiness) : undefined
  const operation = Object.values(operations)
    .filter((o) => o.websiteId === site?.id)
    .at(-1)
  const running = operation?.state === 'running'
  const history = useQuery({
    queryKey: ['website-history', sessionId, site?.id],
    queryFn: () => rpc('websites.history', { sessionId, websiteId: site!.id }),
    enabled: active && registered && tab === 'history',
  })
  const logs = useQuery({
    queryKey: ['website-logs', sessionId, site?.id, elevation],
    queryFn: () => rpc('websites.logs', { sessionId, websiteId: site!.id, elevation }),
    enabled: active && registered && tab === 'logs',
    refetchInterval: active && liveLogs && tab === 'logs' ? 3000 : false,
  })
  useEffect(() => {
    if (!active) return
    let cancelled = false
    void rpc('websites.operations', { sessionId })
      .then((items) => {
        if (!cancelled)
          setOperations((old) => ({ ...old, ...Object.fromEntries(items.map((i) => [i.id, i])) }))
      })
      .catch((e) => {
        if (!cancelled) setError(errorText(e))
      })
    return () => {
      cancelled = true
    }
  }, [active, sessionId])
  useEffect(
    () =>
      window.vps.onEvent((event) => {
        if (event.type !== 'website-deployment' || event.operation.sessionId !== sessionId) return
        setOperations((old) => ({ ...old, [event.operation.id]: event.operation }))
        if (event.operation.state !== 'running') {
          void client.invalidateQueries({ queryKey: ['website-history', sessionId] })
          void client.invalidateQueries({ queryKey: ['websites', sessionId] })
        }
      }),
    [client, sessionId],
  )
  const act = async (action: () => Promise<unknown>) => {
    setBusy(true)
    setError('')
    setNotice('')
    try {
      await action()
    } catch (e) {
      setError(errorText(e))
    } finally {
      setBusy(false)
    }
  }
  const visible = allSites.filter(
    (s) =>
      `${s.name} ${s.domain} ${s.aliases.join(' ')} ${s.technology}`
        .toLowerCase()
        .includes(search.toLowerCase()) &&
      (statusFilter === 'all' || runtimeState(s) === statusFilter) &&
      (technologyFilter === 'all' || s.technology === technologyFilter) &&
      (deploymentFilter === 'all' || (s.record?.config.strategy ?? 'import') === deploymentFilter),
  )
  return (
    <div className="websites-page">
      <PageHeading
        title="Websites & Deployments"
        eyebrow="HOSTED ON THIS SERVER"
        description={`${session.profile.displayName || session.profile.host} · ${session.profile.username}@${session.profile.host}`}
      >
        <button disabled={query.isFetching || busy} onClick={() => void query.refetch()}>
          <RefreshCw size={15} />
          Discover
        </button>
        <button className="primary" onClick={() => setForm({})}>
          <Plus size={15} />
          Import website
        </button>
      </PageHeading>
      <div className="website-controls">
        <label className="website-search">
          <Search size={15} />
          <input
            aria-label="Search websites"
            value={search}
            placeholder="Search domains and websites…"
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <select
          aria-label="Filter runtime status"
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
        >
          <option value="all">All runtime states</option>
          {['running', 'stopped', 'mixed', 'unknown'].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <select
          aria-label="Filter website technology"
          value={technologyFilter}
          onChange={(e) => setTechnologyFilter(e.target.value)}
        >
          <option value="all">All technologies</option>
          {[...new Set(allSites.map((s) => s.technology))].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <select
          aria-label="Filter deployment adapter"
          value={deploymentFilter}
          onChange={(e) => setDeploymentFilter(e.target.value)}
        >
          <option value="all">All deployment types</option>
          <option value="compose">Docker Compose</option>
          <option value="static">Static assets</option>
          <option value="manual">Manual runtime</option>
          <option value="import">Import required</option>
        </select>
      </div>
      <div className="website-tools">
        <label className="website-checkbox">
          <input
            type="checkbox"
            checked={query.data?.discoverySudo ?? false}
            disabled={busy || query.isFetching || !query.data}
            onChange={(event) => {
              const enabled = event.currentTarget.checked
              void act(async () => {
                try {
                  await rpc('websites.setDiscoverySudo', { sessionId, enabled })
                } finally {
                  await client.invalidateQueries({ queryKey: ['websites'] })
                }
              })
            }}
          />
          Allow existing sudo for discovery on this server
        </label>
        <label className="website-checkbox">
          <input type="checkbox" checked={sudo} onChange={(e) => setSudo(e.target.checked)} />
          Use existing sudo for website actions
        </label>
        <button
          disabled={busy}
          onClick={() =>
            void act(async () =>
              setNotice(await rpc('websites.nginx', { sessionId, elevation, reload: false })),
            )
          }
        >
          Test Nginx
        </button>
        <button
          disabled={busy}
          onClick={() =>
            void act(async () =>
              setNotice(await rpc('websites.nginx', { sessionId, elevation, reload: true })),
            )
          }
        >
          Reload Nginx…
        </button>
      </div>
      {(error || query.error) && <ErrorMessage error={error || errorText(query.error)} />}
      {notice && (
        <p role="status" className="website-note">
          {notice}
        </p>
      )}
      {!!query.data?.warnings.length && (
        <details className="website-discovery-warnings">
          <summary>Discovery notes · {query.data.warnings.length}</summary>
          <ul>
            {query.data.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </details>
      )}
      {query.isLoading ? (
        <Loading label="Reading hosting configuration…" />
      ) : !allSites.length ? (
        <Empty title="No websites discovered">
          Import an existing project directory, or check Nginx/Docker access. Discovery never
          changes hosted services.
        </Empty>
      ) : (
        <div className="website-workspace">
          <nav className="website-list" aria-label="Hosted websites">
            {visible.map((s) => (
              <button
                key={s.id}
                className={site?.id === s.id ? 'selected' : ''}
                aria-pressed={site?.id === s.id}
                onClick={() => {
                  setSelected(s.id)
                  setHistoryLog(undefined)
                  setTab('overview')
                }}
              >
                <span className={`website-state ${runtimeState(s)}`} />
                <span>
                  <strong>{s.name}</strong>
                  <span>{s.domain || 'Domain not identified'}</span>
                  <small>
                    {s.technology} ·{' '}
                    {s.support === 'import'
                      ? s.detectedImport?.revision
                        ? 'Verified settings'
                        : 'Review required'
                      : s.support === 'partial'
                        ? 'Inspection only'
                        : s.record?.config.strategy}
                  </small>
                </span>
              </button>
            ))}
            {!visible.length && <p className="website-note">No websites match these filters.</p>}
          </nav>
          {site && (
            <section className="website-details" aria-label="Website details">
              <header>
                <div>
                  <h2>
                    <Globe size={21} />
                    {site.name}
                  </h2>
                  <p>
                    {site.domain || 'No domain mapping'}
                    {site.aliases.length ? ` · ${site.aliases.join(', ')}` : ''}
                  </p>
                </div>
                <button
                  disabled={!site.domain}
                  onClick={() =>
                    void act(() =>
                      rpc('shell.openExternal', {
                        url:
                          site.record?.config.publicUrl ??
                          `${site.https ? 'https' : 'http'}://${site.domain}`,
                      }),
                    )
                  }
                >
                  <ExternalLink size={14} />
                  Open website
                </button>
              </header>
              <div className="website-actions">
                <button
                  className="primary"
                  disabled={
                    (!registered && !site.detectedImport?.revision) ||
                    site.record?.config.strategy === 'manual' ||
                    running ||
                    busy
                  }
                  onClick={() => setUpdate({ site })}
                >
                  <Upload size={14} />
                  Update website
                </button>
                <button onClick={() => setForm({ site })}>Configure website</button>
                <button
                  disabled={!site.projectPath}
                  onClick={() => site.projectPath && openFolder(site.projectPath)}
                >
                  <FolderOpen size={14} />
                  Files
                </button>
                <button
                  disabled={!site.projectPath}
                  onClick={() => site.projectPath && openTerminal(site.projectPath)}
                >
                  <Terminal size={14} />
                  Terminal
                </button>
                <button
                  disabled={
                    !registered || running || busy || site.record?.config.strategy !== 'compose'
                  }
                  onClick={() =>
                    void act(async () => {
                      await rpc('websites.restart', { sessionId, websiteId: site.id, elevation })
                      await query.refetch()
                    })
                  }
                >
                  <RotateCcw size={14} />
                  Restart…
                </button>
              </div>
              {!registered && (
                <p className="website-note">
                  {site.detectedImport?.revision
                    ? 'Review the detected settings when you start your first update.'
                    : (site.discoveryIssue ??
                      (site.projectPath
                        ? 'Configure this website to save its deployment mapping.'
                        : 'Deployment source not identified — Import or configure website.'))}
                </p>
              )}
              <nav className="website-tabs" aria-label="Website detail tabs">
                {(['overview', 'logs', 'history', 'configuration'] as const).map((t) => (
                  <button key={t} aria-pressed={tab === t} onClick={() => setTab(t)}>
                    {t === 'history' ? 'Deployment history' : t[0].toUpperCase() + t.slice(1)}
                  </button>
                ))}
              </nav>
              {tab === 'overview' && (
                <>
                  <dl className="website-facts">
                    <div>
                      <dt>Runtime process</dt>
                      <dd>{staticSite ? 'Nginx serves static files' : runtimeState(site)}</dd>
                    </div>
                    <div>
                      <dt>Hosting method</dt>
                      <dd>
                        {site.technology} / {site.webServer}
                      </dd>
                    </div>
                    <div>
                      <dt>Application health</dt>
                      <dd>
                        {health[site.id]?.state || 'Not checked'}
                        {health[site.id]?.code ? ` · HTTP ${health[site.id].code}` : ''}
                      </dd>
                    </div>
                    {readiness && (
                      <div>
                        <dt>Public readiness</dt>
                        <dd>
                          <span className={`readiness-badge ${readiness.state}`}>
                            {readinessLabel(readiness.state)}
                          </span>
                        </dd>
                      </div>
                    )}
                    <div>
                      <dt>HTTPS configuration</dt>
                      <dd>
                        {site.https ? 'Configured' : 'Not detected'}
                        {site.certificate?.expires
                          ? ` · Certificate expires ${date(site.certificate.expires)}`
                          : ''}
                      </dd>
                    </div>
                    <div className="website-wide">
                      <dt>Deployment directory</dt>
                      <dd>{site.projectPath || 'Not identified'}</dd>
                    </div>
                    <div className="website-wide">
                      <dt>Active versioned source</dt>
                      <dd>
                        {site.record?.activeRelease || 'No managed release yet'}
                        {site.record?.activeRelease && (
                          <button onClick={() => openFolder(site.record!.activeRelease!)}>
                            Open release files
                          </button>
                        )}
                      </dd>
                    </div>
                    <div className="website-wide">
                      <dt>Last known deployment</dt>
                      <dd>{date(site.lastDeployment)}</dd>
                    </div>
                  </dl>
                  <div className="website-inline-actions">
                    <button
                      disabled={!registered || busy}
                      onClick={() =>
                        void act(async () => {
                          const result = await rpc('websites.health', {
                            sessionId,
                            websiteId: site.id,
                          })
                          setHealth((old) => ({ ...old, [site.id]: result }))
                        })
                      }
                    >
                      <Activity size={14} />
                      Check application health
                    </button>
                    {registered && (
                      <button
                        disabled={busy}
                        onClick={() =>
                          void act(async () => {
                            const report = await rpc('websites.checkReadiness', {
                              sessionId,
                              websiteId: site.id,
                              elevation,
                              attemptAcme: false,
                            })
                            setReadiness((old) => ({ ...old, [site.id]: report }))
                            setNotice(report.summary)
                          })
                        }
                      >
                        <RefreshCw size={14} />
                        Check again
                      </button>
                    )}
                    {health[site.id] && <small>{health[site.id].detail}</small>}
                  </div>
                  {reconciled && reconciled.websiteId === site.id && (
                    <div className="website-progress-summary" role="status">
                      <p>
                        <strong>Reconciliation:</strong> {reconciled.summary}
                      </p>
                      <p>
                        <strong>Next action:</strong> {reconciled.nextAction}
                      </p>
                    </div>
                  )}
                  {!staticSite && (
                    <>
                      <p className="website-note">
                        Application health and HTTPS routing are checked separately from container
                        state.
                      </p>
                      <h3>Associated services</h3>
                    </>
                  )}
                  {site.services.length ? (
                    <table className="website-services">
                      <thead>
                        <tr>
                          <th>Service</th>
                          <th>Runtime</th>
                          <th>Container health</th>
                          <th>Published ports</th>
                        </tr>
                      </thead>
                      <tbody>
                        {site.services.map((s) => (
                          <tr key={s.name}>
                            <td>{s.name}</td>
                            <td>{s.state}</td>
                            <td>{s.health || 'No health check'}</td>
                            <td>{s.ports.join(', ') || 'None'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : !staticSite ? (
                    <p className="website-note">
                      No application process was reliably associated. Import a verified runtime
                      mapping.
                    </p>
                  ) : null}
                </>
              )}
              {tab === 'configuration' && (
                <>
                  <dl className="website-facts">
                    <div>
                      <dt>Server</dt>
                      <dd>{session.profile.host}</dd>
                    </div>
                    <div>
                      <dt>Deployment support</dt>
                      <dd>{site.support}</dd>
                    </div>
                    <div className="website-wide">
                      <dt>Document root / reverse proxy</dt>
                      <dd>{site.documentRoot || site.upstream || 'Not identified'}</dd>
                    </div>
                    <div className="website-wide">
                      <dt>Nginx configuration</dt>
                      <dd>{site.configPath || 'Not identified'}</dd>
                    </div>
                    <div>
                      <dt>Certificate issuer</dt>
                      <dd>{site.certificate?.issuer || 'Unknown / permission restricted'}</dd>
                    </div>
                    <div>
                      <dt>Backup policy</dt>
                      <dd>
                        Verified application snapshot before every activation; persistent data
                        excluded
                      </dd>
                    </div>
                  </dl>
                  {site.configPath && (
                    <button onClick={() => openEditor(site.configPath!)}>
                      Inspect Nginx configuration
                    </button>
                  )}
                  {site.record && (
                    <pre className="website-config">
                      {JSON.stringify(site.record.config, null, 2)}
                    </pre>
                  )}
                  <p className="website-note">
                    Raw Compose environments, certificate keys and production credentials are not
                    displayed. Database/media backups and standalone Node.js, Java, PHP, Apache and
                    Caddy deployment adapters require manual administration.
                  </p>
                </>
              )}
              {tab === 'logs' && (
                <>
                  <div className="website-inline-actions">
                    <label className="website-checkbox">
                      <input
                        type="checkbox"
                        checked={liveLogs}
                        onChange={(e) => setLiveLogs(e.target.checked)}
                      />
                      Refresh application logs every 3 seconds
                    </label>
                    <button
                      disabled={!registered || logs.isFetching}
                      onClick={() => void logs.refetch()}
                    >
                      Refresh logs
                    </button>
                  </div>
                  {logs.error && <ErrorMessage error={errorText(logs.error)} />}
                  <pre className="website-log" aria-label="Application logs">
                    {logs.isLoading
                      ? 'Loading logs…'
                      : logs.data || 'Import a Compose website to view application logs.'}
                  </pre>
                  <p className="website-note">
                    Output is bounded and known environment values are redacted. Avoid printing
                    credentials in application/build code.
                  </p>
                </>
              )}
              {tab === 'history' && (
                <>
                  {history.error && <ErrorMessage error={errorText(history.error)} />}
                  {history.isLoading ? (
                    <Loading />
                  ) : !history.data?.length ? (
                    <p className="website-note">
                      No deployment history for this registered website.
                    </p>
                  ) : (
                    <div className="website-history">
                      {[...history.data].reverse().map((h) => (
                        <article key={h.id}>
                          <div>
                            <strong>
                              {h.action === 'restore' ? 'Application restore' : 'Deployment'} ·{' '}
                              {h.status}
                            </strong>
                            <small>
                              {date(h.startedAt)} · Backup{' '}
                              {h.backupVerified
                                ? `verified · ${bytes(h.backupBytes)}`
                                : 'unavailable'}
                            </small>
                            <details>
                              <summary>Application backup details</summary>
                              <small>
                                ID: {h.id}
                                <br />
                                Source: {h.backupPath || 'Not available'}
                                <br />
                                Includes application source and{' '}
                                {Object.keys(h.previousImages).length} retained service images.
                                Excludes databases, media, environment variables and certificates.
                              </small>
                            </details>
                            <p>{h.message}</p>
                          </div>
                          <button onClick={() => setHistoryLog(h)}>Deployment logs</button>
                          <button
                            disabled={!h.backupVerified || running || busy}
                            onClick={() => {
                              setRestore(h)
                              setRestoreAck(false)
                            }}
                          >
                            Restore previous version…
                          </button>
                        </article>
                      ))}
                    </div>
                  )}
                  {historyLog && (
                    <pre className="website-log" aria-label="Historical deployment logs">
                      {historyLog.log.join('\n') || historyLog.message}
                    </pre>
                  )}
                </>
              )}
              {operation && (
                <DeploymentProgressView
                  operation={operation}
                  busy={busy}
                  onCancel={() =>
                    void act(() => rpc('websites.cancel', { sessionId, operationId: operation.id }))
                  }
                  onRetry={() => setUpdate({ site })}
                  onCheckAgain={() =>
                    void act(async () => {
                      const report = await rpc('websites.checkReadiness', {
                        sessionId,
                        websiteId: site.id,
                        elevation,
                        attemptAcme: false,
                      })
                      setReadiness((old) => ({ ...old, [site.id]: report }))
                      setNotice(report.summary)
                    })
                  }
                  onIssueAcme={() =>
                    void act(async () => {
                      const report = await rpc('websites.checkReadiness', {
                        sessionId,
                        websiteId: site.id,
                        elevation,
                        attemptAcme: true,
                      })
                      setReadiness((old) => ({ ...old, [site.id]: report }))
                      setNotice(report.summary)
                    })
                  }
                  onOpenWebsite={(url) => void act(() => rpc('shell.openExternal', { url }))}
                  onReconcile={() =>
                    void act(async () => {
                      const res = await rpc('websites.reconcile', {
                        sessionId,
                        websiteId: site.id,
                        elevation,
                      })
                      setReconciled(res)
                      setNotice(res.summary)
                      await query.refetch()
                      await client.invalidateQueries({ queryKey: ['website-history', sessionId] })
                    })
                  }
                  onReviewRecovery={() => setTab('history')}
                />
              )}
            </section>
          )}
        </div>
      )}
      {form && (
        <WebsiteForm
          key={form.site?.id || 'new'}
          site={form.site}
          sessionId={sessionId}
          onClose={() => setForm(undefined)}
          onSaved={(id) => {
            setForm(undefined)
            setSelected(id)
            void client.invalidateQueries({ queryKey: ['websites', sessionId] })
          }}
        />
      )}
      {update?.site.record && (
        <UpdateWizard
          key={`${sessionId}:${update.site.id}`}
          site={update.site}
          sessionId={sessionId}
          elevation={elevation}
          dockerElevation={query.data?.dockerElevation}
          initialRemotePath={update.sourcePath}
          onClose={() => setUpdate(undefined)}
          onStarted={() => {
            setUpdate(undefined)
            setTab('history')
            void client.invalidateQueries({ queryKey: ['website-history', sessionId] })
          }}
        />
      )}
      {update && !update.site.record && (
        <DetectedWebsiteReview
          site={update.site}
          sessionId={sessionId}
          onClose={() => setUpdate(undefined)}
          onSaved={(record) => {
            setSelected(record.id)
            setUpdate({
              ...update,
              site: {
                ...update.site,
                id: record.id,
                record,
                projectPath: record.config.projectPath,
              },
            })
            void client.invalidateQueries({ queryKey: ['websites', sessionId] })
          }}
        />
      )}
      {restore && site && (
        <Modal
          title="Restore application backup"
          description={`${site.name} · ${date(restore.startedAt)}`}
          onClose={() => {
            if (!busy) setRestore(undefined)
          }}
        >
          <p>
            This restores only application source/images. Current databases, media, environment
            variables and certificates are not restored. Older code may be incompatible with the
            current database schema.
          </p>
          <label className="website-checkbox">
            <input
              type="checkbox"
              checked={restoreAck}
              disabled={busy}
              onChange={(e) => setRestoreAck(e.target.checked)}
            />
            I reviewed database compatibility and understand this is an application-only restore.
          </label>
          <div className="modal-actions">
            <button disabled={busy} onClick={() => setRestore(undefined)}>
              Cancel
            </button>
            <button
              className="primary"
              disabled={!restoreAck || busy}
              onClick={() =>
                void act(async () => {
                  const id = await rpc('websites.restore', {
                    sessionId,
                    websiteId: site.id,
                    historyId: restore.id,
                    elevation,
                    acknowledged: true,
                  })
                  if (id) setRestore(undefined)
                })
              }
            >
              Verify backup & restore…
            </button>
          </div>
          {error && <ErrorMessage error={error} />}
        </Modal>
      )}
    </div>
  )
}
