import { AppError } from '../../domain/errors/app-error'
import { hash } from '../../domain/websites/policy'
import type { Elevation, HttpsMode, ManagedNginx } from '../../domain/websites/types'
import {
  certInspectCommand,
  certbotIssueCommand,
  nginxEnableSiteCommand,
  nginxReadFileCommand,
  nginxReloadCommand,
  nginxRemoveFileCommand,
  nginxTestCommand,
  nginxWriteConfigCommand,
} from '../../infrastructure/commands/websites'
import {
  detectNginxDomainConflicts,
  detectNginxTestWarnings,
  nginxManagedPaths,
  renderNginxSiteConfig,
  verifyManagedNginxOwnership,
  type NginxSiteRenderOptions,
} from '../../infrastructure/websites/nginx'
import { parseCertificateOutput } from '../../infrastructure/websites/readiness'
import type { SessionManager } from '../connection/session-manager'
import type { WebsiteDiscovery } from './discovery'

export interface NginxApplyResult {
  managed: ManagedNginx
  configContent: string
  previousContent?: string
  createdNew: boolean
}

export class NginxPublisher {
  private queues = new Map<string, Promise<unknown>>()

  constructor(
    private sessions: SessionManager,
    private discovery: WebsiteDiscovery,
  ) {}

  private serverKey(sessionId: string): string {
    const p = this.sessions.get(sessionId).info.profile
    return `${p.host.toLowerCase()}:${p.port}`
  }

  serialize<T>(sessionId: string, task: () => Promise<T>): Promise<T> {
    const key = this.serverKey(sessionId)
    const previous = this.queues.get(key) ?? Promise.resolve()
    const next = previous.catch(() => {}).then(task)
    this.queues.set(key, next)
    void next.finally(() => {
      if (this.queues.get(key) === next) this.queues.delete(key)
    })
    return next
  }

  async testConfig(
    sessionId: string,
    elevation: Elevation,
  ): Promise<{ ok: boolean; output: string; warnings: string[] }> {
    try {
      const output = await this.sessions.exec(sessionId, nginxTestCommand(elevation), 20000)
      const warnings = detectNginxTestWarnings(output)
      return { ok: warnings.length === 0, output, warnings }
    } catch (error) {
      return {
        ok: false,
        output: error instanceof Error ? error.message : 'Nginx configuration test failed.',
        warnings: [],
      }
    }
  }

  async applySite(options: {
    sessionId: string
    elevation: Elevation
    websiteId: string
    jobId: string
    domain: string
    aliases: string[]
    httpsMode: HttpsMode
    certificatePath?: string
    certificateKeyPath?: string
    acmeWebroot?: string
    staticRoot?: string
    spaRouting?: boolean
    proxyTarget?: string
    existingManaged?: ManagedNginx
    onLog?: (msg: string) => void
  }): Promise<NginxApplyResult> {
    return this.serialize(options.sessionId, async () => {
      const { sessionId, elevation, websiteId, jobId } = options
      const paths = options.existingManaged
        ? {
            availablePath: options.existingManaged.availablePath,
            enabledPath: options.existingManaged.enabledPath,
          }
        : nginxManagedPaths(options.domain, websiteId)

      // 1. Verify baseline Nginx configuration before making any changes.
      const baseline = await this.testConfig(sessionId, elevation)
      if (!baseline.ok) {
        throw new AppError(
          'SERVICE_ERROR',
          `Nginx already has an invalid configuration before publishing (${baseline.warnings[0] || baseline.output}). Fix the existing Nginx configuration first.`,
        )
      }

      // 2. Verify no unmanaged domain/alias conflicts in effective Nginx configuration.
      const sites = await this.discovery.nginxSites(sessionId, elevation)
      const conflicts = detectNginxDomainConflicts(
        sites,
        options.domain,
        options.aliases,
        paths.availablePath,
        websiteId,
      )
      if (conflicts.length) {
        throw new AppError('FILE_CONFLICT', conflicts[0].message, conflicts[0].action)
      }

      // 3. If a file already exists at the managed path, verify app ownership before touching it.
      let previousContent: string | undefined
      let createdNew = true
      try {
        const existing = await this.sessions.exec(
          sessionId,
          nginxReadFileCommand(paths.availablePath, elevation),
          10000,
        )
        if (existing) {
          if (
            !verifyManagedNginxOwnership(existing, websiteId, options.existingManaged?.contentHash)
          ) {
            throw new AppError(
              'FILE_CONFLICT',
              `Nginx config ${paths.availablePath} was modified outside VPS Manager. Inspect it before publishing.`,
            )
          }
          previousContent = existing
          createdNew = false
        }
      } catch (error) {
        if (error instanceof AppError && error.code === 'FILE_CONFLICT') throw error
        /* File does not exist yet — safe to create new app-owned site config. */
      }

      const renderOptions: NginxSiteRenderOptions = {
        websiteId,
        jobId,
        domain: options.domain,
        aliases: options.aliases,
        httpsMode: options.httpsMode,
        certificatePath: options.certificatePath,
        certificateKeyPath: options.certificateKeyPath,
        acmeWebroot: options.acmeWebroot,
        staticRoot: options.staticRoot,
        spaRouting: options.spaRouting,
        proxyTarget: options.proxyTarget,
      }
      const configContent = renderNginxSiteConfig(renderOptions)
      const contentHash = hash(configContent)

      // 4. Write candidate config and enable symlink.
      options.onLog?.(`Writing Nginx site configuration ${paths.availablePath}.`)
      await this.sessions.exec(
        sessionId,
        nginxWriteConfigCommand(paths.availablePath, configContent, elevation),
        20000,
      )
      await this.sessions.exec(
        sessionId,
        nginxEnableSiteCommand(paths.availablePath, paths.enabledPath, elevation),
        20000,
      )

      // 5. Validate effective Nginx configuration with the candidate route in place before reloading.
      const candidateTest = await this.testConfig(sessionId, elevation)
      if (!candidateTest.ok) {
        options.onLog?.(
          'Candidate Nginx configuration failed validation; reverting app-owned routing changes.',
        )
        await this.rollbackUnlocked({
          sessionId,
          elevation,
          websiteId,
          availablePath: paths.availablePath,
          enabledPath: paths.enabledPath,
          expectedHash: contentHash,
          previousContent,
          createdNew,
        })
        throw new AppError(
          'SERVICE_ERROR',
          candidateTest.warnings.length
            ? `Nginx reported a domain conflict: ${candidateTest.warnings[0]}. App-owned Nginx changes were reverted.`
            : 'Nginx configuration validation failed for the new site. App-owned Nginx changes were reverted.',
        )
      }

      // 6. Reload Nginx cleanly.
      try {
        await this.sessions.exec(sessionId, nginxReloadCommand(elevation), 30000)
      } catch {
        options.onLog?.('Nginx reload failed; reverting app-owned routing changes.')
        await this.rollbackUnlocked({
          sessionId,
          elevation,
          websiteId,
          availablePath: paths.availablePath,
          enabledPath: paths.enabledPath,
          expectedHash: contentHash,
          previousContent,
          createdNew,
        })
        throw new AppError(
          'SERVICE_ERROR',
          'Nginx reload failed after writing site configuration. App-owned changes were reverted and checked.',
        )
      }

      return {
        managed: {
          availablePath: paths.availablePath,
          enabledPath: paths.enabledPath,
          contentHash,
          ownedByApp: true,
        },
        configContent,
        previousContent,
        createdNew,
      }
    })
  }

  async rollbackSite(options: {
    sessionId: string
    elevation: Elevation
    websiteId: string
    availablePath: string
    enabledPath: string
    expectedHash: string
    previousContent?: string
    createdNew: boolean
  }): Promise<{ reverted: boolean; configValid: boolean }> {
    return this.serialize(options.sessionId, () => this.rollbackUnlocked(options))
  }

  private async rollbackUnlocked(options: {
    sessionId: string
    elevation: Elevation
    websiteId: string
    availablePath: string
    enabledPath: string
    expectedHash: string
    previousContent?: string
    createdNew: boolean
  }): Promise<{ reverted: boolean; configValid: boolean }> {
    const {
      sessionId,
      elevation,
      websiteId,
      availablePath,
      enabledPath,
      expectedHash,
      previousContent,
      createdNew,
    } = options
    try {
      const current = await this.sessions.exec(
        sessionId,
        nginxReadFileCommand(availablePath, elevation),
        10000,
      )
      if (!verifyManagedNginxOwnership(current, websiteId, expectedHash)) {
        return { reverted: false, configValid: false }
      }
    } catch {
      return { reverted: false, configValid: false }
    }

    if (createdNew) {
      await this.sessions.exec(
        sessionId,
        nginxRemoveFileCommand(enabledPath, 'sites-enabled', elevation),
        15000,
      )
      await this.sessions.exec(
        sessionId,
        nginxRemoveFileCommand(availablePath, 'sites-available', elevation),
        15000,
      )
    } else if (previousContent !== undefined) {
      await this.sessions.exec(
        sessionId,
        nginxWriteConfigCommand(availablePath, previousContent, elevation),
        15000,
      )
    }
    const postCheck = await this.testConfig(sessionId, elevation)
    if (postCheck.ok) {
      await this.sessions.exec(sessionId, nginxReloadCommand(elevation), 20000).catch(() => {})
    }
    return { reverted: true, configValid: postCheck.ok }
  }

  async issueAcmeAndUpgrade(options: {
    sessionId: string
    elevation: Elevation
    websiteId: string
    jobId: string
    domain: string
    aliases: string[]
    webroot: string
    email?: string
    staticRoot?: string
    spaRouting?: boolean
    proxyTarget?: string
    existingManaged: ManagedNginx
    onLog?: (msg: string) => void
  }): Promise<{
    certificatePath: string
    certificateKeyPath: string
    managed: ManagedNginx
    issuer?: string
    expires?: string
  }> {
    const { sessionId, elevation, domain, aliases, webroot, email } = options
    options.onLog?.(
      `Requesting TLS certificate via Certbot webroot for ${[domain, ...aliases].join(', ')}.`,
    )
    await this.sessions.exec(
      sessionId,
      certbotIssueCommand(domain, aliases, webroot, email, elevation),
      180000,
    )
    const certificatePath = `/etc/letsencrypt/live/${domain}/fullchain.pem`
    const certificateKeyPath = `/etc/letsencrypt/live/${domain}/privkey.pem`
    const certOut = await this.sessions.exec(
      sessionId,
      certInspectCommand(certificatePath, elevation),
      15000,
    )
    const parsed = parseCertificateOutput(certOut, [domain, ...aliases])
    if (parsed.expired || !parsed.coversDomains) {
      throw new AppError(
        'SERVICE_ERROR',
        'Issued certificate did not validate for the configured domain and aliases.',
      )
    }
    const applied = await this.applySite({
      sessionId,
      elevation,
      websiteId: options.websiteId,
      jobId: options.jobId,
      domain,
      aliases,
      httpsMode: 'acme',
      certificatePath,
      certificateKeyPath,
      acmeWebroot: webroot,
      staticRoot: options.staticRoot,
      spaRouting: options.spaRouting,
      proxyTarget: options.proxyTarget,
      existingManaged: options.existingManaged,
      onLog: options.onLog,
    })
    return {
      certificatePath,
      certificateKeyPath,
      managed: applied.managed,
      issuer: parsed.issuer,
      expires: parsed.expires,
    }
  }
}
