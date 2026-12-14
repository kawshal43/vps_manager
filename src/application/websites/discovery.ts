import { posix } from 'node:path'
import { isIP } from 'node:net'
import { z } from 'zod'
import type { SessionManager } from '../connection/session-manager'
import { RemoteFs } from '../../infrastructure/sftp/remote-fs'
import { AppError } from '../../domain/errors/app-error'
import {
  nginxIncludeFiles,
  parseNginxFiles,
  parseNginxDump,
  type NginxConfigFile,
  type NginxSite,
} from '../../infrastructure/websites/nginx'
import {
  composeAction,
  containerDiscoveryCommand,
  discoveryFailurePrefix,
  healthCommand,
  localInterfaceAddressesCommand,
  nginxDumpCommand,
} from '../../infrastructure/commands/websites'
import {
  extractComposePublishedPorts,
  inspectCompose,
  parseComposeModel,
  runtimeMountBlockers,
} from '../../infrastructure/websites/compose'
import { quotePosix } from '../../domain/filesystem/policy'
import { childPath, deploymentPath, hash, isProtected } from '../../domain/websites/policy'
import {
  defaultProtectedPaths,
  relativeWebsitePath,
  websiteInputSchema,
  websitePath,
  type Elevation,
  type WebsiteInput,
  type WebsiteRecord,
  type WebsiteView,
  type RuntimeService,
  type DiscoveryResult,
} from '../../domain/websites/types'

const containerSchema = z.object({
  id: z.string().regex(/^[a-f0-9]{64}$/),
  image: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  name: z.string(),
  state: z.string(),
  health: z.string().nullable(),
  project: z.string().nullable(),
  service: z.string().nullable(),
  directory: z.string().nullable(),
  files: z.string().nullable(),
  envFile: z.string().nullish(),
  mounts: z
    .array(
      z.object({
        Type: z.string(),
        Name: z.string().optional(),
        Source: z.string().optional(),
        Destination: z.string(),
        RW: z.boolean(),
      }),
    )
    .max(100)
    .nullish()
    .transform((value) => value ?? []),
  ports: z
    .record(z.string(), z.array(z.object({ HostIp: z.string(), HostPort: z.string() })).nullable())
    .nullable(),
})
export type ContainerInfo = z.infer<typeof containerSchema>
export function parseContainers(output: string): ContainerInfo[] {
  const lines = output.split(/\r?\n/).filter((line) => line.trim())
  if (lines.length > 500)
    throw new AppError('UNSUPPORTED_OPERATION', 'Docker inventory exceeds 500 containers.')
  return lines.map((line) => containerSchema.parse(JSON.parse(line)))
}

const probeFailures = ['missing', 'denied', 'unreachable', 'limited', 'failed'] as const
type ProbeState = 'ready' | (typeof probeFailures)[number] | 'invalid' | 'timeout'
type AllowDiscoverySudo = () => boolean
interface ProbeResult {
  state: ProbeState
  elevation: Elevation
  output: string
}
interface DockerInspection {
  state: ProbeState
  elevation: Elevation
  containers: ContainerInfo[]
}

function dockerIssue(inspection: DockerInspection): string | undefined {
  switch (inspection.state) {
    case 'ready':
      return undefined
    case 'missing':
      return 'Docker is unavailable on the SSH account’s command path.'
    case 'denied':
      return inspection.elevation === 'sudo'
        ? 'Existing noninteractive sudo could not access Docker for this SSH account.'
        : 'Docker access is denied. Allow existing sudo for discovery if this account has it.'
    case 'unreachable':
      return 'The Docker daemon is unreachable from this SSH session.'
    case 'limited':
      return 'Docker discovery exceeded its container or response size limit.'
    case 'invalid':
      return 'Docker returned container metadata that could not be verified.'
    case 'timeout':
      return 'Docker inspection timed out.'
    case 'failed':
      return 'Docker inspection failed. Check the daemon and account access.'
  }
}
function runtime(c: ContainerInfo): RuntimeService {
  return {
    name: c.service || c.name.replace(/^\//, ''),
    state: c.state,
    health: c.health || undefined,
    image: c.image,
    ports: Object.values(c.ports ?? {}).flatMap((v) =>
      (v ?? []).map((p) => `${p.HostIp}:${p.HostPort}`),
    ),
  }
}
export function displayUpstream(value?: string): string | undefined {
  if (!value) return undefined
  try {
    const u = new URL(value)
    u.username = ''
    u.password = ''
    u.search = ''
    u.hash = ''
    return u.href
  } catch {
    return 'Dynamic upstream — inspect configuration'
  }
}
function ipHostname(address: string): string | undefined {
  const bare = address.replace(/^\[|\]$/g, '')
  const family = isIP(bare)
  if (family === 4) return bare
  if (family === 6) return URL.parse(`http://[${bare}]`)?.hostname
  return undefined
}

function isLoopback(address: string): boolean {
  return address === '[::1]' || (isIP(address) === 4 && address.startsWith('127.'))
}

function matchesHostPort(
  url: URL,
  host: string,
  port: string,
  localAddresses: ReadonlySet<string>,
): boolean {
  if (port !== (url.port || (url.protocol === 'https:' ? '443' : '80'))) return false
  const ipv4 = ['', '0.0.0.0', '127.0.0.1'].includes(host)
  const ipv6 = ['', '::', '::1'].includes(host)
  const target = url.hostname
  if (target === 'localhost') return ipv4 || ipv6
  if (!isLoopback(target) && !localAddresses.has(target)) return false
  return (
    host === '' ||
    ipHostname(host) === target ||
    host === (target.startsWith('[') ? '::' : '0.0.0.0')
  )
}

function proxyMatches(
  targets: string[],
  containers: ContainerInfo[],
  localAddresses: ReadonlySet<string>,
): ContainerInfo[] {
  const matches: ContainerInfo[] = []
  for (const target of targets) {
    const url = URL.parse(target)
    if (
      !url ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      /[$?#]/.test(target)
    )
      return []
    const matching = containers.filter(
      (c) =>
        c.state === 'running' &&
        Object.entries(c.ports ?? {}).some(
          ([port, bindings]) =>
            port.endsWith('/tcp') &&
            bindings?.some((p) => matchesHostPort(url, p.HostIp, p.HostPort, localAddresses)),
        ),
    )
    if (matching.length !== 1 || !matching[0].project || !matching[0].service) return []
    matches.push(matching[0])
  }
  if (matches.some((c) => c.project !== matches[0].project || c.directory !== matches[0].directory))
    return []
  return [...new Set(matches)]
}

export function associateContainers(
  site: NginxSite,
  containers: ContainerInfo[],
  localAddresses: ReadonlySet<string> = new Set(),
): ContainerInfo[] {
  return proxyMatches(
    site.proxyTargets ?? (site.upstream ? [site.upstream] : []),
    containers,
    localAddresses,
  )
}

function suggestion(containers: ContainerInfo[]): WebsiteView['suggestedCompose'] {
  const first = containers[0]
  if (
    !first?.project ||
    !first.directory ||
    !first.files ||
    !websitePath.safeParse(first.directory).success ||
    (first.envFile &&
      (!websitePath.safeParse(first.envFile).success || first.envFile.includes(','))) ||
    containers.some(
      (c) =>
        c.project !== first.project ||
        c.directory !== first.directory ||
        c.files !== first.files ||
        (c.envFile || '') !== (first.envFile || ''),
    )
  )
    return undefined
  const paths = first.files.split(',')
  if (paths.some((p) => !websitePath.safeParse(p).success)) return undefined
  const files = paths.map((f) => posix.relative(first.directory!, f))
  if (files.some((f) => !relativeWebsitePath.safeParse(f).success)) return undefined
  return {
    project: first.project,
    directory: first.directory,
    files,
    services: [...new Set(containers.map((c) => c.service).filter((v): v is string => !!v))].sort(),
    ...(first.envFile ? { envFile: first.envFile } : {}),
  }
}

function groupRoutes(sites: NginxSite[], records: WebsiteRecord[]) {
  const groups: { routes: NginxSite[]; record?: WebsiteRecord }[] = []
  for (const site of sites) {
    if (!site.domains.length) continue
    const record = records.find(
      (r) =>
        site.managedWebsiteId === r.id ||
        site.domains.some((d) => d === r.config.domain || r.config.aliases?.includes(d)),
    )
    const [group, ...duplicates] = groups.filter(
      (g) =>
        g.record?.id === record?.id &&
        (record || g.routes.some((r) => r.domains.some((domain) => site.domains.includes(domain)))),
    )
    if (!group) groups.push({ routes: [site], record })
    else {
      group.routes.push(site)
      for (const duplicate of duplicates) {
        group.routes.push(...duplicate.routes)
        groups.splice(groups.indexOf(duplicate), 1)
      }
    }
  }
  return groups
}

function overlaps(first: string, second: string): boolean {
  const a = posix.normalize(first),
    b = posix.normalize(second).replace(/\/$/, '')
  return a === b || a.startsWith(b + '/') || b.startsWith(a + '/')
}
export class WebsiteDiscovery {
  constructor(
    private sessions: SessionManager,
    private fsFactory = (id: string) => new RemoteFs(sessions.fs(id)),
  ) {}

  private async probe(
    id: string,
    command: (elevation: Elevation) => string,
    elevation: Elevation,
    timeout: number,
    allowSudo?: AllowDiscoverySudo,
  ): Promise<ProbeResult> {
    const run = async (mode: Elevation): Promise<ProbeResult> => {
      try {
        const output = await this.sessions.exec(id, command(mode), timeout)
        const failure = probeFailures.find(
          (state) => output.trim() === discoveryFailurePrefix + state,
        )
        return failure
          ? { state: failure, elevation: mode, output: '' }
          : { state: 'ready', elevation: mode, output }
      } catch (error) {
        if (error instanceof AppError && ['NETWORK_ERROR', 'CANCELLED'].includes(error.code))
          throw error
        let state: ProbeState = 'failed'
        if (error instanceof AppError) {
          if (error.code === 'PERMISSION_DENIED') state = 'denied'
          if (error.code === 'OPERATION_TIMEOUT') state = 'timeout'
          if (error.code === 'UNSUPPORTED_OPERATION') state = 'limited'
        }
        return { state, elevation: mode, output: '' }
      }
    }
    const initial = await run(elevation)
    return elevation === 'none' && initial.state === 'denied' && allowSudo?.()
      ? run('sudo')
      : initial
  }

  private async inspectDocker(
    sessionId: string,
    elevation: Elevation,
    allowSudo?: AllowDiscoverySudo,
  ): Promise<DockerInspection> {
    const {
      state,
      elevation: usedElevation,
      output,
    } = await this.probe(sessionId, containerDiscoveryCommand, elevation, 20000, allowSudo)
    if (state !== 'ready') return { state, elevation: usedElevation, containers: [] }
    try {
      return { state, elevation: usedElevation, containers: parseContainers(output) }
    } catch (error) {
      return {
        state:
          error instanceof AppError && error.code === 'UNSUPPORTED_OPERATION'
            ? 'limited'
            : 'invalid',
        elevation: usedElevation,
        containers: [],
      }
    }
  }

  async containers(sessionId: string, elevation: Elevation): Promise<ContainerInfo[]> {
    const inspection = await this.inspectDocker(sessionId, elevation)
    if (inspection.state === 'ready' || inspection.state === 'missing') return inspection.containers
    throw new AppError(
      inspection.state === 'denied' ? 'PERMISSION_DENIED' : 'SERVICE_ERROR',
      dockerIssue(inspection) ?? 'Docker inspection failed.',
    )
  }
  async nginxSites(
    sessionId: string,
    elevation: Elevation,
    warnings: string[] = [],
    allowSudo?: AllowDiscoverySudo,
  ): Promise<NginxSite[]> {
    const sites: NginxSite[] = []
    const dump = await this.probe(sessionId, nginxDumpCommand, elevation, 15000, allowSudo)
    if (dump.state === 'ready' && dump.output.trim()) sites.push(...parseNginxDump(dump.output))
    else {
      const fs = this.fsFactory(sessionId)
      const dirs = ['/etc/nginx/sites-enabled', '/etc/nginx/conf.d']
      const files = new Map<string, NginxConfigFile>()
      const isIncludeFile = (path: string) =>
        path.startsWith('/etc/nginx/') || path === '/etc/letsencrypt/options-ssl-nginx.conf'
      const readConfig = async (requestedPath: string, included = false) => {
        const path = await fs.realpath(requestedPath)
        if (included && !isIncludeFile(path)) return
        const known = files.get(path)
        if (known) {
          if (!known.includePaths?.includes(requestedPath)) known.includePaths?.push(requestedPath)
        } else {
          files.set(path, {
            path,
            text: (await fs.text(path)).content,
            includePaths: [requestedPath],
          })
        }
      }
      let anyDirRead = false
      for (const dir of dirs) {
        try {
          const entries = (await fs.list(dir)).entries
          anyDirRead = true
          if (entries.length > 100)
            warnings.push(`Nginx discovery in ${dir} is limited to 100 configuration files.`)
          for (const entry of entries.slice(0, 100)) {
            if (dir === '/etc/nginx/conf.d' && !entry.name.endsWith('.conf')) continue
            try {
              await readConfig(entry.path)
            } catch {
              warnings.push(`An enabled Nginx configuration could not be read: ${entry.name}`)
            }
          }
        } catch (error) {
          if ((error as { code?: number }).code === 3)
            warnings.push(`Nginx discovery could not access ${dir}.`)
        }
      }
      if (!anyDirRead) {
        warnings.push(
          dump.state === 'denied'
            ? 'Nginx configuration access is denied. Check the SSH account’s discovery permissions.'
            : 'Nginx sites-enabled could not be read. Import other layouts, Apache or Caddy sites manually.',
        )
      }
      const attempted = new Set<string>()
      for (const file of files.values()) {
        for (const path of nginxIncludeFiles(file.text)) {
          if (!isIncludeFile(path) || attempted.has(path) || attempted.size >= 100) continue
          attempted.add(path)
          try {
            await readConfig(path, true)
          } catch {
            // The parser reports the unreadable include on the affected site.
          }
        }
      }
      sites.push(...parseNginxFiles([...files.values()], true))
    }
    return sites
  }
  async discover(
    sessionId: string,
    records: WebsiteRecord[],
    elevation: Elevation,
    verify?: true | string,
    allowSudo?: AllowDiscoverySudo,
  ): Promise<{ result: DiscoveryResult; docker: DockerInspection }> {
    const warnings: string[] = []
    const [sites, docker] = await Promise.all([
      this.nginxSites(sessionId, elevation, warnings, allowSudo),
      this.inspectDocker(sessionId, elevation, allowSudo),
    ])
    const incompleteNginx = warnings.length > 0
    const { containers } = docker
    const incompleteDocker = docker.state !== 'ready' && docker.state !== 'missing'
    const dockerWarning = dockerIssue(docker)
    if (incompleteDocker && dockerWarning) warnings.push(dockerWarning)
    const localAddresses = new Set<string>()
    if (
      containers.length &&
      sites.some(
        (site) =>
          site.routing === 'proxy' &&
          site.proxyTargets?.some((target) => {
            const host = URL.parse(target)?.hostname
            return !!host && !!ipHostname(host) && !isLoopback(host)
          }),
      )
    ) {
      const addresses = await this.sessions
        .exec(sessionId, localInterfaceAddressesCommand, 5000)
        .catch(() => '')
      for (const address of addresses.trim().split(/\s+/)) {
        const normalized = ipHostname(address)
        if (normalized) localAddresses.add(normalized)
      }
    }
    const views = new Map<string, WebsiteView>()
    const checks: Array<() => Promise<void>> = []
    const canonicalPaths = new Map<string, Promise<string | undefined>>()
    for (const { routes, record } of groupRoutes(sites, records)) {
      const serving = routes.filter((r) => r.routing !== 'redirect')
      const site = serving.find((r) => r.https) ?? serving[0] ?? routes[0]
      const domain = record?.config.domain ?? site.domains[0]
      const aliases = [...new Set(routes.flatMap((r) => r.domains))]
        .filter((d) => d !== domain)
        .sort()
      const key = record?.id ?? `nginx:${hash(domain).slice(0, 24)}`
      const targets = site.routing === 'static' ? [] : (site.proxyTargets ?? [])
      const matched =
        site.routing === 'proxy' ? associateContainers(site, containers, localAddresses) : []
      const compose = suggestion(matched)
      const staticEntryFiles =
        site.routing === 'static'
          ? [...new Set(serving.flatMap((r) => r.staticEntryFiles ?? []))].sort()
          : undefined
      const view: WebsiteView = {
        id: key,
        name: domain,
        domain,
        aliases,
        webServer: 'Nginx',
        technology:
          site.routing === 'static'
            ? 'Static assets'
            : compose
              ? 'Docker Compose'
              : targets.length
                ? 'Reverse proxy'
                : 'Static / PHP (inspect source)',
        support: 'import',
        https: serving.length ? serving.some((r) => r.https) : site.https,
        configPath: site.configPath,
        documentRoot: site.root,
        upstream: displayUpstream(site.upstream),
        suggestedCompose: compose,
        projectPath: compose?.directory ?? site.root,
        services: matched.map(runtime),
        staticEntryFiles,
      }
      if (!record && (verify === true || verify === key)) {
        const signature = (r: NginxSite) =>
          JSON.stringify([
            r.routing,
            r.routing === 'static' ? r.root : [...(r.proxyTargets ?? [])].sort(),
          ])
        if (serving.some((r) => signature(r) !== signature(site)))
          view.discoveryIssue = 'Nginx has different serving routes for this domain or its aliases.'
        else if (site.routing === 'redirect')
          view.discoveryIssue =
            'This domain only redirects. Select the site that serves the application.'
        else if (site.routing === 'proxy' && !compose)
          view.discoveryIssue =
            dockerWarning ??
            (matched.length
              ? 'The matching containers do not agree on a usable Compose directory, files, or environment file.'
              : 'The proxy targets did not match individual services in one running Compose project.')
        else if (site.routing !== 'proxy' && site.routing !== 'static')
          view.discoveryIssue =
            site.routingIssue ??
            'The Nginx route needs review to identify a supported application or static root.'
        else {
          const url = `${view.https ? 'https' : 'http'}://${domain}/`
          const parsed = websiteInputSchema.safeParse({
            name: domain,
            domain,
            aliases,
            projectPath: view.projectPath?.replace(/\/+$/, ''),
            strategy: compose ? 'compose' : 'static',
            publicUrl: url,
            healthUrl: url,
            nginxConfigPath: site.configPath,
            staticEntryFiles,
            protectedPaths: defaultProtectedPaths,
            ...(compose
              ? {
                  compose: {
                    project: compose.project,
                    services: compose.services,
                    files: compose.files,
                    envFile: compose.envFile,
                  },
                }
              : {}),
          })
          if (!parsed.success)
            view.discoveryIssue =
              'Review the detected project directory, domains and deployment settings.'
          else {
            view.detectedImport = { config: parsed.data }
            if (incompleteNginx || (incompleteDocker && parsed.data.strategy === 'compose'))
              view.discoveryIssue =
                'Discovery could not verify all routes or container mounts. Check Discovery notes.'
            else if (site.loopbackListener === false)
              view.discoveryIssue =
                'The site does not listen on the standard local HTTP(S) port. Review the health endpoint.'
            else
              checks.push(async () => {
                if (
                  parsed.data.compose &&
                  elevation === 'none' &&
                  docker.elevation === 'sudo' &&
                  !allowSudo?.()
                ) {
                  view.discoveryIssue =
                    'Automatic sudo for discovery was turned off. Run Discover again.'
                  return
                }
                const otherPaths = [
                  ...[...views.values()]
                    .filter((v) => v.id !== key)
                    .flatMap((v) => [v.projectPath, v.documentRoot]),
                  ...sites
                    .filter((r) => !routes.includes(r) && r.routing !== 'redirect')
                    .flatMap((r) => r.roots ?? [r.root]),
                ].filter((p): p is string => !!p)
                const verified = await this.verifyImport(sessionId, docker.elevation, parsed.data, {
                  containers,
                  matched,
                  targets,
                  localAddresses,
                  otherPaths,
                  canonicalPaths,
                })
                if (typeof verified === 'string') view.discoveryIssue = verified
                else
                  view.detectedImport = {
                    config: parsed.data,
                    staticLinkTarget: verified.staticLinkTarget,
                    revision: hash(
                      JSON.stringify([
                        sessionId,
                        parsed.data,
                        signature(site),
                        matched.map((c) => c.id).sort(),
                        verified.staticLinkTarget,
                      ]),
                    ),
                  }
              })
          }
        }
      }
      if (site.certificatePath && websitePath.safeParse(site.certificatePath).success) {
        try {
          const result = await this.sessions.exec(
            sessionId,
            `openssl x509 -in ${quotePosix(site.certificatePath)} -noout -issuer -enddate`,
          )
          view.certificate = {
            issuer: /^issuer=(.*)$/m.exec(result)?.[1]?.slice(0, 300),
            expires: /^notAfter=(.*)$/m.exec(result)?.[1],
          }
        } catch {
          warnings.push(`Certificate metadata for ${domain} could not be read.`)
        }
      }
      views.set(key, view)
    }
    for (const record of records) {
      const matched = containers.filter(
        (c) =>
          c.project === record.config.compose?.project && c.directory === record.config.projectPath,
      )
      const view: WebsiteView = views.get(record.id) ?? {
        id: record.id,
        name: record.config.name,
        domain: record.config.domain,
        aliases: record.config.aliases ?? [],
        webServer: record.managedNginx ? 'Nginx' : 'Registered',
        technology:
          record.config.strategy === 'compose'
            ? 'Docker Compose'
            : record.config.strategy === 'static'
              ? 'Static assets'
              : 'Manual',
        support: record.config.strategy === 'manual' ? 'partial' : 'supported',
        https:
          record.config.publicUrl.startsWith('https:') ||
          record.config.httpsMode === 'existing_cert' ||
          record.config.httpsMode === 'acme',
        services: [],
      }
      views.set(record.id, {
        ...view,
        name: record.config.name,
        aliases: [...new Set([...view.aliases, ...(record.config.aliases ?? [])])],
        record,
        projectPath: record.config.projectPath,
        sourcePath: record.config.sourcePath,
        configPath:
          record.managedNginx?.availablePath ?? record.config.nginxConfigPath ?? view.configPath,
        readiness: record.readiness,
        services: matched.map(runtime),
        support: record.config.strategy === 'manual' ? 'partial' : 'supported',
      })
    }
    for (const project of [
      ...new Set(containers.map((c) => c.project).filter((v): v is string => !!v)),
    ]) {
      if (
        [...views.values()].some(
          (v) =>
            v.record?.config.compose?.project === project ||
            v.suggestedCompose?.project === project,
        )
      )
        continue
      const members = containers.filter((c) => c.project === project),
        compose = suggestion(members)
      views.set(`compose:${hash(project).slice(0, 24)}`, {
        id: `compose:${hash(project).slice(0, 24)}`,
        name: project,
        domain: '',
        aliases: [],
        webServer: 'Docker',
        technology: 'Docker Compose',
        support: 'import',
        https: false,
        projectPath: compose?.directory,
        suggestedCompose: compose,
        services: members.map(runtime),
      })
    }
    for (let i = 0; i < checks.length; i += 4)
      await Promise.all(checks.slice(i, i + 4).map((check) => check()))
    return {
      result: {
        websites: [...views.values()],
        warnings: [...new Set(warnings)],
        at: new Date().toISOString(),
        ...(docker.state === 'ready' ? { dockerElevation: docker.elevation } : {}),
      },
      docker,
    }
  }

  private async verifyImport(
    id: string,
    elevation: Elevation,
    config: WebsiteInput,
    {
      containers,
      matched,
      targets,
      localAddresses,
      otherPaths,
      canonicalPaths,
    }: {
      containers: ContainerInfo[]
      matched: ContainerInfo[]
      targets: string[]
      localAddresses: ReadonlySet<string>
      otherPaths: string[]
      canonicalPaths: Map<string, Promise<string | undefined>>
    },
  ): Promise<string | { staticLinkTarget?: string }> {
    const fs = this.fsFactory(id)
    const path = config.projectPath
    let staticLinkTarget: string | undefined
    if (otherPaths.some((other) => overlaps(path, other)))
      return 'The detected directory overlaps another website or Compose project. Review which deployment owns it.'
    try {
      const home = this.sessions.get(id).info.home
      deploymentPath(path, home)
      const stat = await fs.lstat(path)
      const canonical = await fs.realpath(path)
      if (
        config.strategy === 'static' &&
        stat.isSymbolicLink() &&
        (await fs.realpath(posix.dirname(path))) === posix.dirname(path)
      ) {
        deploymentPath(canonical, home)
        if (overlaps(path, canonical) || !(await fs.lstat(canonical)).isDirectory())
          return 'The live static link needs a dedicated release directory.'
        staticLinkTarget = canonical
      } else if (!stat.isDirectory() || canonical !== path)
        return 'The serving path is a link or is not a canonical project directory.'
    } catch {
      return 'The detected project directory is protected, missing or unreadable over SFTP.'
    }
    const relatedPaths = new Set(otherPaths)
    if (config.strategy === 'static') {
      for (const container of containers)
        for (const mount of container.mounts)
          if (mount.Type === 'bind' && mount.Source) relatedPaths.add(mount.Source)
    }
    for (const related of relatedPaths) {
      let canonical = canonicalPaths.get(related)
      if (!canonical) {
        canonical = fs.realpath(related).catch(() => undefined)
        canonicalPaths.set(related, canonical)
      }
      const resolved = await canonical
      if (
        overlaps(path, resolved ?? related) ||
        (staticLinkTarget && overlaps(staticLinkTarget, resolved ?? related))
      )
        return 'The detected directory overlaps another website, Compose project or container bind mount.'
    }

    if (config.compose) {
      try {
        for (const file of config.compose.files) {
          const configPath = childPath(path, file)
          if (
            !(await fs.lstat(configPath)).isFile() ||
            (await fs.realpath(configPath)) !== configPath
          )
            return 'A Compose configuration file is missing or links outside the project.'
        }
        const model = parseComposeModel(
          await this.sessions.exec(id, composeAction(config, elevation, 'config'), 30000),
        )
        const members = containers.filter(
          (c) => c.project === config.compose!.project && c.directory === path,
        )
        const blocked =
          inspectCompose(config, model).blocked[0] ??
          runtimeMountBlockers(config, model, members)[0]
        if (blocked) return blocked
        if (
          config.compose.services.some(
            (name) => members.filter((c) => c.service === name).length !== 1,
          )
        )
          return 'Each detected service must have exactly one existing Compose container.'
        if (
          targets.some((target) => {
            const [container] = proxyMatches([target], matched, localAddresses)
            const service = model.services[container?.service ?? '']
            if (!service) return true
            const url = new URL(target)
            const ports = service.ports?.filter((port) =>
              typeof port === 'string'
                ? !port.includes('/') || port.endsWith('/tcp')
                : !port.protocol || port.protocol === 'tcp',
            )
            return !extractComposePublishedPorts({ ...service, ports }).some(
              (binding) =>
                matchesHostPort(url, binding.hostIp, String(binding.hostPort), localAddresses) &&
                container?.ports?.[`${binding.targetPort}/tcp`]?.some((observed) =>
                  matchesHostPort(url, observed.HostIp, observed.HostPort, localAddresses),
                ),
            )
          })
        )
          return 'The published Compose ports differ from the live Nginx targets.'
      } catch {
        return 'The Compose files or environment settings could not be verified with the current account.'
      }
    } else {
      try {
        const { path: listed, entries } = await fs.list(path)
        if (listed !== (staticLinkTarget ?? path))
          return 'The live static link changed during discovery. Run Discover again.'
        if (
          !entries.some((entry) => entry.type === 'file' && entry.name === 'index.html') ||
          entries.some((e) =>
            /^(?:package\.json|pom\.xml|composer\.json|gradlew)$|\.php$/i.test(e.name),
          )
        )
          return 'The document root needs a finished static build with an index.html.'
        if (
          !staticLinkTarget &&
          entries.some((e) => isProtected(e.name) && !['.git', 'node_modules'].includes(e.name))
        )
          return 'The static document root contains protected data.'
      } catch {
        return 'The static document root could not be inspected over SFTP.'
      }
    }

    if (!staticLinkTarget) {
      try {
        await this.sessions.exec(id, `test -w ${quotePosix(posix.dirname(path))}`)
      } catch {
        return 'The SSH account needs write access to the parent directory for releases and backups.'
      }
    }
    try {
      const status = Number(
        (await this.sessions.exec(id, healthCommand(config.healthUrl, true), 20000)).trim(),
      )
      if (status >= 200 && status < 300) return { staticLinkTarget }
    } catch {
      /* Let the user supply a working endpoint when the origin cannot be reached. */
    }
    return 'The detected origin did not return HTTP 2xx. Review the health endpoint.'
  }
}
