import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { WebsiteManager } from '../../src/application/websites/website-manager'
import { WebsiteRepository } from '../../src/infrastructure/persistence/websites'
import { SettingsRepository } from '../../src/infrastructure/persistence/store'
import { discoveryFailurePrefix } from '../../src/infrastructure/commands/websites'
import { ProjectIO } from '../../src/infrastructure/websites/project-io'
import type { AppEvent } from '../../src/shared/contracts/api'
import type { DeploymentProgress } from '../../src/domain/websites/types'
import { removeTestDirectory } from '../../scripts/test-temp'
import {
  firstSession,
  secondSession,
  oldImage,
  newImage,
  websiteConfig,
  websiteSessionFixture,
} from '../fixtures/website-server'

const directories: string[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const d of directories.splice(0)) await removeTestDirectory(d, 'vps-websites-test-')
})
async function setupManager(strategy: 'compose' | 'static') {
  const directory = await mkdtemp(join(tmpdir(), 'vps-websites-test-'))
  directories.push(directory)
  const fixture = websiteSessionFixture(strategy),
    events: AppEvent[] = []
  vi.spyOn(ProjectIO.prototype, 'fs').mockImplementation((id) =>
    fixture.filesystems.get(id)!.asRemoteFs(),
  )
  const repository = new WebsiteRepository(directory)
  const settings = new SettingsRepository(directory)
  await repository.load()
  await settings.load()
  const confirm = vi.fn(async () => true)
  const manager = new WebsiteManager(
    fixture.sessions,
    repository,
    confirm,
    (event) => events.push(event),
    { discoverySettings: settings },
  )
  return { ...fixture, directory, repository, settings, manager, events, confirm }
}

async function setup(strategy: 'compose' | 'static' = 'compose') {
  const fixture = await setupManager(strategy)
  const { manager, events, repository } = fixture
  const record = await manager.register(firstSession, websiteConfig(strategy))
  const prepare = () =>
    manager.prepare(
      firstSession,
      record.id,
      'full',
      { kind: 'remote', path: '/home/demo/source' },
      'none',
      [],
    )
  const completed = async (id: string) => {
    let progress: DeploymentProgress | undefined
    await vi.waitFor(
      () => {
        progress = events
          .filter(
            (e): e is Extract<AppEvent, { type: 'website-deployment' }> =>
              e.type === 'website-deployment',
          )
          .map((e) => e.operation)
          .findLast((o) => o.id === id)
        expect(progress?.state).not.toBe('running')
        expect(progress).toBeDefined()
      },
      { timeout: 5000, interval: 10 },
    )
    await repository.flush()
    return progress!
  }
  return { ...fixture, record, prepare, completed }
}

const discoveredRoutes = [
  '# configuration file /etc/nginx/conf.d/web-upstream.conf:',
  'upstream app_web { server 127.0.0.1:3000; }',
  '# configuration file /etc/nginx/snippets/app.conf:',
  'location / { proxy_pass http://app_web; }',
  '# configuration file /etc/nginx/sites-enabled/example.conf:',
  'server { server_name example.test www.example.test; listen 443 ssl; include snippets/app.conf; }',
  'server { server_name www.example.test example.test; listen 80; return 301 https://example.test$request_uri; }',
  'server { server_name landing.test; listen 80; root /home/demo/landing; }',
].join('\n')

async function setupDiscovery() {
  const fixture = await setupManager('compose')
  const { exec, model, filesystems } = fixture
  model.services.web.ports = [{ host_ip: '127.0.0.1', published: '3000', target: 3000 }]
  const fs = filesystems.get(firstSession)!
  await fs.ensureDirectory('/home/demo/landing')
  fs.file('/home/demo/landing/index.html', '<html>Landing page</html>')
  const originalExec = exec.getMockImplementation()!
  const scan = {
    routes: discoveredRoutes,
    dockerDenied: false,
    nginxDenied: false,
    sudoDocker: false,
    sudoNginx: false,
    dockerFault: '',
    hostAddresses: '',
    binding: '127.0.0.1',
  }
  exec.mockImplementation(async (...args) => {
    const command = args[1]
    const sudo = command.includes('sudo -n --')
    if (command.includes(' -T '))
      return scan.nginxDenied && !(sudo && scan.sudoNginx)
        ? discoveryFailurePrefix + 'denied'
        : scan.routes
    if (command.startsWith('ip -o addr ')) return scan.hostAddresses
    if (command.includes(' ps -aq ')) {
      if (scan.dockerDenied && !(sudo && scan.sudoDocker)) return discoveryFailurePrefix + 'denied'
      if (scan.dockerFault) return scan.dockerFault
      const result = await originalExec(...args)
      return result
        .split('\n')
        .map((line) => {
          const container = JSON.parse(line)
          if (container.project === 'example') {
            container.envFile = '/etc/example/settings.env'
            container.ports['3000/tcp'][0].HostIp = scan.binding
          }
          return JSON.stringify(container)
        })
        .join('\n')
    }
    return originalExec(...args)
  })
  return { ...fixture, fs, scan }
}

describe('detected website import', () => {
  it('imports a linked static frontend through SFTP snippets and preserves payment pages and the orders API', async () => {
    const f = await setupManager('static')
    const fs = f.filesystems.get(firstSession)!
    const live = '/home/demo/site-current'
    const current = '/home/demo/project'
    fs.sftp.symlink(current, live, () => {})
    fs.file(current + '/payment-app.html', '<html>Current payment page</html>')
    fs.file(current + '/404.html', '<html>Current error page</html>')
    for (const dir of ['/etc/nginx/sites-enabled', '/etc/nginx/snippets', '/etc/letsencrypt'])
      await fs.ensureDirectory(dir)
    fs.file(
      '/etc/nginx/sites-enabled/site.conf',
      [
        'server {',
        '  server_name shop.test www.shop.test;',
        '  listen 443 ssl;',
        `  root ${live};`,
        '  include snippets/site-static.conf;',
        '  include /etc/letsencrypt/options-ssl-nginx.conf;',
        '  location = /api/orders { proxy_pass http://127.0.0.1:4100; }',
        '  location ^~ /api/orders/ { proxy_pass http://127.0.0.1:4100; }',
        '  location ^~ /payment/ { try_files $uri /payment-app.html =404; }',
        '}',
        'server { listen 80; server_name shop.test www.shop.test; return 404; }',
      ].join('\n'),
    )
    fs.file('/etc/letsencrypt/options-ssl-nginx.conf', 'ssl_protocols TLSv1.2 TLSv1.3;')
    const originalExec = f.exec.getMockImplementation()!
    f.exec.mockImplementation(async (...args) => {
      const command = args[1]
      if (command.includes(' -T ')) throw new Error('Nginx configuration dump denied')
      if (command.includes(' ps -aq ')) {
        const container = JSON.parse(await originalExec(...args))
        container.ports = { '4100/tcp': [{ HostIp: '127.0.0.1', HostPort: '4100' }] }
        return JSON.stringify(container)
      }
      return originalExec(...args)
    })
    const findShop = async () =>
      (await f.manager.discover(firstSession, 'none')).websites.find(
        (site) => site.domain === 'shop.test',
      )!
    const unverified = await findShop()
    expect(unverified.discoveryIssue).toMatch(/included Nginx configuration/)
    expect(unverified.suggestedCompose).toBeUndefined()
    fs.file(
      '/etc/nginx/snippets/site-static.conf',
      [
        'if ($host = www.shop.test) { return 301 https://shop.test$request_uri; }',
        'error_page 404 /404.html;',
        'location = /index.html { return 301 /$is_args$args; }',
        'location = / { try_files /index.html =404; }',
        'location / { try_files $uri/index.html $uri =404; }',
      ].join('\n'),
    )

    f.options.denyPermissions = true
    const site = await findShop()
    expect(site).toMatchObject({
      technology: 'Static assets',
      services: [],
      detectedImport: {
        staticLinkTarget: current,
        config: {
          projectPath: live,
          strategy: 'static',
          staticEntryFiles: ['404.html', 'index.html', 'payment-app.html'],
        },
        revision: expect.any(String),
      },
    })
    expect(site.suggestedCompose).toBeUndefined()
    const record = await f.manager.importDiscovered(
      firstSession,
      site.id,
      site.detectedImport!.revision!,
      'none',
    )
    expect(record.activeRelease).toBe(current)
    const preview = () =>
      f.manager.prepare(
        firstSession,
        record.id,
        'full',
        { kind: 'remote', path: '/home/demo/source' },
        'none',
        [],
      )
    const blocked = await preview()
    expect(blocked.blocked).toEqual(
      expect.arrayContaining([
        expect.stringContaining('404.html, payment-app.html'),
        expect.stringContaining('write access to /home/demo'),
      ]),
    )
    f.options.denyPermissions = false
    fs.file('/home/demo/source/payment-app.html', '<html>Updated payment page</html>')
    fs.file('/home/demo/source/404.html', '<html>Updated error page</html>')
    const ready = await preview()
    expect(ready.blocked).toEqual([])
    expect(ready.services).toEqual([])
    const job = await f.manager.deploy(firstSession, ready.token, true)
    await vi.waitFor(() => {
      const history = f.manager.history(firstSession, record.id).find((entry) => entry.id === job)
      expect(history?.status).toBe('completed')
    })
    const release = await fs.realpath(live)
    expect(release).toContain('/releases/')
    expect((await fs.text(release + '/payment-app.html')).content).toContain('Updated payment page')
    expect((await fs.text(current + '/payment-app.html')).content).toContain('Current payment page')
    expect(f.exec.mock.calls.some(([, command]) => command.includes(' compose '))).toBe(false)
  })

  it('verifies two sites on one server and opens the existing update workflow for the matched service', async () => {
    const { manager, repository, fs, confirm, exec } = await setupDiscovery()
    const { websites } = await manager.discover(firstSession, 'none')
    const compose = websites.find((site) => site.domain === 'example.test')!
    const landing = websites.find((site) => site.domain === 'landing.test')!
    expect(websites.filter((site) => site.domain === 'example.test')).toHaveLength(1)
    expect(compose).toMatchObject({
      aliases: ['www.example.test'],
      upstream: 'http://127.0.0.1:3000/',
      services: [{ name: 'web' }],
      detectedImport: {
        config: {
          projectPath: '/home/demo/project',
          compose: {
            project: 'example',
            services: ['web'],
            files: ['compose.yml'],
            envFile: '/etc/example/settings.env',
          },
        },
        revision: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
    })
    expect(landing.detectedImport).toMatchObject({
      config: { projectPath: '/home/demo/landing', strategy: 'static' },
      revision: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(repository.records(manager.scope(firstSession))).toEqual([])
    const revision = compose.detectedImport!.revision!
    await expect(
      manager.importDiscovered(secondSession, compose.id, revision, 'none'),
    ).rejects.toThrow(/detected website changed/)
    const record = await manager.importDiscovered(firstSession, compose.id, revision, 'none')
    const staticRecord = await manager.importDiscovered(
      firstSession,
      landing.id,
      landing.detectedImport!.revision!,
      'none',
    )
    expect(repository.records(manager.scope(firstSession)).map((r) => r.id)).toEqual([
      record.id,
      staticRecord.id,
    ])
    expect(
      exec.mock.calls.some(([, cmd]) => cmd.includes("--resolve 'example.test:443:127.0.0.1'")),
    ).toBe(true)
    expect(fs.writes).toEqual([])
    expect(confirm).not.toHaveBeenCalled()
    const preview = await manager.prepare(
      firstSession,
      record.id,
      'full',
      { kind: 'remote', path: '/home/demo/source' },
      'none',
      [],
    )
    expect(preview.blocked).toEqual([])
    expect(preview.services).toEqual(['web'])
  })

  it('rejects a previously verified mapping when the proxy target changes', async () => {
    const { manager, scan, repository } = await setupDiscovery()
    const { websites } = await manager.discover(firstSession, 'none')
    const site = websites.find((item) => item.domain === 'example.test')!
    expect(site.detectedImport?.revision).toBeDefined()
    scan.routes = scan.routes.replace('127.0.0.1:3000', '127.0.0.1:3001')
    await expect(
      manager.importDiscovered(firstSession, site.id, site.detectedImport!.revision!, 'none'),
    ).rejects.toThrow(/proxy targets did not match/)
    expect(repository.records(manager.scope(firstSession))).toEqual([])
  })

  it('reports denied Docker access and shared deployment roots without verifying a mapping', async () => {
    const { manager, scan } = await setupDiscovery()
    scan.dockerDenied = true
    let { websites } = await manager.discover(firstSession, 'none')
    expect(websites.find((site) => site.domain === 'example.test')?.discoveryIssue).toMatch(
      /Docker access/,
    )
    expect(
      websites.find((site) => site.domain === 'example.test')?.detectedImport?.revision,
    ).toBeUndefined()
    expect(
      websites.find((site) => site.domain === 'landing.test')?.detectedImport?.revision,
    ).toBeDefined()

    scan.dockerDenied = false
    scan.routes +=
      '\nserver { server_name shared.test; location / { proxy_pass http://127.0.0.1:3000; } }'
    ;({ websites } = await manager.discover(firstSession, 'none'))
    for (const domain of ['example.test', 'shared.test']) {
      const site = websites.find((item) => item.domain === domain)!
      expect(site.discoveryIssue).toMatch(/overlaps another website/)
      expect(site.detectedImport?.revision).toBeUndefined()
    }
    expect(
      websites.find((site) => site.domain === 'landing.test')?.detectedImport?.revision,
    ).toBeDefined()
  })

  it('remembers approved read-only access and discovers the static and Compose sites in one scan', async () => {
    const f = await setupDiscovery()
    f.scan.dockerDenied = true
    f.scan.sudoDocker = true
    const ordinary = await f.manager.discover(firstSession)
    expect(ordinary.discoverySudo).toBe(false)
    expect(
      ordinary.websites.find((s) => s.domain === 'landing.test')?.detectedImport?.revision,
    ).toBeDefined()
    expect(
      ordinary.websites.find((s) => s.domain === 'example.test')?.detectedImport?.revision,
    ).toBeUndefined()
    expect(f.exec.mock.calls.some(([, command]) => command.includes('sudo -n --'))).toBe(false)

    await f.manager.setDiscoverySudo(firstSession, true)
    const restoredSettings = new SettingsRepository(f.directory)
    await restoredSettings.load()
    const restored = new WebsiteManager(f.sessions, f.repository, f.confirm, () => {}, {
      discoverySettings: restoredSettings,
    })
    f.exec.mockClear()
    const approved = await restored.discover(firstSession)
    expect(approved).toMatchObject({ discoverySudo: true, dockerElevation: 'sudo' })
    const landing = approved.websites.find((s) => s.domain === 'landing.test')!
    const example = approved.websites.find((s) => s.domain === 'example.test')!
    expect(landing.detectedImport?.revision).toBeDefined()
    expect(example.detectedImport?.config.compose?.services).toEqual(['web'])
    expect(
      f.exec.mock.calls
        .filter(([, command]) => command.includes(' ps -aq '))
        .map(([, command]) => command.includes('sudo -n --')),
    ).toEqual([false, true])
    expect(f.exec.mock.calls.some(([, command]) => command.includes('/usr/sbin/nginx -T'))).toBe(
      false,
    )

    f.scan.nginxDenied = true
    f.scan.sudoNginx = true
    const imported = await restored.importDiscovered(
      firstSession,
      example.id,
      example.detectedImport!.revision!,
    )
    expect(imported.config.compose?.services).toEqual(['web'])
    expect(
      f.exec.mock.calls.some(([, command]) => command.includes('sudo -n -- /usr/sbin/nginx -T')),
    ).toBe(true)
    expect(
      f.exec.mock.calls.some(([, command]) =>
        / --progress plain build | up -d | restart | reload nginx/.test(command),
      ),
    ).toBe(false)
    expect(f.confirm).not.toHaveBeenCalled()
    expect(f.fs.writes).toEqual([])
  })

  it('binds sudo discovery to one account and SSH key and rechecks access after revocation', async () => {
    const f = await setupDiscovery()
    f.scan.dockerDenied = true
    f.scan.sudoDocker = true
    await f.manager.setDiscoverySudo(firstSession, true)
    const approved = await f.manager.discover(firstSession)
    const example = approved.websites.find((site) => site.domain === 'example.test')!
    expect(example.detectedImport?.revision).toBeDefined()

    f.exec.mockClear()
    expect((await f.manager.discover(secondSession)).discoverySudo).toBe(false)
    const original = f.hostFingerprints.get(firstSession)!
    f.hostFingerprints.set(firstSession, 'SHA256:changed-fixture')
    expect((await f.manager.discover(firstSession)).discoverySudo).toBe(false)
    f.hostFingerprints.set(firstSession, original)
    await f.manager.setDiscoverySudo(firstSession, false)
    await expect(
      f.manager.importDiscovered(firstSession, example.id, example.detectedImport!.revision!),
    ).rejects.toThrow(/Docker access is denied/)
    expect(f.exec.mock.calls.some(([, command]) => command.includes('sudo -n --'))).toBe(false)
    const saved = new SettingsRepository(f.directory)
    await saved.load()
    const restored = new WebsiteManager(f.sessions, f.repository, f.confirm, () => {}, {
      discoverySettings: saved,
    })
    expect((await restored.discover(firstSession)).discoverySudo).toBe(false)
  })

  it.each([
    [discoveryFailurePrefix + 'missing', /Docker is unavailable/],
    [discoveryFailurePrefix + 'unreachable', /Docker daemon is unreachable/],
    [discoveryFailurePrefix + 'limited', /container or response size limit/],
    ['invalid container inventory', /metadata that could not be verified/],
  ])(
    'does not retry Docker failures with sudo unless access was denied (%s)',
    async (fault, reason) => {
      const { manager, scan, exec } = await setupDiscovery()
      await manager.setDiscoverySudo(firstSession, true)
      scan.dockerFault = fault
      const { websites } = await manager.discover(firstSession)
      expect(websites.find((site) => site.domain === 'example.test')?.discoveryIssue).toMatch(
        reason,
      )
      expect(exec.mock.calls.some(([, command]) => command.includes('sudo -n --'))).toBe(false)
    },
  )

  it('refuses a Compose match for an address that is not on the connected VPS', async () => {
    const { manager, model, scan } = await setupDiscovery()
    scan.routes = scan.routes.replace('127.0.0.1:3000', '192.0.2.21:3000')
    scan.binding = '0.0.0.0'
    model.services.web.ports![0] = { host_ip: '0.0.0.0', published: '3000', target: 3000 }
    const example = async () =>
      (await manager.discover(firstSession)).websites.find((s) => s.domain === 'example.test')!
    expect((await example()).detectedImport?.revision).toBeUndefined()
    scan.hostAddresses = '192.0.2.21\n'
    expect((await example()).detectedImport?.config.compose?.services).toEqual(['web'])
    expect((await example()).detectedImport?.revision).toBeDefined()
  })
})

describe('verified application deployment lifecycle', () => {
  it('requires declared bind storage to match the running application before source updates', async () => {
    const f = await setup()
    f.model.services.web.volumes = [
      { type: 'bind', source: '/srv/application-media', target: '/app/media' },
    ]
    f.options.actualMounts = [
      { Type: 'bind', Source: '/srv/other-media', Destination: '/app/media', RW: true },
    ]
    expect((await f.prepare()).blocked.join(' ')).toContain('does not match the running container')
    f.options.actualMounts[0].Source = '/srv/application-media'
    expect((await f.prepare()).blocked).toEqual([])
    expect(f.image()).toBe(oldImage)
  })
  it('verifies exact named-volume identities and blocks undeclared or database mounts', async () => {
    const f = await setup()
    f.model.services.web.volumes = [{ type: 'volume', source: 'uploads', target: '/app/uploads' }]
    f.model.volumes = { uploads: { name: 'example_uploads' } }
    f.options.actualMounts = [
      { Type: 'volume', Name: 'another_site_uploads', Destination: '/app/uploads', RW: true },
    ]
    expect((await f.prepare()).blocked.join(' ')).toContain('does not match the running container')
    f.options.actualMounts[0].Name = 'example_uploads'
    expect((await f.prepare()).blocked).toEqual([])
    f.model.services.web.volumes = []
    expect((await f.prepare()).blocked.join(' ')).toContain('undeclared volume mount')
    f.model.services.web.volumes = [
      { type: 'volume', source: 'uploads', target: '/var/lib/postgresql/data' },
    ]
    f.options.actualMounts[0].Destination = '/var/lib/postgresql/data'
    expect((await f.prepare()).blocked.join(' ')).toContain('mounts database storage')
    expect(f.image()).toBe(oldImage)
  })
  it('prepares an isolated exact Git revision and rejects a mismatched checkout without changing current source', async () => {
    const f = await setup(),
      fs = f.filesystems.get(firstSession)!
    const source = {
      kind: 'git' as const,
      url: 'https://github.com/example/fixture.git',
      revision: 'a'.repeat(40),
    }
    const preview = await f.manager.prepare(firstSession, f.record.id, 'full', source, 'none', [])
    expect(preview.blocked).toEqual([])
    expect(fs.nodes.get('/home/demo/project/index.html')!.data.toString()).toBe('old website')
    expect(f.exec.mock.calls.filter(([, command]) => command.includes('git clone')).length).toBe(1)
    expect(f.exec.mock.calls.some(([, command]) => /git push|git pull/.test(command))).toBe(false)
    f.options.gitWrongRevision = true
    await expect(
      f.manager.prepare(firstSession, f.record.id, 'full', source, 'none', []),
    ).rejects.toThrow(/revision did not match/)
    f.options.freeBytes = 100 * 1024 ** 2
    const clones = f.exec.mock.calls.filter(([, command]) => command.includes('git clone')).length
    await expect(
      f.manager.prepare(firstSession, f.record.id, 'full', source, 'none', []),
    ).rejects.toThrow(/4 GiB/)
    expect(f.exec.mock.calls.filter(([, command]) => command.includes('git clone'))).toHaveLength(
      clones,
    )
  })
  it('distinguishes an unhealthy HTTP response from an unreachable application', async () => {
    const f = await setup()
    f.exec.mockResolvedValueOnce('503')
    expect(await f.manager.health(firstSession, f.record.id)).toMatchObject({
      state: 'unhealthy',
      code: 503,
    })
    f.exec.mockRejectedValueOnce(new Error('private network diagnostic'))
    const health = await f.manager.health(firstSession, f.record.id)
    expect(health.state).toBe('unreachable')
    expect(JSON.stringify(health)).not.toContain('private network diagnostic')
  })
  it('backs up, verifies and deploys only selected services, then restores old image/source without touching persistent data', async () => {
    const f = await setup(),
      fs = f.filesystems.get(firstSession)!
    const preview = await f.prepare()
    expect(preview.blocked).toEqual([])
    expect(preview.protected.join(' ')).toContain('postgres-data')
    const id = (await f.manager.deploy(firstSession, preview.token, true))!
    expect((await f.completed(id)).state).toBe('completed')
    expect(f.image()).toBe(newImage)
    const history = f.manager.history(firstSession, f.record.id).find((h) => h.id === id)!
    expect(history.backupVerified).toBe(true)
    expect(fs.nodes.get(history.backupPath + '/index.html')!.data.toString()).toBe('old website')
    expect(fs.nodes.get('/home/demo/project/postgres-data/database')!.data.toString()).toBe(
      'IMPORTANT_DATABASE',
    )
    expect(fs.nodes.get('/home/demo/project/.env')!.data.toString()).toBe(
      'PASSWORD=NEVER_COPY_THIS',
    )
    expect(fs.writes.every((path) => !/\/postgres-data\/|\/\.env$/.test(path))).toBe(true)
    expect(JSON.stringify(f.events)).not.toContain('DONT_LEAK_THIS_TOKEN')
    expect(
      f.exec.mock.calls
        .filter(([, command]) => command.includes(' up -d '))
        .every(
          ([, command]) =>
            command.endsWith("'web'") && command.includes('--no-deps --no-build --pull never'),
        ),
    ).toBe(true)
    const restored = (await f.manager.restore(firstSession, f.record.id, id, 'none'))!
    expect((await f.completed(restored)).state).toBe('restored')
    expect(f.image()).toBe(oldImage)
    expect(f.manager.history(firstSession, f.record.id).at(-1)?.backupVerified).toBe(true)
    expect(f.exec.mock.calls.some(([, c]) => /down|prune|--volumes|remove-orphans/.test(c))).toBe(
      false,
    )
  })
  it('publishes and rolls back static releases using a validated document-root link', async () => {
    const f = await setup('static'),
      fs = f.filesystems.get(firstSession)!
    const preview = await f.prepare(),
      id = (await f.manager.deploy(firstSession, preview.token, true))!
    expect((await f.completed(id)).state).toBe('completed')
    expect((await fs.lstat(f.record.config.projectPath)).isSymbolicLink()).toBe(true)
    expect((await fs.text(f.record.config.projectPath + '/index.html')).content).toBe('new website')
    const restored = (await f.manager.restore(firstSession, f.record.id, id, 'none'))!
    expect((await f.completed(restored)).state).toBe('restored')
    expect((await fs.text(f.record.config.projectPath + '/index.html')).content).toBe('old website')
  })
  it('does not activate after a failed build and retains the verified backup', async () => {
    const f = await setup()
    f.options.failBuild = true
    const preview = await f.prepare(),
      id = (await f.manager.deploy(firstSession, preview.token, true))!
    expect((await f.completed(id)).state).toBe('failed')
    expect(f.image()).toBe(oldImage)
    expect(f.exec.mock.calls.some(([, c]) => c.includes(' up -d '))).toBe(false)
    expect(f.manager.history(firstSession, f.record.id).at(-1)?.backupVerified).toBe(true)
  })
  it('blocks configuration drift during build before it can affect live services', async () => {
    const f = await setup()
    f.options.mutateDuringBuild = true
    const preview = await f.prepare(),
      id = (await f.manager.deploy(firstSession, preview.token, true))!
    expect((await f.completed(id)).state).toBe('failed')
    expect(f.image()).toBe(oldImage)
    expect(f.exec.mock.calls.some(([, c]) => c.includes(' up -d '))).toBe(false)
  })
  it('records failed website routing as failure and exposes the application backup for recovery', async () => {
    const f = await setup()
    f.options.routeFailure = true
    const preview = await f.prepare(),
      id = (await f.manager.deploy(firstSession, preview.token, true))!
    expect((await f.completed(id)).state).toBe('failed')
    expect(f.manager.history(firstSession, f.record.id).at(-1)).toMatchObject({
      backupVerified: true,
      status: 'failed',
    })
    f.options.routeFailure = false
    const restored = (await f.manager.restore(firstSession, f.record.id, id, 'none'))!
    expect((await f.completed(restored)).state).toBe('restored')
  })
  it('cancels a pending build, blocks concurrent deployment and leaves the published app untouched', async () => {
    const f = await setup()
    f.options.waitBuild = true
    const preview = await f.prepare(),
      second = await f.prepare()
    const id = (await f.manager.deploy(firstSession, preview.token, true))!
    await vi.waitFor(() => expect(f.options.buildEntered).toBe(true))
    await expect(f.manager.deploy(firstSession, second.token, true)).rejects.toThrow(
      /already running/,
    )
    f.manager.cancel(firstSession, id)
    expect((await f.completed(id)).state).toBe('cancelled')
    expect(f.image()).toBe(oldImage)
  })
  it('records a connection loss as interrupted and never replays the operation', async () => {
    const f = await setup()
    f.options.waitBuild = true
    const preview = await f.prepare(),
      id = (await f.manager.deploy(firstSession, preview.token, true))!
    await vi.waitFor(() => expect(f.options.buildEntered).toBe(true))
    f.disconnected.add(firstSession)
    f.manager.disconnect(firstSession)
    expect((await f.completed(id)).state).toBe('interrupted')
    expect(f.image()).toBe(oldImage)
    f.disconnected.clear()
    const reloaded = new WebsiteRepository(f.directory)
    await reloaded.load()
    expect(reloaded.history(f.record.scope, f.record.id).at(-1)?.status).toBe('interrupted')
    expect(f.exec.mock.calls.some(([, c]) => c.includes(' up -d '))).toBe(false)
  })
  it('rejects a stale preview and corrupt uploaded bytes before activation', async () => {
    const f = await setup(),
      fs = f.filesystems.get(firstSession)!
    const preview = await f.prepare()
    fs.file('/home/demo/source/index.html', 'source changed')
    const id = (await f.manager.deploy(firstSession, preview.token, true))!
    expect((await f.completed(id)).state).toBe('failed')
    const fresh = await f.prepare()
    fs.corruptWrites = true
    const corrupt = (await f.manager.deploy(firstSession, fresh.token, true))!
    expect((await f.completed(corrupt)).state).toBe('failed')
    expect(f.image()).toBe(oldImage)
    expect(f.exec.mock.calls.some(([, c]) => c.includes(' up -d '))).toBe(false)
  })
  it('requires native confirmation and explicit acknowledgement before starting a deployment', async () => {
    const f = await setup(),
      preview = await f.prepare()
    await expect(f.manager.deploy(firstSession, preview.token, false)).rejects.toThrow(
      /acknowledge/,
    )
    f.confirm.mockResolvedValue(false)
    expect(await f.manager.deploy(firstSession, preview.token, true)).toBeNull()
    expect(f.manager.history(firstSession, f.record.id)).toEqual([])
    expect(f.image()).toBe(oldImage)
  })
  it('rejects cross-server plans, website IDs and histories', async () => {
    const f = await setup(),
      preview = await f.prepare()
    await expect(f.manager.deploy(secondSession, preview.token, true)).rejects.toThrow(
      /another connection/,
    )
    expect(() => f.manager.history(secondSession, f.record.id)).toThrow(/server\/account/)
    const other = await f.manager.register(secondSession, websiteConfig())
    expect(other.scope).not.toBe(f.record.scope)
    expect(f.manager.history(secondSession, other.id)).toEqual([])
  })
  it('blocks persistent-data static roots, changed Compose files and insufficient permissions', async () => {
    const f = await setup(),
      fs = f.filesystems.get(firstSession)!
    fs.file('/home/demo/source/compose.yml', 'changed infrastructure')
    expect((await f.prepare()).blocked.join(' ')).toContain('Infrastructure file changed')
    fs.file('/home/demo/source/compose.yml', 'unchanged infrastructure')
    f.options.denyPermissions = true
    await expect(f.prepare()).rejects.toThrow(/permissions/)
    expect(f.exec.mock.calls.some(([, c]) => c.includes(' up -d '))).toBe(false)
  })
  it('does not restore a modified or missing backup', async () => {
    const f = await setup(),
      fs = f.filesystems.get(firstSession)!
    const preview = await f.prepare(),
      id = (await f.manager.deploy(firstSession, preview.token, true))!
    await f.completed(id)
    const history = f.manager.history(firstSession, f.record.id).at(-1)!
    fs.file(history.backupPath + '/index.html', 'modified backup')
    await expect(f.manager.restore(firstSession, f.record.id, id, 'none')).rejects.toThrow(
      /backup content changed/,
    )
    expect(f.image()).toBe(newImage)
  })
  it('blocks a shared Nginx document root used by a second website', async () => {
    const f = await setup('static'),
      fs = f.filesystems.get(firstSession)!
    await fs.ensureDirectory('/etc/nginx/sites-enabled')
    fs.file(
      '/etc/nginx/sites-enabled/other.conf',
      'server { listen 80; server_name other.test; root /home/demo/project; }',
    )
    const preview = await f.prepare()
    expect(preview.blocked.join(' ')).toContain('overlaps another hosted website: other.test')
    await expect(f.manager.deploy(firstSession, preview.token, true)).rejects.toThrow(/blockers/)
  })
  it('blocks static persistent data and keeps its media contents intact', async () => {
    const f = await setup('static'),
      fs = f.filesystems.get(firstSession)!
    await fs.ensureDirectory('/home/demo/project/uploads')
    fs.file('/home/demo/project/uploads/video.mp4', 'IMPORTANT_MEDIA')
    const preview = await f.prepare()
    expect(preview.blocked.join(' ')).toContain('contains protected data')
    expect(fs.nodes.get('/home/demo/project/uploads/video.mp4')!.data.toString()).toBe(
      'IMPORTANT_MEDIA',
    )
    f.options.otherMounts = [
      {
        Type: 'bind',
        Source: '/home/demo/project',
        Destination: '/usr/share/nginx/html',
        RW: false,
      },
    ]
    expect((await f.prepare()).blocked.join(' ')).toContain('overlaps a container bind mount')
  })
  it('preserves corrupt metadata and converts unfinished persisted jobs into recovery records', async () => {
    const f = await setup()
    const raw = JSON.parse(await readFile(join(f.directory, 'websites.json'), 'utf8'))
    raw.history = [
      {
        id: '00000000-0000-4000-8000-000000000099',
        websiteId: f.record.id,
        scope: f.record.scope,
        startedAt: new Date().toISOString(),
        status: 'running',
        action: 'deploy',
        message: '',
        backupVerified: false,
        backupBytes: 0,
        backupHash: '',
        previousImages: {},
        configHash: '',
        log: [],
      },
    ]
    await writeFile(join(f.directory, 'websites.json'), JSON.stringify(raw))
    const recovering = new WebsiteRepository(f.directory)
    await recovering.load()
    expect(recovering.history(f.record.scope)[0].status).toBe('interrupted')
    await writeFile(join(f.directory, 'websites.json'), 'CORRUPT ORIGINAL')
    const broken = new WebsiteRepository(f.directory)
    await expect(broken.load()).rejects.toThrow(/preserved/)
    await expect(broken.flush()).rejects.toThrow(/preserved/)
    expect(await readFile(join(f.directory, 'websites.json'), 'utf8')).toBe('CORRUPT ORIGINAL')
  })
  it('bounds persisted logs while retaining operation metadata and recent output', async () => {
    const f = await setup()
    for (let n = 0; n < 12; n++)
      await f.repository.saveHistory({
        id: `00000000-0000-4000-8000-${String(n + 100).padStart(12, '0')}`,
        websiteId: f.record.id,
        scope: f.record.scope,
        startedAt: new Date().toISOString(),
        status: 'completed',
        action: 'deploy',
        message: 'Fixture history',
        backupVerified: false,
        backupBytes: 0,
        backupHash: '',
        previousImages: {},
        configHash: '',
        log: Array.from({ length: 200 }, () => 'x'.repeat(2000)),
      })
    const history = f.repository.history(f.record.scope, f.record.id)
    expect(history).toHaveLength(12)
    expect(
      history.flatMap((h) => h.log).reduce((sum, line) => sum + Buffer.byteLength(line), 0),
    ).toBeLessThanOrEqual(4 * 1024 ** 2)
    expect(history.at(-1)?.log).toHaveLength(200)
    expect(history[0].log.length).toBeLessThan(200)
  })
})
