import { posix } from 'node:path'
import { AppError } from '../../domain/errors/app-error'
import { hash, websiteSlug } from '../../domain/websites/policy'
import {
  relativeWebsitePath,
  websiteDomain,
  websitePath,
  type HttpsMode,
  type WebsiteIssue,
} from '../../domain/websites/types'

interface Directive {
  name: string
  args: string[]
  children?: Directive[]
}
export interface NginxConfigFile {
  path: string
  text: string
  includePaths?: string[]
}

export interface NginxSite {
  domains: string[]
  rawServerNames?: string[]
  root?: string
  roots?: string[]
  upstream?: string
  proxyTargets?: string[]
  routing?: 'proxy' | 'static' | 'redirect' | 'unknown'
  routingIssue?: string
  staticEntryFiles?: string[]
  https: boolean
  loopbackListener?: boolean
  certificatePath?: string
  configPath: string
  managedWebsiteId?: string
}
export function nginxManagedMarker(websiteId: string): string {
  return `# Managed by VPS Manager website=${websiteId}`
}
export function extractManagedWebsiteId(text: string): string | undefined {
  return /^#\s*Managed by VPS Manager website=([a-f0-9-]{36})\b/m.exec(text)?.[1]
}
export function verifyManagedNginxOwnership(
  content: string,
  websiteId: string,
  expectedHash?: string,
): boolean {
  if (extractManagedWebsiteId(content) !== websiteId) return false
  if (expectedHash && hash(content) !== expectedHash) return false
  return true
}
export function nginxManagedPaths(
  domain: string,
  websiteId: string,
): {
  availablePath: string
  enabledPath: string
  filename: string
} {
  const filename = `vps-manager-${websiteSlug(domain)}-${websiteId.slice(0, 8)}.conf`
  return {
    filename,
    availablePath: posix.join('/etc/nginx/sites-available', filename),
    enabledPath: posix.join('/etc/nginx/sites-enabled', filename),
  }
}
function parseDirectives(text: string): Directive[] | undefined {
  const tokens: string[] = []
  let word = '',
    quote = '',
    comment = false,
    escaped = false
  const flush = () => {
    if (word) {
      tokens.push(word)
      word = ''
    }
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (comment) {
      if (ch === '\n') comment = false
      continue
    }
    if (escaped) {
      word += ch
      escaped = false
      continue
    }
    if (ch === '\\') {
      escaped = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = ''
      else word += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '#') {
      flush()
      comment = true
      continue
    }
    if (ch === '$' && text[i + 1] === '{') {
      const end = text.indexOf('}', i + 2)
      if (end < 0) return undefined
      word += text.slice(i, end + 1)
      i = end
      continue
    }
    if (/\s/.test(ch)) {
      flush()
      continue
    }
    if ('{};'.includes(ch)) {
      flush()
      tokens.push(ch)
      continue
    }
    word += ch
  }
  flush()
  if (quote || escaped || tokens.length > 100000) return undefined
  let cursor = 0
  const parse = (depth = 0): Directive[] => {
    if (depth > 40) throw new Error('Nginx nesting limit')
    const result: Directive[] = []
    let closed = false
    while (cursor < tokens.length) {
      if (tokens[cursor] === '}') {
        if (depth === 0) throw new Error('Unexpected closing block')
        closed = true
        cursor++
        break
      }
      const values: string[] = []
      while (cursor < tokens.length && !['{', ';', '}'].includes(tokens[cursor]))
        values.push(tokens[cursor++])
      if (!values.length) throw new Error('Invalid Nginx syntax')
      const next = tokens[cursor++]
      if (next !== '{' && next !== ';') throw new Error('Incomplete Nginx directive')
      result.push({
        name: values[0],
        args: values.slice(1),
        ...(next === '{' ? { children: parse(depth + 1) } : {}),
      })
    }
    if (depth && !closed) throw new Error('Unclosed Nginx block')
    return result
  }
  try {
    return parse()
  } catch {
    return undefined
  }
}

function includePath(value?: string): string | undefined {
  if (!value || /[$*?[\]]/.test(value) || value.split('/').includes('..')) return undefined
  const resolved = posix.resolve('/etc/nginx', value)
  return websitePath.safeParse(resolved).success ? resolved : undefined
}

export function nginxIncludeFiles(text: string): string[] {
  const paths = new Set<string>()
  const visit = (directives: Directive[]) => {
    for (const directive of directives) {
      const path = directive.name === 'include' ? includePath(directive.args[0]) : undefined
      if (path) paths.add(path)
      if (directive.children) visit(directive.children)
    }
  }
  visit(parseDirectives(text) ?? [])
  return [...paths]
}

export function parseNginxFiles(files: NginxConfigFile[], includeWildcards = false): NginxSite[] {
  const parsed = files.flatMap((file) => {
    const directives = parseDirectives(file.text)
    return directives ? [{ ...file, directives }] : []
  })
  const byPath = new Map(
    parsed.flatMap((file) =>
      [file.path, ...(file.includePaths ?? [])].map((p) => [p, file] as const),
    ),
  )
  const mixedContexts = parsed.some(({ directives }) =>
    directives.some((d) => d.name === 'stream' || d.name === 'mail'),
  )
  const upstreams = new Map<string, string | undefined>()
  for (const { directives } of parsed) {
    const candidates = directives.flatMap((d) =>
      d.name === 'http'
        ? (d.children ?? []).map((block) => ({ block, inHttp: true }))
        : [{ block: d, inHttp: !mixedContexts }],
    )
    for (const { block, inHttp } of candidates) {
      const name = block.args[0]?.toLowerCase()
      if (block.name !== 'upstream' || !name || !block.children) continue
      const servers = block.children.filter((d) => d.name === 'server')
      const endpoint = servers[0]?.args[0]
      const address = /^(localhost|(?:\d{1,3}\.){3}\d{1,3}|\[[a-f0-9:.]+\])(?::(\d+))?$/i.exec(
        endpoint ?? '',
      )
      const unique =
        inHttp && !upstreams.has(name) && servers.length === 1 && servers[0].args.length === 1
      upstreams.set(name, unique && address ? `${address[1]}:${address[2] ?? '80'}` : undefined)
    }
  }

  const sites: NginxSite[] = []
  for (const { path: configPath, text, directives: all } of parsed) {
    const managedWebsiteId = extractManagedWebsiteId(text)
    const walk = (nodes: Directive[]) => {
      for (const node of nodes) {
        if (node.name === 'server' && node.children) {
          const directives = node.children
          const rawServerNames = directives
            .filter((d) => d.name === 'server_name')
            .flatMap((d) => d.args)
          const domains = rawServerNames.filter((d) => websiteDomain.safeParse(d).success)
          const wildcards = rawServerNames.filter(
            (d) => d !== '_' && (d.startsWith('*.') || d.startsWith('.')),
          )
          if (!domains.length && (!includeWildcards || !wildcards.length)) continue
          const serverRoots = new Set<string>()
          const allRoots = new Set<string>()
          const proxies = new Set<string>()
          const staticEntryFiles = new Set<string>()
          const listeners: Directive[] = []
          const includes = new Set([configPath])
          const homeRoutes = {
            prefix: { roots: new Set<string>(), proxy: false, redirect: false },
            exact: { roots: new Set<string>(), proxy: false, redirect: false },
          }
          let exactHome = false
          let proxyOutsideKnownSubpath = false
          let hasAlias = false
          let serverRedirect = false
          let routingIssue: string | undefined
          let proxyIssue: string | undefined
          let directivesRead = 0
          type Context = 'server' | 'prefix' | 'exact' | 'subpath' | 'other'
          const findNested = (children: Directive[], context: Context) => {
            const home =
              context === 'prefix' || context === 'exact' ? homeRoutes[context] : undefined
            for (const d of children) {
              if (++directivesRead > 100000) {
                routingIssue ??= 'This site has too many included Nginx directives to verify.'
                return
              }
              if (d.name === 'proxy_pass') {
                const target = d.args[0] ?? ''
                const parts = /^(https?:\/\/)([^/?#$]+)([^?#]*)$/i.exec(target)
                const name = parts?.[2].toLowerCase() ?? ''
                const endpoint = upstreams.get(name)
                if (upstreams.has(name) && !endpoint)
                  proxyIssue ??= 'An Nginx upstream needs a single verifiable server address.'
                if (target.includes('$'))
                  proxyIssue ??= 'The Nginx proxy uses a variable. Its destination needs review.'
                proxies.add(parts && endpoint ? `${parts[1]}${endpoint}${parts[3]}` : target)
                if (home) home.proxy = true
                else if (context !== 'subpath') proxyOutsideKnownSubpath = true
              }
              if (d.name === 'root') {
                const root = d.args[0]
                if (root?.startsWith('/') && !root.includes('$')) {
                  allRoots.add(root)
                  if (context === 'server') serverRoots.add(root)
                  home?.roots.add(root)
                } else routingIssue ??= 'Nginx uses a variable or relative document root.'
              }
              if (d.name === 'try_files' || d.name === 'error_page') {
                const last = d.args.at(-1)
                const uri = d.name === 'try_files' && last?.startsWith('=') ? d.args.at(-2) : last
                const file = uri?.startsWith('/') ? uri.slice(1) : undefined
                if (
                  file &&
                  /\.html?$/i.test(file) &&
                  !/[$?#]/.test(file) &&
                  relativeWebsitePath.safeParse(file).success
                ) {
                  staticEntryFiles.add(file)
                }
              }
              if (d.name === 'alias') {
                hasAlias = true
                if (d.args[0]?.startsWith('/') && !d.args[0].includes('$')) allRoots.add(d.args[0])
                if (context !== 'subpath')
                  routingIssue ??= 'An Nginx alias can affect the main website route.'
              }
              if (d.name === 'listen' && context === 'server') listeners.push(d)
              if (/^(fastcgi_pass|grpc_pass|uwsgi_pass|scgi_pass|memcached_pass)$/.test(d.name))
                routingIssue ??= `Nginx uses ${d.name} for this site. Review its application runtime.`
              if (d.name === 'return' && (context === 'server' || home)) {
                const redirect = /^[34]\d\d$/.test(d.args[0] ?? '')
                if (context === 'server') serverRedirect ||= redirect
                else if (home) home.redirect ||= redirect
                if (!redirect) routingIssue ??= 'Nginx returns a fixed response on the main route.'
              }
              if (d.name === 'include') {
                const path = includePath(d.args[0])
                const included = path ? byPath.get(path) : undefined
                if (!included)
                  routingIssue ??= 'An included Nginx configuration file could not be verified.'
                else if (includes.has(included.path))
                  routingIssue ??= 'The Nginx configuration contains a circular include.'
                else {
                  includes.add(included.path)
                  findNested(included.directives, context)
                  includes.delete(included.path)
                }
              }
              if (d.children) {
                let childContext: Context = context === 'subpath' ? 'subpath' : 'other'
                if (context === 'server' && d.name === 'location') {
                  const location = d.args.join(' ')
                  if (/^=\s*\/$/.test(location)) {
                    exactHome = true
                    childContext = 'exact'
                  } else if (/^(?:\^~\s*)?\/$/.test(location)) childContext = 'prefix'
                  else if (/^(?:(?:\^~|=)\s*)?\/[^\s$]+$/.test(location)) childContext = 'subpath'
                }
                findNested(d.children, childContext)
              }
            }
          }
          findNested(directives, 'server')
          const proxyTargets = [...proxies]
          const home = exactHome ? homeRoutes.exact : homeRoutes.prefix
          const root = [...(home.roots.size ? home.roots : serverRoots)][0]
          const https = listeners.some(
            (d) => d.args.includes('ssl') || /(?:^|:)443$/.test(d.args[0] ?? ''),
          )
          const port = https ? '443' : '80'
          // An origin probe uses IPv4 loopback. Require this virtual host to listen there.
          const loopbackListener =
            !listeners.length ||
            listeners.some(({ args }) => {
              const address = args[0]
              if (address === `[::]:${port}`) return args.includes('ipv6only=off')
              return [
                port,
                `*:${port}`,
                `0.0.0.0:${port}`,
                `127.0.0.1:${port}`,
                `localhost:${port}`,
              ].includes(address)
            })
          let routing: NginxSite['routing'] = 'unknown'
          if (serverRedirect || (home.redirect && !proxies.size)) routing = 'redirect'
          else if (!routingIssue && !home.redirect) {
            if (home.proxy) {
              if (proxyIssue) routingIssue = proxyIssue
              else routing = 'proxy'
            } else if (
              !proxyOutsideKnownSubpath &&
              !homeRoutes.prefix.proxy &&
              !hasAlias &&
              root &&
              allRoots.size === 1
            ) {
              routing = 'static'
            } else if (proxies.size)
              routingIssue =
                'Discovery found a proxy, but could not verify the route that serves the home page.'
            else if (hasAlias || allRoots.size > 1)
              routingIssue = 'This site uses multiple filesystem routes. Verify the document root.'
          }
          sites.push({
            domains: [...new Set(domains.map((d) => d.toLowerCase()))],
            rawServerNames: [...new Set(rawServerNames)],
            root:
              routing === 'static'
                ? root
                : serverRoots.size === 1
                  ? [...serverRoots][0]
                  : undefined,
            roots: [...allRoots],
            upstream: proxyTargets.length === 1 ? proxyTargets[0] : undefined,
            proxyTargets,
            routing,
            routingIssue,
            staticEntryFiles: [...staticEntryFiles].sort(),
            https,
            loopbackListener,
            certificatePath: directives.find((d) => d.name === 'ssl_certificate')?.args[0],
            configPath,
            ...(managedWebsiteId ? { managedWebsiteId } : {}),
          })
        } else if (node.name === 'http' && node.children) walk(node.children)
      }
    }
    walk(all)
  }
  return sites
}

export function parseNginx(
  text: string,
  configPath: string,
  includeWildcards = false,
): NginxSite[] {
  return parseNginxFiles([{ path: configPath, text }], includeWildcards)
}

export function parseNginxDump(dump: string): NginxSite[] {
  const sections = dump.split(/^# configuration file ([^\r\n]+):$/m)
  if (sections.length < 3) return parseNginx(dump, '/etc/nginx/nginx.conf', true)
  const files: { path: string; text: string }[] = []
  for (let i = 1; i < sections.length; i += 2) {
    const file = sections[i].trim()
    const body = sections[i + 1] ?? ''
    if (!file.startsWith('/')) continue
    files.push({ path: file, text: body })
  }
  return parseNginxFiles(files, true)
}

function wildcardMatches(pattern: string, domain: string): boolean {
  const lower = pattern.toLowerCase()
  if (lower === domain) return true
  if (lower.startsWith('*.')) {
    const suffix = lower.slice(1)
    return domain.endsWith(suffix) && domain.length > suffix.length
  }
  if (lower.startsWith('.')) {
    const bare = lower.slice(1)
    return domain === bare || domain.endsWith(lower)
  }
  return false
}

export function detectNginxDomainConflicts(
  sites: NginxSite[],
  domain: string,
  aliases: string[] = [],
  ignoreConfigPath?: string,
  ignoreWebsiteId?: string,
): WebsiteIssue[] {
  const requested = [...new Set([domain, ...aliases].map((d) => d.toLowerCase()))]
  const issues: WebsiteIssue[] = []
  const seen = new Set<string>()
  for (const site of sites) {
    if (ignoreConfigPath && site.configPath === ignoreConfigPath) continue
    if (ignoreWebsiteId && site.managedWebsiteId === ignoreWebsiteId) continue
    const names = [...new Set([...site.domains, ...(site.rawServerNames ?? [])])]
    for (const candidate of requested) {
      const matched = names.find((n) => n !== '_' && wildcardMatches(n, candidate))
      if (!matched) continue
      const key = `${candidate}:${site.configPath}`
      if (seen.has(key)) continue
      seen.add(key)
      issues.push({
        code: 'DOMAIN_CONFLICT',
        severity: 'blocker',
        resource: site.configPath,
        message: `Domain ${candidate} is already configured in Nginx (${site.configPath}, server_name ${matched}).`,
        action:
          'Open the existing website to update it, choose another domain, or remove the conflicting Nginx server block first.',
      })
    }
  }
  return issues
}

export function detectNginxTestWarnings(output: string): string[] {
  return output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => /\[warn\].*conflicting server name/i.test(line))
}

export interface NginxSiteRenderOptions {
  websiteId: string
  jobId: string
  domain: string
  aliases?: string[]
  httpsMode: HttpsMode
  certificatePath?: string
  certificateKeyPath?: string
  acmeWebroot?: string
  staticRoot?: string
  spaRouting?: boolean
  proxyTarget?: string
}

function assertSafeNginxValue(value: string, label: string): string {
  if (/[\r\n\0;{}'"$`\\]/.test(value))
    throw new AppError('INVALID_REQUEST', `Unsafe characters in Nginx ${label}.`)
  return value
}

export function renderNginxSiteConfig(options: NginxSiteRenderOptions): string {
  const domain = websiteDomain.parse(options.domain)
  const aliases = [...new Set((options.aliases ?? []).map((a) => websiteDomain.parse(a)))].filter(
    (a) => a !== domain,
  )
  const serverNames = [domain, ...aliases].join(' ')
  if (!options.staticRoot && !options.proxyTarget)
    throw new AppError(
      'INVALID_REQUEST',
      'Nginx site config requires either a static root or proxy target.',
    )
  if (options.staticRoot && options.proxyTarget)
    throw new AppError(
      'INVALID_REQUEST',
      'Nginx site config cannot combine static root and proxy target.',
    )
  const root = options.staticRoot
    ? assertSafeNginxValue(websitePath.parse(options.staticRoot), 'root path')
    : undefined
  const proxy = options.proxyTarget
    ? assertSafeNginxValue(options.proxyTarget, 'proxy target')
    : undefined
  if (proxy && !/^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/.test(proxy))
    throw new AppError(
      'INVALID_REQUEST',
      'Compose proxy target must be a loopback HTTP upstream (http://127.0.0.1:<port>).',
    )
  const acmeWebroot = options.acmeWebroot
    ? assertSafeNginxValue(websitePath.parse(options.acmeWebroot), 'ACME webroot')
    : '/var/www/html'
  const header = [
    nginxManagedMarker(options.websiteId),
    `# job=${assertSafeNginxValue(options.jobId, 'jobId')}`,
  ]
  const bodyLines = root
    ? [
        `    root ${root};`,
        '    index index.html;',
        '',
        '    location /.vps-release-id {',
        '        default_type text/plain;',
        '        add_header Cache-Control "no-store";',
        '    }',
        ...(options.spaRouting
          ? [
              '',
              '    location ~* \\.(?:js|mjs|css|map|png|jpe?g|gif|ico|svg|webp|avif|woff2?|ttf|eot|wasm|json)$ {',
              '        try_files $uri =404;',
              '    }',
              '',
              '    location / {',
              '        try_files $uri $uri/ /index.html;',
              '    }',
            ]
          : ['', '    location / {', '        try_files $uri $uri/ =404;', '    }']),
      ]
    : [
        '    location / {',
        `        proxy_pass ${proxy};`,
        '        proxy_http_version 1.1;',
        '        proxy_set_header Host $host;',
        '        proxy_set_header X-Real-IP $remote_addr;',
        '        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
        '        proxy_set_header X-Forwarded-Proto $scheme;',
        '        proxy_set_header Upgrade $http_upgrade;',
        '        proxy_set_header Connection "upgrade";',
        '    }',
      ]

  const acmeBlock = [
    '    location ^~ /.well-known/acme-challenge/ {',
    `        root ${acmeWebroot};`,
    '        default_type text/plain;',
    '        try_files $uri =404;',
    '    }',
  ]

  const hasTls =
    (options.httpsMode === 'existing_cert' || options.httpsMode === 'acme') &&
    !!options.certificatePath &&
    !!options.certificateKeyPath

  if (!hasTls) {
    return [
      ...header,
      'server {',
      '    listen 80;',
      '    listen [::]:80;',
      `    server_name ${serverNames};`,
      '',
      ...(options.httpsMode === 'acme' ? [...acmeBlock, ''] : []),
      ...bodyLines,
      '}',
      '',
    ].join('\n')
  }

  const certPath = assertSafeNginxValue(
    websitePath.parse(options.certificatePath!),
    'certificate path',
  )
  const keyPath = assertSafeNginxValue(
    websitePath.parse(options.certificateKeyPath!),
    'certificate key path',
  )
  return [
    ...header,
    'server {',
    '    listen 80;',
    '    listen [::]:80;',
    `    server_name ${serverNames};`,
    '',
    ...acmeBlock,
    '',
    '    location / {',
    '        return 301 https://$host$request_uri;',
    '    }',
    '}',
    '',
    'server {',
    '    listen 443 ssl http2;',
    '    listen [::]:443 ssl http2;',
    `    server_name ${serverNames};`,
    '',
    `    ssl_certificate ${certPath};`,
    `    ssl_certificate_key ${keyPath};`,
    '    ssl_protocols TLSv1.2 TLSv1.3;',
    '',
    ...bodyLines,
    '}',
    '',
  ].join('\n')
}
