import { z } from 'zod'

export const relativeWebsitePath = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (v) =>
      !v.startsWith('/') &&
      !v.includes('\\') &&
      !/[\x00-\x1f\x7f]/.test(v) &&
      v.split('/').every((p) => p !== '' && p !== '.' && p !== '..'),
    'Use a relative path without traversal or control characters.',
  )
export const websitePath = z
  .string()
  .min(2)
  .max(4096)
  .startsWith('/')
  .refine(
    (v) => !/[\x00-\x1f\x7f\\]/.test(v) && !v.split('/').includes('..'),
    'Use an absolute POSIX path without traversal.',
  )
export const websiteDomain = z
  .string()
  .trim()
  .toLowerCase()
  .max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/)
export const routePathSchema = z
  .string()
  .trim()
  .min(1)
  .max(512)
  .startsWith('/')
  .refine(
    (v) => !/[\s\x00-\x1f\x7f\\?#]/.test(v) && !v.includes('..'),
    'Use a relative URL route starting with / without spaces, query parameters or fragments.',
  )
export const endpointSchema = z
  .string()
  .max(2048)
  .refine((v) => {
    try {
      const u = new URL(v)
      return (
        ['http:', 'https:'].includes(u.protocol) &&
        !!u.hostname &&
        !u.username &&
        !u.password &&
        !u.search &&
        !u.hash &&
        !/[\x00-\x20\x7f]/.test(v)
      )
    } catch {
      return false
    }
  }, 'Use an HTTP(S) endpoint without credentials, query parameters or fragments.')
export const serviceName = z
  .string()
  .max(100)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/)
export const publicIpSchema = z
  .string()
  .trim()
  .refine(
    (v) => z.ipv4().safeParse(v).success || z.ipv6().safeParse(v).success,
    'Enter a valid IPv4 or IPv6 address.',
  )
export const defaultProtectedPaths = ['uploads', 'media', 'storage', 'data', 'pgdata']

export const websiteIssueCodeSchema = z.enum([
  'WRONG_TARGET',
  'SSH_AUTH_FAILED',
  'INVALID_SOURCE_FOLDER',
  'ACTIVE_OR_SHARED_ROOT',
  'UNSUPPORTED_HOSTING',
  'PERMISSION_DENIED',
  'CORRUPT_ARCHIVE',
  'INVALID_PATH_OR_LINK',
  'SIZE_OR_ENTRY_LIMIT',
  'GIT_REVISION_MISMATCH',
  'MISSING_OR_STALE_ASSET',
  'UNMATCHED_PATCH_PATH',
  'CASE_COLLISION',
  'PERMISSION_ONLY_CHANGE',
  'NO_CHANGES',
  'INCOMPLETE_STATIC_BUILD',
  'UNEXPECTED_DELETIONS',
  'PATH_TYPE_CONFLICT',
  'SOURCE_DRIFT',
  'LIVE_STATE_DRIFT',
  'DUPLICATE_JOB',
  'SERVICE_SCOPE_UNCERTAIN',
  'ACTIVE_TRANSFER',
  'DISK_OR_QUOTA_EXCEEDED',
  'INODE_EXHAUSTED',
  'DOCKER_STORAGE_LOW',
  'TRANSFER_INTERRUPTED',
  'HASH_MISMATCH',
  'STAGING_ACCESS_DENIED',
  'BUILDER_UNAVAILABLE',
  'COMPOSE_CONFIG_INVALID',
  'MISSING_BUILD_CONTEXT',
  'BUILD_FAILED',
  'MOUNT_MISMATCH',
  'IMAGE_UNVERIFIED',
  'SERVICE_UNREADY',
  'DOMAIN_CONFLICT',
  'NGINX_BASELINE_INVALID',
  'NGINX_TEST_FAILED',
  'NGINX_RELOAD_FAILED',
  'PORT_CONFLICT',
  'DNS_PENDING',
  'DNS_MISMATCH',
  'IPV6_MISMATCH',
  'HTTPS_NEEDS_ATTENTION',
  'REDIRECT_MISMATCH',
  'STALE_PUBLIC_CONTENT',
  'PROTECTED_DATA_BLOCKED',
  'MIGRATION_REQUIRED',
  'DATABASE_UNREADY',
  'INCOMPATIBLE_ROLLBACK',
  'INTERRUPTED_BEFORE_ACTIVATION',
  'INTERRUPTED_AT_ACTIVATION',
  'MISSING_OR_CORRUPT_BACKUP',
  'PARTIAL_ACTIVATION',
  'ROLLBACK_FAILED',
  'LATE_REGRESSION',
])
export type WebsiteIssueCode = z.infer<typeof websiteIssueCodeSchema>

export const websiteIssueSchema = z
  .object({
    code: websiteIssueCodeSchema,
    severity: z.enum(['blocker', 'warning', 'info']),
    message: z.string().max(1000),
    resource: z.string().max(512).optional(),
    action: z.string().max(512).optional(),
    retryable: z.boolean().optional(),
  })
  .strict()
export type WebsiteIssue = z.infer<typeof websiteIssueSchema>

export const readinessStateSchema = z.enum([
  'ready_on_vps',
  'waiting_for_dns',
  'https_needs_attention',
  'live',
  'unhealthy',
])
export type ReadinessState = z.infer<typeof readinessStateSchema>

export const dnsRecordGuidanceSchema = z
  .object({
    type: z.enum(['A', 'AAAA', 'CNAME']),
    host: z.string().max(255),
    value: z.string().max(255),
    observed: z.array(z.string().max(255)).max(20),
    matched: z.boolean(),
  })
  .strict()
export type DnsRecordGuidance = z.infer<typeof dnsRecordGuidanceSchema>

export const httpProbeResultSchema = z
  .object({
    ok: z.boolean(),
    code: z.number().int().optional(),
    url: z.string().max(2048),
    releaseMatched: z.boolean().optional(),
    redirectTo: z.string().max(2048).optional(),
    detail: z.string().max(1000),
    vantage: z.enum(['server', 'external', 'both']).optional(),
  })
  .strict()
export type HttpProbeResult = z.infer<typeof httpProbeResultSchema>

export const readinessReportSchema = z
  .object({
    at: z.string(),
    state: readinessStateSchema,
    summary: z.string().max(1000),
    origin: httpProbeResultSchema,
    publicCheck: httpProbeResultSchema,
    assets: z
      .object({
        checked: z.number().int().nonnegative(),
        missing: z.array(z.string().max(512)).max(100),
        mismatched: z.array(z.string().max(512)).max(100),
      })
      .strict()
      .optional(),
    dns: z
      .object({
        status: z.enum(['matched', 'pending', 'mismatch', 'unknown']),
        targetIpv4: z.string().max(64).optional(),
        targetIpv6: z.string().max(64).optional(),
        observedIpv4: z.array(z.string().max(64)).max(20),
        observedIpv6: z.array(z.string().max(64)).max(20),
        records: z.array(dnsRecordGuidanceSchema).max(40),
        detail: z.string().max(1000),
      })
      .strict(),
    https: z
      .object({
        required: z.boolean(),
        status: z.enum(['valid', 'pending', 'needs_attention', 'not_required']),
        issuer: z.string().max(300).optional(),
        expires: z.string().max(120).optional(),
        certificatePath: websitePath.optional(),
        detail: z.string().max(1000),
      })
      .strict(),
    issues: z.array(websiteIssueSchema).max(50),
  })
  .strict()
export type ReadinessReport = z.infer<typeof readinessReportSchema>

export const httpsModeSchema = z.enum(['http', 'existing_cert', 'acme'])
export type HttpsMode = z.infer<typeof httpsModeSchema>

export const websiteInputSchema = z
  .object({
    name: z.string().trim().min(1).max(100),
    domain: websiteDomain,
    aliases: z.array(websiteDomain).max(20).optional(),
    projectPath: websitePath,
    sourcePath: websitePath.optional(),
    strategy: z.enum(['compose', 'static', 'manual']),
    healthUrl: endpointSchema,
    publicUrl: endpointSchema,
    checkRoute: routePathSchema.optional(),
    httpsMode: httpsModeSchema.optional(),
    certificatePath: websitePath.optional(),
    certificateKeyPath: websitePath.optional(),
    nginxConfigPath: websitePath.optional(),
    nginxEnabledPath: websitePath.optional(),
    publicIpv4: publicIpSchema.optional(),
    publicIpv6: publicIpSchema.optional(),
    spaRouting: z.boolean().optional(),
    staticEntryFiles: z.array(relativeWebsitePath).max(100).optional(),
    retainHashedAssetsHours: z.number().int().min(0).max(168).optional(),
    healthTimeoutSeconds: z.number().int().min(10).max(300).default(60),
    protectedPaths: z.array(relativeWebsitePath).max(50),
    compose: z
      .object({
        project: z
          .string()
          .max(100)
          .regex(/^[a-z0-9][a-z0-9_-]*$/),
        files: z.array(relativeWebsitePath).min(1).max(8),
        services: z.array(serviceName).min(1).max(12),
        envFile: websitePath.optional(),
        sharedPaths: z.array(relativeWebsitePath).max(30).optional(),
        proxyService: serviceName.optional(),
        proxyPort: z.number().int().min(1).max(65535).optional(),
        databaseService: serviceName.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine(
    (v) => v.strategy !== 'compose' || !!v.compose,
    'Configure the Compose project and services.',
  )
  .refine((v) => {
    try {
      return new URL(v.publicUrl).hostname.toLowerCase() === v.domain
    } catch {
      return false
    }
  }, 'Public URL must use the configured domain.')
export type WebsiteInput = z.infer<typeof websiteInputSchema>

export const managedNginxSchema = z
  .object({
    availablePath: websitePath,
    enabledPath: websitePath,
    contentHash: z.string().max(64),
    ownedByApp: z.boolean(),
  })
  .strict()
export type ManagedNginx = z.infer<typeof managedNginxSchema>

export const retainedAssetSchema = z
  .object({
    path: relativeWebsitePath,
    hash: z.string().max(64),
    size: z.number().nonnegative(),
    mode: z.number().int().nonnegative(),
    expiresAt: z.string(),
  })
  .strict()
export type RetainedAsset = z.infer<typeof retainedAssetSchema>

export const websiteRecordSchema = z
  .object({
    id: z.string().uuid(),
    scope: z.string().max(600),
    config: websiteInputSchema,
    createdAt: z.string(),
    updatedAt: z.string(),
    activeRelease: websitePath.optional(),
    activeOverride: websitePath.optional(),
    activeReleaseId: z.string().max(100).optional(),
    managedNginx: managedNginxSchema.optional(),
    retainedAssets: z.array(retainedAssetSchema).max(500).optional(),
    readiness: readinessReportSchema.optional(),
  })
  .strict()
export type WebsiteRecord = z.infer<typeof websiteRecordSchema>

export type Elevation = 'none' | 'sudo'
export type UpdateMethod = 'full' | 'partial' | 'rebuild'

export const updateSourceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local'), token: z.string().uuid() }).strict(),
  z.object({ kind: z.literal('remote'), path: websitePath }).strict(),
  z
    .object({
      kind: z.literal('git'),
      url: z.string().max(2048),
      revision: z.string().regex(/^[a-fA-F0-9]{40}$/),
    })
    .strict(),
  z.object({ kind: z.literal('current') }).strict(),
])
export type UpdateSource = z.infer<typeof updateSourceSchema>

export const dnsIntegrationSchema = z
  .object({
    provider: z.literal('cloudflare'),
    zoneId: z
      .string()
      .trim()
      .regex(/^[a-fA-F0-9]{32}$/),
    apiToken: z.string().min(10).max(512),
    proxied: z.boolean().default(false),
  })
  .strict()
export type DnsIntegration = z.infer<typeof dnsIntegrationSchema>

export const publishRequestSchema = z
  .object({
    sourcePath: websitePath,
    name: z.string().trim().min(1).max(100),
    domain: websiteDomain,
    aliases: z.array(websiteDomain).max(20).default([]),
    strategy: z.enum(['static', 'compose']),
    httpsMode: httpsModeSchema.default('http'),
    certificatePath: websitePath.optional(),
    certificateKeyPath: websitePath.optional(),
    acmeEmail: z.string().email().max(254).optional(),
    checkRoute: routePathSchema.default('/'),
    publicIpv4: publicIpSchema.optional(),
    publicIpv6: publicIpSchema.optional(),
    spaRouting: z.boolean().default(false),
    releaseRoot: websitePath.optional(),
    protectedPaths: z.array(relativeWebsitePath).max(50).default([]),
    healthTimeoutSeconds: z.number().int().min(10).max(300).default(60),
    elevation: z.enum(['none', 'sudo']).default('none'),
    compose: z
      .object({
        project: z
          .string()
          .max(100)
          .regex(/^[a-z0-9][a-z0-9_-]*$/),
        files: z.array(relativeWebsitePath).min(1).max(8),
        services: z.array(serviceName).min(1).max(12),
        envFile: websitePath.optional(),
        sharedPaths: z.array(relativeWebsitePath).max(30).optional(),
        proxyService: serviceName,
        proxyPort: z.number().int().min(1).max(65535),
        databaseService: serviceName.optional(),
      })
      .strict()
      .optional(),
    dnsIntegration: dnsIntegrationSchema.optional(),
  })
  .strict()
  .refine(
    (v) => v.strategy !== 'compose' || !!v.compose,
    'Configure the Compose project, services and proxy target.',
  )
  .refine(
    (v) => v.httpsMode !== 'existing_cert' || (!!v.certificatePath && !!v.certificateKeyPath),
    'Select both the TLS certificate and private key paths for an existing certificate.',
  )
export type PublishRequest = z.infer<typeof publishRequestSchema>

export interface RuntimeService {
  name: string
  state: string
  health?: string
  ports: string[]
  image?: string
}
export interface HealthResult {
  at: string
  url: string
  state: 'healthy' | 'unhealthy' | 'unreachable'
  code?: number
  detail: string
  releaseMatched?: boolean
  redirectTo?: string
}
export interface WebsiteView {
  id: string
  name: string
  domain: string
  aliases: string[]
  webServer: string
  technology: string
  support: 'supported' | 'partial' | 'import'
  projectPath?: string
  sourcePath?: string
  documentRoot?: string
  upstream?: string
  configPath?: string
  https: boolean
  certificate?: { issuer?: string; expires?: string }
  services: RuntimeService[]
  record?: WebsiteRecord
  health?: HealthResult
  readiness?: ReadinessReport
  lastDeployment?: string
  suggestedCompose?: {
    project: string
    directory: string
    files: string[]
    services: string[]
    envFile?: string
  }
  detectedImport?: { config: WebsiteInput; revision?: string; staticLinkTarget?: string }
  discoveryIssue?: string
  staticEntryFiles?: string[]
}
export interface DiscoveryResult {
  websites: WebsiteView[]
  warnings: string[]
  at: string
  discoverySudo?: boolean
  dockerElevation?: Elevation
}
export interface FileEntry {
  path: string
  size: number
  hash: string
  mode: number
}
export interface ExcludedEntry {
  path: string
  reason: 'protected' | 'symlink' | 'temp_transfer' | 'infrastructure' | 'unselected'
}
export interface FileChanges {
  added: string[]
  changed: string[]
  removed: string[]
  unchanged: number
  permissionChanged?: string[]
  retainedAssets?: string[]
}

export interface ComposeScopePreview {
  availableServices: string[]
  suggestedServices: string[]
  selectedServices: string[]
  uncertain: boolean
  uncertainReason?: string
  sharedChanges: string[]
  databaseReadiness?: {
    service: string
    ready: boolean
    detail: string
  }
}

export interface RoutingPlanPreview {
  domain: string
  aliases: string[]
  httpsMode: HttpsMode
  nginxConfigPath: string
  nginxEnabledPath: string
  rootPath?: string
  proxyTarget?: string
  changesSummary: string[]
  dnsRecords: DnsRecordGuidance[]
}

export interface FolderInspection {
  path: string
  canonicalPath: string
  serverLabel: string
  host: string
  username: string
  suggestedName: string
  suggestedStrategy: 'static' | 'compose' | 'unsupported'
  suggestedBuildSubdir?: string
  suggestedRoute: string
  suggestedReleaseRoot: string
  detectedIpv4?: string
  detectedIpv6?: string
  ipWarning?: string
  fileCount: number
  totalBytes: number
  hasIndexHtml: boolean
  composeFiles: string[]
  suggestedCompose?: {
    project: string
    files: string[]
    services: string[]
    proxyCandidates: { service: string; port: number }[]
    databaseServices: string[]
    envFile?: string
  }
  existingWebsite?: { id: string; name: string; domain: string; isLiveRoot: boolean }
  activeTransfers: {
    count: number
    running: number
    queued: number
    failed: number
    transferred: number
    total: number
  }
  nginxAvailable: boolean
  nginxBaselineValid: boolean
  canWriteNginx: boolean
  certbotAvailable: boolean
  existingCertificates: { domain: string; certPath: string; keyPath: string; expires?: string }[]
  conflicts: WebsiteIssue[]
  warnings: string[]
}

export interface DeploymentPreview {
  token: string
  websiteId: string
  kind?: 'update' | 'publish'
  expiresAt: number
  method: UpdateMethod
  changes: FileChanges
  bytes: number
  fileCount: number
  services: string[]
  protected: string[]
  blocked: string[]
  warnings: string[]
  freeBytes: number
  noChanges?: boolean
  issues?: WebsiteIssue[]
  excluded?: ExcludedEntry[]
  unmatchedPaths?: string[]
  pathConflicts?: string[]
  caseCollisions?: string[]
  staticValidation?: {
    entryPage: string
    missingAssets: string[]
    staleCompressed: string[]
    retainedAssets: string[]
  }
  composeScope?: ComposeScopePreview
  routingPlan?: RoutingPlanPreview
  recoveryPlan?: string
  capacity?: {
    freeBytes: number
    requiredBytes: number
    freeInodes?: number
    requiredInodes?: number
    dockerFreeBytes?: number
  }
  sourcePath?: string
  targetPath?: string
  serverLabel?: string
  domain?: string
}

export const deploymentStepSchema = z
  .object({
    id: z.string().max(64),
    label: z.string().max(120),
    status: z.enum(['pending', 'running', 'completed', 'failed', 'skipped']),
    detail: z.string().max(500).optional(),
  })
  .strict()
export type DeploymentStep = z.infer<typeof deploymentStepSchema>

export const managedResourceSchema = z
  .object({
    kind: z.enum([
      'nginx_config',
      'nginx_enabled',
      'release_dir',
      'release_symlink',
      'compose_service',
      'compose_override',
      'backup_dir',
    ]),
    target: z.string().max(4096),
    hash: z.string().max(64).optional(),
    previousTarget: z.string().max(4096).optional(),
    previousHash: z.string().max(64).optional(),
    createdByJob: z.boolean(),
  })
  .strict()
export type ManagedResource = z.infer<typeof managedResourceSchema>

export const deploymentCheckpointSchema = z
  .object({
    jobId: z.string().uuid(),
    websiteId: z.string().uuid(),
    action: z.enum(['deploy', 'publish', 'restore']),
    phase: z.enum([
      'inspecting',
      'backing_up',
      'staging',
      'checking_config',
      'activating',
      'verifying',
      'recovering',
      'completed',
      'failed',
      'cancelled',
      'interrupted',
    ]),
    updatedAt: z.string(),
    previousRelease: websitePath.optional(),
    intendedRelease: websitePath.optional(),
    previousOverride: websitePath.optional(),
    intendedOverride: websitePath.optional(),
    selectedServices: z.array(serviceName).max(12).optional(),
    managedResources: z.array(managedResourceSchema).max(60),
    activated: z.boolean(),
    reconciledAt: z.string().optional(),
  })
  .strict()
export type DeploymentCheckpoint = z.infer<typeof deploymentCheckpointSchema>

export const deploymentHistorySchema = z
  .object({
    id: z.string().uuid(),
    websiteId: z.string().uuid(),
    scope: z.string().max(600),
    startedAt: z.string(),
    endedAt: z.string().optional(),
    status: z.enum(['running', 'completed', 'failed', 'cancelled', 'interrupted', 'restored']),
    action: z.enum(['deploy', 'publish', 'restore']),
    message: z.string().max(2000),
    releasePath: websitePath.optional(),
    backupPath: websitePath.optional(),
    backupVerified: z.boolean(),
    backupBytes: z.number().nonnegative(),
    backupHash: z.string().max(64),
    previousRelease: websitePath.optional(),
    previousOverride: websitePath.optional(),
    previousImages: z.record(serviceName, z.string().regex(/^sha256:[a-f0-9]{64}$/)),
    configHash: z.string().max(64),
    log: z.array(z.string().max(2000)).max(500),
    selectedServices: z.array(serviceName).max(12).optional(),
    issueCode: websiteIssueCodeSchema.optional(),
    readinessState: readinessStateSchema.optional(),
    readiness: readinessReportSchema.optional(),
    checkpoint: deploymentCheckpointSchema.optional(),
    steps: z.array(deploymentStepSchema).max(20).optional(),
    autoRecovered: z.boolean().optional(),
    lastVerifiedState: z.string().max(1000).optional(),
    nextAction: z.string().max(1000).optional(),
  })
  .strict()
export type DeploymentHistory = z.infer<typeof deploymentHistorySchema>

export interface DeploymentProgress {
  id: string
  sessionId: string
  websiteId: string
  action?: DeploymentHistory['action']
  state: DeploymentHistory['status']
  stage: string
  startedAt: string
  transferred: number
  total: number
  filesTransferred?: number
  filesTotal?: number
  log: string[]
  cancellable: boolean
  finishedAt?: string
  steps?: DeploymentStep[]
  issueCode?: WebsiteIssueCode
  lastVerifiedState?: string
  nextAction?: string
  readiness?: ReadinessReport
  retryable?: boolean
  websiteUrl?: string
}

export interface ReconciliationResult {
  jobId: string
  websiteId: string
  status: 'live_new' | 'live_previous' | 'partial' | 'unknown' | 'clean'
  summary: string
  observedRelease?: string
  expectedRelease?: string
  previousRelease?: string
  canRestorePrevious: boolean
  canRetry: boolean
  nextAction: string
  issues: WebsiteIssue[]
}
