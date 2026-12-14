import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { AppError, mapError } from '../../domain/errors/app-error'
import { quotePosix as q } from '../../domain/filesystem/policy'
import {
  childPath,
  compareFiles,
  DEFAULT_RETAINED_ASSET_HOURS,
  deploymentPath,
  detectPathTypeConflicts,
  detectPermissionChanges,
  hash,
  isMigrationPath,
  isProtected,
  manifestHash,
  redactLog,
  resolveRelativeSitePath,
  safeGitUrl,
  websiteSlug,
  DeploymentLogSanitizer,
} from '../../domain/websites/policy'
import {
  publishRequestSchema,
  websiteInputSchema,
  type ComposeScopePreview,
  type DeploymentCheckpoint,
  type DeploymentHistory,
  type DeploymentPreview,
  type DeploymentProgress,
  type DeploymentStep,
  type DnsRecordGuidance,
  type Elevation,
  type FileEntry,
  type FolderInspection,
  type HealthResult,
  type ManagedResource,
  type PublishRequest,
  type ReadinessReport,
  type ReconciliationResult,
  type RetainedAsset,
  type UpdateMethod,
  type UpdateSource,
  type WebsiteInput,
  type WebsiteIssue,
  type WebsiteRecord,
} from '../../domain/websites/types'
import type { TransferJob } from '../../domain/transfers/types'
import { WebsiteRepository } from '../../infrastructure/persistence/websites'
import type { SettingsRepository } from '../../infrastructure/persistence/store'
import {
  ProjectIO,
  cleanSource,
  unzipSource,
  type Manifest,
  type ProjectSource,
} from '../../infrastructure/websites/project-io'
import {
  buildOverride,
  composeFingerprint,
  composeProtectedPaths,
  composeSecrets,
  findComposeDatabaseServices,
  inspectCompose,
  inspectFirstPublishCompose,
  parseComposeModel,
  runtimeMountBlockers,
  suggestComposeServices,
  type ComposeModel,
} from '../../infrastructure/websites/compose'
import {
  certInspectCommand,
  composeAction,
  diskAndInodeCommand,
  docker,
  dockerStorageCommand,
  ensureManagedReleaseRootCommand,
  gitCloneCommand,
  healthCommand,
  nginxReloadCommand,
  nginxTestCommand,
  serverInspectEnvironmentCommand,
} from '../../infrastructure/commands/websites'
import {
  detectNginxDomainConflicts,
  detectNginxTestWarnings,
  nginxManagedPaths,
} from '../../infrastructure/websites/nginx'
import { validateStaticReleaseSet } from '../../infrastructure/websites/static-assets'
import {
  applyApprovedDnsRecords,
  defaultDnsLookup,
  defaultExternalFetcher,
  inspectDnsTargets,
  isPrivateIpv4,
  isPrivateIpv6,
  parseCertificateOutput,
  verifyWebsiteReadiness,
  type DnsLookup,
  type ExternalFetcher,
} from '../../infrastructure/websites/readiness'
import { sftpCall } from '../../infrastructure/sftp/remote-fs'
import type { SessionManager } from '../connection/session-manager'
import type { Confirm } from '../filesystem/file-operations'
import type { AppEvent } from '../../shared/contracts/api'
import { WebsiteDiscovery, type ContainerInfo } from './discovery'
import { websiteAdapter } from './adapters'
import { NginxPublisher, type NginxApplyResult } from './nginx-publisher'
import {
  inspectDeployFolder,
  parseEnvironmentOutput,
  summarizeFolderTransfers,
} from './folder-inspector'

interface Plan {
  kind: 'update' | 'publish'
  sessionId: string
  record: WebsiteRecord
  source: ProjectSource
  baseline: ProjectSource
  current: Manifest
  incoming: Manifest
  preview: DeploymentPreview
  elevation: Elevation
  model?: ComposeModel
  configHash: string
  containers: ContainerInfo[]
  restore?: DeploymentHistory
  protectedPaths: string[]
  selectedPaths: string[]
  selectedServices: string[]
  retainedAssets: RetainedAsset[]
  requiredAssets: string[]
  expectedIndexHash?: string
  publishRequest?: PublishRequest
  approvedDnsRecords?: DnsRecordGuidance[]
}
interface Running {
  progress: DeploymentProgress
  controller: AbortController
  lock: string
  interrupted?: boolean
  lastEmitted?: number
  lastStage?: string
}
export interface WebsiteManagerOptions {
  getTransfers?: () => TransferJob[]
  dns?: DnsLookup
  external?: ExternalFetcher
  discoverySettings?: Pick<
    SettingsRepository,
    'allowsWebsiteDiscoverySudo' | 'setWebsiteDiscoverySudo'
  >
}

function createSteps(isPublish: boolean): DeploymentStep[] {
  return [
    { id: 'inspect', label: 'Inspecting files', status: 'pending' },
    {
      id: 'backup',
      label: 'Saving the current version',
      status: isPublish ? 'skipped' : 'pending',
    },
    { id: 'stage', label: 'Preparing the release', status: 'pending' },
    { id: 'config', label: 'Checking configuration', status: 'pending' },
    { id: 'publish', label: 'Publishing', status: 'pending' },
    { id: 'verify', label: 'Verifying the website', status: 'pending' },
  ]
}

function historyToProgress(
  sessionId: string,
  h: DeploymentHistory,
  websiteUrl?: string,
): DeploymentProgress {
  return {
    id: h.id,
    sessionId,
    websiteId: h.websiteId,
    action: h.action,
    state: h.status,
    stage: h.steps?.find((s) => s.status === 'running' || s.status === 'failed')?.label ?? h.status,
    startedAt: h.startedAt,
    finishedAt: h.endedAt,
    transferred: h.backupBytes,
    total: h.backupBytes,
    log: h.log,
    cancellable: false,
    steps: h.steps,
    issueCode: h.issueCode,
    lastVerifiedState: h.lastVerifiedState,
    nextAction: h.nextAction,
    readiness: h.readiness,
    retryable: h.status === 'failed' || h.status === 'cancelled',
    websiteUrl,
  }
}

export class WebsiteManager {
  private io: ProjectIO
  private discovery: WebsiteDiscovery
  private nginx: NginxPublisher
  private plans = new Map<string, Plan>()
  private running = new Map<string, Running>()
  private locks = new Set<string>()
  private getTransfers: () => TransferJob[]
  private dns: DnsLookup
  private external: ExternalFetcher
  private discoverySettings?: WebsiteManagerOptions['discoverySettings']

  constructor(
    private sessions: SessionManager,
    private repository: WebsiteRepository,
    private confirm: Confirm,
    private emit: (event: AppEvent) => void,
    options: WebsiteManagerOptions = {},
  ) {
    this.io = new ProjectIO(sessions)
    this.discovery = new WebsiteDiscovery(sessions, (id) => this.io.fs(id))
    this.nginx = new NginxPublisher(sessions, this.discovery)
    this.getTransfers = options.getTransfers ?? (() => [])
    this.dns = options.dns ?? defaultDnsLookup
    this.external = options.external ?? defaultExternalFetcher()
    this.discoverySettings = options.discoverySettings
  }

  scope(id: string): string {
    const p = this.sessions.get(id).info.profile
    return JSON.stringify([p.host.toLowerCase(), p.port, p.username])
  }
  private record(id: string, websiteId: string): WebsiteRecord {
    const record = this.repository.records(this.scope(id)).find((r) => r.id === websiteId)
    if (!record)
      throw new AppError(
        'FILE_NOT_FOUND',
        'This website is not registered in this server/account workspace.',
      )
    deploymentPath(record.config.projectPath, this.sessions.get(id).info.home)
    return record
  }
  private lockKey(id: string, record: WebsiteRecord): string {
    const p = this.sessions.get(id).info.profile
    return JSON.stringify([
      p.host.toLowerCase(),
      p.port,
      record.config.compose?.project ?? record.config.projectPath,
    ])
  }
  private free(id: string, record: WebsiteRecord): void {
    if (this.locks.has(this.lockKey(id, record)))
      throw new AppError(
        'FILE_CONFLICT',
        'An operation is already running for this website or Compose project.',
      )
  }

  private discoveryIdentity(id: string): string | undefined {
    const fingerprint = this.sessions.get(id).hostFingerprint
    if (fingerprint) return hash(JSON.stringify([this.scope(id), fingerprint]))
    return undefined
  }

  private allowsDiscoverySudo(id: string): boolean {
    const identity = this.discoveryIdentity(id)
    return !!identity && !!this.discoverySettings?.allowsWebsiteDiscoverySudo(identity)
  }

  async setDiscoverySudo(id: string, enabled: boolean): Promise<void> {
    const identity = this.discoveryIdentity(id)
    if (!identity || !this.discoverySettings)
      throw new AppError(
        'INVALID_REQUEST',
        'Connect to a verified SSH host to save discovery access.',
      )
    await this.discoverySettings.setWebsiteDiscoverySudo(identity, enabled)
  }

  async discover(id: string, elevation: Elevation = 'none') {
    const scope = this.scope(id)
    const { result } = await this.discovery.discover(
      id,
      this.repository.records(scope),
      elevation,
      true,
      () => this.allowsDiscoverySudo(id),
    )
    for (const site of result.websites)
      site.lastDeployment = this.repository.history(scope, site.id).at(-1)?.endedAt
    return { ...result, discoverySudo: this.allowsDiscoverySudo(id) }
  }

  async importDiscovered(
    id: string,
    siteId: string,
    revision: string,
    elevation: Elevation = 'none',
  ) {
    const { result } = await this.discovery.discover(
      id,
      this.repository.records(this.scope(id)),
      elevation,
      siteId,
      () => this.allowsDiscoverySudo(id),
    )
    const site = result.websites.find((item) => item.id === siteId)
    const detected = site?.detectedImport
    if (!detected || detected.revision !== revision)
      throw new AppError(
        'FILE_CONFLICT',
        site?.discoveryIssue ?? 'The detected website changed. Discover again before importing it.',
      )
    return this.register(id, detected.config, undefined, detected.staticLinkTarget)
  }

  async inspectFolder(
    id: string,
    folderPath: string,
    elevation: Elevation,
  ): Promise<FolderInspection> {
    return inspectDeployFolder({
      sessionId: id,
      folderPath,
      elevation,
      records: this.repository.records(this.scope(id)),
      transferJobs: this.getTransfers(),
      sessions: this.sessions,
      io: this.io,
      discovery: this.discovery,
    })
  }

  async register(
    id: string,
    input: WebsiteInput,
    websiteId?: string,
    staticLinkTarget?: string,
  ): Promise<WebsiteRecord> {
    const config = websiteInputSchema.parse(input),
      scope = this.scope(id)
    const existing = websiteId ? this.record(id, websiteId) : undefined
    if (existing) {
      this.free(id, existing)
      if (this.plans.size && [...this.plans.values()].some((p) => p.record.id === existing.id))
        throw new AppError(
          'FILE_CONFLICT',
          'Close or discard the open deployment preview before changing this mapping.',
        )
      if (
        this.repository.history(scope, existing.id).length &&
        JSON.stringify(existing.config) !== JSON.stringify(config)
      )
        throw new AppError(
          'FILE_CONFLICT',
          'A website with deployment history cannot be remapped. Import a separate website to preserve recovery metadata.',
        )
    }
    const path = deploymentPath(config.projectPath, this.sessions.get(id).info.home),
      fs = this.io.fs(id)
    if (staticLinkTarget) {
      if (
        existing ||
        config.strategy !== 'static' ||
        !(await fs.lstat(path)).isSymbolicLink() ||
        (await fs.realpath(path)) !== staticLinkTarget ||
        (await fs.realpath(posix.dirname(path))) !== posix.dirname(path)
      )
        throw new AppError('FILE_CONFLICT', 'The live static link changed. Run Discover again.')
    } else if (!existing?.activeRelease) {
      const stat = await fs.lstat(path)
      if (!stat.isDirectory() || stat.isSymbolicLink() || (await fs.realpath(path)) !== path)
        throw new AppError(
          'INVALID_PATH',
          'Register a canonical application directory, not a link.',
        )
    }
    const allDomains = [config.domain, ...(config.aliases ?? [])]
    for (const other of this.repository.records(scope).filter((r) => r.id !== websiteId)) {
      const otherDomains = [other.config.domain, ...(other.config.aliases ?? [])]
      if (
        allDomains.some((d) => otherDomains.includes(d)) ||
        path === other.config.projectPath ||
        path.startsWith(other.config.projectPath + '/') ||
        other.config.projectPath.startsWith(path + '/') ||
        (staticLinkTarget &&
          [other.config.projectPath, other.activeRelease].some(
            (p) =>
              p &&
              (p === staticLinkTarget ||
                p.startsWith(staticLinkTarget + '/') ||
                staticLinkTarget.startsWith(p + '/')),
          ))
      )
        throw new AppError(
          'FILE_CONFLICT',
          'A registered website already uses this domain or overlapping project directory.',
        )
    }
    const now = new Date().toISOString()
    const record: WebsiteRecord = {
      ...existing,
      id: existing?.id ?? randomUUID(),
      scope,
      config: { ...config, projectPath: path },
      ...(staticLinkTarget ? { activeRelease: staticLinkTarget } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    if (existing) this.free(id, existing)
    await this.repository.saveRecord(record)
    return record
  }

  history(id: string, websiteId: string): DeploymentHistory[] {
    this.record(id, websiteId)
    return this.repository.history(this.scope(id), websiteId)
  }

  operations(id: string): DeploymentProgress[] {
    this.sessions.get(id)
    const scope = this.scope(id)
    const live = new Map<string, DeploymentProgress>()
    for (const r of this.running.values()) {
      if (r.progress.sessionId === id) live.set(r.progress.id, structuredClone(r.progress))
    }
    // Restore the latest persisted job per website so returning to Files/Websites or reconnecting preserves job state.
    const records = new Map(this.repository.records(scope).map((r) => [r.id, r]))
    const latestBySite = new Map<string, DeploymentHistory>()
    for (const h of this.repository.history(scope)) {
      latestBySite.set(h.websiteId, h)
    }
    for (const h of latestBySite.values()) {
      if (!live.has(h.id)) {
        const rec = records.get(h.websiteId)
        live.set(h.id, historyToProgress(id, h, rec?.config.publicUrl))
      }
    }
    return [...live.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt))
  }

  runningCount(): number {
    return [...this.running.values()].filter((r) => r.progress.state === 'running').length
  }

  disconnect(sessionId: string): void {
    for (const r of this.running.values())
      if (r.progress.sessionId === sessionId && r.progress.state === 'running') {
        r.interrupted = true
        r.controller.abort()
        this.report(
          r,
          'Connection lost',
          'The connection dropped while publishing. Reconnect so VPS Manager can check which release is live before continuing.',
        )
      }
  }

  dispose(): void {
    for (const r of this.running.values()) if (r.progress.cancellable) r.controller.abort()
    for (const p of this.plans.values()) void cleanSource(p.source.temporary).catch(() => {})
  }

  private storage(record: WebsiteRecord): string {
    return posix.join(posix.dirname(record.config.projectPath), `.vps-websites-${record.id}`)
  }

  private async ensureStorage(id: string, record: WebsiteRecord): Promise<string> {
    const fs = this.io.fs(id),
      root = this.storage(record)
    if (!(await fs.exists(root))) {
      await fs.ensureDirectory(posix.dirname(root))
      await fs.mkdir(root)
      await sftpCall<void>((cb) =>
        fs.sftp.chmod(root, record.config.strategy === 'static' ? 0o755 : 0o700, (e) =>
          cb(e, undefined),
        ),
      )
      await this.io.writeJson(id, childPath(root, 'owner.json'), { websiteId: record.id })
    }
    if (
      (await fs.realpath(root)) !== root ||
      (await fs.lstat(root)).isSymbolicLink() ||
      JSON.parse((await fs.text(childPath(root, 'owner.json'))).content).websiteId !== record.id
    )
      throw new AppError(
        'INVALID_PATH',
        'Website release storage is not owned by this registration.',
      )
    for (const part of ['releases', 'backups', 'checkpoints'])
      await fs.ensureDirectory(childPath(root, part))
    await sftpCall<void>((cb) =>
      fs.sftp.chmod(childPath(root, 'backups'), 0o700, (e) => cb(e, undefined)),
    )
    await sftpCall<void>((cb) =>
      fs.sftp.chmod(childPath(root, 'checkpoints'), 0o700, (e) => cb(e, undefined)),
    )
    return root
  }

  private async checkCapacity(
    id: string,
    targetDir: string,
    requiredBytes: number,
    requiredInodes: number,
    strategy: WebsiteInput['strategy'],
    elevation: Elevation,
  ): Promise<{
    freeBytes: number
    freeInodes?: number
    dockerFreeBytes?: number
    issues: WebsiteIssue[]
  }> {
    const issues: WebsiteIssue[] = []
    let freeBytes = NaN
    let freeInodes: number | undefined
    try {
      const raw = await this.sessions.exec(id, diskAndInodeCommand(targetDir), 15000)
      const bytesMatch = /^BYTES=(\d+)$/m.exec(raw)
      const inodesMatch = /^INODES=(\d+)$/m.exec(raw)
      if (bytesMatch) freeBytes = Number(bytesMatch[1])
      if (inodesMatch) freeInodes = Number(inodesMatch[1])
    } catch {
      /* Fallback to basic df -B1 for minimal environments / fixtures. */
    }
    if (!Number.isSafeInteger(freeBytes)) {
      try {
        freeBytes = Number(
          (
            await this.sessions.exec(id, `df -B1 --output=avail -- ${q(targetDir)} | tail -n 1`)
          ).trim(),
        )
      } catch {
        freeBytes = NaN
      }
    }
    if (!Number.isSafeInteger(freeBytes) || freeBytes < requiredBytes) {
      issues.push({
        code: 'DISK_OR_QUOTA_EXCEEDED',
        severity: 'blocker',
        resource: targetDir,
        message: 'Insufficient or unknown free storage for backup and release staging.',
        action: 'Free disk space or clean old releases on the target filesystem before deploying.',
      })
    }
    if (freeInodes !== undefined && freeInodes < requiredInodes) {
      issues.push({
        code: 'INODE_EXHAUSTED',
        severity: 'blocker',
        resource: targetDir,
        message: `Insufficient free inodes (${freeInodes} available, ${requiredInodes} needed) on ${targetDir}.`,
        action: 'Remove unused old releases/files to free filesystem inodes before deploying.',
      })
    }
    let dockerFreeBytes: number | undefined
    if (strategy === 'compose') {
      try {
        const dRaw = (await this.sessions.exec(id, dockerStorageCommand(elevation), 15000)).trim()
        const parsed = Number(dRaw)
        if (Number.isSafeInteger(parsed)) {
          dockerFreeBytes = parsed
          if (parsed < 512 * 1024 ** 2) {
            issues.push({
              code: 'DOCKER_STORAGE_LOW',
              severity: 'warning',
              resource: '/var/lib/docker',
              message: `Docker builder storage has only ${Math.round(parsed / 1024 ** 2)} MiB free.`,
              action: 'Ensure adequate Docker image/build-cache storage before building.',
            })
          }
        }
      } catch {
        /* Docker storage inspection is advisory when Docker root dir is restricted. */
      }
    }
    return {
      freeBytes: Number.isSafeInteger(freeBytes) ? freeBytes : 0,
      freeInodes,
      dockerFreeBytes,
      issues,
    }
  }

  private async baseline(id: string, record: WebsiteRecord): Promise<ProjectSource> {
    const fs = this.io.fs(id),
      path = record.config.projectPath
    if (
      record.config.strategy === 'static' &&
      record.activeRelease &&
      (await fs.realpath(path)) !== record.activeRelease
    )
      throw new AppError(
        'FILE_CONFLICT',
        'The published document root changed outside VPS Manager. Inspect it before updating.',
      )
    return { kind: 'remote', root: record.activeRelease ?? path }
  }

  private async inspect(
    id: string,
    record: WebsiteRecord,
    elevation: Elevation,
    selectedServices?: string[],
  ) {
    if (record.config.strategy !== 'compose')
      return {
        model: undefined,
        containers: [],
        configHash: hash(JSON.stringify(record.config)),
        blocked: [] as string[],
        protected: [] as string[],
        protectedPaths: record.config.protectedPaths,
        databaseReadiness: undefined as ComposeScopePreview['databaseReadiness'],
      }
    const model = parseComposeModel(
      await this.sessions.exec(id, composeAction(record.config, elevation, 'config'), 30000),
    )
    const containers = (await this.discovery.containers(id, elevation)).filter(
      (c) =>
        c.project === record.config.compose!.project && c.directory === record.config.projectPath,
    )
    const targetServices = selectedServices?.length
      ? selectedServices
      : record.config.compose!.services
    const result = inspectCompose(record.config, model, targetServices)
    result.blocked.push(...runtimeMountBlockers(record.config, model, containers, targetServices))
    for (const service of targetServices) {
      const selected = containers.filter((c) => c.service === service)
      if (selected.length !== 1)
        result.blocked.push(
          `${service} must have exactly one identifiable existing container. Initial deployments and scaled replicas require manual management.`,
        )
    }
    let databaseReadiness: ComposeScopePreview['databaseReadiness']
    const dbService =
      record.config.compose!.databaseService ?? findComposeDatabaseServices(model)[0]
    if (dbService) {
      const dbContainers = containers.filter((c) => c.service === dbService)
      if (dbContainers.length === 1) {
        const c = dbContainers[0]
        const ready = c.state === 'running' && !['unhealthy', 'starting'].includes(c.health || '')
        databaseReadiness = {
          service: dbService,
          ready,
          detail: ready
            ? `Database service ${dbService} is running${c.health ? ` (${c.health})` : ''}.`
            : `Database service ${dbService} is ${c.state}${c.health ? ` (${c.health})` : ''}.`,
        }
        if (!ready) {
          result.blocked.push(
            `Database service ${dbService} is not ready (${c.state}${c.health ? ` / ${c.health}` : ''}). Resolve database health before deploying application updates.`,
          )
        }
      }
    }
    return {
      model,
      containers,
      configHash: hash(JSON.stringify(record.config) + composeFingerprint(model)),
      protectedPaths: composeProtectedPaths(record.config, model),
      databaseReadiness,
      ...result,
    }
  }

  private cleanupExpiredPlans(): void {
    for (const [token, plan] of this.plans)
      if (plan.preview.expiresAt < Date.now()) {
        this.plans.delete(token)
        void cleanSource(plan.source.temporary).catch(() => {})
      }
  }

  async prepare(
    id: string,
    websiteId: string,
    method: UpdateMethod,
    sourceInput: UpdateSource,
    elevation: Elevation,
    paths: string[],
    local?: { path: string; zip: boolean },
    requestedServices?: string[],
  ): Promise<DeploymentPreview> {
    const record = this.record(id, websiteId)
    this.free(id, record)
    if (record.config.strategy === 'manual')
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'This runtime supports inspection only. Use a Compose or static mapping for managed updates.',
      )
    this.cleanupExpiredPlans()
    if (this.plans.size >= 50)
      throw new AppError('INVALID_REQUEST', 'Too many deployment previews are open.')

    const issues: WebsiteIssue[] = []
    const blocked: string[] = []
    const warnings: string[] = []

    // Recovery priority: require reconciling an interrupted activation before queuing new deploy work.
    const unresolved = this.repository.unresolvedInterrupted(this.scope(id), record.id)
    if (unresolved) {
      const msg =
        'An earlier deployment was interrupted during activation. Reconcile or recover the live site before starting a new deployment.'
      blocked.push(msg)
      issues.push({
        code: 'INTERRUPTED_AT_ACTIVATION',
        severity: 'blocker',
        resource: record.config.domain,
        message: msg,
        action:
          'Run Reconcile on the interrupted deployment to inspect live state before deploying.',
      })
    }

    const inspected = await this.inspect(id, record, elevation, requestedServices)
    const baseline = await this.baseline(id, record)
    const rawCurrent = await this.io.manifest(id, baseline, inspected.protectedPaths)
    // Filter previously retained hashed compatibility assets out of baseline diff so they don't break No-changes detection.
    const retainedSet = new Set((record.retainedAssets ?? []).map((a) => a.path))
    const current: Manifest = {
      ...rawCurrent,
      files: rawCurrent.files.filter((f) => !retainedSet.has(f.path)),
    }
    current.bytes = current.files.reduce((sum, f) => sum + f.size, 0)

    let source: ProjectSource = baseline
    try {
      if (method !== 'rebuild') {
        if (sourceInput.kind === 'local' && local)
          source = local.zip ? await unzipSource(local.path) : { kind: 'local', root: local.path }
        else if (sourceInput.kind === 'remote') {
          const remoteRoot = deploymentPath(sourceInput.path, this.sessions.get(id).info.home)
          const activeTransfers = summarizeFolderTransfers(this.getTransfers(), id, remoteRoot)
          if (activeTransfers.count > 0) {
            const msg = `${activeTransfers.count} file upload(s) into ${remoteRoot} are still in progress.`
            blocked.push(msg)
            issues.push({
              code: 'ACTIVE_TRANSFER',
              severity: 'blocker',
              resource: remoteRoot,
              message: msg,
              action: 'Wait for active uploads to complete before scanning and deploying.',
            })
          }
          source = { kind: 'remote', root: remoteRoot }
        } else if (sourceInput.kind === 'git') {
          safeGitUrl(sourceInput.url)
          const cap = await this.checkCapacity(
            id,
            posix.dirname(record.config.projectPath),
            4 * 1024 ** 3 + current.bytes * 2 + 50 * 1024 ** 2,
            1000,
            record.config.strategy,
            elevation,
          )
          if (cap.freeBytes < 4 * 1024 ** 3 + current.bytes * 2 + 50 * 1024 ** 2)
            throw new AppError(
              'DISK_FULL',
              'Git source preparation requires 4 GiB of free checkout/cache space plus application backup space. Use a smaller prepared folder/ZIP or free storage first.',
            )
          const root = await this.ensureStorage(id, record),
            destination = childPath(root, `releases/${randomUUID()}.git-source`)
          const actual = await this.sessions.exec(
            id,
            gitCloneCommand(sourceInput.url, sourceInput.revision, destination),
            10 * 60000,
          )
          if (
            actual.trim().split(/\r?\n/).at(-1)?.toLowerCase() !==
            sourceInput.revision.toLowerCase()
          )
            throw new AppError(
              'FILE_CONFLICT',
              'The fetched Git revision did not match the selected commit.',
            )
          source = { kind: 'remote', root: destination }
        } else throw new AppError('INVALID_REQUEST', 'Select an update source.')
      }

      const fullIncoming = await this.io.manifest(id, source, inspected.protectedPaths)
      const normalizedPaths: string[] = []
      const unmatchedPaths: string[] = []
      let incoming: Manifest = fullIncoming

      if (method === 'partial') {
        if (!paths.length)
          throw new AppError(
            'INVALID_REQUEST',
            'Choose specific relative files or directories for a partial update.',
          )
        for (const raw of paths) {
          const clean = resolveRelativeSitePath(raw)
          normalizedPaths.push(clean)
          if (isProtected(clean, inspected.protectedPaths)) {
            const msg = `Selected patch path "${clean}" is protected and cannot be overwritten.`
            blocked.push(msg)
            issues.push({
              code: 'PROTECTED_DATA_BLOCKED',
              severity: 'blocker',
              resource: clean,
              message: msg,
              action: 'Remove protected paths from the patch selection.',
            })
            continue
          }
          const matched = fullIncoming.files.some(
            (f) => f.path === clean || f.path.startsWith(clean + '/'),
          )
          if (!matched) unmatchedPaths.push(clean)
        }
        if (unmatchedPaths.length) {
          const msg = `Selected patch paths did not match any deployable files: ${unmatchedPaths.join(', ')}.`
          blocked.push(msg)
          issues.push({
            code: 'UNMATCHED_PATCH_PATH',
            severity: 'blocker',
            resource: unmatchedPaths.join(', '),
            message: msg,
            action: 'Check the relative paths against the source folder before staging.',
          })
        }
        const filtered = fullIncoming.files.filter((f) =>
          normalizedPaths.some((p) => f.path === p || f.path.startsWith(p + '/')),
        )
        incoming = {
          ...fullIncoming,
          files: filtered,
          bytes: filtered.reduce((sum, f) => sum + f.size, 0),
        }
      }

      if (!incoming.files.length && !unmatchedPaths.length)
        throw new AppError('INVALID_REQUEST', 'No deployable source files were selected.')

      // Case collisions & unfinished transfer temp files
      const caseCollisions = [...new Set([...current.caseCollisions, ...incoming.caseCollisions])]
      if (caseCollisions.length) {
        const msg = `Case-colliding paths detected: ${caseCollisions.slice(0, 5).join(', ')}.`
        blocked.push(msg)
        issues.push({
          code: 'CASE_COLLISION',
          severity: 'blocker',
          resource: caseCollisions[0],
          message: msg,
          action: 'Rename colliding entries so every path is unique case-insensitively.',
        })
      }
      if (incoming.tempFiles.length) {
        const msg = `Found ${incoming.tempFiles.length} unfinished transfer temporary file(s) (.part) in the source folder.`
        warnings.push(msg)
        issues.push({
          code: 'ACTIVE_TRANSFER',
          severity: 'warning',
          resource: incoming.tempFiles[0],
          message: msg,
          action: 'Ensure all uploads finished cleanly before publishing.',
        })
      }

      // Path-type (file-vs-folder) conflict check
      const pathConflicts = detectPathTypeConflicts(
        current.files.map((f) => f.path),
        incoming.files.map((f) => f.path),
      )
      if (pathConflicts.length) {
        const msg = `File-versus-folder conflict detected: ${pathConflicts.slice(0, 5).join('; ')}.`
        blocked.push(msg)
        issues.push({
          code: 'PATH_TYPE_CONFLICT',
          severity: 'blocker',
          resource: pathConflicts[0],
          message: msg,
          action:
            method === 'partial'
              ? 'Use a Complete build update or resolve the conflicting file/directory path.'
              : 'Resolve the conflicting path before staging.',
        })
      }

      // Compute file diff + permission-only edits + No-changes detection
      const baseChanges = compareFiles(current.files, incoming.files, method)
      const compareModes = source.kind === 'remote'
      const permissionChanged = detectPermissionChanges(current.files, incoming.files, compareModes)
      const changes = {
        ...baseChanges,
        ...(permissionChanged.length ? { permissionChanged } : {}),
      }
      if (permissionChanged.length) {
        issues.push({
          code: 'PERMISSION_ONLY_CHANGE',
          severity: 'info',
          resource: permissionChanged.slice(0, 5).join(', '),
          message: `${permissionChanged.length} file(s) have permission-only changes.`,
        })
      }
      const noChanges =
        method !== 'rebuild' &&
        changes.added.length === 0 &&
        changes.changed.length === 0 &&
        changes.removed.length === 0 &&
        permissionChanged.length === 0
      if (noChanges) {
        const msg = 'No changes detected compared to the active release.'
        blocked.push(msg)
        issues.push({
          code: 'NO_CHANGES',
          severity: 'blocker',
          message: msg,
          action: 'Use Rebuild if you explicitly want to rebuild the unchanged source.',
        })
      }

      blocked.push(...inspected.blocked)

      // Check container bind mount & overlapping website root conflicts
      const { result: discovered, docker: inventory } = await this.discovery.discover(
        id,
        this.repository.records(this.scope(id)),
        elevation,
        undefined,
        () => this.allowsDiscoverySudo(id),
      )
      const hosted = discovered.websites.find((site) => site.id === record.id)
      const checkedRoots = [record.config.projectPath]
      if (record.config.strategy === 'static') {
        checkedRoots.push(baseline.root)
        if (
          record.config.nginxConfigPath &&
          (!hosted?.staticEntryFiles ||
            hosted.documentRoot?.replace(/\/+$/, '') !== record.config.projectPath)
        )
          blocked.push(
            'The live Nginx route no longer verifies the registered static document root.',
          )
        if (inventory.state === 'ready') {
          for (const container of inventory.containers) {
            if (
              container.mounts.some(
                (m) =>
                  m.Type === 'bind' &&
                  m.Source &&
                  checkedRoots.some(
                    (root) =>
                      m.Source === root ||
                      m.Source?.startsWith(root + '/') ||
                      root.startsWith(m.Source + '/'),
                  ),
              )
            )
              blocked.push(
                'The static document root overlaps a container bind mount. Versioned symlink publication is unsupported for this hosting layout.',
              )
          }
        } else if (inventory.state !== 'missing' && record.config.nginxConfigPath)
          blocked.push('Docker access is needed to check for bind mounts on this static release.')
      }
      for (const other of discovered.websites.filter((s) => s.id !== record.id)) {
        if (
          [other.documentRoot, other.projectPath, other.record?.activeRelease].some(
            (p) =>
              p &&
              checkedRoots.some(
                (root) => p === root || p.startsWith(root + '/') || root.startsWith(p + '/'),
              ),
          )
        )
          blocked.push(
            `This directory overlaps another hosted website: ${other.domain || other.name}. Shared deployment roots require manual separation.`,
          )
      }

      // Infrastructure file change check (Compose)
      for (const file of record.config.compose?.files ?? []) {
        const next = incoming.files.find((f) => f.path === file)
        if (next) {
          const original = (
            await this.io.manifest(
              id,
              { kind: 'remote', root: posix.dirname(childPath(record.config.projectPath, file)) },
              inspected.protectedPaths,
            )
          ).files.find((f) => f.path === posix.basename(file))
          if (original?.hash !== next.hash)
            blocked.push(
              `Infrastructure file changed: ${file}. Review and apply infrastructure changes manually before a source-only deployment.`,
            )
        }
      }

      // Migration check — includes ZIP excluded entries!
      const migrationCandidates = [
        ...changes.added,
        ...changes.changed,
        ...incoming.skipped,
        ...incoming.excluded.map((e) => e.path),
      ]
      if (migrationCandidates.some(isMigrationPath)) {
        const msg =
          'Database migration files require a tested database backup/restoration workflow. Automatic migration deployment is blocked.'
        blocked.push(msg)
        issues.push({
          code: 'MIGRATION_REQUIRED',
          severity: 'blocker',
          resource: migrationCandidates.find(isMigrationPath),
          message: msg,
          action:
            'Plan and run database migrations through a dedicated verified database workflow.',
        })
      }

      blocked.push(...websiteAdapter(record.config).sourceBlockers(current, incoming, method))

      // Assemble effective static release set & validate entry HTML + assets + precompression + hashed asset retention
      let staticValidation: DeploymentPreview['staticValidation']
      let retainedAssets: RetainedAsset[] = []
      let requiredAssets: string[] = []
      let expectedIndexHash: string | undefined

      if (record.config.strategy === 'static') {
        const assembledMap = new Map<string, FileEntry>()
        if (method === 'partial' || method === 'rebuild') {
          for (const f of current.files) assembledMap.set(f.path, f)
        }
        for (const f of incoming.files) assembledMap.set(f.path, f)
        const entryFiles = new Set([
          ...(record.config.staticEntryFiles ?? []),
          ...(hosted?.staticEntryFiles ?? []),
        ])
        const missingPages = [...entryFiles].filter((file) => !assembledMap.has(file))
        if (missingPages.length) {
          const msg = `The build is missing pages used by Nginx: ${missingPages.join(', ')}.`
          blocked.push(msg)
          issues.push({
            code: 'MISSING_OR_STALE_ASSET',
            severity: 'blocker',
            resource: missingPages[0],
            message: msg,
            action:
              'Upload a build that includes these pages or use a partial update that preserves them.',
          })
        }
        const assembledFiles = [...assembledMap.values()]
        const indexEntry = assembledMap.get('index.html')
        expectedIndexHash = indexEntry?.hash
        if (indexEntry) {
          const indexFromIncoming = incoming.files.some((f) => f.path === 'index.html')
          const indexHtml = await this.io
            .readText(id, indexFromIncoming ? source : baseline, 'index.html')
            .catch(() => '')
          const checked = validateStaticReleaseSet(
            indexHtml,
            current.files,
            incoming.files,
            assembledFiles,
            method,
            record.retainedAssets ?? [],
            record.config.retainHashedAssetsHours ?? DEFAULT_RETAINED_ASSET_HOURS,
          )
          requiredAssets = checked.referencedAssets
          retainedAssets = checked.retainedAssets
          staticValidation = {
            entryPage: checked.entryPage,
            missingAssets: checked.missingAssets,
            staleCompressed: checked.staleCompressed,
            retainedAssets: checked.retainedAssets.map((a) => a.path),
          }
          if (checked.retainedAssets.length) {
            changes.retainedAssets = checked.retainedAssets.map((a) => a.path)
            warnings.push(
              `${checked.retainedAssets.length} content-hashed asset(s) from the previous build will be retained for ${record.config.retainHashedAssetsHours ?? DEFAULT_RETAINED_ASSET_HOURS}h to keep open browser tabs working.`,
            )
          }
          if (checked.missingAssets.length) {
            const msg = `index.html references missing static assets: ${checked.missingAssets.slice(0, 5).join(', ')}.`
            blocked.push(msg)
            issues.push({
              code: 'MISSING_OR_STALE_ASSET',
              severity: 'blocker',
              resource: checked.missingAssets[0],
              message: msg,
              action: 'Upload the complete static build including all referenced assets.',
            })
          }
          if (checked.staleCompressed.length) {
            const msg = `Precompressed asset mismatch detected: ${checked.staleCompressed.slice(0, 3).join('; ')}.`
            blocked.push(msg)
            issues.push({
              code: 'MISSING_OR_STALE_ASSET',
              severity: 'blocker',
              resource: checked.staleCompressed[0],
              message: msg,
              action: 'Include matching .gz/.br files or run a Complete build update.',
            })
          }
        }
      }

      // Compose per-deployment service scope suggestion & uncertainty check
      let composeScope: ComposeScopePreview | undefined
      let selectedServices = record.config.compose?.services ?? []
      if (record.config.strategy === 'compose' && inspected.model) {
        const changedPaths = [
          ...changes.added,
          ...changes.changed,
          ...changes.removed,
          ...permissionChanged,
        ]
        composeScope = suggestComposeServices(
          record.config,
          inspected.model,
          changedPaths,
          requestedServices,
        )
        composeScope.databaseReadiness = inspected.databaseReadiness
        selectedServices = composeScope.selectedServices
        if (composeScope.uncertain) {
          const msg = composeScope.uncertainReason!
          blocked.push(msg)
          issues.push({
            code: 'SERVICE_SCOPE_UNCERTAIN',
            severity: 'blocker',
            resource: composeScope.sharedChanges.slice(0, 3).join(', '),
            message: msg,
            action:
              'Select the specific Compose services to rebuild and recreate for this deployment.',
          })
        }
        if (selectedServices.length === 0) {
          const msg = 'Select at least one application service for this Compose deployment.'
          blocked.push(msg)
          issues.push({
            code: 'SERVICE_SCOPE_UNCERTAIN',
            severity: 'blocker',
            message: msg,
            action: 'Choose one or more application services before deploying.',
          })
        }
      }

      // Capacity checks (bytes + inodes + Docker storage)
      const requiredBytes = current.bytes * 2 + incoming.bytes + 50 * 1024 ** 2
      const requiredInodes = Math.max(50, (current.files.length + incoming.files.length) * 2 + 20)
      const capacity = await this.checkCapacity(
        id,
        posix.dirname(record.config.projectPath),
        requiredBytes,
        requiredInodes,
        record.config.strategy,
        elevation,
      )
      for (const issue of capacity.issues) {
        issues.push(issue)
        if (issue.severity === 'blocker') blocked.push(issue.message)
        else warnings.push(issue.message)
      }

      const parent = posix.dirname(record.config.projectPath)
      try {
        await this.sessions.exec(
          id,
          `test -r ${q(record.config.projectPath)} && test -w ${q(parent)}`,
        )
      } catch (error) {
        if (record.config.strategy !== 'static') throw error
        const msg = `The SSH account needs read access to the static root and write access to ${parent} to switch releases.`
        blocked.push(msg)
        issues.push({
          code: 'PERMISSION_DENIED',
          severity: 'blocker',
          resource: parent,
          message: msg,
        })
      }

      const session = this.sessions.get(id).info
      const preview: DeploymentPreview = {
        token: randomUUID(),
        websiteId,
        kind: 'update',
        expiresAt: Date.now() + 10 * 60000,
        method,
        changes,
        bytes: incoming.bytes,
        fileCount: incoming.files.length,
        services: selectedServices,
        protected: [
          ...new Set([
            ...current.skipped,
            ...incoming.skipped,
            ...inspected.protected,
            ...(record.config.compose?.files ?? []),
          ]),
        ],
        blocked: [...new Set(blocked)],
        freeBytes: capacity.freeBytes,
        noChanges,
        issues,
        excluded: incoming.excluded,
        ...(unmatchedPaths.length ? { unmatchedPaths } : {}),
        ...(pathConflicts.length ? { pathConflicts } : {}),
        ...(caseCollisions.length ? { caseCollisions } : {}),
        ...(staticValidation ? { staticValidation } : {}),
        ...(composeScope ? { composeScope } : {}),
        capacity: {
          freeBytes: capacity.freeBytes,
          requiredBytes,
          freeInodes: capacity.freeInodes,
          requiredInodes,
          dockerFreeBytes: capacity.dockerFreeBytes,
        },
        sourcePath: source.root,
        targetPath: record.config.projectPath,
        serverLabel: `${session.profile.displayName || session.profile.host} (${session.profile.username}@${session.profile.host})`,
        domain: record.config.domain,
        recoveryPlan:
          record.config.strategy === 'static'
            ? 'Verified backup saved before switching; if origin homepage verification fails, VPS Manager automatically restores and re-verifies the previous release.'
            : 'Verified application source backup and retained previous Docker image tags; persistent volumes and databases stay untouched.',
        warnings: [
          ...warnings,
          'Only application source/images are backed up. Databases, media, secrets and certificates are not backed up or restored.',
          'Build scripts and application startup code run with existing server/Docker permissions. Review source and confirm it performs no database migration.',
          'Activation may interrupt the selected application. Public reachability from other networks is not guaranteed by a server-side check.',
          ...(record.config.strategy === 'static' && !record.activeRelease
            ? [
                'First static activation moves the original directory into the backup area before installing the release link; a brief routing interruption is possible.',
              ]
            : []),
        ],
      }

      this.plans.set(preview.token, {
        kind: 'update',
        sessionId: id,
        record,
        source,
        baseline,
        current,
        incoming,
        preview,
        elevation,
        ...inspected,
        selectedPaths: normalizedPaths,
        selectedServices,
        retainedAssets,
        requiredAssets,
        expectedIndexHash,
      })
      return preview
    } catch (error) {
      await cleanSource(source.temporary)
      throw error
    }
  }

  async preparePublish(id: string, rawRequest: PublishRequest): Promise<DeploymentPreview> {
    const request = publishRequestSchema.parse(rawRequest)
    this.cleanupExpiredPlans()
    if (this.plans.size >= 50)
      throw new AppError('INVALID_REQUEST', 'Too many deployment previews are open.')

    const session = this.sessions.get(id).info
    const scope = this.scope(id)
    const fs = this.io.fs(id)
    const sourceRoot = deploymentPath(await fs.realpath(request.sourcePath), session.home)
    const aliases = [...new Set(request.aliases.filter((a) => a !== request.domain))]
    const issues: WebsiteIssue[] = []
    const blocked: string[] = []
    const warnings: string[] = []

    // Check active transfers into the source folder
    const transfers = summarizeFolderTransfers(this.getTransfers(), id, sourceRoot)
    if (transfers.count > 0) {
      const msg = `${transfers.count} file upload(s) into ${sourceRoot} are still running. Wait for transfers to complete before publishing.`
      blocked.push(msg)
      issues.push({
        code: 'ACTIVE_TRANSFER',
        severity: 'blocker',
        resource: sourceRoot,
        message: msg,
        action: 'Wait for active uploads to complete, then refresh the preview.',
      })
    }

    // Check conflicts with already registered websites
    const allDomains = [request.domain, ...aliases]
    const existingRecords = this.repository.records(scope)
    for (const existing of existingRecords) {
      const existingDomains = [existing.config.domain, ...(existing.config.aliases ?? [])]
      if (allDomains.some((d) => existingDomains.includes(d))) {
        const msg = `This domain belongs to another website (${existing.config.name}). Open that website to update it, or choose another domain.`
        blocked.push(msg)
        issues.push({
          code: 'DOMAIN_CONFLICT',
          severity: 'blocker',
          resource: existing.config.domain,
          message: msg,
          action: `Open "${existing.config.name}" to run Update existing website, or choose another domain.`,
        })
      }
      if (
        sourceRoot === existing.config.projectPath ||
        sourceRoot.startsWith(existing.config.projectPath + '/') ||
        existing.config.projectPath.startsWith(sourceRoot + '/') ||
        (existing.activeRelease &&
          (sourceRoot === existing.activeRelease ||
            sourceRoot.startsWith(existing.activeRelease + '/')))
      ) {
        const msg = `This folder belongs to existing website "${existing.config.name}" (${existing.config.domain}).`
        blocked.push(msg)
        issues.push({
          code: 'ACTIVE_OR_SHARED_ROOT',
          severity: 'blocker',
          resource: sourceRoot,
          message: msg,
          action: `Use Update existing website on "${existing.config.name}" instead of creating a duplicate site.`,
        })
      }
    }

    // Determine target projectPath (live root) separate from sourcePath for static sites
    const websiteId = randomUUID()
    const slug = websiteSlug(request.domain)
    const releaseRoot =
      request.strategy === 'static'
        ? deploymentPath(
            request.releaseRoot ??
              (request.elevation === 'sudo'
                ? `/var/www/vps-manager/${slug}`
                : posix.join(posix.dirname(sourceRoot), `${slug}-live`)),
            session.home,
          )
        : sourceRoot

    // Check unmanaged Nginx conflicts & baseline Nginx health
    const nginxSites = await this.discovery.nginxSites(id, request.elevation)
    const nginxConflicts = detectNginxDomainConflicts(nginxSites, request.domain, aliases)
    for (const c of nginxConflicts) {
      blocked.push(c.message)
      issues.push(c)
    }
    for (const site of nginxSites) {
      const roots = [...new Set([site.root, ...(site.roots ?? [])].filter((r): r is string => !!r))]
      if (
        roots.some(
          (r) =>
            r === releaseRoot || r.startsWith(releaseRoot + '/') || releaseRoot.startsWith(r + '/'),
        )
      ) {
        const msg = `Target document root ${releaseRoot} overlaps unmanaged Nginx site ${site.domains.join(', ')} (${site.configPath}).`
        blocked.push(msg)
        issues.push({
          code: 'ACTIVE_OR_SHARED_ROOT',
          severity: 'blocker',
          resource: site.configPath,
          message: msg,
          action: 'Choose a dedicated target directory or import the existing site.',
        })
      }
    }

    // Check baseline Nginx configuration
    const nginxBaseline = await this.nginx.testConfig(id, request.elevation)
    if (!nginxBaseline.ok) {
      const msg = `Nginx configuration test failed before publishing (${nginxBaseline.warnings[0] || nginxBaseline.output}).`
      blocked.push(msg)
      issues.push({
        code: 'NGINX_BASELINE_INVALID',
        severity: 'blocker',
        resource: '/etc/nginx',
        message: msg,
        action:
          request.elevation === 'none'
            ? 'Enable existing noninteractive sudo for Nginx or repair existing Nginx syntax first.'
            : 'Repair the existing invalid Nginx configuration before publishing.',
      })
    }

    // Inspect environment (listening ports, certbot, public IPs)
    let listeningPorts: number[] = []
    let certbotAvailable = false
    let detectedIpv4 = request.publicIpv4
    let detectedIpv6 = request.publicIpv6
    try {
      const env = parseEnvironmentOutput(
        await this.sessions.exec(id, serverInspectEnvironmentCommand(request.elevation), 15000),
      )
      listeningPorts = env.listeningPorts
      certbotAvailable = env.certbotAvailable
      if (!detectedIpv4) detectedIpv4 = env.ipv4s.find((ip) => !isPrivateIpv4(ip))
      if (!detectedIpv6) detectedIpv6 = env.ipv6s.find((ip) => !isPrivateIpv6(ip))
      if (!env.canWriteNginx) {
        const msg =
          'The current SSH/sudo authorization cannot write Nginx site configurations in /etc/nginx/sites-available.'
        blocked.push(msg)
        issues.push({
          code: 'PERMISSION_DENIED',
          severity: 'blocker',
          resource: '/etc/nginx/sites-available',
          message: msg,
          action:
            'Enable existing noninteractive sudo for Nginx or connect with an account authorized to publish Nginx configs.',
        })
      }
    } catch {
      warnings.push('Could not verify server environment details automatically.')
    }

    // Validate HTTPS selection
    if (request.httpsMode === 'existing_cert') {
      try {
        const certOut = await this.sessions.exec(
          id,
          certInspectCommand(request.certificatePath!, request.elevation),
          15000,
        )
        const cert = parseCertificateOutput(certOut, allDomains)
        if (cert.expired || !cert.coversDomains) {
          const msg = cert.expired
            ? `Selected TLS certificate (${request.certificatePath}) is expired (${cert.expires}).`
            : `Selected TLS certificate does not cover ${allDomains.join(', ')} (SANs: ${cert.sans.join(', ') || 'none'}).`
          blocked.push(msg)
          issues.push({
            code: 'HTTPS_NEEDS_ATTENTION',
            severity: 'blocker',
            resource: request.certificatePath,
            message: msg,
            action:
              'Choose a valid certificate covering all domains or select Automatic HTTPS / HTTP.',
          })
        }
      } catch {
        const msg = `Selected TLS certificate ${request.certificatePath} could not be read or verified.`
        blocked.push(msg)
        issues.push({
          code: 'HTTPS_NEEDS_ATTENTION',
          severity: 'blocker',
          resource: request.certificatePath,
          message: msg,
          action: 'Verify the certificate path and permissions.',
        })
      }
    } else if (request.httpsMode === 'acme' && !certbotAvailable) {
      warnings.push(
        'Certbot was not detected on the VPS. The site will be published on HTTP with ACME webroot ready; install Certbot or supply an existing certificate to complete HTTPS.',
      )
    }

    // Scan source manifest
    const source: ProjectSource = { kind: 'remote', root: sourceRoot }
    const incoming = await this.io.manifest(id, source, request.protectedPaths)
    if (!incoming.files.length)
      throw new AppError('INVALID_REQUEST', 'No deployable files found in this folder.')
    if (incoming.caseCollisions.length) {
      const msg = `Case-colliding paths detected: ${incoming.caseCollisions.slice(0, 5).join(', ')}.`
      blocked.push(msg)
      issues.push({
        code: 'CASE_COLLISION',
        severity: 'blocker',
        resource: incoming.caseCollisions[0],
        message: msg,
        action: 'Rename colliding files before publishing.',
      })
    }
    if (incoming.tempFiles.length) {
      const msg = `Found ${incoming.tempFiles.length} unfinished transfer temporary file(s) (.part).`
      warnings.push(msg)
      issues.push({
        code: 'ACTIVE_TRANSFER',
        severity: 'warning',
        resource: incoming.tempFiles[0],
        message: msg,
        action: 'Confirm uploads finished cleanly before publishing.',
      })
    }
    const migrationCandidates = [...incoming.files.map((f) => f.path), ...incoming.skipped]
    if (migrationCandidates.some(isMigrationPath)) {
      const msg =
        'Database migration files detected. Database migrations require a dedicated workflow with verified backups.'
      blocked.push(msg)
      issues.push({
        code: 'MIGRATION_REQUIRED',
        severity: 'blocker',
        resource: migrationCandidates.find(isMigrationPath),
        message: msg,
        action: 'Run database migrations separately before publishing application code.',
      })
    }

    // Strategy-specific validation (static vs first-time Compose)
    const emptyManifest: Manifest = {
      files: [],
      skipped: [],
      excluded: [],
      tempFiles: [],
      caseCollisions: [],
      bytes: 0,
    }
    let staticValidation: DeploymentPreview['staticValidation']
    let requiredAssets: string[] = []
    let expectedIndexHash: string | undefined
    let composeModel: ComposeModel | undefined
    let protectedList = [...incoming.skipped]
    const selectedServices = request.compose?.services ?? []

    if (request.strategy === 'static') {
      blocked.push(
        ...websiteAdapter({
          name: request.name,
          domain: request.domain,
          projectPath: releaseRoot,
          strategy: 'static',
          healthUrl: `http://${request.domain}${request.checkRoute}`,
          publicUrl: `${request.httpsMode === 'http' ? 'http' : 'https'}://${request.domain}${request.checkRoute}`,
          healthTimeoutSeconds: request.healthTimeoutSeconds,
          protectedPaths: request.protectedPaths,
        }).sourceBlockers(emptyManifest, incoming, 'full'),
      )

      const indexEntry = incoming.files.find((f) => f.path === 'index.html')
      expectedIndexHash = indexEntry?.hash
      if (indexEntry) {
        const indexHtml = await this.io.readText(id, source, 'index.html').catch(() => '')
        const checked = validateStaticReleaseSet(
          indexHtml,
          [],
          incoming.files,
          incoming.files,
          'full',
          [],
          0,
        )
        requiredAssets = checked.referencedAssets
        staticValidation = {
          entryPage: checked.entryPage,
          missingAssets: checked.missingAssets,
          staleCompressed: checked.staleCompressed,
          retainedAssets: [],
        }
        if (checked.missingAssets.length) {
          const msg = `index.html references missing assets: ${checked.missingAssets.slice(0, 5).join(', ')}.`
          blocked.push(msg)
          issues.push({
            code: 'MISSING_OR_STALE_ASSET',
            severity: 'blocker',
            resource: checked.missingAssets[0],
            message: msg,
            action: 'Upload the complete build including all referenced JS, CSS, and image assets.',
          })
        }
        if (checked.staleCompressed.length) {
          const msg = `Precompressed asset issue: ${checked.staleCompressed.slice(0, 3).join('; ')}.`
          blocked.push(msg)
          issues.push({
            code: 'MISSING_OR_STALE_ASSET',
            severity: 'blocker',
            resource: checked.staleCompressed[0],
            message: msg,
            action: 'Ensure every .gz/.br file has its matching uncompressed asset.',
          })
        }
      }
    } else if (request.strategy === 'compose' && request.compose) {
      if (request.compose.envFile) {
        const envExists = await fs.exists(request.compose.envFile)
        if (!envExists || !envExists.isFile()) {
          const msg = `Environment file ${request.compose.envFile} does not exist on the server.`
          blocked.push(msg)
          issues.push({
            code: 'COMPOSE_CONFIG_INVALID',
            severity: 'blocker',
            resource: request.compose.envFile,
            message: msg,
            action: 'Create the required environment file on the server before publishing.',
          })
        }
      }
      const syntheticInput: WebsiteInput = {
        name: request.name,
        domain: request.domain,
        aliases,
        projectPath: sourceRoot,
        sourcePath: sourceRoot,
        strategy: 'compose',
        healthUrl: `http://127.0.0.1:${request.compose.proxyPort}${request.checkRoute}`,
        publicUrl: `${request.httpsMode === 'http' ? 'http' : 'https'}://${request.domain}${request.checkRoute}`,
        checkRoute: request.checkRoute,
        httpsMode: request.httpsMode,
        healthTimeoutSeconds: request.healthTimeoutSeconds,
        protectedPaths: request.protectedPaths,
        compose: request.compose,
      }
      try {
        composeModel = parseComposeModel(
          await this.sessions.exec(
            id,
            composeAction(syntheticInput, request.elevation, 'config'),
            30000,
          ),
        )
        const containers = await this.discovery.containers(id, request.elevation).catch(() => [])
        const checked = inspectFirstPublishCompose(
          { ...request, sourcePath: sourceRoot },
          composeModel,
          containers,
          listeningPorts,
        )
        blocked.push(...checked.blocked)
        warnings.push(...checked.warnings)
        protectedList = [
          ...new Set([...protectedList, ...checked.protected, ...request.compose.files]),
        ]
        for (const b of checked.blocked) {
          issues.push({
            code: /port/i.test(b) ? 'PORT_CONFLICT' : 'COMPOSE_CONFIG_INVALID',
            severity: 'blocker',
            message: b,
          })
        }
      } catch (error) {
        const msg =
          error instanceof Error
            ? `Compose configuration could not be validated: ${error.message}`
            : 'Compose configuration could not be validated.'
        blocked.push(msg)
        issues.push({
          code: 'COMPOSE_CONFIG_INVALID',
          severity: 'blocker',
          resource: request.compose.files.join(', '),
          message: msg,
          action: 'Check Docker availability, sudo setting, and Compose YAML syntax.',
        })
      }
    }

    // DNS guidance preview
    const dnsPreview = await inspectDnsTargets(
      request.domain,
      aliases,
      detectedIpv4,
      detectedIpv6,
      this.dns,
    )
    if (dnsPreview.status === 'pending' || dnsPreview.status === 'mismatch') {
      warnings.push(dnsPreview.detail)
    }

    // Capacity check (check parent of releaseRoot if it exists, otherwise /var/www or parent of sourceRoot)
    const storageCheckDir = (await fs.exists(posix.dirname(releaseRoot)))
      ? posix.dirname(releaseRoot)
      : (await fs.exists('/var/www'))
        ? '/var/www'
        : posix.dirname(sourceRoot)
    const requiredBytes = incoming.bytes * 2 + 50 * 1024 ** 2
    const requiredInodes = Math.max(50, incoming.files.length * 2 + 20)
    const capacity = await this.checkCapacity(
      id,
      storageCheckDir,
      requiredBytes,
      requiredInodes,
      request.strategy,
      request.elevation,
    )
    for (const issue of capacity.issues) {
      issues.push(issue)
      if (issue.severity === 'blocker') blocked.push(issue.message)
      else warnings.push(issue.message)
    }

    const nginxPaths = nginxManagedPaths(request.domain, websiteId)
    const scheme = request.httpsMode === 'http' ? 'http' : 'https'
    const config: WebsiteInput = websiteInputSchema.parse({
      name: request.name,
      domain: request.domain,
      aliases,
      projectPath: releaseRoot,
      sourcePath: sourceRoot,
      strategy: request.strategy,
      healthUrl:
        request.strategy === 'compose'
          ? `http://127.0.0.1:${request.compose!.proxyPort}${request.checkRoute}`
          : `http://${request.domain}${request.checkRoute}`,
      publicUrl: `${scheme}://${request.domain}${request.checkRoute}`,
      checkRoute: request.checkRoute,
      httpsMode: request.httpsMode,
      ...(request.certificatePath ? { certificatePath: request.certificatePath } : {}),
      ...(request.certificateKeyPath ? { certificateKeyPath: request.certificateKeyPath } : {}),
      nginxConfigPath: nginxPaths.availablePath,
      nginxEnabledPath: nginxPaths.enabledPath,
      ...(detectedIpv4 ? { publicIpv4: detectedIpv4 } : {}),
      ...(detectedIpv6 ? { publicIpv6: detectedIpv6 } : {}),
      spaRouting: request.spaRouting,
      healthTimeoutSeconds: request.healthTimeoutSeconds,
      protectedPaths: request.protectedPaths,
      ...(request.strategy === 'compose' ? { compose: request.compose } : {}),
    })
    const now = new Date().toISOString()
    const candidateRecord: WebsiteRecord = {
      id: websiteId,
      scope,
      config,
      createdAt: now,
      updatedAt: now,
    }

    const routingSummary = [
      `Create app-owned Nginx config ${nginxPaths.availablePath}`,
      `Enable symlink ${nginxPaths.enabledPath}`,
      request.strategy === 'static'
        ? `Serve versioned static release at ${releaseRoot} (keeping upload source ${sourceRoot} untouched)`
        : `Reverse proxy ${[request.domain, ...aliases].join(', ')} to http://127.0.0.1:${request.compose!.proxyPort}`,
      request.httpsMode === 'existing_cert'
        ? `Configure HTTPS using existing certificate ${request.certificatePath} with HTTP→HTTPS redirect`
        : request.httpsMode === 'acme'
          ? 'Serve ACME webroot on HTTP port 80 and issue/verify TLS certificate once DNS matches'
          : 'Serve over HTTP on port 80',
      ...(request.dnsIntegration
        ? [
            `Apply approved Cloudflare DNS records: ${dnsPreview.records.map((r) => `${r.type} ${r.host} -> ${r.value}`).join(', ') || 'none needed'}`,
          ]
        : []),
    ]

    const preview: DeploymentPreview = {
      token: randomUUID(),
      websiteId,
      kind: 'publish',
      expiresAt: Date.now() + 10 * 60000,
      method: 'full',
      changes: {
        added: incoming.files.map((f) => f.path),
        changed: [],
        removed: [],
        unchanged: 0,
      },
      bytes: incoming.bytes,
      fileCount: incoming.files.length,
      services: selectedServices,
      protected: protectedList,
      blocked: [...new Set(blocked)],
      warnings: [
        ...warnings,
        'The uploaded source folder stays untouched for future updates; Nginx will serve the verified versioned release.',
      ],
      freeBytes: capacity.freeBytes,
      issues,
      excluded: incoming.excluded,
      ...(staticValidation ? { staticValidation } : {}),
      routingPlan: {
        domain: request.domain,
        aliases,
        httpsMode: request.httpsMode,
        nginxConfigPath: nginxPaths.availablePath,
        nginxEnabledPath: nginxPaths.enabledPath,
        ...(request.strategy === 'static'
          ? { rootPath: releaseRoot }
          : { proxyTarget: `http://127.0.0.1:${request.compose!.proxyPort}` }),
        changesSummary: routingSummary,
        dnsRecords: dnsPreview.records,
      },
      recoveryPlan:
        'If publication, Nginx validation, or origin verification fails, VPS Manager verifies ownership and undoes only the app-owned Nginx config, release link, and containers created by this job, preserving your uploaded source folder.',
      capacity: {
        freeBytes: capacity.freeBytes,
        requiredBytes,
        freeInodes: capacity.freeInodes,
        requiredInodes,
        dockerFreeBytes: capacity.dockerFreeBytes,
      },
      sourcePath: sourceRoot,
      targetPath: releaseRoot,
      serverLabel: `${session.profile.displayName || session.profile.host} (${session.profile.username}@${session.profile.host})`,
      domain: request.domain,
    }

    this.plans.set(preview.token, {
      kind: 'publish',
      sessionId: id,
      record: candidateRecord,
      source,
      baseline: source,
      current: emptyManifest,
      incoming,
      preview,
      elevation: request.elevation,
      model: composeModel,
      configHash: hash(
        JSON.stringify(config) + (composeModel ? composeFingerprint(composeModel) : ''),
      ),
      containers: [],
      protectedPaths: composeModel
        ? composeProtectedPaths(config, composeModel)
        : request.protectedPaths,
      selectedPaths: [],
      selectedServices,
      retainedAssets: [],
      requiredAssets,
      expectedIndexHash,
      publishRequest: { ...request, sourcePath: sourceRoot, aliases },
      approvedDnsRecords: dnsPreview.records,
    })

    return preview
  }

  async discard(id: string, token: string): Promise<void> {
    const plan = this.plans.get(token)
    if (!plan || plan.sessionId !== id)
      throw new AppError('INVALID_REQUEST', 'This preview does not belong to this connection.')
    this.plans.delete(token)
    await cleanSource(plan.source.temporary)
  }

  private setStep(
    run: Running,
    stepId: string,
    status: DeploymentStep['status'],
    detail?: string,
  ): void {
    if (!run.progress.steps) return
    run.progress.steps = run.progress.steps.map((s) =>
      s.id === stepId ? { ...s, status, ...(detail ? { detail } : {}) } : s,
    )
  }

  private report(run: Running, stage: string, message?: string, force = false): void {
    run.progress.stage = stage
    if (message) run.progress.log = [...run.progress.log, redactLog(message)].slice(-200)
    if (
      !force &&
      stage === run.lastStage &&
      Date.now() - (run.lastEmitted ?? 0) < 250 &&
      run.progress.state === 'running'
    )
      return
    run.lastStage = stage
    run.lastEmitted = Date.now()
    this.emit({ type: 'website-deployment', operation: structuredClone(run.progress) })
  }

  async deploy(id: string, token: string, acknowledged: boolean): Promise<string | null> {
    const plan = this.plans.get(token)
    if (!plan || plan.sessionId !== id || plan.preview.expiresAt < Date.now())
      throw new AppError(
        'INVALID_REQUEST',
        'This deployment preview expired or belongs to another connection.',
      )
    this.free(id, plan.record)
    if (!acknowledged || plan.preview.blocked.length)
      throw new AppError(
        'PERMISSION_DENIED',
        'Resolve the preview blockers and acknowledge application/database limitations before deployment.',
      )
    const lock = this.lockKey(id, plan.record)
    this.locks.add(lock)
    try {
      const title = plan.kind === 'publish' ? 'Publish website' : 'Deploy website'
      const headline =
        plan.kind === 'publish'
          ? `Publish ${plan.record.config.domain}?`
          : `Update ${plan.record.config.domain}?`
      if (
        !(await this.confirm(
          title,
          headline,
          `${plan.record.config.projectPath}\nMethod: ${plan.preview.method}\nServices: ${plan.preview.services.join(', ') || 'static assets'}\nAuthorization: ${plan.elevation}\n\n${plan.preview.warnings.join('\n')}`,
        ))
      )
        return null
      this.plans.delete(token)
      return await this.start(plan, lock)
    } finally {
      if (
        ![...this.running.values()].some((r) => r.lock === lock && r.progress.state === 'running')
      )
        this.locks.delete(lock)
    }
  }

  private async start(plan: Plan, lock: string): Promise<string> {
    const id = randomUUID(),
      startedAt = new Date().toISOString()
    const isPublish = plan.kind === 'publish'
    const steps = createSteps(isPublish)
    const totalFiles =
      plan.preview.method === 'partial'
        ? plan.current.files.length + plan.incoming.files.length
        : plan.incoming.files.length + plan.retainedAssets.length
    const run: Running = {
      lock,
      controller: new AbortController(),
      progress: {
        id,
        websiteId: plan.record.id,
        sessionId: plan.sessionId,
        action: plan.restore ? 'restore' : isPublish ? 'publish' : 'deploy',
        state: 'running',
        stage: 'Inspecting files',
        startedAt,
        transferred: 0,
        total:
          (isPublish ? 0 : plan.current.bytes) +
          plan.incoming.bytes +
          (plan.preview.method === 'partial' ? plan.current.bytes : 0),
        filesTransferred: 0,
        filesTotal: totalFiles,
        log: [],
        cancellable: true,
        steps,
        websiteUrl: plan.record.config.publicUrl,
      },
    }
    const checkpoint: DeploymentCheckpoint = {
      jobId: id,
      websiteId: plan.record.id,
      action: plan.restore ? 'restore' : isPublish ? 'publish' : 'deploy',
      phase: 'inspecting',
      updatedAt: startedAt,
      previousRelease: plan.record.activeRelease,
      previousOverride: plan.record.activeOverride,
      selectedServices: plan.selectedServices.length ? plan.selectedServices : undefined,
      managedResources: [],
      activated: false,
    }
    const history: DeploymentHistory = {
      id,
      scope: plan.record.scope,
      websiteId: plan.record.id,
      startedAt,
      action: checkpoint.action,
      status: 'running',
      message: isPublish ? 'Preparing publication' : 'Preparing deployment',
      backupVerified: false,
      backupBytes: 0,
      backupHash: '',
      previousImages: {},
      configHash: plan.configHash,
      previousRelease: plan.record.activeRelease,
      previousOverride: plan.record.activeOverride,
      selectedServices: plan.selectedServices.length ? plan.selectedServices : undefined,
      checkpoint,
      steps: structuredClone(steps),
      log: [],
    }
    await this.repository.saveHistory(history)
    this.running.set(id, run)
    this.setStep(run, 'inspect', 'running')
    this.report(run, 'Inspecting files', undefined, true)
    void this.execute(plan, run, history)
      .catch(() => {})
      .finally(() => {
        this.locks.delete(lock)
        void cleanSource(plan.source.temporary).catch(() => {})
      })
    return id
  }

  cancel(id: string, operationId: string): void {
    this.sessions.get(id)
    const run = this.running.get(operationId)
    if (!run || run.progress.sessionId !== id || run.progress.state !== 'running')
      throw new AppError('INVALID_REQUEST', 'This operation is not running in this connection.')
    if (!run.progress.cancellable)
      throw new AppError(
        'INVALID_REQUEST',
        'Activation has begun. Wait for verification, then use the backup to recover if needed.',
      )
    run.controller.abort()
    this.report(
      run,
      'Cancelling before activation',
      'Stopping source transfer/build. The current application has not been activated.',
      true,
    )
  }

  private async saveCheckpoint(
    sessionId: string,
    storageRoot: string | undefined,
    history: DeploymentHistory,
    run: Running,
    phase: DeploymentCheckpoint['phase'],
  ): Promise<void> {
    if (history.checkpoint) {
      history.checkpoint.phase = phase
      history.checkpoint.updatedAt = new Date().toISOString()
    }
    history.steps = run.progress.steps ? structuredClone(run.progress.steps) : undefined
    await this.repository.saveHistory(history)
    if (storageRoot && history.checkpoint) {
      await this.io
        .writeJson(
          sessionId,
          childPath(storageRoot, `checkpoints/${history.id}.json`),
          history.checkpoint,
        )
        .catch(() => {})
    }
  }

  private async acquireRemoteLock(
    sessionId: string,
    storageRoot: string,
    jobId: string,
  ): Promise<string> {
    const lockFile = childPath(storageRoot, '.lock.json')
    const fs = this.io.fs(sessionId)
    const existing = await fs.exists(lockFile)
    if (existing) {
      try {
        const lockData = JSON.parse((await fs.text(lockFile)).content) as {
          jobId?: string
          startedAt?: string
          releasedAt?: string
        }
        const ageMs = lockData.startedAt ? Date.now() - Date.parse(lockData.startedAt) : Infinity
        if (
          !lockData.releasedAt &&
          lockData.jobId &&
          lockData.jobId !== jobId &&
          ageMs < 30 * 60_000
        ) {
          throw new AppError(
            'FILE_CONFLICT',
            `Another deployment lock (${lockData.jobId}) is active on the VPS.`,
            'Wait for the other operation to finish or reconcile it first.',
          )
        }
      } catch (error) {
        if (error instanceof AppError && error.code === 'FILE_CONFLICT') throw error
      }
    }
    await this.io.writeJson(sessionId, lockFile, {
      jobId,
      startedAt: new Date().toISOString(),
    })
    return lockFile
  }

  private async releaseRemoteLock(sessionId: string, lockFile?: string): Promise<void> {
    if (!lockFile) return
    const fs = this.io.fs(sessionId)
    try {
      await sftpCall<void>((cb) => fs.sftp.unlink(lockFile, (e) => cb(e, undefined)))
    } catch {
      await this.io
        .writeJson(sessionId, lockFile, { releasedAt: new Date().toISOString() })
        .catch(() => {})
    }
  }

  private async execute(plan: Plan, run: Running, history: DeploymentHistory): Promise<void> {
    const id = plan.sessionId,
      signal = run.controller.signal,
      fs = this.io.fs(id),
      record = plan.record,
      isPublish = plan.kind === 'publish',
      selectedServices = plan.selectedServices.length
        ? plan.selectedServices
        : (record.config.compose?.services ?? [])
    let lastProgress = 0
    const onBytes = (bytes: number) => {
      run.progress.transferred += bytes
      if (Date.now() - lastProgress > 250) {
        lastProgress = Date.now()
        this.report(run, run.progress.stage)
      }
    }
    let activated = false
    let storageRoot: string | undefined
    let lockFile: string | undefined
    let nginxApplied: NginxApplyResult | undefined
    let releasePath: string | undefined
    let originalBackupPath: string | undefined
    let registeredOnFirstPublish = false
    const managedResources: ManagedResource[] = history.checkpoint?.managedResources ?? []

    try {
      // 1. Revalidate entire relevant source manifest and live state before staging
      if (!isPublish) {
        if (JSON.stringify(this.record(id, record.id)) !== JSON.stringify(record))
          throw new AppError('FILE_CONFLICT', 'Website configuration changed after preview.')
        const rawLive = await this.io.manifest(id, plan.baseline, plan.protectedPaths, signal)
        const retainedSet = new Set((record.retainedAssets ?? []).map((a) => a.path))
        const liveFiles = rawLive.files.filter((f) => !retainedSet.has(f.path))
        if (manifestHash(liveFiles) !== manifestHash(plan.current.files))
          throw new AppError(
            'FILE_CONFLICT',
            'Current source changed after preview. Create a new preview.',
          )
      }

      const freshIncoming = await this.io.manifest(id, plan.source, plan.protectedPaths, signal)
      const effectiveIncoming =
        plan.preview.method === 'partial'
          ? freshIncoming.files.filter((f) =>
              plan.selectedPaths.some((p) => f.path === p || f.path.startsWith(p + '/')),
            )
          : freshIncoming.files
      if (
        manifestHash(effectiveIncoming) !== manifestHash(plan.incoming.files) ||
        freshIncoming.skipped.some((s) => !plan.incoming.skipped.includes(s) && isMigrationPath(s))
      )
        throw new AppError('FILE_CONFLICT', 'Update source changed after preview.')

      const inspected = isPublish
        ? {
            model: plan.model,
            containers: [] as ContainerInfo[],
            configHash: plan.configHash,
            blocked: [] as string[],
            protected: [] as string[],
            protectedPaths: plan.protectedPaths,
          }
        : await this.inspect(id, record, plan.elevation, selectedServices)
      if (!isPublish && (inspected.configHash !== plan.configHash || inspected.blocked.length))
        throw new AppError(
          'FILE_CONFLICT',
          'Runtime configuration changed after preview or is unsafe.',
        )

      this.setStep(run, 'inspect', 'completed')

      // Ensure managed parent directory exists for /var/www/vps-manager/... on first static publish
      if (isPublish && record.config.projectPath.startsWith('/var/www/vps-manager/')) {
        const username = this.sessions.get(id).info.profile.username
        await this.sessions.exec(
          id,
          ensureManagedReleaseRootCommand('/var/www/vps-manager', username, plan.elevation),
          20000,
          signal,
        )
      }

      storageRoot = await this.ensureStorage(id, record)
      lockFile = await this.acquireRemoteLock(id, storageRoot, history.id)

      const backupRoot = childPath(storageRoot, `backups/${history.id}`),
        backup = childPath(backupRoot, 'source'),
        release = childPath(storageRoot, `releases/${history.id}`)
      releasePath = release
      originalBackupPath = childPath(backupRoot, 'original')
      await fs.mkdir(backupRoot)
      await fs.mkdir(backup)
      await fs.mkdir(release)
      history.backupPath = backup
      history.releasePath = release
      if (history.checkpoint) history.checkpoint.intendedRelease = release
      managedResources.push({ kind: 'release_dir', target: release, createdByJob: true })

      // 2. Backup current version (for updates & restores)
      if (!isPublish) {
        this.setStep(run, 'backup', 'running')
        this.report(
          run,
          'Saving the current version',
          'Copying the previous deployable source; persistent data and environment files stay in place.',
          true,
        )
        await this.saveCheckpoint(id, storageRoot, history, run, 'backing_up')
        await this.io.copy(id, plan.baseline, plan.current.files, backup, signal, {
          onBytes,
          onRetry: (done, total) =>
            this.report(
              run,
              'Saving the current version',
              `Backup copy paused after ${done} of ${total} files were verified. Retrying remaining files.`,
              true,
            ),
        })
        if (record.config.strategy === 'compose') {
          for (const service of selectedServices) {
            const image = inspected.containers.find((c) => c.service === service)!.image
            history.previousImages[service] = image
            await this.sessions.exec(
              id,
              `${docker(plan.elevation)} image tag ${q(image)} ${q(`vps-manager/backup-${history.id}/service-${hash(service).slice(0, 12)}:retained`)}`,
              30000,
              signal,
            )
          }
        }
        const backedUp = await this.io.manifest(
          id,
          { kind: 'remote', root: backup },
          plan.protectedPaths,
          signal,
        )
        history.backupVerified = true
        history.backupBytes = backedUp.bytes
        history.backupHash = manifestHash(backedUp.files)
        await this.io.writeJson(id, childPath(backupRoot, 'snapshot.json'), {
          id: history.id,
          websiteId: record.id,
          files: backedUp.files,
          images: history.previousImages,
          selectedServices,
          includes: ['application source', 'previous image references'],
          excludes: ['databases', 'persistent media', 'secrets', 'certificates'],
        })
        this.setStep(run, 'backup', 'completed')
      }

      // 3. Stage release — reuse verified unchanged files from previous release, transfer changed/new files with retry!
      this.setStep(run, 'stage', 'running')
      this.report(
        run,
        'Preparing the release',
        'Staging files and verifying every entry with SHA-256.',
        true,
      )
      await this.saveCheckpoint(id, storageRoot, history, run, 'staging')

      let verifiedTotal = 0
      const totalStageFiles = run.progress.filesTotal ?? plan.incoming.files.length
      const stageCallbacks = {
        onBytes,
        onFileVerified: () => {
          verifiedTotal++
          run.progress.filesTransferred = verifiedTotal
        },
        onRetry: (done: number, total: number) => {
          this.report(
            run,
            'Preparing the release',
            `The upload stopped after ${done} of ${total} files were verified. The app will retry the remaining files.`,
            true,
          )
        },
      }

      if (plan.preview.method === 'partial') {
        // Copy baseline files not being overwritten, then copy selected incoming files
        const incomingSet = new Set(plan.incoming.files.map((f) => f.path))
        const keepFromBaseline = plan.current.files.filter((f) => !incomingSet.has(f.path))
        await this.io.copy(id, plan.baseline, keepFromBaseline, release, signal, stageCallbacks)
        await this.io.copy(id, plan.source, plan.incoming.files, release, signal, stageCallbacks)
      } else if (!isPublish && plan.preview.method === 'full' && plan.current.files.length > 0) {
        // Reuse verified unchanged files from previous release; only upload changed/added/mode-changed files from source
        const currentByPath = new Map(plan.current.files.map((f) => [f.path, f]))
        const reuseFromBaseline: FileEntry[] = []
        const transferFromSource: FileEntry[] = []
        for (const file of plan.incoming.files) {
          const prev = currentByPath.get(file.path)
          if (
            prev &&
            prev.hash === file.hash &&
            prev.size === file.size &&
            (prev.mode & 0o755) === (file.mode & 0o755)
          ) {
            reuseFromBaseline.push(prev)
          } else {
            transferFromSource.push(file)
          }
        }
        if (reuseFromBaseline.length) {
          await this.io.copy(id, plan.baseline, reuseFromBaseline, release, signal, stageCallbacks)
        }
        if (transferFromSource.length) {
          await this.io.copy(id, plan.source, transferFromSource, release, signal, stageCallbacks)
        }
      } else {
        await this.io.copy(id, plan.source, plan.incoming.files, release, signal, stageCallbacks)
      }

      // Copy explicitly retained content-hashed assets from previous release for compatibility window
      if (record.config.strategy === 'static' && plan.retainedAssets.length > 0) {
        const retainedEntries: FileEntry[] = plan.retainedAssets.map((a) => ({
          path: a.path,
          hash: a.hash,
          size: a.size,
          mode: a.mode,
        }))
        await this.io.copy(id, plan.baseline, retainedEntries, release, signal, stageCallbacks)
      }

      // Verify the assembled release manifest completely before checking config / activation
      const assembled = await this.io.manifest(
        id,
        { kind: 'remote', root: release },
        plan.protectedPaths,
        signal,
      )
      const expectedAssembledMap = new Map<string, FileEntry>()
      if (plan.preview.method === 'partial') {
        for (const f of plan.current.files) expectedAssembledMap.set(f.path, f)
      }
      for (const f of plan.incoming.files) expectedAssembledMap.set(f.path, f)
      for (const a of plan.retainedAssets) {
        if (!expectedAssembledMap.has(a.path)) {
          expectedAssembledMap.set(a.path, {
            path: a.path,
            hash: a.hash,
            size: a.size,
            mode: a.mode,
          })
        }
      }
      const normalizeStaged = (entries: FileEntry[]): FileEntry[] =>
        entries.map((f) => ({ ...f, mode: f.mode & 0o755 || 0o644 }))
      if (
        manifestHash(normalizeStaged(assembled.files)) !==
        manifestHash(normalizeStaged([...expectedAssembledMap.values()]))
      ) {
        throw new AppError(
          'TRANSFER_INTERRUPTED',
          'The assembled release failed full manifest verification before activation.',
        )
      }

      // Write app-managed release identity marker for static origin/public verification
      if (record.config.strategy === 'static') {
        await this.io.writeText(id, childPath(release, '.vps-release-id'), `${history.id}\n`, 0o644)
      }
      run.progress.filesTransferred = totalStageFiles
      this.setStep(run, 'stage', 'completed')

      // 4. Checking configuration & building selected Compose services
      this.setStep(run, 'config', 'running')
      this.report(run, 'Checking configuration', undefined, true)
      await this.saveCheckpoint(id, storageRoot, history, run, 'checking_config')

      let override: string | undefined
      const expectedImages: Record<string, string> = {}
      if (record.config.strategy === 'compose') {
        override = childPath(storageRoot, `releases/${history.id}.compose.json`)
        if (history.checkpoint) history.checkpoint.intendedOverride = override
        managedResources.push({ kind: 'compose_override', target: override, createdByJob: true })
        const value = plan.restore
          ? {
              services: Object.fromEntries(
                Object.entries(plan.restore.previousImages).map(([name, image]) => [
                  name,
                  { image },
                ]),
              ),
            }
          : buildOverride(record.config, inspected.model!, release, history.id, selectedServices)
        await this.io.writeJson(id, override, value)

        const merged = parseComposeModel(
          await this.sessions.exec(
            id,
            composeAction(record.config, plan.elevation, 'config', override, selectedServices),
            30000,
            signal,
          ),
        )
        if (
          hash(
            JSON.stringify({
              ...merged,
              services: Object.fromEntries(
                Object.entries(merged.services).map(([name, s]) => [
                  name,
                  { ...s, image: undefined, build: undefined },
                ]),
              ),
            }),
          ) !==
          hash(
            JSON.stringify({
              ...inspected.model,
              services: Object.fromEntries(
                Object.entries(inspected.model!.services).map(([name, s]) => [
                  name,
                  { ...s, image: undefined, build: undefined },
                ]),
              ),
            }),
          )
        )
          throw new AppError(
            'FILE_CONFLICT',
            'The release override changed runtime infrastructure. Activation was blocked.',
          )
        if (!plan.restore) {
          this.report(
            run,
            'Checking configuration',
            `Building ${selectedServices.join(', ')}. No dependencies or database services are started.`,
            true,
          )
          const secrets = composeSecrets(inspected.model!)
          const output = new DeploymentLogSanitizer(
            (text) => this.report(run, 'Checking configuration', text),
            secrets,
          )
          await this.sessions.exec(
            id,
            composeAction(record.config, plan.elevation, 'build', override, selectedServices),
            30 * 60000,
            signal,
            (chunk) => output.feed(chunk),
          )
          output.flush()
        }
        for (const service of selectedServices) {
          const image = plan.restore?.previousImages[service] ?? merged.services[service].image
          if (!image)
            throw new AppError(
              'SERVICE_ERROR',
              'The release image reference could not be verified.',
            )
          const imageId = (
            await this.sessions.exec(
              id,
              `${docker(plan.elevation)} image inspect --format '{{.Id}}' ${q(image)}`,
              30000,
              signal,
            )
          ).trim()
          if (!/^sha256:[a-f0-9]{64}$/.test(imageId))
            throw new AppError('SERVICE_ERROR', 'The release image identity was not verified.')
          expectedImages[service] = imageId
        }
      }

      signal.throwIfAborted()
      if (!isPublish) {
        const beforeActivation = await this.inspect(id, record, plan.elevation, selectedServices)
        if (
          beforeActivation.configHash !== plan.configHash ||
          beforeActivation.blocked.length ||
          selectedServices.some(
            (name) =>
              beforeActivation.containers.find((c) => c.service === name)?.id !==
              inspected.containers.find((c) => c.service === name)?.id,
          )
        )
          throw new AppError(
            'FILE_CONFLICT',
            'Runtime configuration or application containers changed while building. Activation was stopped.',
          )
        if (record.config.strategy === 'static') {
          const currentRaw = await this.io.manifest(id, plan.baseline, plan.protectedPaths, signal)
          const retainedSet = new Set((record.retainedAssets ?? []).map((a) => a.path))
          const currentFiles = currentRaw.files.filter((f) => !retainedSet.has(f.path))
          if (
            manifestHash(currentFiles) !== manifestHash(plan.current.files) ||
            JSON.stringify(currentRaw.skipped) !== JSON.stringify(plan.current.skipped)
          )
            throw new AppError(
              'FILE_CONFLICT',
              'The document root changed during staging. Publication was stopped.',
            )
        }
      }
      this.setStep(run, 'config', 'completed')

      // 5. Publishing (activation + Nginx configuration if publishing)
      run.progress.cancellable = false
      this.setStep(run, 'publish', 'running')
      this.report(
        run,
        'Publishing',
        isPublish
          ? 'Activating the new release and configuring Nginx routing.'
          : 'Only the selected application is being switched. Databases and unselected services are retained.',
        true,
      )
      if (history.checkpoint) history.checkpoint.activated = true
      await this.saveCheckpoint(id, storageRoot, history, run, 'activating')

      const adapter = websiteAdapter(record.config)
      const nextRecord: WebsiteRecord = {
        ...record,
        activeRelease: release,
        activeOverride: override,
        activeReleaseId: history.id,
        retainedAssets: plan.retainedAssets.length ? plan.retainedAssets : undefined,
        updatedAt: new Date().toISOString(),
      }
      if (adapter.activationMayPartiallySucceed) {
        await this.repository.saveRecord(nextRecord)
        if (isPublish) registeredOnFirstPublish = true
      }
      activated = true
      await adapter.activate({
        sessionId: id,
        record,
        release,
        originalBackup: originalBackupPath,
        override,
        elevation: plan.elevation,
        io: this.io,
        sessions: this.sessions,
        selectedServices,
        firstPublish: isPublish,
      })
      managedResources.push({
        kind: record.config.strategy === 'static' ? 'release_symlink' : 'compose_service',
        target: record.config.projectPath,
        previousTarget: record.activeRelease,
        createdByJob: isPublish,
      })

      // Apply scoped Nginx configuration on first publish
      if (isPublish && plan.publishRequest) {
        const req = plan.publishRequest
        const acmeWebroot = req.strategy === 'static' ? record.config.projectPath : '/var/www/html'
        nginxApplied = await this.nginx.applySite({
          sessionId: id,
          elevation: plan.elevation,
          websiteId: record.id,
          jobId: history.id,
          domain: req.domain,
          aliases: req.aliases,
          httpsMode: req.httpsMode,
          certificatePath: req.httpsMode === 'existing_cert' ? req.certificatePath : undefined,
          certificateKeyPath:
            req.httpsMode === 'existing_cert' ? req.certificateKeyPath : undefined,
          acmeWebroot,
          staticRoot: req.strategy === 'static' ? record.config.projectPath : undefined,
          spaRouting: req.spaRouting,
          proxyTarget:
            req.strategy === 'compose' ? `http://127.0.0.1:${req.compose!.proxyPort}` : undefined,
          onLog: (msg) => this.report(run, 'Publishing', msg),
        })
        nextRecord.managedNginx = nginxApplied.managed
        managedResources.push(
          {
            kind: 'nginx_config',
            target: nginxApplied.managed.availablePath,
            hash: nginxApplied.managed.contentHash,
            createdByJob: nginxApplied.createdNew,
          },
          {
            kind: 'nginx_enabled',
            target: nginxApplied.managed.enabledPath,
            createdByJob: nginxApplied.createdNew,
          },
        )
        // Apply approved DNS integration records if explicitly configured & approved in preview
        if (req.dnsIntegration && plan.approvedDnsRecords?.length) {
          this.report(run, 'Publishing', 'Applying preview-approved DNS records.', true)
          const dnsRes = await applyApprovedDnsRecords(req.dnsIntegration, plan.approvedDnsRecords)
          if (dnsRes.applied.length)
            this.report(run, 'Publishing', `Updated DNS records: ${dnsRes.applied.join(', ')}`)
        }
      }

      await this.repository.saveRecord(nextRecord)
      if (isPublish) registeredOnFirstPublish = true
      this.setStep(run, 'publish', 'completed')

      // 6. Verifying the website (origin health, container identity, assets, DNS, HTTPS, external check)
      this.setStep(run, 'verify', 'running')
      this.report(run, 'Verifying the website', undefined, true)
      await this.saveCheckpoint(id, storageRoot, history, run, 'verifying')

      let health: HealthResult | undefined
      let runtimeHealthy = record.config.strategy === 'static'
      let readiness: ReadinessReport | undefined
      const deadline = Date.now() + record.config.healthTimeoutSeconds * 1000

      if (isPublish || record.managedNginx) {
        // Full origin + DNS + HTTPS + external readiness verification
        do {
          if (record.config.strategy === 'compose') {
            health = await this.checkUrl(id, record.config.healthUrl)
            const actual = (await this.discovery.containers(id, plan.elevation)).filter(
              (c) =>
                c.project === record.config.compose!.project &&
                c.directory === record.config.projectPath,
            )
            runtimeHealthy = Object.entries(expectedImages).every(([name, image]) => {
              const selected = actual.filter((c) => c.service === name)
              return (
                selected.length === 1 &&
                selected[0].image === image &&
                selected[0].state === 'running' &&
                !['unhealthy', 'starting'].includes(selected[0].health || '')
              )
            })
          }
          readiness = await verifyWebsiteReadiness({
            sessions: this.sessions,
            sessionId: id,
            record: nextRecord,
            elevation: plan.elevation,
            expectedReleaseId: record.config.strategy === 'static' ? history.id : undefined,
            expectedIndexHash: plan.expectedIndexHash,
            requiredAssets: plan.requiredAssets,
            dns: this.dns,
            external: this.external,
          })
          if (readiness.origin.ok && runtimeHealthy && (!health || health.state === 'healthy'))
            break
          if (Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2000))
        } while (Date.now() < deadline)

        // If ACME HTTPS was chosen and DNS already matches, issue and verify certificate now!
        if (
          isPublish &&
          plan.publishRequest?.httpsMode === 'acme' &&
          readiness?.origin.ok &&
          readiness.dns.status === 'matched' &&
          nextRecord.managedNginx
        ) {
          try {
            const acmeWebroot =
              record.config.strategy === 'static' ? record.config.projectPath : '/var/www/html'
            const issued = await this.nginx.issueAcmeAndUpgrade({
              sessionId: id,
              elevation: plan.elevation,
              websiteId: record.id,
              jobId: history.id,
              domain: record.config.domain,
              aliases: record.config.aliases ?? [],
              webroot: acmeWebroot,
              email: plan.publishRequest.acmeEmail,
              staticRoot:
                record.config.strategy === 'static' ? record.config.projectPath : undefined,
              spaRouting: record.config.spaRouting,
              proxyTarget:
                record.config.strategy === 'compose'
                  ? `http://127.0.0.1:${record.config.compose!.proxyPort}`
                  : undefined,
              existingManaged: nextRecord.managedNginx,
              onLog: (msg) => this.report(run, 'Verifying the website', msg, true),
            })
            nextRecord.config.certificatePath = issued.certificatePath
            nextRecord.config.certificateKeyPath = issued.certificateKeyPath
            nextRecord.managedNginx = issued.managed
            await this.repository.saveRecord(nextRecord)
            readiness = await verifyWebsiteReadiness({
              sessions: this.sessions,
              sessionId: id,
              record: nextRecord,
              elevation: plan.elevation,
              expectedReleaseId: record.config.strategy === 'static' ? history.id : undefined,
              expectedIndexHash: plan.expectedIndexHash,
              requiredAssets: plan.requiredAssets,
              dns: this.dns,
              external: this.external,
            })
          } catch (certError) {
            this.report(
              run,
              'Verifying the website',
              `HTTPS certificate issuance needs attention: ${mapError(certError, 'websites.acme').message}`,
              true,
            )
            readiness = {
              ...readiness!,
              state: 'https_needs_attention',
              summary:
                'Origin and DNS are ready, but HTTPS certificate issuance failed. Fix port 80/Certbot and select Check again.',
              https: {
                ...readiness!.https,
                status: 'needs_attention',
                detail: mapError(certError, 'websites.acme').message,
              },
            }
          }
        }

        if (!readiness?.origin.ok || !runtimeHealthy || (health && health.state !== 'healthy')) {
          throw new AppError(
            'SERVICE_ERROR',
            readiness?.origin.detail ||
              'The new release failed origin homepage/application verification.',
          )
        }

        nextRecord.readiness = readiness
        await this.repository.saveRecord(nextRecord)
        history.readinessState = readiness.state
        history.readiness = readiness
        run.progress.readiness = readiness
        history.lastVerifiedState = readiness.summary
        run.progress.lastVerifiedState = readiness.summary
        if (readiness.state === 'waiting_for_dns') {
          history.issueCode = 'DNS_PENDING'
          history.nextAction = 'Update the DNS record shown below, then select Check again.'
          run.progress.issueCode = 'DNS_PENDING'
          run.progress.nextAction = history.nextAction
        } else if (readiness.state === 'https_needs_attention') {
          history.issueCode = 'HTTPS_NEEDS_ATTENTION'
          history.nextAction = 'Verify certificate or port 80 ACME access, then select Check again.'
          run.progress.issueCode = 'HTTPS_NEEDS_ATTENTION'
          run.progress.nextAction = history.nextAction
        }
      } else {
        // Existing registered website without app-managed Nginx: verify healthUrl + containers + publicUrl
        do {
          health = await this.health(id, record.id)
          if (record.config.strategy === 'compose') {
            const actual = (await this.discovery.containers(id, plan.elevation)).filter(
              (c) =>
                c.project === record.config.compose!.project &&
                c.directory === record.config.projectPath,
            )
            runtimeHealthy = Object.entries(expectedImages).every(([name, image]) => {
              const selected = actual.filter((c) => c.service === name)
              return (
                selected.length === 1 &&
                selected[0].image === image &&
                selected[0].state === 'running' &&
                !['unhealthy', 'starting'].includes(selected[0].health || '')
              )
            })
          }
          if (health.state === 'healthy' && runtimeHealthy) break
          if (Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2000))
        } while (Date.now() < deadline)
        if (health?.state !== 'healthy' || !runtimeHealthy)
          throw new AppError(
            'SERVICE_ERROR',
            'The selected release did not pass runtime and application health checks. Use the verified application backup to restore; databases are untouched by the restore workflow.',
          )
        this.report(run, 'Verifying website routing')
        const routing = await this.checkUrl(id, record.config.publicUrl)
        if (routing.state !== 'healthy')
          throw new AppError(
            'SERVICE_ERROR',
            'Application health passed, but public website routing did not verify. Inspect routing or restore the application backup.',
          )
        history.readinessState = 'live'
        history.lastVerifiedState = `Application and routing verified (${record.config.publicUrl}).`
        run.progress.lastVerifiedState = history.lastVerifiedState
      }

      this.setStep(run, 'verify', 'completed')
      history.status = plan.restore ? 'restored' : 'completed'
      history.message = readiness
        ? readiness.summary
        : 'Application runtime, health and configured public routing verified from the server. Database state was not restored.'
      await this.saveCheckpoint(id, storageRoot, history, run, 'completed')
    } catch (error) {
      const mapped = mapError(error, isPublish ? 'websites.publish' : 'websites.deploy')
      const activeStep = run.progress.steps?.find((s) => s.status === 'running')
      if (activeStep) this.setStep(run, activeStep.id, 'failed', mapped.message)

      if (run.interrupted) {
        history.status = 'interrupted'
        history.issueCode = activated
          ? 'INTERRUPTED_AT_ACTIVATION'
          : 'INTERRUPTED_BEFORE_ACTIVATION'
        history.message = activated
          ? 'The connection dropped while publishing. Reconnect so VPS Manager can check which release is live before continuing.'
          : `${mapped.message} The published application was not switched.`
        history.nextAction = activated
          ? 'Reconnect and run Reconcile to check which release is live before continuing.'
          : 'Reconnect and retry the deployment.'
        await this.saveCheckpoint(id, storageRoot, history, run, 'interrupted')
      } else if (signal.aborted && !activated) {
        history.status = 'cancelled'
        history.message = `${mapped.message} The published application was not switched.`
        history.lastVerifiedState = isPublish
          ? 'No live site was published; uploaded source folder preserved.'
          : 'Previous live release remained untouched.'
        history.nextAction = 'Retry when ready.'
        await this.saveCheckpoint(id, storageRoot, history, run, 'cancelled')
      } else {
        history.status = 'failed'
        let recoveryNote = ''
        // Safe automatic recovery after activation failure
        if (activated && releasePath) {
          await this.saveCheckpoint(id, storageRoot, history, run, 'recovering')
          const adapter = websiteAdapter(record.config)
          if (isPublish) {
            // Undo app-owned resources for failed first publish, verifying ownership first!
            try {
              if (nginxApplied) {
                const nginxUndo = await this.nginx.rollbackSite({
                  sessionId: id,
                  elevation: plan.elevation,
                  websiteId: record.id,
                  availablePath: nginxApplied.managed.availablePath,
                  enabledPath: nginxApplied.managed.enabledPath,
                  expectedHash: nginxApplied.managed.contentHash,
                  previousContent: nginxApplied.previousContent,
                  createdNew: nginxApplied.createdNew,
                })
                recoveryNote += nginxUndo.reverted
                  ? nginxUndo.configValid
                    ? ' App-owned Nginx changes were reverted and configuration rechecked.'
                    : ' App-owned Nginx changes were reverted, but post-rollback Nginx validation needs inspection.'
                  : ' Nginx config ownership changed; manual inspection required.'
              }
              await adapter
                .rollback({
                  sessionId: id,
                  record,
                  expectedCurrentRelease: releasePath,
                  elevation: plan.elevation,
                  io: this.io,
                  sessions: this.sessions,
                  selectedServices,
                  firstPublish: true,
                })
                .catch(() => false)
              if (registeredOnFirstPublish) {
                await this.repository.removeRecord(record.scope, record.id).catch(() => {})
              }
              history.autoRecovered = true
              history.lastVerifiedState =
                'App-owned first-publish changes were undone; uploaded source folder was preserved.'
              history.nextAction = 'Review diagnostics, fix the issue, and retry publishing.'
            } catch {
              history.issueCode = 'ROLLBACK_FAILED'
              history.lastVerifiedState = 'First-publish cleanup was incomplete.'
              history.nextAction =
                'Inspect Nginx configuration and created resources before retrying.'
            }
          } else if (adapter.supportsAutoRollback && !plan.restore) {
            // Static update failed verification: restore previous verified release and RECHECK failing condition!
            try {
              const reverted = await adapter.rollback({
                sessionId: id,
                record,
                previousRelease: record.activeRelease,
                originalBackup: originalBackupPath,
                expectedCurrentRelease: releasePath,
                elevation: plan.elevation,
                io: this.io,
                sessions: this.sessions,
              })
              if (reverted) {
                await this.repository.saveRecord({
                  ...record,
                  updatedAt: new Date().toISOString(),
                })
                // Mandatory post-recovery verification check
                const postCheck = record.managedNginx
                  ? (
                      await verifyWebsiteReadiness({
                        sessions: this.sessions,
                        sessionId: id,
                        record,
                        elevation: plan.elevation,
                        dns: this.dns,
                        external: this.external,
                      })
                    ).origin.ok
                  : (await this.health(id, record.id)).state === 'healthy'
                if (postCheck) {
                  history.autoRecovered = true
                  history.lastVerifiedState = 'Previous release restored and verified.'
                  history.nextAction = 'Review the failed release details and retry after fixing.'
                  recoveryNote =
                    ' The new release failed the homepage check. VPS Manager restored and verified the previous release.'
                } else {
                  history.issueCode = 'ROLLBACK_FAILED'
                  history.lastVerifiedState =
                    'Previous release was restored, but post-recovery health check still failed.'
                  history.nextAction = 'Inspect Nginx and server health immediately.'
                  recoveryNote = ' Automatic rollback completed, but health recheck did not pass.'
                }
              }
            } catch {
              history.issueCode = 'ROLLBACK_FAILED'
              history.lastVerifiedState = 'Automatic rollback failed; manual recovery required.'
              history.nextAction =
                'Inspect the document root and use Deployment history to restore.'
            }
          } else {
            history.lastVerifiedState =
              'Activation began; automatic rollback is skipped for stateful services to protect database/user data.'
            history.nextAction =
              'Inspect runtime logs and use Restore previous version from Deployment history if safe.'
          }
        } else {
          history.lastVerifiedState = isPublish
            ? 'No live site was published; uploaded source folder preserved.'
            : 'The published application was not switched.'
          history.nextAction = mapped.suggestion || 'Fix the issue and retry.'
        }
        history.message =
          recoveryNote && history.autoRecovered && !isPublish
            ? recoveryNote.trim()
            : mapped.message +
              (recoveryNote ||
                (activated
                  ? ' Activation began; inspect runtime state before recovery.'
                  : ' The published application was not switched.'))
        await this.saveCheckpoint(id, storageRoot, history, run, 'failed')
      }
    } finally {
      if (!run.interrupted || !activated) {
        await this.releaseRemoteLock(id, lockFile)
      }
      history.endedAt = new Date().toISOString()
      run.progress.finishedAt = history.endedAt
      run.progress.state = history.status
      run.progress.cancellable = false
      run.progress.issueCode = history.issueCode
      run.progress.lastVerifiedState = history.lastVerifiedState
      run.progress.nextAction = history.nextAction
      run.progress.retryable = history.status === 'failed' || history.status === 'cancelled'
      this.report(run, history.status, history.message, true)
      history.log = [...run.progress.log]
      history.steps = run.progress.steps ? structuredClone(run.progress.steps) : undefined
      await this.repository.saveHistory(history)
      if (this.running.size > 100)
        for (const [key, value] of this.running)
          if (value.progress.state !== 'running' && key !== history.id) {
            this.running.delete(key)
            break
          }
    }
  }

  async checkReadiness(
    id: string,
    websiteId: string,
    elevation: Elevation,
    attemptAcme = false,
  ): Promise<ReadinessReport> {
    const record = this.record(id, websiteId)
    let report = await verifyWebsiteReadiness({
      sessions: this.sessions,
      sessionId: id,
      record,
      elevation,
      expectedReleaseId: record.activeReleaseId,
      dns: this.dns,
      external: this.external,
    })

    if (
      attemptAcme &&
      record.config.httpsMode === 'acme' &&
      !record.config.certificatePath &&
      report.origin.ok &&
      report.dns.status === 'matched' &&
      record.managedNginx
    ) {
      const acmeWebroot =
        record.config.strategy === 'static' ? record.config.projectPath : '/var/www/html'
      const issued = await this.nginx.issueAcmeAndUpgrade({
        sessionId: id,
        elevation,
        websiteId: record.id,
        jobId: randomUUID(),
        domain: record.config.domain,
        aliases: record.config.aliases ?? [],
        webroot: acmeWebroot,
        staticRoot: record.config.strategy === 'static' ? record.config.projectPath : undefined,
        spaRouting: record.config.spaRouting,
        proxyTarget:
          record.config.strategy === 'compose' && record.config.compose?.proxyPort
            ? `http://127.0.0.1:${record.config.compose.proxyPort}`
            : undefined,
        existingManaged: record.managedNginx,
      })
      record.config.certificatePath = issued.certificatePath
      record.config.certificateKeyPath = issued.certificateKeyPath
      record.managedNginx = issued.managed
      report = await verifyWebsiteReadiness({
        sessions: this.sessions,
        sessionId: id,
        record,
        elevation,
        expectedReleaseId: record.activeReleaseId,
        dns: this.dns,
        external: this.external,
      })
    }

    const updated: WebsiteRecord = {
      ...record,
      readiness: report,
      updatedAt: new Date().toISOString(),
    }
    await this.repository.saveRecord(updated)

    // Update latest history & progress event without starting a new deployment
    const latest = this.repository.latestHistory(this.scope(id), websiteId)
    if (latest) {
      latest.readinessState = report.state
      latest.readiness = report
      latest.lastVerifiedState = report.summary
      await this.repository.saveHistory(latest)
      this.emit({
        type: 'website-deployment',
        operation: historyToProgress(id, latest, updated.config.publicUrl),
      })
    }
    return report
  }

  async reconcile(
    id: string,
    websiteId: string,
    elevation: Elevation,
  ): Promise<ReconciliationResult> {
    const record = this.record(id, websiteId)
    const latest = this.repository.latestHistory(this.scope(id), websiteId)
    const fs = this.io.fs(id)
    const issues: WebsiteIssue[] = []

    if (!latest || latest.status !== 'interrupted') {
      return {
        jobId: latest?.id ?? '',
        websiteId,
        status: 'clean',
        summary: 'No interrupted deployment requires reconciliation.',
        canRestorePrevious: false,
        canRetry: true,
        nextAction: 'You can deploy normally.',
        issues,
      }
    }

    const checkpoint = latest.checkpoint
    let observedRelease: string | undefined
    let status: ReconciliationResult['status'] = 'unknown'
    let summary = 'Could not determine which release is live. Inspect the server before continuing.'
    let nextAction = 'Inspect the server state in Files or Terminal before retrying.'

    if (record.config.strategy === 'static') {
      try {
        observedRelease = await fs.realpath(record.config.projectPath)
        if (checkpoint?.intendedRelease && observedRelease === checkpoint.intendedRelease) {
          const ok = (await this.health(id, websiteId)).state === 'healthy'
          status = ok ? 'live_new' : 'partial'
          summary = ok
            ? 'The intended new static release is live and verified on the VPS.'
            : 'The new static release symlink is active, but homepage verification failed.'
          nextAction = ok
            ? 'Reconciliation complete. You may continue normal updates.'
            : 'Restore the previous verified release from Deployment history.'
          if (ok) {
            await this.repository.saveRecord({
              ...record,
              activeRelease: observedRelease,
              activeReleaseId: latest.id,
              updatedAt: new Date().toISOString(),
            })
          }
        } else if (
          (checkpoint?.previousRelease && observedRelease === checkpoint.previousRelease) ||
          observedRelease === record.config.projectPath
        ) {
          status = 'live_previous'
          summary =
            'The previous release is still live; the interrupted switch did not take effect.'
          nextAction = 'Safe to retry the deployment.'
        } else {
          status = 'unknown'
          issues.push({
            code: 'LIVE_STATE_DRIFT',
            severity: 'warning',
            resource: observedRelease,
            message: `Document root currently resolves to ${observedRelease}, which matches neither the previous nor intended release.`,
          })
        }
      } catch {
        status = 'unknown'
      }
    } else if (record.config.strategy === 'compose') {
      try {
        const containers = (await this.discovery.containers(id, elevation)).filter(
          (c) =>
            c.project === record.config.compose!.project &&
            c.directory === record.config.projectPath,
        )
        const targetServices = checkpoint?.selectedServices ?? record.config.compose!.services
        const allPrev = targetServices.every(
          (svc) =>
            latest.previousImages[svc] &&
            containers.find((c) => c.service === svc)?.image === latest.previousImages[svc],
        )
        const anyPrev = targetServices.some(
          (svc) =>
            latest.previousImages[svc] &&
            containers.find((c) => c.service === svc)?.image === latest.previousImages[svc],
        )
        if (allPrev) {
          status = 'live_previous'
          summary = 'All selected Compose services are still running their previous images.'
          nextAction = 'Safe to retry the deployment.'
        } else if (anyPrev) {
          status = 'partial'
          summary =
            'Some selected Compose services switched images while others remained on the previous image.'
          nextAction =
            'Use Restore previous version or inspect the running containers before retrying.'
          issues.push({
            code: 'PARTIAL_ACTIVATION',
            severity: 'warning',
            message: summary,
          })
        } else {
          const healthy = (await this.health(id, websiteId)).state === 'healthy'
          status = healthy ? 'live_new' : 'partial'
          summary = healthy
            ? 'All selected Compose services switched to the new images and passed health checks.'
            : 'Compose services switched images, but application health did not pass.'
          nextAction = healthy
            ? 'Reconciliation complete.'
            : 'Inspect application logs or restore the previous verified backup.'
        }
      } catch {
        status = 'unknown'
      }
    }

    // Clear stale remote lock and mark checkpoint reconciled
    const storageRoot = this.storage(record)
    await this.releaseRemoteLock(id, childPath(storageRoot, '.lock.json'))
    if (latest.checkpoint) {
      latest.checkpoint.reconciledAt = new Date().toISOString()
    }
    latest.lastVerifiedState = summary
    latest.nextAction = nextAction
    await this.repository.saveHistory(latest)

    return {
      jobId: latest.id,
      websiteId,
      status,
      summary,
      observedRelease,
      expectedRelease: checkpoint?.intendedRelease,
      previousRelease: checkpoint?.previousRelease,
      canRestorePrevious: latest.backupVerified && status !== 'live_previous',
      canRetry: status === 'live_previous' || status === 'live_new',
      nextAction,
      issues,
    }
  }

  async restore(
    id: string,
    websiteId: string,
    historyId: string,
    elevation: Elevation,
  ): Promise<string | null> {
    const record = this.record(id, websiteId),
      history = this.history(id, websiteId).find((h) => h.id === historyId)
    this.free(id, record)
    if (
      !history?.backupVerified ||
      !history.backupPath ||
      !history.backupPath.startsWith(childPath(this.storage(record), 'backups') + '/')
    )
      throw new AppError(
        'INVALID_REQUEST',
        'This entry has no verified application restoration point.',
      )
    const restoreServices = history.selectedServices?.length
      ? history.selectedServices
      : (record.config.compose?.services ?? [])
    const inspected = await this.inspect(id, record, elevation, restoreServices)
    if (inspected.configHash !== history.configHash || inspected.blocked.length)
      throw new AppError(
        'FILE_CONFLICT',
        'The runtime mapping changed. Automatic application restore is unsafe.',
      )
    const source: ProjectSource = { kind: 'remote', root: history.backupPath }
    const incoming = await this.io.manifest(id, source, inspected.protectedPaths)
    if (manifestHash(incoming.files) !== history.backupHash)
      throw new AppError('FILE_CONFLICT', 'The backup content changed or is incomplete.')
    for (const image of Object.values(history.previousImages))
      await this.sessions.exec(
        id,
        `${docker(elevation)} image inspect --format '{{.Id}}' ${q(image)}`,
      )
    const baseline = await this.baseline(id, record)
    const rawCurrent = await this.io.manifest(id, baseline, inspected.protectedPaths)
    const retainedSet = new Set((record.retainedAssets ?? []).map((a) => a.path))
    const current: Manifest = {
      ...rawCurrent,
      files: rawCurrent.files.filter((f) => !retainedSet.has(f.path)),
    }
    current.bytes = current.files.reduce((sum, f) => sum + f.size, 0)
    this.free(id, record)
    const lock = this.lockKey(id, record)
    this.locks.add(lock)
    try {
      if (
        !(await this.confirm(
          'Restore application',
          `Restore the application backup for ${record.config.domain}?`,
          `Backup: ${history.startedAt}\n${incoming.files.length} source files; selected services: ${restoreServices.join(', ') || 'static assets'}\n\nThis restores application source/images only. Databases, current user data, media, environment variables and certificates are never restored. The previous application may be incompatible with the current database schema. The current application is backed up first.`,
        ))
      )
        return null
      const preview: DeploymentPreview = {
        token: randomUUID(),
        websiteId,
        kind: 'update',
        expiresAt: Date.now() + 60000,
        method: 'full',
        changes: compareFiles(current.files, incoming.files, 'full'),
        bytes: incoming.bytes,
        fileCount: incoming.files.length,
        services: restoreServices,
        protected: incoming.skipped,
        blocked: [],
        warnings: [],
        freeBytes: 0,
      }
      return await this.start(
        {
          kind: 'update',
          sessionId: id,
          record,
          baseline,
          current,
          source,
          incoming,
          preview,
          elevation,
          ...inspected,
          restore: history,
          selectedPaths: [],
          selectedServices: restoreServices,
          retainedAssets: [],
          requiredAssets: [],
          expectedIndexHash: incoming.files.find((f) => f.path === 'index.html')?.hash,
        },
        lock,
      )
    } finally {
      if (
        ![...this.running.values()].some((r) => r.lock === lock && r.progress.state === 'running')
      )
        this.locks.delete(lock)
    }
  }

  private async checkUrl(id: string, url: string): Promise<HealthResult> {
    const at = new Date().toISOString()
    try {
      const code = Number((await this.sessions.exec(id, healthCommand(url), 20000)).trim())
      return {
        at,
        url,
        code,
        state: code >= 200 && code < 400 ? 'healthy' : 'unhealthy',
        detail: `HTTP ${code || 'unknown'} from the server; redirects are not followed.`,
      }
    } catch {
      return {
        at,
        url,
        state: 'unreachable',
        detail:
          'The server could not verify this HTTP(S) endpoint. Check connectivity, TLS, routing and permissions.',
      }
    }
  }

  async health(id: string, websiteId: string): Promise<HealthResult> {
    return this.checkUrl(id, this.record(id, websiteId).config.healthUrl)
  }

  async logs(id: string, websiteId: string, elevation: Elevation): Promise<string> {
    const record = this.record(id, websiteId)
    if (record.config.strategy !== 'compose')
      return 'Application logs are available for registered Compose services. Deployment logs are in History.'
    const model = parseComposeModel(
      await this.sessions.exec(id, composeAction(record.config, elevation, 'config')),
    )
    const lines: string[] = []
    const sanitizer = new DeploymentLogSanitizer((line) => lines.push(line), composeSecrets(model))
    sanitizer.feed(
      await this.sessions.exec(
        id,
        composeAction(record.config, elevation, 'logs', record.activeOverride),
        20000,
      ),
    )
    sanitizer.flush()
    return lines.slice(-150).join('\n')
  }

  async restart(id: string, websiteId: string, elevation: Elevation): Promise<void> {
    const record = this.record(id, websiteId)
    this.free(id, record)
    if (record.config.strategy !== 'compose')
      throw new AppError(
        'UNSUPPORTED_OPERATION',
        'Only mapped Compose application services support restart.',
      )
    const inspected = await this.inspect(id, record, elevation)
    if (inspected.blocked.length)
      throw new AppError('PERMISSION_DENIED', inspected.blocked.join(' '))
    this.free(id, record)
    const lock = this.lockKey(id, record)
    this.locks.add(lock)
    try {
      if (
        await this.confirm(
          'Restart website',
          `Restart ${record.config.domain}?`,
          `Only ${record.config.compose!.services.join(', ')} will be restarted. Database/dependency services are not restarted. Authorization: ${elevation}.`,
        )
      )
        await this.sessions.exec(
          id,
          composeAction(record.config, elevation, 'restart', record.activeOverride),
          60000,
        )
    } finally {
      this.locks.delete(lock)
    }
  }

  async nginxDiagnostic(id: string, reload: boolean, elevation: Elevation): Promise<string> {
    if (
      reload &&
      !(await this.confirm(
        'Reload Nginx',
        'Reload the shared Nginx service after validating its configuration?',
        'This is a shared service operation and may affect all hosted websites. No configuration or certificate files are edited.',
      ))
    )
      return 'Reload cancelled.'
    const output = await this.sessions.exec(id, nginxTestCommand(elevation), 20000)
    const warnings = detectNginxTestWarnings(output)
    if (warnings.length) {
      throw new AppError('SERVICE_ERROR', `Nginx reported conflicting server names: ${warnings[0]}`)
    }
    if (reload) await this.sessions.exec(id, nginxReloadCommand(elevation), 30000)
    return reload
      ? 'Nginx configuration tested and service reload completed.'
      : 'Nginx configuration test passed. No reload performed.'
  }
}
