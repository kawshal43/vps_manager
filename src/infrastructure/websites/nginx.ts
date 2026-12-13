import { posix } from 'node:path'
import { AppError } from '../../domain/errors/app-error'
import { hash, websiteSlug } from '../../domain/websites/policy'
import {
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
export interface NginxSite {
  domains: string[]
  rawServerNames?: string[]
  root?: string
  roots?: string[]
  upstream?: string
  https: boolean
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
export function parseNginx(
  text: string,
  configPath: string,
  includeWildcards = false,
): NginxSite[] {
  const managedWebsiteId = extractManagedWebsiteId(text)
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
      if (end < 0) return []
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
  if (quote || escaped || tokens.length > 100000) return []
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
    const all = parse()
    const sites: NginxSite[] = []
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
          const roots = directives
            .filter((d) => d.name === 'root')
            .map((d) => d.args[0])
            .filter((p) => p?.startsWith('/') && !p.includes('$'))
          const nestedRoots: string[] = []
          const proxies: string[] = []
          const findNested = (children: Directive[]) =>
            children.forEach((d) => {
              if (d.name === 'proxy_pass') proxies.push(d.args[0])
              if (d.name === 'root' && d.args[0]?.startsWith('/') && !d.args[0].includes('$'))
                nestedRoots.push(d.args[0])
              if (d.children) findNested(d.children)
            })
          findNested(directives)
          sites.push({
            domains: [...new Set(domains.map((d) => d.toLowerCase()))],
            rawServerNames: [...new Set(rawServerNames)],
            root: new Set(roots).size === 1 ? roots[0] : undefined,
            roots: [...new Set([...roots, ...nestedRoots])],
            upstream: new Set(proxies).size === 1 ? proxies[0] : undefined,
            https: directives.some(
              (d) =>
                d.name === 'listen' &&
                (d.args.includes('ssl') || d.args.some((a) => /(?:^|:)443$/.test(a))),
            ),
            certificatePath: directives.find((d) => d.name === 'ssl_certificate')?.args[0],
            configPath,
            ...(managedWebsiteId ? { managedWebsiteId } : {}),
          })
        } else if (node.children) walk(node.children)
      }
    }
    walk(all)
    return sites
  } catch {
    return []
  }
}

export function parseNginxDump(dump: string): NginxSite[] {
  const sections = dump.split(/^# configuration file ([^\r\n]+):$/m)
  if (sections.length < 3) return parseNginx(dump, '/etc/nginx/nginx.conf', true)
  const sites: NginxSite[] = []
  for (let i = 1; i < sections.length; i += 2) {
    const file = sections[i].trim()
    const body = sections[i + 1] ?? ''
    if (!file.startsWith('/')) continue
    sites.push(...parseNginx(body, file, true))
  }
  return sites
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
