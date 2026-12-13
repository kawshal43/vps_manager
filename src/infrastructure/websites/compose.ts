import { posix } from 'node:path'
import { AppError } from '../../domain/errors/app-error'
import { childPath, hash, isProtected } from '../../domain/websites/policy'
import {
  websitePath,
  type ComposeScopePreview,
  type PublishRequest,
  type WebsiteInput,
} from '../../domain/websites/types'

export interface ComposePortEntry {
  published?: string | number
  target?: number
  host_ip?: string
  protocol?: string
}
export interface ComposeService {
  image?: string
  build?:
    | string
    | {
        context?: string
        dockerfile?: string
        additional_contexts?: unknown
        args?: Record<string, unknown>
      }
  volumes?: { type: string; source?: string; target: string; read_only?: boolean }[]
  ports?: (string | ComposePortEntry)[]
  environment?: Record<string, unknown>
  command?: unknown
  entrypoint?: unknown
  privileged?: boolean
  network_mode?: string
  post_start?: unknown
  pre_stop?: unknown
}
export interface ComposeModel {
  name?: string
  services: Record<string, ComposeService>
  volumes?: unknown
  networks?: unknown
  secrets?: unknown
  configs?: unknown
}
export function parseComposeModel(output: string): ComposeModel {
  const v = JSON.parse(output) as ComposeModel
  if (
    !v ||
    !v.services ||
    typeof v.services !== 'object' ||
    Array.isArray(v.services) ||
    Object.keys(v.services).length > 100
  )
    throw new AppError('INVALID_REQUEST', 'Compose did not return a bounded service model.')
  return v
}
export function composeFingerprint(model: ComposeModel): string {
  return hash(JSON.stringify(model))
}
export function composeSecrets(model: ComposeModel): string[] {
  return Object.values(model.services)
    .flatMap((s) => [
      ...Object.values(s.environment ?? {}),
      ...Object.values(typeof s.build === 'object' ? (s.build.args ?? {}) : {}),
    ])
    .filter((v) => typeof v === 'string' || typeof v === 'number')
    .flatMap((v) => String(v).split(/\r?\n/))
    .filter(Boolean)
}
export function isDatabaseService(name: string, service?: ComposeService): boolean {
  return /postgres|mysql|mariadb|mongo|redis|database|(?:^|[-_])db(?:$|[-_])/i.test(
    `${name} ${service?.image ?? ''}`,
  )
}
export function findComposeDatabaseServices(model: ComposeModel): string[] {
  return Object.entries(model.services)
    .filter(([name, service]) => isDatabaseService(name, service))
    .map(([name]) => name)
}
export function extractComposePublishedPorts(
  service: ComposeService,
): { hostIp: string; hostPort: number; targetPort?: number }[] {
  const result: { hostIp: string; hostPort: number; targetPort?: number }[] = []
  for (const entry of service.ports ?? []) {
    if (typeof entry === 'string') {
      const clean = entry.split('/')[0]
      const parts = clean.split(':')
      if (parts.length === 2) {
        const hostPort = Number(parts[0])
        const targetPort = Number(parts[1])
        if (Number.isInteger(hostPort) && hostPort > 0 && hostPort <= 65535)
          result.push({ hostIp: '0.0.0.0', hostPort, targetPort })
      } else if (parts.length === 3) {
        const hostPort = Number(parts[1])
        const targetPort = Number(parts[2])
        if (Number.isInteger(hostPort) && hostPort > 0 && hostPort <= 65535)
          result.push({ hostIp: parts[0] || '0.0.0.0', hostPort, targetPort })
      }
    } else if (entry && typeof entry === 'object' && entry.published !== undefined) {
      const hostPort = Number(entry.published)
      if (Number.isInteger(hostPort) && hostPort > 0 && hostPort <= 65535) {
        result.push({
          hostIp: entry.host_ip || '0.0.0.0',
          hostPort,
          targetPort: entry.target,
        })
      }
    }
  }
  return result
}
export function inspectCompose(
  config: WebsiteInput,
  model: ComposeModel,
  selectedServices?: string[],
): { blocked: string[]; protected: string[] } {
  const activeServices = selectedServices?.length ? selectedServices : config.compose!.services
  const blocked: string[] = [],
    protectedPaths: string[] = []
  for (const [name, s] of Object.entries(model.services)) {
    for (const mount of s.volumes ?? []) {
      protectedPaths.push(`${name}: ${mount.type} ${mount.source || ''} → ${mount.target}`)
      if (
        mount.type === 'bind' &&
        (mount.source === config.projectPath || mount.source?.startsWith(config.projectPath + '/'))
      ) {
        const relative = posix.relative(config.projectPath, mount.source)
        if (
          activeServices.includes(name) &&
          (!relative || !isProtected(relative, config.protectedPaths))
        )
          blocked.push(
            `${name} bind-mounts application source. Versioned image deployment cannot safely replace this mount.`,
          )
      }
    }
    if (!activeServices.includes(name)) continue
    if (isDatabaseService(name, s))
      blocked.push(`${name} is a persistent data service and cannot be selected for rebuild.`)
    if (!s.build)
      blocked.push(
        `${name} has no local build context. Image-only updates require manual deployment.`,
      )
    const context = typeof s.build === 'string' ? s.build : s.build?.context
    if (
      !context ||
      !(context === config.projectPath || context.startsWith(config.projectPath + '/'))
    )
      blocked.push(`${name} has an external or remote build context.`)
    if (
      typeof s.build === 'object' &&
      (s.build.additional_contexts ||
        (s.build.dockerfile &&
          (posix.isAbsolute(s.build.dockerfile) || s.build.dockerfile.split('/').includes('..'))))
    )
      blocked.push(`${name} uses external build inputs that cannot be staged safely.`)
    if (s.privileged || s.network_mode === 'host' || s.post_start || s.pre_stop)
      blocked.push(
        `${name} uses privileged networking or lifecycle hooks; automatic deployment is blocked.`,
      )
    if (/migrat|flyway|liquibase|schema.?update/i.test(JSON.stringify([s.command, s.entrypoint])))
      blocked.push(
        `${name} runs database migrations at startup. Database backup/restore is not implemented.`,
      )
    for (const [key, value] of Object.entries(s.environment ?? {})) {
      if (
        (/(?:DDL_AUTO|HBM2DDL_AUTO)$/i.test(key) &&
          !['none', 'validate', 'false', ''].includes(String(value).toLowerCase())) ||
        (/(?:FLYWAY|LIQUIBASE)_ENABLED$/i.test(key) && String(value).toLowerCase() === 'true')
      )
        blocked.push(
          `${name} enables automatic database schema changes. Database backup/restore is not implemented.`,
        )
    }
  }
  for (const name of activeServices)
    if (!Object.hasOwn(model.services, name))
      blocked.push(`${name} is not a service in this Compose project.`)
  return { blocked, protected: [...new Set(protectedPaths)] }
}

export function suggestComposeServices(
  config: WebsiteInput,
  model: ComposeModel,
  changedPaths: string[],
  explicitSelection?: string[],
): ComposeScopePreview {
  const configured = config.compose?.services ?? []
  const availableServices = configured.filter(
    (name) => Object.hasOwn(model.services, name) && !isDatabaseService(name, model.services[name]),
  )
  const sharedPaths = config.compose?.sharedPaths ?? []
  const contextMap = new Map<string, string>()
  for (const name of availableServices) {
    const build = model.services[name]?.build
    const context = typeof build === 'string' ? build : build?.context
    if (
      context &&
      (context === config.projectPath || context.startsWith(config.projectPath + '/'))
    ) {
      contextMap.set(name, posix.relative(config.projectPath, context))
    }
  }
  const suggested = new Set<string>()
  const sharedChanges: string[] = []
  for (const changed of changedPaths) {
    if (sharedPaths.some((sp) => changed === sp || changed.startsWith(sp + '/'))) {
      sharedChanges.push(changed)
      continue
    }
    const matching: string[] = []
    for (const [service, relContext] of contextMap) {
      if (!relContext || changed === relContext || changed.startsWith(relContext + '/')) {
        matching.push(service)
      }
    }
    if (matching.length === 0) {
      if (availableServices.length > 1) sharedChanges.push(changed)
      else if (availableServices.length === 1) suggested.add(availableServices[0])
    } else if (matching.length > 1 && matching.every((m) => contextMap.get(m) === '')) {
      sharedChanges.push(changed)
    } else {
      for (const m of matching) suggested.add(m)
    }
  }
  const suggestedServices =
    suggested.size > 0 ? availableServices.filter((s) => suggested.has(s)) : [...availableServices]
  const hasExplicit = !!explicitSelection?.length
  const uncertain = sharedChanges.length > 0 && availableServices.length > 1 && !hasExplicit
  const selectedServices = hasExplicit
    ? explicitSelection!.filter((s) => availableServices.includes(s))
    : suggestedServices
  return {
    availableServices,
    suggestedServices,
    selectedServices,
    uncertain,
    ...(uncertain
      ? {
          uncertainReason: `Shared files changed (${sharedChanges.slice(0, 5).join(', ')}). Confirm which Compose services should be rebuilt and recreated.`,
        }
      : {}),
    sharedChanges,
  }
}

export function inspectFirstPublishCompose(
  request: PublishRequest,
  model: ComposeModel,
  existingContainers: {
    project: string | null
    ports: Record<string, { HostIp: string; HostPort: string }[] | null> | null
  }[],
  listeningPorts: number[],
): { blocked: string[]; warnings: string[]; protected: string[] } {
  const c = request.compose!
  const synthetic: WebsiteInput = {
    name: request.name,
    domain: request.domain,
    aliases: request.aliases,
    projectPath: request.sourcePath,
    strategy: 'compose',
    healthUrl: `http://127.0.0.1:${c.proxyPort}${request.checkRoute}`,
    publicUrl: `${request.httpsMode === 'http' ? 'http' : 'https'}://${request.domain}${request.checkRoute}`,
    healthTimeoutSeconds: request.healthTimeoutSeconds,
    protectedPaths: request.protectedPaths,
    compose: {
      project: c.project,
      files: c.files,
      services: c.services,
      envFile: c.envFile,
      sharedPaths: c.sharedPaths,
      proxyService: c.proxyService,
      proxyPort: c.proxyPort,
      databaseService: c.databaseService,
    },
  }
  const base = inspectCompose(synthetic, model, c.services)
  const blocked = [...base.blocked]
  const warnings: string[] = []
  if (existingContainers.some((container) => container.project === c.project)) {
    blocked.push(
      `Compose project "${c.project}" already has containers on this server. Choose a unique project name or import the existing project to update it.`,
    )
  }
  if (!c.services.includes(c.proxyService)) {
    blocked.push(
      `Proxy target service "${c.proxyService}" must be included in the selected services.`,
    )
  }
  const occupiedPorts = new Set<number>(listeningPorts)
  for (const container of existingContainers) {
    for (const bindings of Object.values(container.ports ?? {})) {
      for (const b of bindings ?? []) {
        const port = Number(b.HostPort)
        if (Number.isInteger(port)) occupiedPorts.add(port)
      }
    }
  }
  const declaredPorts = new Map<number, string>()
  let proxyPortFound = false
  for (const name of c.services) {
    const service = model.services[name]
    if (!service) continue
    for (const p of extractComposePublishedPorts(service)) {
      if (occupiedPorts.has(p.hostPort)) {
        blocked.push(
          `Service "${name}" publishes port ${p.hostPort}, which is already in use on this server.`,
        )
      }
      if (declaredPorts.has(p.hostPort)) {
        blocked.push(
          `Services "${declaredPorts.get(p.hostPort)}" and "${name}" both publish host port ${p.hostPort}.`,
        )
      }
      declaredPorts.set(p.hostPort, name)
      if (name === c.proxyService && p.hostPort === c.proxyPort) {
        proxyPortFound = true
        if (!['127.0.0.1', '::1', 'localhost'].includes(p.hostIp)) {
          warnings.push(
            `Service "${name}" binds ${p.hostIp}:${p.hostPort}. Prefer binding 127.0.0.1:${p.hostPort} so traffic flows only through Nginx.`,
          )
        }
      }
    }
  }
  if (!proxyPortFound) {
    blocked.push(
      `Proxy target ${c.proxyService}:${c.proxyPort} is not published by service "${c.proxyService}" in the merged Compose configuration.`,
    )
  }
  return { blocked, warnings, protected: base.protected }
}

export function composeProtectedPaths(config: WebsiteInput, model: ComposeModel): string[] {
  return [
    ...new Set([
      ...config.protectedPaths,
      ...Object.values(model.services).flatMap((s) =>
        (s.volumes ?? [])
          .filter((v) => v.type === 'bind' && v.source?.startsWith(config.projectPath + '/'))
          .map((v) => posix.relative(config.projectPath, v.source!)),
      ),
    ]),
  ]
}
interface ObservedMount {
  Type: string
  Name?: string
  Source?: string
  Destination: string
  RW: boolean
}
export function runtimeMountBlockers(
  config: WebsiteInput,
  model: ComposeModel,
  containers: { service: string | null; mounts: ObservedMount[] }[],
  selectedServices?: string[],
): string[] {
  const activeServices = selectedServices?.length ? selectedServices : config.compose!.services
  const blocked: string[] = []
  for (const name of activeServices) {
    const service = model.services[name],
      instances = containers.filter((c) => c.service === name)
    if (!service || instances.length !== 1) continue
    const expected = service.volumes ?? [],
      observed = instances[0].mounts
    for (const mount of expected) {
      const actual = observed.find((m) => m.Destination === mount.target)
      const volumeName = mount.source
        ? (model.volumes as Record<string, { name?: string }> | undefined)?.[mount.source]?.name
        : undefined
      if (
        !actual ||
        actual.Type !== mount.type ||
        actual.RW !== !mount.read_only ||
        (mount.type === 'bind' && actual.Source !== mount.source) ||
        (mount.type === 'volume' && !!mount.source && (!volumeName || actual.Name !== volumeName))
      )
        blocked.push(
          `${name} storage at ${mount.target} does not match the running container. Reconcile storage manually before deploying.`,
        )
      if (/^\/(?:var\/lib\/(?:postgresql|mysql|mongodb)|data\/db)(?:\/|$)/.test(mount.target))
        blocked.push(
          `${name} mounts database storage and cannot be selected for application deployment.`,
        )
    }
    for (const mount of observed)
      if (!expected.some((m) => m.target === mount.Destination))
        blocked.push(
          `${name} has an undeclared ${mount.Type} mount at ${mount.Destination}. Implicit volumes/config/secret mounts require manual management.`,
        )
  }
  return blocked
}
export function buildOverride(
  config: WebsiteInput,
  model: ComposeModel,
  release: string,
  deploymentId: string,
  selectedServices?: string[],
): object {
  const activeServices = selectedServices?.length ? selectedServices : config.compose!.services
  const services: Record<string, object> = {}
  for (const name of activeServices) {
    const build = model.services[name].build!
    const context = typeof build === 'string' ? build : build.context!
    const relative = posix.relative(config.projectPath, context)
    const staged = relative ? childPath(release, relative) : release
    websitePath.parse(staged)
    services[name] = {
      image: `vps-manager/${deploymentId}/service-${hash(name).slice(0, 12)}:release`,
      build: { context: staged },
    }
  }
  return { services }
}
