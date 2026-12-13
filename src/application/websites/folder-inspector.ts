import { posix } from 'node:path'
import { AppError } from '../../domain/errors/app-error'
import { deploymentPath, isTransferTempFile, websiteSlug } from '../../domain/websites/policy'
import type {
  Elevation,
  FolderInspection,
  WebsiteIssue,
  WebsiteRecord,
} from '../../domain/websites/types'
import type { TransferJob } from '../../domain/transfers/types'
import {
  checkTraversalCommand,
  composeAction,
  serverInspectEnvironmentCommand,
} from '../../infrastructure/commands/websites'
import {
  extractComposePublishedPorts,
  findComposeDatabaseServices,
  isDatabaseService,
  parseComposeModel,
} from '../../infrastructure/websites/compose'
import { isPrivateIpv4, isPrivateIpv6 } from '../../infrastructure/websites/readiness'
import type { ProjectIO } from '../../infrastructure/websites/project-io'
import type { SessionManager } from '../connection/session-manager'
import type { WebsiteDiscovery } from './discovery'

const COMPOSE_CANDIDATES = [
  'compose.yml',
  'compose.yaml',
  'docker-compose.yml',
  'docker-compose.yaml',
]
const BUILD_SUBDIRS = ['dist', 'build', 'out', 'public']

export function parseEnvironmentOutput(output: string): {
  ipv4s: string[]
  ipv6s: string[]
  nginxAvailable: boolean
  nginxBaselineValid: boolean
  canWriteNginx: boolean
  certbotAvailable: boolean
  listeningPorts: number[]
} {
  const map = new Map<string, string>()
  for (const line of output.split(/\r?\n/)) {
    const idx = line.indexOf('=')
    if (idx > 0) map.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim())
  }
  const splitList = (key: string) =>
    (map.get(key) ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
  return {
    ipv4s: splitList('IPV4'),
    ipv6s: splitList('IPV6'),
    nginxAvailable: map.get('NGINX') === '1',
    nginxBaselineValid: map.get('NGINX_OK') === '1',
    canWriteNginx: map.get('NGINX_WRITE') === '1',
    certbotAvailable: map.get('CERTBOT') === '1',
    listeningPorts: splitList('PORTS')
      .map((v) => Number(v))
      .filter((n) => Number.isInteger(n) && n > 0 && n <= 65535),
  }
}

export function summarizeFolderTransfers(
  jobs: TransferJob[],
  sessionId: string,
  folderPath: string,
): FolderInspection['activeTransfers'] {
  const prefix = folderPath.endsWith('/') ? folderPath : `${folderPath}/`
  const relevant = jobs.filter(
    (j) =>
      j.sessionId === sessionId &&
      j.direction === 'upload' &&
      (j.remotePath === folderPath || j.remotePath.startsWith(prefix)),
  )
  const active = relevant.filter((j) => !['COMPLETED', 'FAILED', 'CANCELLED'].includes(j.status))
  const running = active.filter((j) => j.status !== 'QUEUED').length
  const queued = active.filter((j) => j.status === 'QUEUED').length
  const failed = relevant.filter((j) => j.status === 'FAILED').length
  const transferred = active.reduce((sum, j) => sum + j.transferred, 0)
  const total = active.reduce((sum, j) => sum + j.size, 0)
  return { count: active.length, running, queued, failed, transferred, total }
}

export async function inspectDeployFolder(options: {
  sessionId: string
  folderPath: string
  elevation: Elevation
  records: WebsiteRecord[]
  transferJobs: TransferJob[]
  sessions: SessionManager
  io: ProjectIO
  discovery: WebsiteDiscovery
}): Promise<FolderInspection> {
  const { sessionId, folderPath, elevation, records, transferJobs, sessions, io, discovery } =
    options
  const session = sessions.get(sessionId)
  const fs = io.fs(sessionId)
  const canonical = await fs.realpath(folderPath)
  const stat = await fs.lstat(canonical)
  if (!stat.isDirectory()) {
    throw new AppError('INVALID_PATH', 'Select a remote directory to deploy.')
  }

  const conflicts: WebsiteIssue[] = []
  const warnings: string[] = []

  // Validate directory isn't a system/protected root
  try {
    deploymentPath(canonical, session.info.home)
  } catch (error) {
    conflicts.push({
      code: 'INVALID_SOURCE_FOLDER',
      severity: 'blocker',
      resource: canonical,
      message: error instanceof Error ? error.message : 'This folder cannot be deployed.',
      action: 'Move or upload the build into a dedicated folder before publishing.',
    })
  }

  // Check active/failed uploads into this folder
  const activeTransfers = summarizeFolderTransfers(transferJobs, sessionId, canonical)
  if (activeTransfers.count > 0) {
    warnings.push(
      `${activeTransfers.count} file upload(s) into this folder are still running or queued. Wait for transfers to finish before publishing.`,
    )
  }
  if (activeTransfers.failed > 0) {
    conflicts.push({
      code: 'ACTIVE_TRANSFER',
      severity: 'warning',
      resource: canonical,
      message: `${activeTransfers.failed} upload(s) into this folder failed. The uploaded build may be incomplete.`,
      action: 'Retry failed transfers in Transfers before publishing.',
    })
  }

  // Check if this folder belongs to an existing managed website (live root, active release, or source folder)
  let existingWebsite: FolderInspection['existingWebsite']
  for (const record of records) {
    const isLive =
      canonical === record.config.projectPath ||
      canonical.startsWith(record.config.projectPath + '/') ||
      (record.activeRelease !== undefined &&
        (canonical === record.activeRelease || canonical.startsWith(record.activeRelease + '/')))
    const isSource =
      record.config.sourcePath !== undefined &&
      (canonical === record.config.sourcePath ||
        canonical.startsWith(record.config.sourcePath + '/'))
    if (isLive || isSource) {
      existingWebsite = {
        id: record.id,
        name: record.config.name,
        domain: record.config.domain,
        isLiveRoot: isLive,
      }
      if (isLive) {
        conflicts.push({
          code: 'ACTIVE_OR_SHARED_ROOT',
          severity: 'warning',
          resource: canonical,
          message: `This folder is the live document root or active release for ${record.config.name} (${record.config.domain}).`,
          action:
            'Use Update existing website to stage a safe versioned release instead of editing the live root directly.',
        })
      }
      break
    }
  }

  // List top-level folder entries to inspect type & detect build subdirs / Compose files
  const listing = await fs.list(canonical)
  const names = new Set(listing.entries.map((e) => e.name))
  const hasIndexHtml = names.has('index.html')
  const composeFiles = COMPOSE_CANDIDATES.filter((c) => names.has(c))
  const tempCount = listing.entries.filter((e) => isTransferTempFile(e.name)).length
  if (tempCount > 0) {
    conflicts.push({
      code: 'ACTIVE_TRANSFER',
      severity: 'warning',
      resource: canonical,
      message: `Found ${tempCount} unfinished temporary upload file(s) (.part) in this folder.`,
      action:
        'Wait for active uploads to complete or remove unfinished .part files before publishing.',
    })
  }

  let suggestedBuildSubdir: string | undefined
  if (!hasIndexHtml) {
    for (const sub of BUILD_SUBDIRS) {
      const entry = listing.entries.find((e) => e.name === sub && e.type === 'directory')
      if (!entry) continue
      const subPath = posix.join(canonical, sub, 'index.html')
      if (await fs.exists(subPath)) {
        suggestedBuildSubdir = posix.join(canonical, sub)
        break
      }
    }
  }

  // Count files/bytes in top level or manifest estimate (bounded, skip errors if blocked)
  let fileCount = 0
  let totalBytes = 0
  try {
    const manifest = await io.manifest(sessionId, { kind: 'remote', root: canonical }, [])
    fileCount = manifest.files.length
    totalBytes = manifest.bytes
    if (manifest.caseCollisions.length) {
      conflicts.push({
        code: 'CASE_COLLISION',
        severity: 'blocker',
        resource: manifest.caseCollisions[0],
        message: `Case-colliding paths detected: ${manifest.caseCollisions.slice(0, 3).join(', ')}.`,
        action: 'Resolve case-colliding filenames before publishing.',
      })
    }
    if (manifest.tempFiles.length) {
      warnings.push(
        `Found ${manifest.tempFiles.length} temporary transfer file(s) that will be excluded.`,
      )
    }
  } catch (error) {
    if (error instanceof AppError) {
      conflicts.push({
        code: error.code === 'INVALID_PATH' ? 'INVALID_PATH_OR_LINK' : 'SIZE_OR_ENTRY_LIMIT',
        severity: 'blocker',
        resource: canonical,
        message: error.message,
        action: error.suggestion,
      })
    }
  }

  // Suggest strategy
  const hasRuntimeSource = listing.entries.some((e) =>
    /^(?:package\.json|pom\.xml|composer\.json|gradlew)$|\.php$/i.test(e.name),
  )
  let suggestedStrategy: FolderInspection['suggestedStrategy'] = 'unsupported'
  if (composeFiles.length > 0) {
    suggestedStrategy = 'compose'
  } else if (hasIndexHtml && !hasRuntimeSource) {
    suggestedStrategy = 'static'
  } else if (suggestedBuildSubdir) {
    suggestedStrategy = 'static'
    warnings.push(
      `Found finished index.html inside ${suggestedBuildSubdir}. Point the deployment source to that build folder for static publishing.`,
    )
  } else {
    conflicts.push({
      code: 'UNSUPPORTED_HOSTING',
      severity: 'blocker',
      resource: canonical,
      message: hasRuntimeSource
        ? 'This folder contains application source code without a finished static build or Docker Compose configuration.'
        : 'No root index.html or Compose file was found in this folder.',
      action:
        'Upload the finished static build folder (containing index.html) or include a Compose configuration file.',
    })
  }

  // Inspect Compose project if Compose files exist
  let suggestedCompose: FolderInspection['suggestedCompose']
  if (composeFiles.length > 0) {
    const projectSlug = websiteSlug(posix.basename(canonical))
    try {
      const envCandidate = names.has('.env') ? posix.join(canonical, '.env') : undefined
      const synthetic = {
        name: projectSlug,
        domain: 'placeholder.local',
        projectPath: canonical,
        strategy: 'compose' as const,
        healthUrl: 'http://127.0.0.1:80/',
        publicUrl: 'http://placeholder.local/',
        healthTimeoutSeconds: 60,
        protectedPaths: [],
        compose: {
          project: projectSlug,
          files: [composeFiles[0]],
          services: ['placeholder'],
          ...(envCandidate ? { envFile: envCandidate } : {}),
        },
      }
      const raw = await sessions.exec(
        sessionId,
        composeAction(synthetic, elevation, 'config'),
        20000,
      )
      const model = parseComposeModel(raw)
      const allServices = Object.keys(model.services)
      const databaseServices = findComposeDatabaseServices(model)
      const appServices = allServices.filter((s) => !isDatabaseService(s, model.services[s]))
      const proxyCandidates: { service: string; port: number }[] = []
      for (const name of appServices) {
        for (const p of extractComposePublishedPorts(model.services[name])) {
          proxyCandidates.push({ service: name, port: p.hostPort })
        }
      }
      suggestedCompose = {
        project: model.name ? websiteSlug(model.name) : projectSlug,
        files: [composeFiles[0]],
        services: appServices.length ? appServices : allServices,
        proxyCandidates,
        databaseServices,
        ...(envCandidate ? { envFile: envCandidate } : {}),
      }
    } catch {
      suggestedCompose = {
        project: projectSlug,
        files: [composeFiles[0]],
        services: [],
        proxyCandidates: [],
        databaseServices: [],
      }
      warnings.push(
        'Could not parse the Compose configuration automatically. Check Docker permissions or Compose file syntax.',
      )
    }
  }

  // Inspect server network/Nginx/Certbot environment
  let envInfo = {
    ipv4s: [] as string[],
    ipv6s: [] as string[],
    nginxAvailable: false,
    nginxBaselineValid: false,
    canWriteNginx: false,
    certbotAvailable: false,
    listeningPorts: [] as number[],
  }
  try {
    const envRaw = await sessions.exec(sessionId, serverInspectEnvironmentCommand(elevation), 15000)
    envInfo = parseEnvironmentOutput(envRaw)
  } catch {
    warnings.push('Could not inspect server network and Nginx environment automatically.')
  }

  const publicV4 = envInfo.ipv4s.find((ip) => !isPrivateIpv4(ip))
  const publicV6 = envInfo.ipv6s.find((ip) => !isPrivateIpv6(ip))
  let ipWarning: string | undefined
  if (!publicV4) {
    ipWarning =
      'No public IPv4 address was detected on the server interface (it may be behind NAT/cloud routing). Verify and enter the intended public IP address before setting DNS.'
    warnings.push(ipWarning)
  }

  // Check unmanaged Nginx conflicts (root overlap) and gather existing certificates
  const existingCertificates: FolderInspection['existingCertificates'] = []
  try {
    const sites = await discovery.nginxSites(sessionId, elevation)
    for (const site of sites) {
      const siteRoots = [
        ...new Set([site.root, ...(site.roots ?? [])].filter((r): r is string => !!r)),
      ]
      if (
        siteRoots.some(
          (r) => r === canonical || r.startsWith(canonical + '/') || canonical.startsWith(r + '/'),
        ) &&
        !existingWebsite
      ) {
        conflicts.push({
          code: 'ACTIVE_OR_SHARED_ROOT',
          severity: 'blocker',
          resource: site.configPath,
          message: `This folder overlaps an unmanaged Nginx site (${site.domains.join(', ')} in ${site.configPath}).`,
          action: 'Import that existing site or choose a dedicated upload folder.',
        })
      }
      if (site.certificatePath && site.domains[0]) {
        const keyPath = site.certificatePath.replace(/fullchain\.pem$/, 'privkey.pem')
        if (!existingCertificates.some((c) => c.certPath === site.certificatePath)) {
          existingCertificates.push({
            domain: site.domains[0],
            certPath: site.certificatePath,
            keyPath,
          })
        }
      }
    }
  } catch {
    /* Discovery notes cover unreadable Nginx configs. */
  }

  const baseName = posix.basename(canonical)
  const slug = websiteSlug(baseName)
  const suggestedReleaseRoot =
    envInfo.canWriteNginx || elevation === 'sudo'
      ? `/var/www/vps-manager/${slug}`
      : posix.join(posix.dirname(canonical), `${slug}-live`)

  // Check www-data traversal permissions when deploying outside /var/www
  if (suggestedStrategy === 'static' && !suggestedReleaseRoot.startsWith('/var/www/')) {
    try {
      const modes = await sessions.exec(
        sessionId,
        checkTraversalCommand(posix.dirname(suggestedReleaseRoot)),
        10000,
      )
      for (const line of modes.split(/\r?\n/)) {
        const match = /^([0-7]{3,4})\s+(.+)$/.exec(line.trim())
        if (!match) continue
        const otherBits = parseInt(match[1].slice(-1), 8)
        if ((otherBits & 1) === 0) {
          warnings.push(
            `Parent directory ${match[2]} has mode ${match[1]} (no world execute bit). Nginx (www-data) may get 403 Forbidden unless you publish to /var/www/vps-manager with sudo or allow traversal.`,
          )
          break
        }
      }
    } catch {
      /* Optional advisory check. */
    }
  }

  if (!envInfo.nginxAvailable) {
    warnings.push('Nginx was not detected on PATH. Install Nginx before publishing a new site.')
  } else if (!envInfo.nginxBaselineValid) {
    warnings.push(
      'Existing Nginx configuration failed `nginx -t` or requires sudo access. Enable existing noninteractive sudo if needed.',
    )
  }

  return {
    path: folderPath,
    canonicalPath: canonical,
    serverLabel: `${session.info.profile.displayName || session.info.profile.host} (${session.info.profile.username}@${session.info.profile.host}:${session.info.profile.port})`,
    host: session.info.profile.host,
    username: session.info.profile.username,
    suggestedName: baseName.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase()),
    suggestedStrategy,
    ...(suggestedBuildSubdir ? { suggestedBuildSubdir } : {}),
    suggestedRoute: '/',
    suggestedReleaseRoot,
    ...(publicV4 ? { detectedIpv4: publicV4 } : {}),
    ...(publicV6 ? { detectedIpv6: publicV6 } : {}),
    ...(ipWarning ? { ipWarning } : {}),
    fileCount,
    totalBytes,
    hasIndexHtml,
    composeFiles,
    ...(suggestedCompose ? { suggestedCompose } : {}),
    ...(existingWebsite ? { existingWebsite } : {}),
    activeTransfers,
    nginxAvailable: envInfo.nginxAvailable,
    nginxBaselineValid: envInfo.nginxBaselineValid,
    canWriteNginx: envInfo.canWriteNginx,
    certbotAvailable: envInfo.certbotAvailable,
    existingCertificates,
    conflicts,
    warnings,
  }
}
