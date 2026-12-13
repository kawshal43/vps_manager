import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager } from '../src/application/connection/session-manager'
import { SettingsRepository } from '../src/infrastructure/persistence/store'
import { WebsiteRepository } from '../src/infrastructure/persistence/websites'
import { WebsiteManager } from '../src/application/websites/website-manager'
import { RemoteFs } from '../src/infrastructure/sftp/remote-fs'
import {
  nginxRemoveFileCommand,
  nginxReloadCommand,
  nginxTestCommand,
  originProbeCommand,
} from '../src/infrastructure/commands/websites'
import { parseOriginProbeOutput } from '../src/infrastructure/websites/readiness'
import type { AppEvent } from '../src/shared/contracts/api'
import type { DeploymentProgress } from '../src/domain/websites/types'
import { removeTestDirectory } from './test-temp'

async function main(): Promise<void> {
  const config = JSON.parse(await readFile('.test-data/ubuntu/connection.json', 'utf8')) as {
    host: string
    port: number
    username: string
    keyPath: string
    fingerprint: string
  }
  assert.equal(config.host, '127.0.0.1')
  assert.equal(config.port, 22222)
  assert.equal(config.username, 'vpstest')

  const local = await mkdtemp(join(tmpdir(), 'vps-website-ubuntu-'))
  const settingsRepo = new SettingsRepository(join(local, 'settings'))
  await settingsRepo.load()
  await settingsRepo.trust({
    host: config.host,
    port: config.port,
    fingerprint: config.fingerprint,
    keyType: 'ssh-ed25519',
    acceptedAt: new Date().toISOString(),
  })
  const websiteRepo = new WebsiteRepository(join(local, 'websites'))
  await websiteRepo.load()

  const events: AppEvent[] = []
  const sessions = new SessionManager(
    settingsRepo,
    { encrypt: async () => '', decrypt: async () => '' },
    (event) => {
      events.push(event)
      if (event.type === 'host-challenge') sessions.trust(event.challenge.id, false)
    },
  )

  let dnsMatched = false
  let count = 0
  const pass = (name: string) => {
    count++
    process.stdout.write(`PASS ${name}\n`)
  }
  const waitJob = async (opId: string): Promise<DeploymentProgress> => {
    const deadline = Date.now() + 180000
    for (;;) {
      const op = events
        .filter(
          (e): e is Extract<AppEvent, { type: 'website-deployment' }> =>
            e.type === 'website-deployment',
        )
        .map((e) => e.operation)
        .findLast((o) => o.id === opId)
      if (op && op.state !== 'running') {
        await websiteRepo.flush()
        return op
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for operation ${opId}`)
      await new Promise((r) => setTimeout(r, 200))
    }
  }

  let sessionId: string | undefined
  const cleanupPaths: string[] = []
  const cleanupNginx: { available: string; enabled: string }[] = []
  let composeProjectCleanup: { dir: string; project: string } | undefined

  try {
    // Wait for SSH + cloud-init fixture readiness
    let connected
    for (let attempt = 0; attempt < 40; attempt++) {
      try {
        connected = await sessions.connect(
          {
            profile: {
              id: randomUUID(),
              displayName: 'Disposable Ubuntu website fixture',
              host: config.host,
              port: config.port,
              username: config.username,
              authenticationMethod: 'key',
            },
            rememberServer: false,
            rememberCredentials: false,
          },
          config.keyPath,
        )
        break
      } catch {
        await new Promise((r) => setTimeout(r, 3000))
      }
    }
    if (!connected) throw new Error('Could not connect to disposable VM over SSH')
    sessionId = connected.id

    const readyDeadline = Date.now() + 300000
    for (;;) {
      try {
        await sessions.exec(sessionId, 'test -f /home/vpstest/.vps-website-fixture-ready')
        break
      } catch {
        if (Date.now() > readyDeadline) throw new Error('Website fixture provisioning timed out')
        process.stdout.write('Waiting for Nginx + Docker provisioning on disposable VM…\n')
        await new Promise((r) => setTimeout(r, 5000))
      }
    }
    pass('Disposable Ubuntu VM booted with real Nginx and Docker')

    const manager = new WebsiteManager(
      sessions,
      websiteRepo,
      async () => true,
      (e) => events.push(e),
      {
        dns: {
          resolve4: async () => (dnsMatched ? ['203.0.113.10'] : []),
          resolve6: async () => [],
        },
        external: {
          fetch: async (url) => {
            if (!dnsMatched) throw new Error('NXDOMAIN')
            const u = new URL(url)
            const raw = await sessions.exec(
              sessionId!,
              originProbeCommand(u.hostname, 80, u.pathname || '/', 'http', true),
              15000,
            )
            const parsed = parseOriginProbeOutput(raw)
            if (!parsed) throw new Error('Probe parse failed')
            return parsed
          },
        },
      },
    )

    const fs = new RemoteFs(sessions.fs(sessionId), [connected.home])
    const runTag = randomUUID().slice(0, 8)
    const uploadDir = `${connected.home}/site-build-${runTag}`
    cleanupPaths.push(uploadDir)
    await fs.ensureDirectory(`${uploadDir}/assets`)
    await fs.save(
      `${uploadDir}/index.html`,
      '<!doctype html><html><head><script src="/assets/app-1234abcd.js"></script></head><body><h1>Real Ubuntu v1</h1></body></html>',
      null,
    )
    await fs.save(`${uploadDir}/assets/app-1234abcd.js`, 'console.log("ubuntu-v1");', null)

    // 1. Inspect folder & verify existing second Nginx site discovery
    const discovered = await manager.discover(sessionId, 'sudo')
    assert.ok(
      discovered.websites.some((w) => w.domain === 'existing-other.local'),
      'Expected existing second site existing-other.local in Nginx discovery',
    )
    const inspected = await manager.inspectFolder(sessionId, uploadDir, 'sudo')
    assert.equal(inspected.suggestedStrategy, 'static')
    assert.equal(inspected.nginxAvailable, true)
    assert.equal(inspected.nginxBaselineValid, true)
    assert.equal(inspected.canWriteNginx, true)
    pass('Inspected upload folder and discovered existing second Nginx site')

    // 2. Routing conflict detection against existing-other.local
    const conflictPreview = await manager.preparePublish(sessionId, {
      sourcePath: uploadDir,
      name: 'Conflict Site',
      domain: 'existing-other.local',
      aliases: [],
      strategy: 'static',
      httpsMode: 'http',
      checkRoute: '/',
      publicIpv4: '203.0.113.10',
      spaRouting: false,
      protectedPaths: [],
      healthTimeoutSeconds: 20,
      elevation: 'sudo',
    })
    assert.ok(conflictPreview.blocked.some((b) => b.includes('existing-other.local')))
    await manager.discard(sessionId, conflictPreview.token)
    pass('Blocked unmanaged Nginx domain conflict against second site')

    // 3. First static publish -> Waiting for DNS -> Check again -> Live
    const domain = `site-${runTag}.local`
    const releaseRoot = `/var/www/vps-manager/site-${runTag}`
    cleanupPaths.push(releaseRoot)
    const publishPreview = await manager.preparePublish(sessionId, {
      sourcePath: uploadDir,
      name: `Ubuntu Site ${runTag}`,
      domain,
      aliases: [],
      strategy: 'static',
      httpsMode: 'http',
      checkRoute: '/',
      publicIpv4: '203.0.113.10',
      spaRouting: true,
      releaseRoot,
      protectedPaths: [],
      healthTimeoutSeconds: 30,
      elevation: 'sudo',
    })
    assert.deepEqual(publishPreview.blocked, [])
    cleanupNginx.push({
      available: publishPreview.routingPlan!.nginxConfigPath,
      enabled: publishPreview.routingPlan!.nginxEnabledPath,
    })
    cleanupPaths.push(`/var/www/vps-manager/.vps-websites-${publishPreview.websiteId}`)
    const pubOpId = (await manager.deploy(sessionId, publishPreview.token, true))!
    const pubResult = await waitJob(pubOpId)
    assert.equal(pubResult.state, 'completed', `First publish failed: ${pubResult.log.join(' | ')}`)
    assert.equal(pubResult.readiness?.state, 'waiting_for_dns')
    assert.equal(pubResult.readiness?.origin.ok, true)
    // Verify second site is still untouched & serving!
    const otherCheck = parseOriginProbeOutput(
      await sessions.exec(
        sessionId,
        originProbeCommand('existing-other.local', 80, '/', 'http'),
        15000,
      ),
    )
    assert.equal(otherCheck?.code, 200)
    assert.ok(otherCheck?.bodyHead.includes('Existing Second Site'))
    pass('First static publish live on real Nginx without disturbing second site')

    // Check again once DNS points -> transitions Waiting for DNS -> Live without new deploy!
    dnsMatched = true
    const liveReadiness = await manager.checkReadiness(sessionId, publishPreview.websiteId, 'sudo')
    assert.equal(liveReadiness.state, 'live')
    assert.equal(manager.history(sessionId, publishPreview.websiteId).length, 1)
    pass('Public readiness transitioned Waiting for DNS -> Live via Check again')

    // 4. Repeat update (No changes -> v2 with hashed asset retention -> verified on real Nginx)
    const noopPreview = await manager.prepare(
      sessionId,
      publishPreview.websiteId,
      'full',
      { kind: 'remote', path: uploadDir },
      'sudo',
      [],
    )
    assert.equal(noopPreview.noChanges, true)
    await manager.discard(sessionId, noopPreview.token)

    await fs.save(
      `${uploadDir}/index.html`,
      '<!doctype html><html><head><script src="/assets/app-deadbeef.js"></script></head><body><h1>Real Ubuntu v2</h1></body></html>',
      (await fs.text(`${uploadDir}/index.html`)).identity,
    )
    await fs.save(`${uploadDir}/assets/app-deadbeef.js`, 'console.log("ubuntu-v2");', null)
    await fs.remove(`${uploadDir}/assets/app-1234abcd.js`)

    const updatePreview = await manager.prepare(
      sessionId,
      publishPreview.websiteId,
      'full',
      { kind: 'remote', path: uploadDir },
      'sudo',
      [],
    )
    assert.deepEqual(updatePreview.blocked, [])
    assert.deepEqual(updatePreview.changes.retainedAssets, ['assets/app-1234abcd.js'])
    const updOpId = (await manager.deploy(sessionId, updatePreview.token, true))!
    const updResult = await waitJob(updOpId)
    assert.equal(updResult.state, 'completed', `Update failed: ${updResult.log.join(' | ')}`)
    // Both v2 HTML and retained v1 hashed asset are served by real Nginx!
    const v2Check = parseOriginProbeOutput(
      await sessions.exec(sessionId, originProbeCommand(domain, 80, '/', 'http'), 15000),
    )
    assert.ok(v2Check?.bodyHead.includes('Real Ubuntu v2'))
    const retainedAssetCheck = parseOriginProbeOutput(
      await sessions.exec(
        sessionId,
        originProbeCommand(domain, 80, '/assets/app-1234abcd.js', 'http'),
        15000,
      ),
    )
    assert.equal(retainedAssetCheck?.code, 200)
    pass('Repeat static update verified on real Nginx with retained previous hashed asset')

    // 5. Explicit rollback to v1 & verify v1 is live on real Nginx again
    const restoreOpId = (await manager.restore(
      sessionId,
      publishPreview.websiteId,
      updOpId,
      'sudo',
    ))!
    const restoreResult = await waitJob(restoreOpId)
    assert.equal(
      restoreResult.state,
      'restored',
      `Restore failed: ${restoreResult.log.join(' | ')}`,
    )
    const restoredCheck = parseOriginProbeOutput(
      await sessions.exec(sessionId, originProbeCommand(domain, 80, '/', 'http'), 15000),
    )
    assert.ok(restoredCheck?.bodyHead.includes('Real Ubuntu v1'))
    pass('Static rollback restored and verified v1 on real Nginx')

    // 6. Reconnect with a fresh sessionId and confirm persisted job progress restores!
    sessions.disconnect(sessionId)
    const reconnected = await sessions.connect(
      {
        profile: {
          id: randomUUID(),
          displayName: 'Disposable Ubuntu website fixture reconnect',
          host: config.host,
          port: config.port,
          username: config.username,
          authenticationMethod: 'key',
        },
        rememberServer: false,
        rememberCredentials: false,
      },
      config.keyPath,
    )
    sessionId = reconnected.id
    const restoredOps = manager.operations(sessionId)
    assert.ok(
      restoredOps.some((o) => o.id === restoreOpId && o.state === 'restored'),
      'Expected persisted job state after reconnect',
    )
    pass('Persisted deployment progress restored across disconnect and reconnect')

    // 7. Real Docker Compose project with persistent data + scoped service update (if Docker daemon is reachable)
    let dockerReady = false
    try {
      await sessions.exec(sessionId, 'sudo -n -- /usr/bin/docker info >/dev/null 2>&1', 15000)
      dockerReady = true
    } catch {
      process.stdout.write('NOTE Docker daemon unavailable on VM; skipping live Compose check.\n')
    }
    if (dockerReady) {
      const composeDir = `${connected.home}/compose-app-${runTag}`
      const composeProject = `vpsapp${runTag}`
      composeProjectCleanup = { dir: composeDir, project: composeProject }
      cleanupPaths.push(composeDir)
      const fs2 = new RemoteFs(sessions.fs(sessionId), [connected.home])
      await fs2.ensureDirectory(`${composeDir}/web`)
      await fs2.ensureDirectory(`${composeDir}/persisted`)
      await fs2.save(`${composeDir}/persisted/record.txt`, 'KEEP_PERSISTENT_DATA\n', null)
      // Tiny self-contained Dockerfile using busybox/python or alpine — check if image pull works
      try {
        await sessions.exec(sessionId, 'sudo -n -- /usr/bin/docker pull busybox:1.36', 120000)
        await fs2.save(
          `${composeDir}/web/Dockerfile`,
          [
            'FROM busybox:1.36',
            'WORKDIR /www',
            'COPY index.html /www/index.html',
            'EXPOSE 8080',
            'CMD ["httpd", "-f", "-p", "8080", "-h", "/www"]',
          ].join('\n') + '\n',
          null,
        )
        await fs2.save(`${composeDir}/web/index.html`, '<h1>Compose v1</h1>\n', null)
        await fs2.save(
          `${composeDir}/compose.yml`,
          [
            'services:',
            '  web:',
            '    build: ./web',
            '    ports:',
            '      - "127.0.0.1:18080:8080"',
            '    volumes:',
            '      - appdata:/srv/data',
            'volumes:',
            '  appdata:',
          ].join('\n') + '\n',
          null,
        )

        const composeDomain = `compose-${runTag}.local`
        const cPubPreview = await manager.preparePublish(sessionId, {
          sourcePath: composeDir,
          name: `Compose App ${runTag}`,
          domain: composeDomain,
          aliases: [],
          strategy: 'compose',
          httpsMode: 'http',
          checkRoute: '/',
          publicIpv4: '203.0.113.10',
          spaRouting: false,
          protectedPaths: ['persisted'],
          healthTimeoutSeconds: 45,
          elevation: 'sudo',
          compose: {
            project: composeProject,
            files: ['compose.yml'],
            services: ['web'],
            proxyService: 'web',
            proxyPort: 18080,
          },
        })
        assert.deepEqual(
          cPubPreview.blocked,
          [],
          `Compose publish blocked: ${cPubPreview.blocked.join('; ')}`,
        )
        cleanupNginx.push({
          available: cPubPreview.routingPlan!.nginxConfigPath,
          enabled: cPubPreview.routingPlan!.nginxEnabledPath,
        })
        cleanupPaths.push(`${connected.home}/.vps-websites-${cPubPreview.websiteId}`)
        const cPubOp = (await manager.deploy(sessionId, cPubPreview.token, true))!
        const cPubRes = await waitJob(cPubOp)
        assert.equal(
          cPubRes.state,
          'completed',
          `Compose publish failed: ${cPubRes.log.join(' | ')}`,
        )

        // Write persistent data inside the named volume and verify update preserves it!
        await sessions.exec(
          sessionId,
          `sudo -n -- /usr/bin/docker compose --project-name ${composeProject} --project-directory ${composeDir} exec -T web sh -c 'echo PERSISTED_MARKER > /srv/data/marker.txt'`,
          20000,
        )
        const cUpdateSrc = `${connected.home}/compose-src-${runTag}`
        cleanupPaths.push(cUpdateSrc)
        await fs2.ensureDirectory(`${cUpdateSrc}/web`)
        await fs2.save(
          `${cUpdateSrc}/compose.yml`,
          (await fs2.text(`${composeDir}/compose.yml`)).content,
          null,
        )
        await fs2.save(
          `${cUpdateSrc}/web/Dockerfile`,
          (await fs2.text(`${composeDir}/web/Dockerfile`)).content,
          null,
        )
        await fs2.save(`${cUpdateSrc}/web/index.html`, '<h1>Compose v2</h1>\n', null)

        const cUpdPreview = await manager.prepare(
          sessionId,
          cPubPreview.websiteId,
          'full',
          { kind: 'remote', path: cUpdateSrc },
          'sudo',
          [],
          undefined,
          ['web'],
        )
        assert.deepEqual(
          cUpdPreview.blocked,
          [],
          `Compose update blocked: ${cUpdPreview.blocked.join('; ')}`,
        )
        const cUpdOp = (await manager.deploy(sessionId, cUpdPreview.token, true))!
        const cUpdRes = await waitJob(cUpdOp)
        assert.equal(
          cUpdRes.state,
          'completed',
          `Compose update failed: ${cUpdRes.log.join(' | ')}`,
        )

        const cOrigin = parseOriginProbeOutput(
          await sessions.exec(sessionId, originProbeCommand(composeDomain, 80, '/', 'http'), 15000),
        )
        assert.ok(cOrigin?.bodyHead.includes('Compose v2'))
        const markerCheck = (
          await sessions.exec(
            sessionId,
            `sudo -n -- /usr/bin/docker compose --project-name ${composeProject} --project-directory ${composeDir} exec -T web cat /srv/data/marker.txt`,
            20000,
          )
        ).trim()
        assert.equal(markerCheck, 'PERSISTED_MARKER')
        assert.equal(
          (await fs2.text(`${composeDir}/persisted/record.txt`)).content,
          'KEEP_PERSISTENT_DATA\n',
        )
        pass(
          'First-time Compose publish + scoped update verified on real Docker with persistent volume intact',
        )
      } catch (dockerErr) {
        throw new Error(
          `Docker Compose live test failed: ${dockerErr instanceof Error ? dockerErr.message : String(dockerErr)}`,
          { cause: dockerErr },
        )
      }
    }

    process.stdout.write(`\n${count} real Ubuntu website deployment checks passed.\n`)
  } finally {
    if (sessionId) {
      const live = sessions.list().find((s) => s.id === sessionId && s.state === 'CONNECTED')
      if (live) {
        if (composeProjectCleanup) {
          await sessions
            .exec(
              sessionId,
              `sudo -n -- /usr/bin/docker compose --project-name ${composeProjectCleanup.project} --project-directory ${composeProjectCleanup.dir} down -v`,
              60000,
            )
            .catch(() => {})
        }
        for (const n of cleanupNginx) {
          await sessions
            .exec(sessionId, nginxRemoveFileCommand(n.enabled, 'sites-enabled', 'sudo'), 15000)
            .catch(() => {})
          await sessions
            .exec(sessionId, nginxRemoveFileCommand(n.available, 'sites-available', 'sudo'), 15000)
            .catch(() => {})
        }
        if (cleanupNginx.length) {
          await sessions.exec(sessionId, nginxTestCommand('sudo'), 15000).catch(() => {})
          await sessions.exec(sessionId, nginxReloadCommand('sudo'), 15000).catch(() => {})
        }
        const cleanupFs = new RemoteFs(sessions.fs(sessionId), [live.home])
        for (const p of cleanupPaths) {
          await cleanupFs.remove(p).catch(() => {})
        }
      }
    }
    sessions.dispose()
    await removeTestDirectory(local, 'vps-website-ubuntu-')
  }
}

void main().catch((error) => {
  process.stderr.write(`FAIL ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
