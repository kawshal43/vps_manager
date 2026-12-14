import { posix } from 'node:path'
import { randomUUID } from 'node:crypto'
import { AppError } from '../../domain/errors/app-error'
import type {
  WebsiteInput,
  WebsiteRecord,
  UpdateMethod,
  Elevation,
} from '../../domain/websites/types'
import type { Manifest, ProjectIO } from '../../infrastructure/websites/project-io'
import { sftpCall } from '../../infrastructure/sftp/remote-fs'
import { composeAction } from '../../infrastructure/commands/websites'
import type { SessionManager } from '../connection/session-manager'

export interface Activation {
  sessionId: string
  record: WebsiteRecord
  release: string
  originalBackup: string
  override?: string
  elevation: Elevation
  io: ProjectIO
  sessions: SessionManager
  selectedServices?: string[]
  firstPublish?: boolean
}
export interface RollbackContext {
  sessionId: string
  record: WebsiteRecord
  previousRelease?: string
  previousOverride?: string
  originalBackup?: string
  expectedCurrentRelease: string
  elevation: Elevation
  io: ProjectIO
  sessions: SessionManager
  selectedServices?: string[]
  firstPublish?: boolean
}
export interface WebsiteDeploymentAdapter {
  id: 'compose' | 'static'
  activationMayPartiallySucceed: boolean
  supportsAutoRollback: boolean
  sourceBlockers(current: Manifest, incoming: Manifest, method: UpdateMethod): string[]
  activate(context: Activation): Promise<void>
  rollback(context: RollbackContext): Promise<boolean>
}
const composeAdapter: WebsiteDeploymentAdapter = {
  id: 'compose',
  activationMayPartiallySucceed: true,
  supportsAutoRollback: false,
  sourceBlockers: () => [],
  activate: ({
    sessions,
    sessionId,
    record,
    elevation,
    override,
    selectedServices,
    firstPublish,
  }) =>
    sessions
      .exec(
        sessionId,
        composeAction(
          record.config,
          elevation,
          firstPublish ? 'first-publish-up' : 'activate',
          override,
          selectedServices,
        ),
        5 * 60000,
      )
      .then(() => {}),
  rollback: async ({ sessions, sessionId, record, elevation, selectedServices, firstPublish }) => {
    if (!firstPublish) return false
    await sessions.exec(
      sessionId,
      composeAction(record.config, elevation, 'remove-services', undefined, selectedServices),
      2 * 60000,
    )
    return true
  },
}
const staticAdapter: WebsiteDeploymentAdapter = {
  id: 'static',
  activationMayPartiallySucceed: false,
  supportsAutoRollback: true,
  sourceBlockers: (current, incoming, method) => {
    const blocked: string[] = []
    if (current.skipped.some((p) => !/(?:^|\/)(?:\.git|node_modules)$/.test(p)))
      blocked.push(
        'This document root contains protected data. Static activation is blocked to avoid hiding or replacing it.',
      )
    if (
      [...current.files, ...incoming.files].some((f) =>
        /(?:^|\/)(?:package\.json|pom\.xml|composer\.json|gradlew)$|\.php$/i.test(f.path),
      )
    )
      blocked.push(
        'Deploy prebuilt static assets only. This directory contains an application runtime.',
      )
    if (
      !(method === 'full' ? incoming.files : [...incoming.files, ...current.files]).some(
        (f) => f.path === 'index.html',
      )
    )
      blocked.push('A static release must contain index.html at its root.')
    return blocked
  },
  activate: async ({ sessionId, record, release, originalBackup, io, firstPublish }) => {
    const fs = io.fs(sessionId),
      path = record.config.projectPath,
      temp = posix.join(posix.dirname(path), `.vps-link-${randomUUID()}`)
    const existing = await fs.exists(path)
    if (firstPublish && !existing) {
      await fs.ensureDirectory(posix.dirname(path))
      await sftpCall<void>((cb) => fs.sftp.symlink(release, temp, (e) => cb(e, undefined)))
      try {
        await sftpCall<void>((cb) => fs.sftp.rename(temp, path, (e) => cb(e, undefined)))
      } catch (error) {
        await sftpCall<void>((cb) => fs.sftp.unlink(temp, (e) => cb(e, undefined))).catch(() => {})
        throw error
      }
      return
    }
    const stat = existing ?? (await fs.lstat(path))
    if (
      record.activeRelease
        ? !stat.isSymbolicLink() || (await fs.realpath(path)) !== record.activeRelease
        : !stat.isDirectory() || stat.isSymbolicLink()
    )
      throw new AppError('FILE_CONFLICT', 'The document root changed before activation.')
    await sftpCall<void>((cb) => fs.sftp.symlink(release, temp, (e) => cb(e, undefined)))
    if (record.activeRelease) {
      try {
        await sftpCall<void>((cb) =>
          fs.sftp.ext_openssh_rename(temp, path, (e) => cb(e, undefined)),
        )
      } catch (error) {
        await sftpCall<void>((cb) => fs.sftp.unlink(temp, (e) => cb(e, undefined))).catch(() => {})
        throw error
      }
    } else {
      await fs.rename(path, originalBackup)
      try {
        await sftpCall<void>((cb) => fs.sftp.rename(temp, path, (e) => cb(e, undefined)))
      } catch (error) {
        await fs.rename(originalBackup, path)
        throw error
      }
    }
  },
  rollback: async ({
    sessionId,
    record,
    previousRelease,
    originalBackup,
    expectedCurrentRelease,
    io,
    firstPublish,
  }) => {
    const fs = io.fs(sessionId)
    const path = record.config.projectPath
    const current = await fs.exists(path)
    if (!current || !current.isSymbolicLink()) return false
    const resolved = await fs.realpath(path).catch(() => '')
    if (resolved !== expectedCurrentRelease) return false
    if (firstPublish) {
      await sftpCall<void>((cb) => fs.sftp.unlink(path, (e) => cb(e, undefined)))
      return true
    }
    if (previousRelease) {
      const temp = posix.join(posix.dirname(path), `.vps-link-${randomUUID()}`)
      await sftpCall<void>((cb) => fs.sftp.symlink(previousRelease, temp, (e) => cb(e, undefined)))
      await sftpCall<void>((cb) => fs.sftp.ext_openssh_rename(temp, path, (e) => cb(e, undefined)))
      return true
    }
    if (originalBackup && (await fs.exists(originalBackup))) {
      await sftpCall<void>((cb) => fs.sftp.unlink(path, (e) => cb(e, undefined)))
      await fs.rename(originalBackup, path)
      return true
    }
    return false
  },
}
export const websiteAdapters: Record<'compose' | 'static', WebsiteDeploymentAdapter> = {
  compose: composeAdapter,
  static: staticAdapter,
}
export function websiteAdapter(config: WebsiteInput): WebsiteDeploymentAdapter {
  if (config.strategy === 'manual')
    throw new AppError(
      'UNSUPPORTED_OPERATION',
      'This runtime supports inspection only. Use a Compose or static mapping for managed updates.',
    )
  return websiteAdapters[config.strategy]
}
