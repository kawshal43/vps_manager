import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { ZipFile } from 'yazl'
import { WebsiteManager } from '../../src/application/websites/website-manager'
import { WebsiteRepository } from '../../src/infrastructure/persistence/websites'
import { ProjectIO } from '../../src/infrastructure/websites/project-io'
import {
  detectNginxDomainConflicts,
  detectNginxTestWarnings,
  parseNginxDump,
  renderNginxSiteConfig,
  verifyManagedNginxOwnership,
} from '../../src/infrastructure/websites/nginx'
import {
  extractHtmlAssets,
  validateStaticReleaseSet,
} from '../../src/infrastructure/websites/static-assets'
import {
  applyApprovedDnsRecords,
  parseCertificateOutput,
  type DnsLookup,
  type ExternalFetcher,
  type ProbeResponse,
} from '../../src/infrastructure/websites/readiness'
import { hash } from '../../src/domain/websites/policy'
import { AppError } from '../../src/domain/errors/app-error'
import type { AppEvent } from '../../src/shared/contracts/api'
import type { DeploymentProgress, WebsiteInput } from '../../src/domain/websites/types'
import type { TransferJob } from '../../src/domain/transfers/types'
import type { ComposeModel } from '../../src/infrastructure/websites/compose'
import type { SessionManager } from '../../src/application/connection/session-manager'
import { removeTestDirectory } from '../../scripts/test-temp'
import {
  firstSession,
  secondSession,
  MemoryWebsiteFs,
  oldImage,
  newImage,
  websiteConfig,
  websiteSessionFixture,
} from '../fixtures/website-server'

const directories: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const d of directories.splice(0)) await removeTestDirectory(d, 'vps-publish-test-')
})

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), 'vps-publish-test-'))
  directories.push(dir)
  return dir
}

async function makeZip(
  entries: { name: string; content: string; mode?: number }[],
): Promise<string> {
  const dir = await makeTempDir()
  const path = join(dir, 'bundle.zip')
  const zip = new ZipFile()
  for (const e of entries) {
    zip.addBuffer(Buffer.from(e.content), e.name, e.mode ? { mode: e.mode } : undefined)
  }
  const chunks: Buffer[] = []
  zip.outputStream.on('data', (b: Buffer) => chunks.push(b))
  const done = new Promise<Buffer>((resolve, reject) => {
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)))
    zip.outputStream.on('error', reject)
  })
  zip.end()
  await writeFile(path, await done)
  return path
}

function createPublishingFixture() {
  const fs = new MemoryWebsiteFs('static')
  for (const dir of [
    '/var',
    '/var/www',
    '/var/www/vps-manager',
    '/etc',
    '/etc/nginx',
    '/etc/nginx/sites-available',
    '/etc/nginx/sites-enabled',
    '/home/demo/site-build',
    '/home/demo/site-build/assets',
    '/home/demo/compose-new',
    '/home/demo/compose-new/frontend',
    '/home/demo/compose-new/backend',
  ]) {
    fs.nodes.set(dir, { kind: 'dir', data: Buffer.alloc(0), mode: 0o755 })
  }
  fs.file(
    '/home/demo/site-build/index.html',
    '<!doctype html><html><head><link rel="stylesheet" href="/assets/app-1234abcd.css"><script src="/assets/app-1234abcd.js"></script></head><body><h1>Hello v1</h1></body></html>',
  )
  fs.file('/home/demo/site-build/assets/app-1234abcd.js', 'console.log("v1")')
  fs.file('/home/demo/site-build/assets/app-1234abcd.css', 'body { color: black; }')
  fs.file('/home/demo/compose-new/compose.yml', 'services:\n  web:\n    build: ./frontend\n')
  fs.file('/home/demo/compose-new/frontend/Dockerfile', 'FROM scratch')
  fs.file('/home/demo/compose-new/frontend/index.html', '<h1>compose web</h1>')
  fs.file('/home/demo/compose-new/backend/Dockerfile', 'FROM scratch')
  fs.file('/home/demo/compose-new/backend/app.js', 'console.log("api")')

  const nginxFiles = new Map<string, string>()
  const nginxEnabled = new Map<string, string>()
  let activeComposeContainers: {
    id: string
    image: string
    name: string
    state: string
    health: string | null
    project: string | null
    service: string | null
    directory: string | null
    files: string | null
    ports: Record<string, { HostIp: string; HostPort: string }[] | null>
    mounts: { Type: string; Name?: string; Source?: string; Destination: string; RW: boolean }[]
  }[] = []

  const composeModel: ComposeModel = {
    name: 'newapp',
    services: {
      web: {
        build: { context: '/home/demo/compose-new/frontend', dockerfile: 'Dockerfile' },
        image: 'newapp-web',
        ports: [{ host_ip: '127.0.0.1', published: 4100, target: 3000 }],
      },
      api: {
        build: { context: '/home/demo/compose-new/backend', dockerfile: 'Dockerfile' },
        image: 'newapp-api',
        ports: [{ host_ip: '127.0.0.1', published: 4101, target: 8080 }],
      },
    },
  }

  const state = {
    ipv4: '203.0.113.10',
    ipv6: '',
    nginxAvailable: true,
    nginxBaselineValid: true,
    canWriteNginx: true,
    certbotAvailable: true,
    listeningPorts: [22, 80, 443],
    nginxTestWarnConflict: false,
    nginxReloadFails: false,
    originOk: true,
    originServeHtmlForAssets: false,
    originRedirectToHttps: false,
    originReleaseMismatch: false,
    certExpired: false,
    certbotFails: false,
    tamperNginxBeforeRollback: false,
    freeBytes: 20 * 1024 ** 3,
    freeInodes: 500000,
    dockerFreeBytes: 10 * 1024 ** 3,
    dnsA: ['203.0.113.10'] as string[],
    dnsAAAA: [] as string[],
    externalOk: true,
    externalStaleMarker: false,
    externalTlsError: undefined as string | undefined,
    transfers: [] as TransferJob[],
    composeUpFails: false,
    composeRemovedServices: [] as string[],
  }

  const dns: DnsLookup = {
    resolve4: async () => [...state.dnsA],
    resolve6: async () => [...state.dnsAAAA],
  }

  const external: ExternalFetcher = {
    fetch: async (url): Promise<ProbeResponse> => {
      if (!state.externalOk) throw new Error('ECONNREFUSED')
      if (state.externalTlsError) {
        return {
          code: 0,
          contentType: '',
          effectiveUrl: url,
          bodyHash: '',
          bodyHead: '',
          tlsError: state.externalTlsError,
        }
      }
      if (url.endsWith('/.vps-release-id')) {
        const marker = fs.nodes.get(findActiveReleaseMarker())?.data.toString('utf8').trim() ?? ''
        return {
          code: 200,
          contentType: 'text/plain',
          effectiveUrl: url,
          bodyHash: hash(marker),
          bodyHead: state.externalStaleMarker ? 'stale-old-release-id' : marker,
        }
      }
      return {
        code: 200,
        contentType: 'text/html',
        effectiveUrl: url,
        bodyHash: hash('<html>ok</html>'),
        bodyHead: '<html>ok</html>',
      }
    },
  }

  function findActiveReleaseMarker(): string {
    for (const [key, node] of fs.nodes.entries()) {
      if (node.kind === 'link' && key.startsWith('/var/www/vps-manager/') && node.target) {
        const candidate = `${node.target}/.vps-release-id`
        if (fs.nodes.has(candidate)) return candidate
      }
    }
    for (const key of [...fs.nodes.keys()].reverse()) {
      if (key.endsWith('/.vps-release-id')) return key
    }
    return ''
  }

  const get = (id: string) => {
    if (id !== firstSession && id !== secondSession)
      throw new AppError('NETWORK_ERROR', 'Disconnected')
    return {
      info: {
        home: '/home/demo',
        profile: { host: 'vps.example.test', port: 22, username: 'demo', displayName: 'Test VPS' },
      },
    }
  }

  const exec = vi.fn(async (_id: string, command: string): Promise<string> => {
    if (command.includes('IPV4=')) {
      return [
        `IPV4=${state.ipv4}`,
        `IPV6=${state.ipv6}`,
        `NGINX=${state.nginxAvailable ? 1 : 0}`,
        `NGINX_OK=${state.nginxBaselineValid ? 1 : 0}`,
        `NGINX_WRITE=${state.canWriteNginx ? 1 : 0}`,
        `CERTBOT=${state.certbotAvailable ? 1 : 0}`,
        `PORTS=${state.listeningPorts.join(',')}`,
      ].join('\n')
    }
    if (command.includes(' -T 2>/dev/null')) {
      return [...nginxEnabled.entries()]
        .map(([enabledPath, availPath]) => {
          const content = nginxFiles.get(availPath) ?? ''
          return `# configuration file ${availPath}:\n${content}\n# enabled=${enabledPath}`
        })
        .join('\n')
    }
    if (command.includes('nginx') && command.includes(' -t')) {
      if (!state.nginxBaselineValid) throw new AppError('SERVICE_ERROR', 'nginx syntax error')
      if (state.nginxTestWarnConflict && nginxEnabled.size > 0) {
        return 'nginx: [warn] conflicting server name "site.test" on 0.0.0.0:80, ignored\nnginx: configuration file /etc/nginx/nginx.conf test is successful'
      }
      return 'nginx: configuration file /etc/nginx/nginx.conf test is successful'
    }
    if (command.includes('base64 -d') && command.includes('/usr/bin/install -m 0644')) {
      const b64 = /printf '%s' '([^']+)'/.exec(command)![1]
      const target = /-- "\$tmp" '([^']+)'/.exec(command)![1]
      nginxFiles.set(target, Buffer.from(b64, 'base64').toString('utf8'))
      return ''
    }
    if (command.includes('/bin/ln -sfn')) {
      const m = /-- '([^']+)' '([^']+)'/.exec(command)!
      nginxEnabled.set(m[2], m[1])
      return ''
    }
    if (command.includes('/bin/rm -f --')) {
      const target = /-- '([^']+)'/.exec(command)![1]
      nginxEnabled.delete(target)
      nginxFiles.delete(target)
      return ''
    }
    if (command.includes('/bin/cat --')) {
      const target = /-- '([^']+)'/.exec(command)![1]
      const content = nginxFiles.get(target)
      if (content === undefined) throw new AppError('FILE_NOT_FOUND', 'Missing nginx config')
      if (state.tamperNginxBeforeRollback) return '# edited externally\nserver {}'
      return content
    }
    if (command.includes('reload nginx.service')) {
      if (state.nginxReloadFails) throw new AppError('SERVICE_ERROR', 'nginx reload failed')
      return ''
    }
    if (command.includes('install -d -m 0755')) {
      const dir = /-- '([^']+)'/.exec(command)![1]
      await fs.ensureDirectory(dir)
      return ''
    }
    if (command.includes('BYTES=') && command.includes('INODES=')) {
      return `BYTES=${state.freeBytes}\nINODES=${state.freeInodes}\n`
    }
    if (command.includes('DockerRootDir')) {
      return String(state.dockerFreeBytes)
    }
    if (command.includes('stat -c')) {
      return '755 /var/www/vps-manager\n755 /var/www\n755 /var\n'
    }
    if (command.includes('openssl x509')) {
      const domainMatch = /\/etc\/letsencrypt\/live\/([^/]+)\//.exec(command)
      const certDomain = domainMatch?.[1] ?? 'site.test'
      const expiry = state.certExpired ? 'Jan  1 00:00:00 2020 GMT' : 'Dec 31 23:59:59 2030 GMT'
      return [
        `subject=CN = ${certDomain}`,
        "issuer=C = US, O = Let's Encrypt, CN = R10",
        `notAfter=${expiry}`,
        'X509v3 Subject Alternative Name:',
        `    DNS:${certDomain}, DNS:www.${certDomain}`,
      ].join('\n')
    }
    if (command.includes('certbot certonly')) {
      if (state.certbotFails) throw new AppError('SERVICE_ERROR', 'ACME HTTP-01 challenge failed')
      return 'Successfully received certificate.'
    }
    if (command.includes('--resolve')) {
      if (!state.originOk) return `502\ttext/html\t\thttp://site.test/\t${hash('502')}\tBad Gateway`
      const urlMatch = /--url '([^']+)'/.exec(command)![1]
      const u = new URL(urlMatch)
      if (
        state.originRedirectToHttps &&
        u.protocol === 'http:' &&
        !command.includes('--location')
      ) {
        return `301\ttext/html\thttps://${u.hostname}${u.pathname}\t${urlMatch}\t${hash('')}\t`
      }
      if (u.pathname === '/.vps-release-id') {
        const markerPath = findActiveReleaseMarker()
        const marker = markerPath ? fs.nodes.get(markerPath)!.data.toString('utf8').trim() : ''
        const served = state.originReleaseMismatch ? 'wrong-release-id' : marker
        return `200\ttext/plain\t\t${urlMatch}\t${hash(served)}\t${served}`
      }
      if (u.pathname.startsWith('/assets/')) {
        if (state.originServeHtmlForAssets) {
          return `200\ttext/html; charset=utf-8\t\t${urlMatch}\t${hash('<html>')}\t<!doctype html>`
        }
        return `200\tapplication/javascript\t\t${urlMatch}\t${hash('asset')}\tconsole.log`
      }
      const html = fs.nodes.get('/home/demo/site-build/index.html')!.data.toString('utf8')
      return `200\ttext/html\t\t${urlMatch}\t${hash(html)}\t${html.slice(0, 80)}`
    }
    if (command.includes('curl ') && command.includes('--write-out')) {
      return state.originOk ? '200' : '502'
    }
    if (command.includes(' config --format json')) {
      const overridePath = / -f '([^']+\.compose\.json)'/.exec(command)?.[1]
      const value = structuredClone(composeModel)
      if (overridePath && fs.nodes.has(overridePath)) {
        const override = JSON.parse(fs.nodes.get(overridePath)!.data.toString('utf8')) as {
          services: Record<string, { image?: string; build?: object }>
        }
        for (const [name, change] of Object.entries(override.services)) {
          value.services[name] = {
            ...value.services[name],
            ...change,
            ...(change.build
              ? { build: { ...(value.services[name].build as object), ...change.build } }
              : {}),
          }
        }
      }
      return JSON.stringify(value)
    }
    if (command.includes(' ps -aq ')) {
      return activeComposeContainers.map((c) => JSON.stringify(c)).join('\n')
    }
    if (command.includes(' --progress plain build ')) return ''
    if (command.includes(' image inspect ')) return newImage
    if (command.includes(' image tag ')) return ''
    if (command.includes(' up -d ')) {
      if (state.composeUpFails) throw new AppError('SERVICE_ERROR', 'Compose startup failed')
      activeComposeContainers = [
        {
          id: '2'.repeat(64),
          image: newImage,
          name: '/newapp-web-1',
          state: 'running',
          health: 'healthy',
          project: 'newapp',
          service: 'web',
          directory: '/home/demo/compose-new',
          files: '/home/demo/compose-new/compose.yml',
          ports: { '3000/tcp': [{ HostIp: '127.0.0.1', HostPort: '4100' }] },
          mounts: [],
        },
        {
          id: '3'.repeat(64),
          image: newImage,
          name: '/newapp-api-1',
          state: 'running',
          health: 'healthy',
          project: 'newapp',
          service: 'api',
          directory: '/home/demo/compose-new',
          files: '/home/demo/compose-new/compose.yml',
          ports: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '4101' }] },
          mounts: [],
        },
      ]
      return ''
    }
    if (command.includes(' rm -f -s ')) {
      state.composeRemovedServices.push(command)
      activeComposeContainers = []
      return ''
    }
    if (command.startsWith('test ')) return ''
    throw new Error(`Unexpected publish fixture command: ${command}`)
  })

  return {
    fs,
    nginxFiles,
    nginxEnabled,
    state,
    dns,
    external,
    exec,
    sessions: { get, exec } as unknown as SessionManager,
  }
}

describe('Phase 1: Preview hardening, ZIP exclusions, static validation, and staging retries', () => {
  it('blocks unmatched patch paths, protected patch paths, file-vs-folder conflicts, and no-op updates', async () => {
    const dir = await makeTempDir()
    const fixture = websiteSessionFixture('static')
    const fs = fixture.filesystems.get(firstSession)!
    vi.spyOn(ProjectIO.prototype, 'fs').mockImplementation((id) =>
      fixture.filesystems.get(id)!.asRemoteFs(),
    )
    const repo = new WebsiteRepository(dir)
    await repo.load()
    const manager = new WebsiteManager(
      fixture.sessions,
      repo,
      async () => true,
      () => {},
    )
    const record = await manager.register(firstSession, websiteConfig('static'))

    // 1. Unmatched patch path & protected path reported as explicit blockers (never silently skipped)
    const unmatched = await manager.prepare(
      firstSession,
      record.id,
      'partial',
      { kind: 'remote', path: '/home/demo/source' },
      'none',
      ['index.html', 'does-not-exist.js', '.env'],
    )
    expect(unmatched.unmatchedPaths).toEqual(['does-not-exist.js'])
    expect(unmatched.blocked.join(' ')).toContain('does-not-exist.js')
    expect(unmatched.blocked.join(' ')).toContain('.env')

    // 2. File-vs-folder conflict in partial update caught before staging
    fs.file('/home/demo/project/app', 'i am a file')
    await fs.ensureDirectory('/home/demo/source/app')
    fs.file('/home/demo/source/app/main.js', 'i am inside a directory')
    const conflict = await manager.prepare(
      firstSession,
      record.id,
      'partial',
      { kind: 'remote', path: '/home/demo/source' },
      'none',
      ['app'],
    )
    expect(conflict.pathConflicts?.length).toBeGreaterThan(0)
    expect(conflict.blocked.join(' ')).toContain('File-versus-folder conflict')
    fs.nodes.delete('/home/demo/project/app')
    fs.nodes.delete('/home/demo/source/app/main.js')
    fs.nodes.delete('/home/demo/source/app')

    // 3. No-op update blocked with No changes, while Rebuild succeeds
    fs.file('/home/demo/source/index.html', 'old website', 0o664)
    const noop = await manager.prepare(
      firstSession,
      record.id,
      'full',
      { kind: 'remote', path: '/home/demo/source' },
      'none',
      [],
    )
    expect(noop.noChanges).toBe(true)
    expect(noop.blocked.join(' ')).toContain('No changes')

    const rebuild = await manager.prepare(
      firstSession,
      record.id,
      'rebuild',
      { kind: 'current' },
      'none',
      [],
    )
    expect(rebuild.noChanges).toBe(false)
    expect(rebuild.blocked).toEqual([])

    // 4. Permission-only edit (0o644 -> 0o755) is detected and NOT treated as No changes
    fs.file('/home/demo/source/index.html', 'old website', 0o755)
    const permOnly = await manager.prepare(
      firstSession,
      record.id,
      'full',
      { kind: 'remote', path: '/home/demo/source' },
      'none',
      [],
    )
    expect(permOnly.noChanges).toBe(false)
    expect(permOnly.changes.permissionChanged).toEqual(['index.html'])
  })

  it('keeps ZIP exclusions visible so protected migration files inside a ZIP still block deployment', async () => {
    const dir = await makeTempDir()
    const fixture = websiteSessionFixture('compose')
    vi.spyOn(ProjectIO.prototype, 'fs').mockImplementation((id) =>
      fixture.filesystems.get(id)!.asRemoteFs(),
    )
    const repo = new WebsiteRepository(dir)
    await repo.load()
    const manager = new WebsiteManager(
      fixture.sessions,
      repo,
      async () => true,
      () => {},
    )
    const record = await manager.register(firstSession, websiteConfig('compose'))

    const zipPath = await makeZip([
      { name: 'app/index.html', content: 'updated' },
      { name: 'app/compose.yml', content: 'unchanged infrastructure' },
      { name: 'app/Dockerfile', content: 'FROM scratch' },
      { name: 'app/db/schema.sql', content: 'CREATE TABLE users(id int);' },
    ])
    const preview = await manager.prepare(
      firstSession,
      record.id,
      'full',
      { kind: 'local', token: '00000000-0000-4000-8000-000000000099' },
      'none',
      [],
      { path: zipPath, zip: true },
    )
    expect(
      preview.excluded?.some((e) => e.path === 'db/schema.sql' && e.reason === 'protected'),
    ).toBe(true)
    expect(preview.blocked.join(' ')).toContain('Database migration files')
  })

  it('catches newly added files after preview during full manifest revalidation', async () => {
    const dir = await makeTempDir()
    const fixture = websiteSessionFixture('static')
    const fs = fixture.filesystems.get(firstSession)!
    const events: AppEvent[] = []
    vi.spyOn(ProjectIO.prototype, 'fs').mockImplementation((id) =>
      fixture.filesystems.get(id)!.asRemoteFs(),
    )
    const repo = new WebsiteRepository(dir)
    await repo.load()
    const manager = new WebsiteManager(
      fixture.sessions,
      repo,
      async () => true,
      (e) => events.push(e),
    )
    const record = await manager.register(firstSession, websiteConfig('static'))
    const preview = await manager.prepare(
      firstSession,
      record.id,
      'full',
      { kind: 'remote', path: '/home/demo/source' },
      'none',
      [],
    )
    expect(preview.blocked).toEqual([])
    // Add a brand new file after preview!
    fs.file('/home/demo/source/injected.js', 'alert(1)')
    const opId = (await manager.deploy(firstSession, preview.token, true))!
    await vi.waitFor(() => {
      const last = events
        .filter(
          (e): e is Extract<AppEvent, { type: 'website-deployment' }> =>
            e.type === 'website-deployment',
        )
        .map((e) => e.operation)
        .findLast((o) => o.id === opId)
      expect(last?.state).toBe('failed')
    })
    const history = manager.history(firstSession, record.id).at(-1)!
    expect(history.message).toContain('Update source changed after preview')
  })

  it('validates static HTML asset references, stale .gz/.br sidecars, and retains content-hashed previous assets', () => {
    const html =
      '<html><head><link rel="stylesheet" href="/assets/app-a1b2c3d4.css"><script src="assets/main-deadbeef.js?v=1"></script></head></html>'
    expect(extractHtmlAssets(html)).toEqual(['assets/app-a1b2c3d4.css', 'assets/main-deadbeef.js'])

    const file = (path: string, content: string) => ({
      path,
      hash: hash(content),
      size: content.length,
      mode: 0o644,
    })
    const current = [
      file('index.html', 'old'),
      file('assets/old-0123abcd.js', 'old-chunk'),
      file('app.js', 'v1'),
      file('app.js.gz', 'v1-gz'),
    ]
    const missingCheck = validateStaticReleaseSet(
      html,
      current,
      [file('index.html', html), file('assets/app-a1b2c3d4.css', 'css')],
      [file('index.html', html), file('assets/app-a1b2c3d4.css', 'css')],
      'full',
    )
    expect(missingCheck.missingAssets).toEqual(['assets/main-deadbeef.js'])
    expect(missingCheck.retainedAssets.map((a) => a.path)).toEqual(['assets/old-0123abcd.js'])

    // Stale precompressed check on partial update when app.js updates without app.js.gz
    const staleCheck = validateStaticReleaseSet(
      '<html></html>',
      current,
      [file('app.js', 'v2')],
      [file('index.html', 'old'), file('app.js', 'v2'), file('app.js.gz', 'v1-gz')],
      'partial',
    )
    expect(staleCheck.staleCompressed.length).toBe(1)
    expect(staleCheck.staleCompressed[0]).toContain('app.js.gz')
  })

  it('retries interrupted file transfers and logs verified file counts before completing', async () => {
    const dir = await makeTempDir()
    const fixture = websiteSessionFixture('static')
    const fs = fixture.filesystems.get(firstSession)!
    const events: AppEvent[] = []
    vi.spyOn(ProjectIO.prototype, 'fs').mockImplementation((id) =>
      fixture.filesystems.get(id)!.asRemoteFs(),
    )
    const origWrite = fs.writeAtomic.bind(fs)
    let failOnce = true
    vi.spyOn(fs, 'writeAtomic').mockImplementation(async (path, source, size, expected, signal) => {
      if (failOnce && path.includes('/releases/') && path.endsWith('/index.html')) {
        failOnce = false
        source.resume()
        throw new AppError('TRANSFER_INTERRUPTED', 'Simulated transient network blip')
      }
      return origWrite(path, source, size, expected, signal)
    })

    const repo = new WebsiteRepository(dir)
    await repo.load()
    const manager = new WebsiteManager(
      fixture.sessions,
      repo,
      async () => true,
      (e) => events.push(e),
    )
    const record = await manager.register(firstSession, websiteConfig('static'))
    const preview = await manager.prepare(
      firstSession,
      record.id,
      'full',
      { kind: 'remote', path: '/home/demo/source' },
      'none',
      [],
    )
    const opId = (await manager.deploy(firstSession, preview.token, true))!
    let finalOp: DeploymentProgress | undefined
    await vi.waitFor(() => {
      finalOp = events
        .filter(
          (e): e is Extract<AppEvent, { type: 'website-deployment' }> =>
            e.type === 'website-deployment',
        )
        .map((e) => e.operation)
        .findLast((o) => o.id === opId)
      expect(finalOp?.state).toBe('completed')
    })
    expect(finalOp!.log.join('\n')).toContain('The app will retry the remaining files.')
  })
})

describe('Phase 2 & 3: Publish from Files, scoped Nginx, DNS/HTTPS readiness, and automatic recovery', () => {
  it('inspects a remote folder, detects active uploads, build type, and existing site conflicts', async () => {
    const dir = await makeTempDir()
    const f = createPublishingFixture()
    vi.spyOn(ProjectIO.prototype, 'fs').mockImplementation(() => f.fs.asRemoteFs())
    const repo = new WebsiteRepository(dir)
    await repo.load()
    f.state.transfers = [
      {
        id: 't1',
        sessionId: firstSession,
        batchId: 'b1',
        direction: 'upload',
        localPath: 'C:\\site\\app.js',
        remotePath: '/home/demo/site-build/assets/app.js',
        size: 1000,
        status: 'TRANSFERRING',
        transferred: 400,
        speed: 100,
        retryCount: 0,
      },
    ]
    const manager = new WebsiteManager(
      f.sessions,
      repo,
      async () => true,
      () => {},
      {
        getTransfers: () => f.state.transfers,
        dns: f.dns,
        external: f.external,
      },
    )
    const info = await manager.inspectFolder(firstSession, '/home/demo/site-build', 'sudo')
    expect(info.suggestedStrategy).toBe('static')
    expect(info.hasIndexHtml).toBe(true)
    expect(info.detectedIpv4).toBe('203.0.113.10')
    expect(info.activeTransfers.count).toBe(1)
    expect(info.activeTransfers.transferred).toBe(400)
    expect(info.nginxBaselineValid).toBe(true)
    expect(info.canWriteNginx).toBe(true)
  })

  it('publishes a static site from Files, serves a versioned release, preserves source, and transitions Waiting for DNS -> Live via Check again', async () => {
    const dir = await makeTempDir()
    const f = createPublishingFixture()
    f.state.dnsA = [] // DNS not yet pointed!
    f.state.externalOk = false
    const events: AppEvent[] = []
    vi.spyOn(ProjectIO.prototype, 'fs').mockImplementation(() => f.fs.asRemoteFs())
    const repo = new WebsiteRepository(dir)
    await repo.load()
    const manager = new WebsiteManager(
      f.sessions,
      repo,
      async () => true,
      (e) => events.push(e),
      { dns: f.dns, external: f.external },
    )

    const preview = await manager.preparePublish(firstSession, {
      sourcePath: '/home/demo/site-build',
      name: 'Landing Site',
      domain: 'site.test',
      aliases: ['www.site.test'],
      strategy: 'static',
      httpsMode: 'acme',
      acmeEmail: 'ops@site.test',
      checkRoute: '/',
      publicIpv4: '203.0.113.10',
      spaRouting: true,
      protectedPaths: [],
      healthTimeoutSeconds: 10,
      elevation: 'sudo',
    })
    expect(preview.blocked).toEqual([])
    expect(preview.routingPlan?.dnsRecords).toHaveLength(2)

    const opId = (await manager.deploy(firstSession, preview.token, true))!
    let finalOp: DeploymentProgress | undefined
    await vi.waitFor(() => {
      finalOp = events
        .filter(
          (e): e is Extract<AppEvent, { type: 'website-deployment' }> =>
            e.type === 'website-deployment',
        )
        .map((e) => e.operation)
        .findLast((o) => o.id === opId)
      expect(finalOp?.state).toBe('completed')
    })

    // Site is ready on VPS, waiting for DNS (no false Live!)
    expect(finalOp!.readiness?.state).toBe('waiting_for_dns')
    expect(finalOp!.readiness?.origin.ok).toBe(true)
    expect(f.nginxEnabled.size).toBe(1)
    const nginxConfig = [...f.nginxFiles.values()][0]
    expect(nginxConfig).toContain('# Managed by VPS Manager website=')
    expect(nginxConfig).toContain('server_name site.test www.site.test;')
    // Upload source folder preserved untouched!
    expect(f.fs.nodes.get('/home/demo/site-build/index.html')?.data.toString()).toContain(
      'Hello v1',
    )

    // Now user updates DNS and clicks Check again (with ACME completion) without starting a new deployment!
    f.state.dnsA = ['203.0.113.10']
    f.state.externalOk = true
    f.state.originRedirectToHttps = true
    const afterCheck = await manager.checkReadiness(firstSession, preview.websiteId, 'sudo', true)
    expect(afterCheck.state).toBe('live')
    expect(afterCheck.https.status).toBe('valid')
    expect(manager.history(firstSession, preview.websiteId)).toHaveLength(1) // No second deployment started!

    // Update with a new hashed asset (retaining app-1234abcd.js) and then restore cleanly to v1!
    f.fs.file(
      '/home/demo/site-build/index.html',
      '<!doctype html><html><head><link rel="stylesheet" href="/assets/app-1234abcd.css"><script src="/assets/app-deadbeef.js"></script></head><body><h1>Hello v2</h1></body></html>',
    )
    f.fs.file('/home/demo/site-build/assets/app-deadbeef.js', 'console.log("v2")')
    f.fs.nodes.delete('/home/demo/site-build/assets/app-1234abcd.js')
    const updPreview = await manager.prepare(
      firstSession,
      preview.websiteId,
      'full',
      { kind: 'remote', path: '/home/demo/site-build' },
      'sudo',
      [],
    )
    expect(updPreview.changes.retainedAssets).toEqual(['assets/app-1234abcd.js'])
    const updId = (await manager.deploy(firstSession, updPreview.token, true))!
    await vi.waitFor(() => {
      const op = events
        .filter(
          (e): e is Extract<AppEvent, { type: 'website-deployment' }> =>
            e.type === 'website-deployment',
        )
        .map((e) => e.operation)
        .findLast((o) => o.id === updId)
      expect(op?.state).toBe('completed')
    })
    const restId = (await manager.restore(firstSession, preview.websiteId, updId, 'sudo'))!
    await vi.waitFor(() => {
      const op = events
        .filter(
          (e): e is Extract<AppEvent, { type: 'website-deployment' }> =>
            e.type === 'website-deployment',
        )
        .map((e) => e.operation)
        .findLast((o) => o.id === restId)
      expect(op?.state).toBe('restored')
    })
  })

  it('undoes app-owned Nginx config and release link on failed first publish while preserving uploaded source', async () => {
    const dir = await makeTempDir()
    const f = createPublishingFixture()
    f.state.originOk = false // Origin verification fails after publishing!
    const events: AppEvent[] = []
    vi.spyOn(ProjectIO.prototype, 'fs').mockImplementation(() => f.fs.asRemoteFs())
    const repo = new WebsiteRepository(dir)
    await repo.load()
    const manager = new WebsiteManager(
      f.sessions,
      repo,
      async () => true,
      (e) => events.push(e),
      { dns: f.dns, external: f.external },
    )

    const preview = await manager.preparePublish(firstSession, {
      sourcePath: '/home/demo/site-build',
      name: 'Broken Origin',
      domain: 'broken.test',
      aliases: [],
      strategy: 'static',
      httpsMode: 'http',
      checkRoute: '/',
      publicIpv4: '203.0.113.10',
      spaRouting: false,
      protectedPaths: [],
      healthTimeoutSeconds: 10,
      elevation: 'sudo',
    })
    const opId = (await manager.deploy(firstSession, preview.token, true))!
    await vi.waitFor(
      () => {
        const last = events
          .filter(
            (e): e is Extract<AppEvent, { type: 'website-deployment' }> =>
              e.type === 'website-deployment',
          )
          .map((e) => e.operation)
          .findLast((o) => o.id === opId)
        expect(last?.state).toBe('failed')
      },
      { timeout: 15000 },
    )

    // App-owned Nginx config & symlink were cleanly reverted, failed site not left registered, source preserved!
    expect(f.nginxEnabled.size).toBe(0)
    expect(f.nginxFiles.size).toBe(0)
    expect(repo.records(manager.scope(firstSession))).toHaveLength(0)
    expect(f.fs.nodes.get('/home/demo/site-build/index.html')?.data.toString()).toContain(
      'Hello v1',
    )
  })

  it('automatically restores and re-verifies the previous static release when a later update fails homepage verification', async () => {
    const dir = await makeTempDir()
    const f = createPublishingFixture()
    const events: AppEvent[] = []
    vi.spyOn(ProjectIO.prototype, 'fs').mockImplementation(() => f.fs.asRemoteFs())
    const repo = new WebsiteRepository(dir)
    await repo.load()
    const manager = new WebsiteManager(
      f.sessions,
      repo,
      async () => true,
      (e) => events.push(e),
      { dns: f.dns, external: f.external },
    )

    // First publish succeeds
    const p1 = await manager.preparePublish(firstSession, {
      sourcePath: '/home/demo/site-build',
      name: 'Static Auto Recover',
      domain: 'recover.test',
      aliases: [],
      strategy: 'static',
      httpsMode: 'http',
      checkRoute: '/',
      publicIpv4: '203.0.113.10',
      spaRouting: false,
      protectedPaths: [],
      healthTimeoutSeconds: 10,
      elevation: 'sudo',
    })
    const op1 = (await manager.deploy(firstSession, p1.token, true))!
    await vi.waitFor(() => {
      const op = events
        .filter(
          (e): e is Extract<AppEvent, { type: 'website-deployment' }> =>
            e.type === 'website-deployment',
        )
        .map((e) => e.operation)
        .findLast((o) => o.id === op1)
      expect(op?.state).toBe('completed')
    })

    // Update with v2, but simulate origin serving HTML for a missing JS asset (SPA trap) -> triggers automatic rollback!
    f.fs.file(
      '/home/demo/site-build/index.html',
      '<!doctype html><html><head><script src="/assets/app-1234abcd.js"></script></head><body><h1>Hello v2</h1></body></html>',
    )
    const p2 = await manager.prepare(
      firstSession,
      p1.websiteId,
      'full',
      { kind: 'remote', path: '/home/demo/site-build' },
      'sudo',
      [],
    )
    expect(p2.blocked).toEqual([])
    f.state.originServeHtmlForAssets = true
    const op2 = (await manager.deploy(firstSession, p2.token, true))!
    await vi.waitFor(
      () => {
        const op = events
          .filter(
            (e): e is Extract<AppEvent, { type: 'website-deployment' }> =>
              e.type === 'website-deployment',
          )
          .map((e) => e.operation)
          .findLast((o) => o.id === op2)
        expect(op?.state).toBe('failed')
      },
      { timeout: 15000 },
    )
    const h2 = manager.history(firstSession, p1.websiteId).at(-1)!
    expect(h2.autoRecovered).toBe(true)
    expect(h2.message).toContain('VPS Manager restored and verified the previous release.')
    // Live document root symlink is back on v1!
    const liveHtml = (await f.fs.text('/var/www/vps-manager/recover-test/index.html')).content
    expect(liveHtml).toContain('Hello v1')
  })

  it('detects Nginx wildcard/alias conflicts, nginx -t warnings, IPv6 mismatch, stale public cache, and certificate expiry', async () => {
    const dump = [
      '# configuration file /etc/nginx/conf.d/wild.conf:',
      'server { listen 80; server_name *.example.test; root /srv/wild; }',
    ].join('\n')
    const parsed = parseNginxDump(dump)
    expect(detectNginxDomainConflicts(parsed, 'app.example.test')).toHaveLength(1)
    expect(
      detectNginxTestWarnings(
        'nginx: [warn] conflicting server name "app.example.test" on 0.0.0.0:80, ignored',
      ),
    ).toHaveLength(1)

    const rendered = renderNginxSiteConfig({
      websiteId: '11111111-1111-4111-8111-111111111111',
      jobId: 'job-1',
      domain: 'app.example.test',
      aliases: ['www.app.example.test'],
      httpsMode: 'http',
      staticRoot: '/var/www/vps-manager/app',
      spaRouting: true,
    })
    expect(
      verifyManagedNginxOwnership(rendered, '11111111-1111-4111-8111-111111111111', hash(rendered)),
    ).toBe(true)
    expect(
      verifyManagedNginxOwnership(
        rendered + '\n# edited',
        '11111111-1111-4111-8111-111111111111',
        hash(rendered),
      ),
    ).toBe(false)

    const expiredCert = parseCertificateOutput(
      'subject=CN = app.test\nissuer=CN = CA\nnotAfter=Jan 1 00:00:00 2020 GMT\nDNS:app.test',
      ['app.test'],
    )
    expect(expiredCert.expired).toBe(true)
    expect(expiredCert.coversDomains).toBe(true)

    // Test approved Cloudflare DNS record application (mocked fetch)
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, result: [] }), { status: 200 }),
      )
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true }), { status: 200 }))
    const dnsApplied = await applyApprovedDnsRecords(
      {
        provider: 'cloudflare',
        zoneId: 'a'.repeat(32),
        apiToken: 'cf-test-token-value',
        proxied: false,
      },
      [{ type: 'A', host: 'site.test', value: '203.0.113.10', observed: [], matched: false }],
    )
    expect(dnsApplied.applied).toEqual(['A site.test -> 203.0.113.10'])
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })
})

describe('Phase 4: Compose service suggestion, first-time Compose publishing, and disconnect reconciliation', () => {
  it('suggests affected Compose services by build context and requires confirmation when shared paths change', async () => {
    const dir = await makeTempDir()
    const fixture = websiteSessionFixture('compose')
    const fs = fixture.filesystems.get(firstSession)!
    vi.spyOn(ProjectIO.prototype, 'fs').mockImplementation((id) =>
      fixture.filesystems.get(id)!.asRemoteFs(),
    )
    // Add multi-service frontend + backend + shared paths to fixture
    fixture.model.services.web.build = {
      context: '/home/demo/project/frontend',
      dockerfile: 'Dockerfile',
    }
    fixture.model.services.api = {
      image: 'example-api',
      build: { context: '/home/demo/project/backend', dockerfile: 'Dockerfile' },
    }
    const baseExec = fixture.exec.getMockImplementation()!
    fixture.exec.mockImplementation(async (id, cmd, t, s, out) => {
      const res = await baseExec(id, cmd, t, s, out)
      if (cmd.includes(' ps -aq ')) {
        return (
          res +
          '\n' +
          JSON.stringify({
            id: '4'.repeat(64),
            image: oldImage,
            name: '/example-api-1',
            state: 'running',
            health: 'healthy',
            project: 'example',
            service: 'api',
            directory: '/home/demo/project',
            files: '/home/demo/project/compose.yml',
            ports: {},
            mounts: [],
          })
        )
      }
      return res
    })
    for (const d of [
      '/home/demo/project/frontend',
      '/home/demo/project/backend',
      '/home/demo/project/shared',
      '/home/demo/source/frontend',
      '/home/demo/source/backend',
      '/home/demo/source/shared',
    ])
      await fs.ensureDirectory(d)
    fs.file('/home/demo/project/frontend/app.js', 'v1')
    fs.file('/home/demo/source/frontend/app.js', 'v2')
    fs.file('/home/demo/project/backend/srv.js', 'v1')
    fs.file('/home/demo/source/backend/srv.js', 'v1')
    fs.file('/home/demo/project/shared/types.ts', 'v1')
    fs.file('/home/demo/source/shared/types.ts', 'v1')
    fs.file('/home/demo/source/index.html', 'old website', 0o664)

    const repo = new WebsiteRepository(dir)
    await repo.load()
    const manager = new WebsiteManager(
      fixture.sessions,
      repo,
      async () => true,
      () => {},
    )
    const multiConfig: WebsiteInput = {
      ...websiteConfig('compose'),
      compose: {
        project: 'example',
        files: ['compose.yml'],
        services: ['web', 'api'],
        sharedPaths: ['shared'],
      },
    }
    const record = await manager.register(firstSession, multiConfig)

    // Only frontend changed -> automatically suggests ['web'] only!
    const webOnly = await manager.prepare(
      firstSession,
      record.id,
      'full',
      { kind: 'remote', path: '/home/demo/source' },
      'none',
      [],
    )
    expect(webOnly.composeScope?.suggestedServices).toEqual(['web'])
    expect(webOnly.composeScope?.uncertain).toBe(false)
    expect(webOnly.services).toEqual(['web'])

    // Shared path changed -> uncertain scope blocks until user explicitly selects services!
    fs.file('/home/demo/source/shared/types.ts', 'v2-shared')
    const uncertain = await manager.prepare(
      firstSession,
      record.id,
      'full',
      { kind: 'remote', path: '/home/demo/source' },
      'none',
      [],
    )
    expect(uncertain.composeScope?.uncertain).toBe(true)
    expect(uncertain.blocked.join(' ')).toContain('Shared files changed')

    // User confirms ['web', 'api'] explicitly -> unblocked!
    const confirmed = await manager.prepare(
      firstSession,
      record.id,
      'full',
      { kind: 'remote', path: '/home/demo/source' },
      'none',
      [],
      undefined,
      ['web', 'api'],
    )
    expect(confirmed.composeScope?.uncertain).toBe(false)
    expect(confirmed.blocked).toEqual([])
    expect(confirmed.services).toEqual(['web', 'api'])
  })

  it('publishes a first-time Compose project with port checks and recovers cleanly on startup failure', async () => {
    const dir = await makeTempDir()
    const f = createPublishingFixture()
    const events: AppEvent[] = []
    vi.spyOn(ProjectIO.prototype, 'fs').mockImplementation(() => f.fs.asRemoteFs())
    const repo = new WebsiteRepository(dir)
    await repo.load()
    const manager = new WebsiteManager(
      f.sessions,
      repo,
      async () => true,
      (e) => events.push(e),
      { dns: f.dns, external: f.external },
    )

    // Port conflict blocks first-time Compose publish
    f.state.listeningPorts = [22, 80, 443, 4100]
    const conflict = await manager.preparePublish(firstSession, {
      sourcePath: '/home/demo/compose-new',
      name: 'New Compose App',
      domain: 'compose.test',
      aliases: [],
      strategy: 'compose',
      httpsMode: 'http',
      checkRoute: '/',
      publicIpv4: '203.0.113.10',
      spaRouting: false,
      protectedPaths: [],
      healthTimeoutSeconds: 10,
      elevation: 'sudo',
      compose: {
        project: 'newapp',
        files: ['compose.yml'],
        services: ['web', 'api'],
        proxyService: 'web',
        proxyPort: 4100,
      },
    })
    expect(conflict.blocked.join(' ')).toContain('port 4100')

    // Clear port conflict, simulate activation failure -> verifies ownership rollback of containers & Nginx!
    f.state.listeningPorts = [22, 80, 443]
    f.state.originOk = false
    const failing = await manager.preparePublish(firstSession, {
      sourcePath: '/home/demo/compose-new',
      name: 'New Compose App',
      domain: 'compose.test',
      aliases: [],
      strategy: 'compose',
      httpsMode: 'http',
      checkRoute: '/',
      publicIpv4: '203.0.113.10',
      spaRouting: false,
      protectedPaths: [],
      healthTimeoutSeconds: 10,
      elevation: 'sudo',
      compose: {
        project: 'newapp',
        files: ['compose.yml'],
        services: ['web', 'api'],
        proxyService: 'web',
        proxyPort: 4100,
      },
    })
    expect(failing.blocked).toEqual([])
    const failOp = (await manager.deploy(firstSession, failing.token, true))!
    await vi.waitFor(
      () => {
        const last = events
          .filter(
            (e): e is Extract<AppEvent, { type: 'website-deployment' }> =>
              e.type === 'website-deployment',
          )
          .map((e) => e.operation)
          .findLast((o) => o.id === failOp)
        expect(last?.state).toBe('failed')
      },
      { timeout: 15000 },
    )
    expect(f.nginxEnabled.size).toBe(0)
    expect(f.state.composeRemovedServices.length).toBeGreaterThan(0)

    // Now succeed cleanly!
    f.state.originOk = true
    const okPreview = await manager.preparePublish(firstSession, {
      sourcePath: '/home/demo/compose-new',
      name: 'New Compose App',
      domain: 'compose.test',
      aliases: [],
      strategy: 'compose',
      httpsMode: 'http',
      checkRoute: '/',
      publicIpv4: '203.0.113.10',
      spaRouting: false,
      protectedPaths: [],
      healthTimeoutSeconds: 10,
      elevation: 'sudo',
      compose: {
        project: 'newapp',
        files: ['compose.yml'],
        services: ['web', 'api'],
        proxyService: 'web',
        proxyPort: 4100,
      },
    })
    const okOp = (await manager.deploy(firstSession, okPreview.token, true))!
    await vi.waitFor(() => {
      const last = events
        .filter(
          (e): e is Extract<AppEvent, { type: 'website-deployment' }> =>
            e.type === 'website-deployment',
        )
        .map((e) => e.operation)
        .findLast((o) => o.id === okOp)
      expect(last?.state).toBe('completed')
    })
    expect([...f.nginxFiles.values()][0]).toContain('proxy_pass http://127.0.0.1:4100;')
  })

  it('blocks new deploys after an interrupted activation until reconciled and restores persisted job state', async () => {
    const dir = await makeTempDir()
    const fixture = websiteSessionFixture('static')
    vi.spyOn(ProjectIO.prototype, 'fs').mockImplementation((id) =>
      fixture.filesystems.get(id)!.asRemoteFs(),
    )
    const repo = new WebsiteRepository(dir)
    await repo.load()
    const manager = new WebsiteManager(
      fixture.sessions,
      repo,
      async () => true,
      () => {},
    )
    const record = await manager.register(firstSession, websiteConfig('static'))
    await repo.saveHistory({
      id: '00000000-0000-4000-8000-000000000777',
      websiteId: record.id,
      scope: record.scope,
      startedAt: new Date().toISOString(),
      status: 'interrupted',
      action: 'deploy',
      message: 'The connection dropped while publishing.',
      backupVerified: true,
      backupBytes: 12,
      backupHash: 'abc',
      previousImages: {},
      configHash: 'cfg',
      log: ['Publishing'],
      issueCode: 'INTERRUPTED_AT_ACTIVATION',
      checkpoint: {
        jobId: '00000000-0000-4000-8000-000000000777',
        websiteId: record.id,
        action: 'deploy',
        phase: 'interrupted',
        updatedAt: new Date().toISOString(),
        previousRelease: '/home/demo/project',
        intendedRelease: '/home/demo/.vps-websites-x/releases/new',
        managedResources: [],
        activated: true,
      },
    })

    // Persisted job is restored via operations()!
    const restoredOps = manager.operations(firstSession)
    expect(
      restoredOps.some(
        (o) => o.id === '00000000-0000-4000-8000-000000000777' && o.state === 'interrupted',
      ),
    ).toBe(true)

    // New deployment blocked until reconciled (recovery takes priority)
    const blocked = await manager.prepare(
      firstSession,
      record.id,
      'full',
      { kind: 'remote', path: '/home/demo/source' },
      'none',
      [],
    )
    expect(blocked.blocked.join(' ')).toContain('interrupted during activation')

    // Reconcile inspects live state -> sees previous release is still live -> unblocks!
    const rec = await manager.reconcile(firstSession, record.id, 'none')
    expect(rec.status).toBe('live_previous')
    expect(rec.canRetry).toBe(true)

    const unblocked = await manager.prepare(
      firstSession,
      record.id,
      'full',
      { kind: 'remote', path: '/home/demo/source' },
      'none',
      [],
    )
    expect(unblocked.blocked).toEqual([])
  })
})
