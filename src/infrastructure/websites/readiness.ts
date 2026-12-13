import { createHash } from 'node:crypto'
import { resolve4, resolve6 } from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { AppError } from '../../domain/errors/app-error'
import {
  type DnsIntegration,
  type DnsRecordGuidance,
  type Elevation,
  type HttpProbeResult,
  type ReadinessReport,
  type ReadinessState,
  type WebsiteIssue,
  type WebsiteRecord,
} from '../../domain/websites/types'
import type { SessionManager } from '../../application/connection/session-manager'
import { certInspectCommand, originProbeCommand } from '../commands/websites'

export interface ProbeResponse {
  code: number
  contentType: string
  redirectTo?: string
  effectiveUrl?: string
  bodyHash: string
  bodyHead: string
  tlsError?: string
}

export interface DnsLookup {
  resolve4: (host: string) => Promise<string[]>
  resolve6: (host: string) => Promise<string[]>
}

export interface ExternalFetcher {
  fetch: (url: string, followRedirects?: boolean) => Promise<ProbeResponse>
}

export interface CertificateInspection {
  subject?: string
  issuer?: string
  expires?: string
  expired: boolean
  sans: string[]
  coversDomains: boolean
}

export function isPrivateIpv4(ip: string): boolean {
  return /^(?:10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
    ip,
  )
}
export function isPrivateIpv6(ip: string): boolean {
  const lower = ip.toLowerCase()
  return (
    lower === '::1' || lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')
  )
}

export function parseOriginProbeOutput(output: string): ProbeResponse | null {
  const line = output
    .replace(/\r?\n+$/, '')
    .split(/\r?\n/)
    .at(-1)
  if (!line) return null
  const parts = line.split('\t')
  if (parts.length < 5) return null
  const code = Number(parts[0])
  if (!Number.isInteger(code)) return null
  return {
    code,
    contentType: (parts[1] || '').trim().toLowerCase(),
    redirectTo: parts[2]?.trim() || undefined,
    effectiveUrl: parts[3]?.trim() || undefined,
    bodyHash: (parts[4] || '').trim().toLowerCase(),
    bodyHead: parts.slice(5).join('\t').trim(),
  }
}

export function parseCertificateOutput(
  output: string,
  requiredDomains: string[],
  now = Date.now(),
): CertificateInspection {
  const subject = /^subject=(.*)$/m.exec(output)?.[1]?.trim().slice(0, 300)
  const issuer = /^issuer=(.*)$/m.exec(output)?.[1]?.trim().slice(0, 300)
  const expires = /^notAfter=(.*)$/m.exec(output)?.[1]?.trim()
  const expired = expires
    ? Number.isFinite(Date.parse(expires)) && Date.parse(expires) <= now
    : false
  const sans = [...output.matchAll(/DNS:([^\s,]+)/g)].map((m) => m[1].toLowerCase())
  const cnMatch = /\bCN\s*=\s*([^\s,/]+)/.exec(subject ?? '')
  if (cnMatch && !sans.includes(cnMatch[1].toLowerCase())) sans.push(cnMatch[1].toLowerCase())
  const matchesSan = (domain: string): boolean => {
    const lower = domain.toLowerCase()
    return sans.some((san) => {
      if (san === lower) return true
      if (san.startsWith('*.')) {
        const suffix = san.slice(1)
        return lower.endsWith(suffix) && !lower.slice(0, lower.length - suffix.length).includes('.')
      }
      return false
    })
  }
  const coversDomains = requiredDomains.length > 0 && requiredDomains.every(matchesSan)
  return { subject, issuer, expires, expired, sans, coversDomains }
}

export function defaultExternalFetcher(): ExternalFetcher {
  const fetchOnce = (url: string, redirectsRemaining: number): Promise<ProbeResponse> =>
    new Promise((resolve, reject) => {
      const parsed = new URL(url)
      const client = parsed.protocol === 'https:' ? https : http
      const req = client.request(
        parsed,
        {
          method: 'GET',
          timeout: 10000,
          headers: { 'User-Agent': 'VPS-Manager-Readiness/1.0', 'Cache-Control': 'no-cache' },
        },
        (res) => {
          const code = res.statusCode ?? 0
          const location = res.headers.location
          if (redirectsRemaining > 0 && location && [301, 302, 303, 307, 308].includes(code)) {
            res.resume()
            const nextUrl = new URL(location, parsed).href
            void fetchOnce(nextUrl, redirectsRemaining - 1).then(resolve, reject)
            return
          }
          const hash = createHash('sha256')
          let head = ''
          let total = 0
          res.on('data', (chunk: Buffer) => {
            total += chunk.length
            if (total <= 4 * 1024 * 1024) {
              hash.update(chunk)
              if (head.length < 256) head += chunk.toString('utf8').slice(0, 256 - head.length)
            }
          })
          res.on('end', () => {
            resolve({
              code,
              contentType: String(res.headers['content-type'] ?? '').toLowerCase(),
              redirectTo: location ? new URL(location, parsed).href : undefined,
              effectiveUrl: parsed.href,
              bodyHash: hash.digest('hex'),
              bodyHead: head.replace(/[\r\n]+/g, ' ').trim(),
            })
          })
          res.on('error', reject)
        },
      )
      req.on('timeout', () => {
        req.destroy(new Error('External HTTP check timed out.'))
      })
      req.on('error', (error: NodeJS.ErrnoException) => {
        if (
          parsed.protocol === 'https:' &&
          /CERT|TLS|SSL|UNABLE_TO_VERIFY|SELF_SIGNED|ERR_TLS/i.test(
            `${error.code ?? ''} ${error.message}`,
          )
        ) {
          resolve({
            code: 0,
            contentType: '',
            effectiveUrl: parsed.href,
            bodyHash: '',
            bodyHead: '',
            tlsError: error.message,
          })
          return
        }
        reject(error)
      })
      req.end()
    })
  return {
    fetch: (url, followRedirects = false) => fetchOnce(url, followRedirects ? 5 : 0),
  }
}

export const defaultDnsLookup: DnsLookup = {
  resolve4: (host) => resolve4(host).catch(() => []),
  resolve6: (host) => resolve6(host).catch(() => []),
}

export async function inspectDnsTargets(
  domain: string,
  aliases: string[],
  targetIpv4?: string,
  targetIpv6?: string,
  dns: DnsLookup = defaultDnsLookup,
): Promise<{
  status: 'matched' | 'pending' | 'mismatch' | 'unknown'
  observedIpv4: string[]
  observedIpv6: string[]
  records: DnsRecordGuidance[]
  issues: WebsiteIssue[]
  detail: string
}> {
  const hosts = [...new Set([domain, ...aliases])]
  const records: DnsRecordGuidance[] = []
  const issues: WebsiteIssue[] = []
  let primaryV4: string[] = []
  let primaryV6: string[] = []

  for (const host of hosts) {
    const [v4, v6] = await Promise.all([dns.resolve4(host), dns.resolve6(host)])
    if (host === domain) {
      primaryV4 = v4
      primaryV6 = v6
    }
    if (targetIpv4) {
      const matched = v4.includes(targetIpv4)
      records.push({ type: 'A', host, value: targetIpv4, observed: v4, matched })
      if (!matched) {
        issues.push({
          code: v4.length ? 'DNS_MISMATCH' : 'DNS_PENDING',
          severity: 'warning',
          resource: host,
          message: v4.length
            ? `DNS A record for ${host} points to ${v4.join(', ')} instead of ${targetIpv4}.`
            : `No DNS A record found for ${host}. Set an A record pointing to ${targetIpv4}.`,
          action: `Update the A record for ${host} to ${targetIpv4}, then select Check again.`,
          retryable: true,
        })
      }
      if (v6.length && !targetIpv6) {
        issues.push({
          code: 'IPV6_MISMATCH',
          severity: 'warning',
          resource: host,
          message: `${host} has an AAAA (IPv6) record (${v6.join(', ')}), which may route IPv6 and ACME traffic to another server.`,
          action: `Remove the stale AAAA record for ${host} or set it to this VPS's IPv6 address.`,
          retryable: true,
        })
      }
    }
    if (targetIpv6) {
      const matched = v6.includes(targetIpv6)
      records.push({ type: 'AAAA', host, value: targetIpv6, observed: v6, matched })
      if (!matched) {
        issues.push({
          code: v6.length ? 'IPV6_MISMATCH' : 'DNS_PENDING',
          severity: 'warning',
          resource: host,
          message: v6.length
            ? `DNS AAAA record for ${host} points to ${v6.join(', ')} instead of ${targetIpv6}.`
            : `No DNS AAAA record found for ${host}. Set an AAAA record pointing to ${targetIpv6}.`,
          action: `Update the AAAA record for ${host} to ${targetIpv6}, then select Check again.`,
          retryable: true,
        })
      }
    }
  }

  if (!targetIpv4 && !targetIpv6) {
    return {
      status: 'unknown',
      observedIpv4: primaryV4,
      observedIpv6: primaryV6,
      records,
      issues,
      detail:
        'Target public IP was not verified; confirm DNS records against your VPS public address.',
    }
  }
  const allMatched = records.length > 0 && records.every((r) => r.matched)
  const hasIpv6Conflict = issues.some((i) => i.code === 'IPV6_MISMATCH')
  const anyObserved = primaryV4.length > 0 || primaryV6.length > 0
  const status = allMatched && !hasIpv6Conflict ? 'matched' : anyObserved ? 'mismatch' : 'pending'
  const detail =
    status === 'matched'
      ? `DNS matches ${[targetIpv4, targetIpv6].filter(Boolean).join(' / ')}.`
      : status === 'pending'
        ? `The release is ready on the VPS. Update the DNS record shown below, then select Check again.`
        : `DNS currently points elsewhere (${[...primaryV4, ...primaryV6].join(', ') || 'none'}). Update the DNS record shown below, then select Check again.`
  return { status, observedIpv4: primaryV4, observedIpv6: primaryV6, records, issues, detail }
}

export async function applyApprovedDnsRecords(
  integration: DnsIntegration,
  records: DnsRecordGuidance[],
): Promise<{ applied: string[]; skipped: string[] }> {
  const applied: string[] = []
  const skipped: string[] = []
  const headers = {
    Authorization: `Bearer ${integration.apiToken}`,
    'Content-Type': 'application/json',
  }
  for (const record of records) {
    if (record.matched) {
      skipped.push(`${record.type} ${record.host} already matches ${record.value}`)
      continue
    }
    const listUrl = `https://api.cloudflare.com/client/v4/zones/${integration.zoneId}/dns_records?type=${encodeURIComponent(record.type)}&name=${encodeURIComponent(record.host)}`
    const listRes = await fetch(listUrl, { headers })
    if (!listRes.ok)
      throw new AppError(
        'NETWORK_ERROR',
        `Cloudflare DNS lookup failed for ${record.host} (HTTP ${listRes.status}).`,
      )
    const listData = (await listRes.json()) as {
      success: boolean
      result?: { id: string }[]
      errors?: { message: string }[]
    }
    if (!listData.success)
      throw new AppError(
        'SERVICE_ERROR',
        `Cloudflare DNS lookup failed: ${listData.errors?.[0]?.message ?? 'unknown error'}`,
      )
    const existingId = listData.result?.[0]?.id
    const body = JSON.stringify({
      type: record.type,
      name: record.host,
      content: record.value,
      ttl: 1,
      proxied: integration.proxied,
    })
    const writeUrl = existingId
      ? `https://api.cloudflare.com/client/v4/zones/${integration.zoneId}/dns_records/${existingId}`
      : `https://api.cloudflare.com/client/v4/zones/${integration.zoneId}/dns_records`
    const writeRes = await fetch(writeUrl, {
      method: existingId ? 'PUT' : 'POST',
      headers,
      body,
    })
    if (!writeRes.ok)
      throw new AppError(
        'SERVICE_ERROR',
        `Cloudflare DNS update failed for ${record.host} (HTTP ${writeRes.status}).`,
      )
    applied.push(`${record.type} ${record.host} -> ${record.value}`)
  }
  return { applied, skipped }
}

export async function verifyWebsiteReadiness(options: {
  sessions: SessionManager
  sessionId: string
  record: WebsiteRecord
  elevation: Elevation
  expectedReleaseId?: string
  expectedIndexHash?: string
  requiredAssets?: string[]
  dns?: DnsLookup
  external?: ExternalFetcher
}): Promise<ReadinessReport> {
  const {
    sessions,
    sessionId,
    record,
    elevation,
    expectedReleaseId,
    expectedIndexHash,
    requiredAssets = [],
    dns = defaultDnsLookup,
    external = defaultExternalFetcher(),
  } = options
  const at = new Date().toISOString()
  const config = record.config
  const route = config.checkRoute ?? '/'
  const aliases = config.aliases ?? []
  const httpsRequired =
    config.httpsMode === 'existing_cert' ||
    config.httpsMode === 'acme' ||
    config.publicUrl.startsWith('https://')
  const issues: WebsiteIssue[] = []

  // 1. Origin check via VPS loopback with requested Host header
  const originScheme: 'http' | 'https' = 'http'
  const originUrl = `${originScheme}://${config.domain}${route}`
  let originProbe: HttpProbeResult
  let originBodyHash = ''
  try {
    const raw = await sessions.exec(
      sessionId,
      originProbeCommand(config.domain, 80, route, 'http', false),
      20000,
    )
    const parsed = parseOriginProbeOutput(raw)
    if (!parsed) {
      originProbe = {
        ok: false,
        url: originUrl,
        detail: 'Origin response could not be parsed.',
        vantage: 'server',
      }
    } else if ([301, 302, 303, 307, 308].includes(parsed.code) && parsed.redirectTo) {
      // Intentional redirect (e.g. HTTP -> HTTPS or / -> /app): verify destination
      const dest = new URL(parsed.redirectTo, originUrl)
      if (dest.hostname.toLowerCase() === config.domain && dest.protocol === 'https:') {
        // Verify HTTPS origin directly on 127.0.0.1:443
        try {
          const tlsRaw = await sessions.exec(
            sessionId,
            originProbeCommand(config.domain, 443, dest.pathname || '/', 'https', true),
            20000,
          )
          const tlsParsed = parseOriginProbeOutput(tlsRaw)
          if (tlsParsed && tlsParsed.code >= 200 && tlsParsed.code < 300) {
            originBodyHash = tlsParsed.bodyHash
            originProbe = {
              ok: true,
              code: tlsParsed.code,
              url: originUrl,
              redirectTo: parsed.redirectTo,
              detail: `HTTP ${parsed.code} redirects to ${parsed.redirectTo} (verified HTTP ${tlsParsed.code} at origin).`,
              vantage: 'server',
            }
          } else {
            originProbe = {
              ok: false,
              code: tlsParsed?.code ?? parsed.code,
              url: originUrl,
              redirectTo: parsed.redirectTo,
              detail: `Redirect destination ${parsed.redirectTo} returned HTTP ${tlsParsed?.code ?? 'error'} at origin.`,
              vantage: 'server',
            }
            issues.push({
              code: 'REDIRECT_MISMATCH',
              severity: 'blocker',
              resource: parsed.redirectTo,
              message: `Origin redirects to ${parsed.redirectTo}, which did not respond cleanly.`,
              action: 'Check the redirect destination and TLS certificate configuration.',
            })
          }
        } catch {
          originProbe = {
            ok: false,
            code: parsed.code,
            url: originUrl,
            redirectTo: parsed.redirectTo,
            detail: `Origin redirects to ${parsed.redirectTo}, but HTTPS origin verification failed.`,
            vantage: 'server',
          }
          issues.push({
            code: 'HTTPS_NEEDS_ATTENTION',
            severity: 'warning',
            resource: parsed.redirectTo,
            message: `Origin redirects to HTTPS (${parsed.redirectTo}), but HTTPS verification failed.`,
            action: 'Verify the TLS certificate and Nginx SSL block, then select Check again.',
            retryable: true,
          })
        }
      } else {
        const followedRaw = await sessions.exec(
          sessionId,
          originProbeCommand(config.domain, 80, route, 'http', true),
          20000,
        )
        const followed = parseOriginProbeOutput(followedRaw)
        const ok = !!followed && followed.code >= 200 && followed.code < 300
        originBodyHash = followed?.bodyHash ?? ''
        originProbe = {
          ok,
          code: followed?.code ?? parsed.code,
          url: originUrl,
          redirectTo: parsed.redirectTo,
          detail: ok
            ? `Redirected to ${parsed.redirectTo} (HTTP ${followed!.code}).`
            : `Redirect to ${parsed.redirectTo} returned HTTP ${followed?.code ?? 'unknown'}.`,
          vantage: 'server',
        }
      }
    } else {
      const ok = parsed.code >= 200 && parsed.code < 300
      originBodyHash = parsed.bodyHash
      originProbe = {
        ok,
        code: parsed.code,
        url: originUrl,
        detail: ok
          ? `Origin responded with HTTP ${parsed.code} for ${config.domain}${route}.`
          : `Origin returned HTTP ${parsed.code} for ${config.domain}${route}.`,
        vantage: 'server',
      }
    }
  } catch {
    originProbe = {
      ok: false,
      url: originUrl,
      detail: 'Origin check on the VPS failed. Check Nginx status and port 80/443 bindings.',
      vantage: 'server',
    }
  }

  // 2. Verify release identity & static assets at origin
  let assetsReport: ReadinessReport['assets']
  if (originProbe.ok && config.strategy === 'static') {
    let releaseMatched = true
    if (expectedReleaseId) {
      try {
        const markerRaw = await sessions.exec(
          sessionId,
          originProbeCommand(
            config.domain,
            originProbe.redirectTo?.startsWith('https://') ? 443 : 80,
            '/.vps-release-id',
            originProbe.redirectTo?.startsWith('https://') ? 'https' : 'http',
            false,
          ),
          15000,
        )
        const markerParsed = parseOriginProbeOutput(markerRaw)
        if (
          !markerParsed ||
          markerParsed.code !== 200 ||
          markerParsed.bodyHead.trim() !== expectedReleaseId
        ) {
          releaseMatched = false
          issues.push({
            code: 'LIVE_STATE_DRIFT',
            severity: 'blocker',
            resource: `${config.domain}/.vps-release-id`,
            message: 'Nginx served a different site or release than the expected release identity.',
            action: 'Check for conflicting Nginx server blocks or document root symlinks.',
          })
        }
      } catch {
        releaseMatched = false
      }
    } else if (
      expectedIndexHash &&
      route === '/' &&
      originBodyHash &&
      originBodyHash !== expectedIndexHash
    ) {
      releaseMatched = false
      issues.push({
        code: 'LIVE_STATE_DRIFT',
        severity: 'blocker',
        resource: originUrl,
        message: 'The served homepage content does not match the staged release.',
        action: 'Inspect Nginx routing and verify the active release symlink.',
      })
    }
    originProbe.releaseMatched = releaseMatched
    if (!releaseMatched) originProbe.ok = false

    const sampled = requiredAssets.slice(0, 12)
    if (sampled.length > 0 && originProbe.ok) {
      const missing: string[] = []
      const mismatched: string[] = []
      const useHttps = !!originProbe.redirectTo?.startsWith('https://')
      for (const asset of sampled) {
        const assetRoute = asset.startsWith('/') ? asset : `/${asset}`
        try {
          const raw = await sessions.exec(
            sessionId,
            originProbeCommand(
              config.domain,
              useHttps ? 443 : 80,
              assetRoute,
              useHttps ? 'https' : 'http',
              false,
            ),
            15000,
          )
          const parsed = parseOriginProbeOutput(raw)
          if (!parsed || parsed.code !== 200) {
            missing.push(asset)
          } else if (
            /\.(?:js|mjs|css|json|wasm|svg|png|jpe?g|webp|woff2?)$/i.test(asset) &&
            parsed.contentType.includes('text/html')
          ) {
            mismatched.push(`${asset} (returned HTML instead of asset)`)
          }
        } catch {
          missing.push(asset)
        }
      }
      assetsReport = { checked: sampled.length, missing, mismatched }
      if (missing.length || mismatched.length) {
        originProbe.ok = false
        issues.push({
          code: 'MISSING_OR_STALE_ASSET',
          severity: 'blocker',
          resource: [...missing, ...mismatched].slice(0, 5).join(', '),
          message: `Required static assets failed origin verification (${missing.length} missing, ${mismatched.length} invalid content-type).`,
          action:
            'Rebuild and re-upload the complete static build including all referenced assets.',
        })
      }
    }
  }

  // 3. DNS check
  const dnsResult = await inspectDnsTargets(
    config.domain,
    aliases,
    config.publicIpv4,
    config.publicIpv6,
    dns,
  )
  issues.push(...dnsResult.issues)

  // 4. Certificate inspection (when HTTPS is required)
  const httpsReport: ReadinessReport['https'] = {
    required: httpsRequired,
    status: httpsRequired ? 'pending' : 'not_required',
    certificatePath: config.certificatePath,
    detail: httpsRequired ? 'HTTPS certificate verification pending.' : 'HTTP-only site.',
  }
  if (httpsRequired) {
    if (config.certificatePath) {
      try {
        const certOut = await sessions.exec(
          sessionId,
          certInspectCommand(config.certificatePath, elevation),
          15000,
        )
        const inspected = parseCertificateOutput(certOut, [config.domain, ...aliases])
        httpsReport.issuer = inspected.issuer
        httpsReport.expires = inspected.expires
        if (inspected.expired) {
          httpsReport.status = 'needs_attention'
          httpsReport.detail = `TLS certificate expired (${inspected.expires}).`
          issues.push({
            code: 'HTTPS_NEEDS_ATTENTION',
            severity: 'warning',
            resource: config.certificatePath,
            message: `TLS certificate at ${config.certificatePath} is expired.`,
            action: 'Renew or issue a valid TLS certificate, then select Check again.',
            retryable: true,
          })
        } else if (!inspected.coversDomains) {
          httpsReport.status = 'needs_attention'
          httpsReport.detail = `Certificate SANs (${inspected.sans.join(', ') || 'none'}) do not cover ${[config.domain, ...aliases].join(', ')}.`
          issues.push({
            code: 'HTTPS_NEEDS_ATTENTION',
            severity: 'warning',
            resource: config.certificatePath,
            message: httpsReport.detail,
            action:
              'Use a certificate covering all configured domains/aliases, then select Check again.',
            retryable: true,
          })
        } else {
          httpsReport.status = 'valid'
          httpsReport.detail = `Valid certificate issued by ${inspected.issuer ?? 'CA'} (expires ${inspected.expires ?? 'unknown'}).`
        }
      } catch {
        httpsReport.status = 'needs_attention'
        httpsReport.detail = 'Configured TLS certificate could not be read or validated on the VPS.'
        issues.push({
          code: 'HTTPS_NEEDS_ATTENTION',
          severity: 'warning',
          resource: config.certificatePath,
          message: httpsReport.detail,
          action:
            'Check certificate file permissions or issue a valid certificate, then select Check again.',
          retryable: true,
        })
      }
    } else {
      httpsReport.status = dnsResult.status === 'matched' ? 'needs_attention' : 'pending'
      httpsReport.detail =
        dnsResult.status === 'matched'
          ? 'DNS is ready, but no TLS certificate is configured yet.'
          : 'Waiting for DNS before issuing an HTTPS certificate.'
    }
  }

  // 5. External public URL check (from desktop client vantage point)
  let publicCheck: HttpProbeResult = {
    ok: false,
    url: config.publicUrl,
    detail: 'Public URL check skipped while DNS is pending.',
    vantage: 'external',
  }
  if (dnsResult.status === 'matched' || dnsResult.status === 'unknown') {
    try {
      const ext = await external.fetch(config.publicUrl, true)
      if (ext.tlsError) {
        httpsReport.status = 'needs_attention'
        httpsReport.detail = `External HTTPS verification failed: ${ext.tlsError}`
        publicCheck = {
          ok: false,
          url: config.publicUrl,
          detail: httpsReport.detail,
          vantage: 'external',
        }
        issues.push({
          code: 'HTTPS_NEEDS_ATTENTION',
          severity: 'warning',
          resource: config.publicUrl,
          message: httpsReport.detail,
          action: 'Fix the TLS certificate chain and select Check again.',
          retryable: true,
        })
      } else {
        const ok = ext.code >= 200 && ext.code < 300
        let releaseMatched: boolean | undefined
        if (ok && expectedReleaseId && config.strategy === 'static') {
          try {
            const markerUrl = new URL('/.vps-release-id', config.publicUrl).href
            const markerExt = await external.fetch(markerUrl, true)
            releaseMatched =
              markerExt.code === 200 && markerExt.bodyHead.trim() === expectedReleaseId
            if (!releaseMatched && originProbe.ok) {
              issues.push({
                code: 'STALE_PUBLIC_CONTENT',
                severity: 'warning',
                resource: config.publicUrl,
                message:
                  'Origin on the VPS serves the new release, but the public URL returned different or cached content.',
                action: 'Purge CDN/proxy cache or verify DNS routing, then select Check again.',
                retryable: true,
              })
            }
          } catch {
            releaseMatched = false
          }
        }
        publicCheck = {
          ok: ok && releaseMatched !== false,
          code: ext.code,
          url: config.publicUrl,
          releaseMatched,
          redirectTo: ext.redirectTo,
          detail: ok
            ? releaseMatched === false
              ? `Public URL responded HTTP ${ext.code}, but content appears stale compared to the VPS origin.`
              : `Public URL verified (HTTP ${ext.code}) from external vantage point.`
            : `Public URL returned HTTP ${ext.code}.`,
          vantage: 'external',
        }
      }
    } catch {
      publicCheck = {
        ok: false,
        url: config.publicUrl,
        detail:
          'Origin is reachable on the VPS, but this workstation could not reach the public URL (check firewall ports 80/443, CDN, or DNS propagation).',
        vantage: 'external',
      }
    }
  }

  // 6. Classify final ReadinessState
  let state: ReadinessState
  let summary: string
  if (!originProbe.ok) {
    state = 'unhealthy'
    summary = originProbe.detail
  } else if (dnsResult.status === 'pending' || dnsResult.status === 'mismatch') {
    state = 'waiting_for_dns'
    summary = dnsResult.detail
  } else if (httpsRequired && httpsReport.status !== 'valid') {
    state = 'https_needs_attention'
    summary = httpsReport.detail
  } else if (publicCheck.ok) {
    state = 'live'
    summary = `${config.domain} is live and serving the verified release.`
  } else {
    state = 'ready_on_vps'
    summary =
      'The release is verified on the VPS origin, but public reachability needs attention (firewall, cache, or external DNS).'
  }

  return {
    at,
    state,
    summary,
    origin: originProbe,
    publicCheck,
    ...(assetsReport ? { assets: assetsReport } : {}),
    dns: {
      status: dnsResult.status,
      targetIpv4: config.publicIpv4,
      targetIpv6: config.publicIpv6,
      observedIpv4: dnsResult.observedIpv4,
      observedIpv6: dnsResult.observedIpv6,
      records: dnsResult.records,
      detail: dnsResult.detail,
    },
    https: httpsReport,
    issues,
  }
}
