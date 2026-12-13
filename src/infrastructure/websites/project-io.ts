import { createHash } from 'node:crypto'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, readdir, mkdir, mkdtemp, realpath, rm, statfs, readFile } from 'node:fs/promises'
import { join, resolve, sep, posix, basename } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import * as yauzl from 'yauzl'
import type { SessionManager } from '../../application/connection/session-manager'
import { RemoteFs, sftpCall } from '../sftp/remote-fs'
import { AppError } from '../../domain/errors/app-error'
import { validateWindowsName } from '../../domain/filesystem/policy'
import {
  childPath,
  detectCaseCollisions,
  isProtected,
  isReleaseMarker,
  isTransferTempFile,
  MAX_BYTES,
  MAX_FILES,
} from '../../domain/websites/policy'
import {
  relativeWebsitePath,
  type ExcludedEntry,
  type FileEntry,
} from '../../domain/websites/types'

export interface ProjectSource {
  kind: 'local' | 'remote'
  root: string
  temporary?: string
  excluded?: ExcludedEntry[]
}
export interface Manifest {
  files: FileEntry[]
  skipped: string[]
  excluded: ExcludedEntry[]
  tempFiles: string[]
  caseCollisions: string[]
  bytes: number
}
async function streamHash(source: Readable): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of source) hash.update(chunk)
  return hash.digest('hex')
}
export async function cleanSource(path?: string): Promise<void> {
  if (!path) return
  const safe = resolve(path)
  if (
    !safe.startsWith(resolve(tmpdir()) + sep) ||
    !basename(safe).startsWith('vps-websites-source-')
  )
    throw new AppError(
      'INVALID_PATH',
      'Refusing to remove a directory outside the source staging area.',
    )
  await rm(safe, { recursive: true, force: true })
}
export async function unzipSource(path: string): Promise<ProjectSource> {
  const directory = await mkdtemp(join(tmpdir(), 'vps-websites-source-'))
  try {
    const space = await statfs(directory),
      available = Number(space.bavail) * Number(space.bsize) - 50 * 1024 ** 2
    const zip = await new Promise<yauzl.ZipFile>((resolve, reject) =>
      yauzl.open(path, { lazyEntries: true, validateEntrySizes: true }, (error, value) =>
        error ? reject(error) : resolve(value!),
      ),
    )
    let count = 0,
      bytes = 0
    const seen = new Set<string>()
    const spellings = new Map<string, string>()
    const rawExcluded: ExcludedEntry[] = []
    const topLevels = new Set<string>()
    await new Promise<void>((resolveZip, reject) => {
      let failed = false
      const fail = (error: unknown) => {
        if (!failed) {
          failed = true
          zip.close()
          reject(error)
        }
      }
      zip.on('error', fail)
      zip.on('end', () => resolveZip())
      zip.on('entry', (entry: yauzl.Entry) => {
        void (async () => {
          const name = entry.fileName.replace(/\/$/, '')
          relativeWebsitePath.parse(name)
          name.split('/').forEach(validateWindowsName)
          const mode = (entry.externalFileAttributes >>> 16) & 0xffff
          const type = mode & 0o170000
          if (
            (type && type !== 0o100000 && type !== 0o040000) ||
            ++count > MAX_FILES ||
            (bytes += entry.uncompressedSize) > Math.min(MAX_BYTES, available)
          )
            throw new AppError(
              'UNSUPPORTED_OPERATION',
              'ZIP files must contain regular files/directories within the 10,000-entry / 2 GiB limit and fit available temporary storage.',
            )
          if (seen.has(name.toLowerCase()))
            throw new AppError('INVALID_PATH', 'ZIP contains duplicate or case-colliding paths.')
          seen.add(name.toLowerCase())
          const parts = name.split('/')
          topLevels.add(parts[0])
          for (let i = 1; i <= parts.length; i++) {
            const prefix = parts.slice(0, i).join('/'),
              key = prefix.toLowerCase(),
              previous = spellings.get(key)
            if (previous && previous !== prefix)
              throw new AppError('INVALID_PATH', 'ZIP contains case-colliding directory paths.')
            spellings.set(key, prefix)
          }
          if (isTransferTempFile(name)) {
            rawExcluded.push({ path: name, reason: 'temp_transfer' })
          } else if (isProtected(name)) {
            rawExcluded.push({ path: name, reason: 'protected' })
          } else {
            const destination = resolve(directory, ...name.split('/'))
            if (!destination.startsWith(resolve(directory) + sep))
              throw new AppError('INVALID_PATH', 'ZIP entry escaped its staging folder.')
            if (entry.fileName.endsWith('/')) await mkdir(destination, { recursive: true })
            else {
              await mkdir(resolve(destination, '..'), { recursive: true })
              const source = await new Promise<Readable>((res, rej) =>
                zip.openReadStream(entry, (error, stream) => (error ? rej(error) : res(stream!))),
              )
              await pipeline(source, createWriteStream(destination, { flags: 'wx', mode: 0o600 }))
            }
          }
          if (!failed) zip.readEntry()
        })().catch(fail)
      })
      zip.readEntry()
    })
    const roots = await readdir(directory)
    const unwrappedPrefix =
      roots.length === 1 &&
      topLevels.size === 1 &&
      topLevels.has(roots[0]) &&
      (await lstat(join(directory, roots[0]))).isDirectory()
        ? roots[0]
        : undefined
    const root = unwrappedPrefix ? join(directory, unwrappedPrefix) : directory
    const excluded: ExcludedEntry[] = rawExcluded
      .map((item) => {
        if (unwrappedPrefix && item.path.startsWith(unwrappedPrefix + '/')) {
          return { ...item, path: item.path.slice(unwrappedPrefix.length + 1) }
        }
        return item
      })
      .filter((item) => item.path.length > 0)
    return { kind: 'local', root, temporary: directory, excluded }
  } catch (error) {
    await cleanSource(directory)
    throw error
  }
}

export interface CopyCallbacks {
  onBytes?: (bytes: number) => void
  onFileVerified?: (completed: number, total: number, path: string) => void
  onRetry?: (verifiedCount: number, totalCount: number, attempt: number, path: string) => void
}

export class ProjectIO {
  constructor(private sessions: SessionManager) {}
  fs(sessionId: string): RemoteFs {
    return new RemoteFs(this.sessions.fs(sessionId), [this.sessions.get(sessionId).info.home])
  }
  async manifest(
    sessionId: string,
    source: ProjectSource,
    protectedPaths: string[],
    signal?: AbortSignal,
  ): Promise<Manifest> {
    const files: FileEntry[] = []
    const excluded: ExcludedEntry[] = [...(source.excluded ?? [])]
    const skippedSet = new Set<string>(
      excluded.filter((e) => e.reason === 'protected').map((e) => e.path),
    )
    const tempFiles: string[] = excluded
      .filter((e) => e.reason === 'temp_transfer')
      .map((e) => e.path)
    let bytes = 0,
      count = 0
    const remote = source.kind === 'remote' ? this.fs(sessionId) : undefined
    const canonical = remote ? await remote.realpath(source.root) : await realpath(source.root)
    if (remote ? canonical !== source.root : (await lstat(source.root)).isSymbolicLink())
      throw new AppError(
        'INVALID_PATH',
        'Select a canonical directory, not a symbolic link or junction.',
      )
    if (!remote) source.root = canonical
    const walk = async (relative: string, depth: number): Promise<void> => {
      signal?.throwIfAborted()
      if (++count > MAX_FILES || depth > 64)
        throw new AppError(
          'UNSUPPORTED_OPERATION',
          'Source exceeds 10,000 entries or 64 directory levels.',
        )
      if (relative && isReleaseMarker(relative)) {
        return
      }
      if (relative && isTransferTempFile(relative)) {
        tempFiles.push(relative)
        excluded.push({ path: relative, reason: 'temp_transfer' })
        return
      }
      if (relative && isProtected(relative, protectedPaths)) {
        skippedSet.add(relative)
        excluded.push({ path: relative, reason: 'protected' })
        return
      }
      const path = relative
        ? remote
          ? childPath(source.root, relative)
          : join(source.root, ...relative.split('/'))
        : source.root
      const attrs = remote ? await remote.lstat(path) : await lstat(path)
      if (attrs.isSymbolicLink())
        throw new AppError(
          'INVALID_PATH',
          'Source contains a symbolic link or junction. Select regular source files.',
        )
      if (attrs.isDirectory()) {
        const actual = remote ? await remote.realpath(path) : await realpath(path)
        if (
          remote ? actual !== path : resolve(actual).toLowerCase() !== resolve(path).toLowerCase()
        )
          throw new AppError('INVALID_PATH', 'A source parent became a symbolic link.')
        const names = remote
          ? (await remote.list(path)).entries.map((e) => e.name)
          : await readdir(path)
        for (const name of names.sort())
          await walk(relative ? `${relative}/${name}` : name, depth + 1)
      } else if (attrs.isFile()) {
        if ((bytes += attrs.size) > MAX_BYTES)
          throw new AppError('UNSUPPORTED_OPERATION', 'Source exceeds the 2 GiB deployment limit.')
        const hash = await streamHash(
          remote ? remote.readStream(path, signal) : createReadStream(path, { signal }),
        )
        files.push({ path: relative, hash, size: attrs.size, mode: attrs.mode & 0o777 })
      } else
        throw new AppError('UNSUPPORTED_OPERATION', 'Source contains a device or special file.')
    }
    await walk('', 0)
    const caseCollisions = detectCaseCollisions(files.map((f) => f.path))
    return {
      files,
      skipped: [...skippedSet].sort(),
      excluded,
      tempFiles: [...new Set(tempFiles)].sort(),
      caseCollisions,
      bytes,
    }
  }
  async readText(
    sessionId: string,
    source: ProjectSource,
    relative: string,
    maxBytes = 2 * 1024 * 1024,
  ): Promise<string> {
    if (source.kind === 'remote') {
      const fs = this.fs(sessionId)
      const path = childPath(source.root, relative)
      return (await fs.text(path)).content
    }
    const path = join(source.root, ...relative.split('/'))
    const attrs = await lstat(path)
    if (!attrs.isFile() || attrs.size > maxBytes)
      throw new AppError('UNSUPPORTED_OPERATION', 'Entry file cannot be inspected as text.')
    return readFile(path, 'utf8')
  }
  async copy(
    sessionId: string,
    source: ProjectSource,
    files: FileEntry[],
    destination: string,
    signal: AbortSignal,
    progress: ((bytes: number) => void) | CopyCallbacks,
    maxRetries = 2,
  ): Promise<void> {
    const callbacks: CopyCallbacks =
      typeof progress === 'function' ? { onBytes: progress } : progress
    const fs = this.fs(sessionId)
    let verifiedCount = 0
    for (const file of files) {
      signal.throwIfAborted()
      let attempt = 0
      for (;;) {
        try {
          await this.copySingle(fs, source, file, destination, signal, callbacks.onBytes)
          verifiedCount++
          callbacks.onFileVerified?.(verifiedCount, files.length, file.path)
          break
        } catch (error) {
          const retryable =
            !signal.aborted &&
            error instanceof AppError &&
            (error.code === 'TRANSFER_INTERRUPTED' || error.code === 'OPERATION_TIMEOUT')
          if (!retryable || attempt >= maxRetries) throw error
          attempt++
          callbacks.onRetry?.(verifiedCount, files.length, attempt, file.path)
        }
      }
    }
  }
  private async copySingle(
    fs: RemoteFs,
    source: ProjectSource,
    file: FileEntry,
    destination: string,
    signal: AbortSignal,
    onBytes?: (bytes: number) => void,
  ): Promise<void> {
    const target = childPath(destination, file.path)
    await fs.ensureDirectory(posix.dirname(target))
    const path =
      source.kind === 'remote'
        ? childPath(source.root, file.path)
        : join(source.root, ...file.path.split('/'))
    const attrs = source.kind === 'remote' ? await fs.lstat(path) : await lstat(path)
    if (!attrs.isFile() || attrs.isSymbolicLink() || attrs.size !== file.size)
      throw new AppError('FILE_CONFLICT', 'The source changed after preview.')
    const actual = source.kind === 'remote' ? await fs.realpath(path) : await realpath(path)
    if (
      source.kind === 'remote'
        ? actual !== path
        : resolve(actual).toLowerCase() !== resolve(path).toLowerCase()
    )
      throw new AppError('INVALID_PATH', 'A source parent became a symbolic link before upload.')
    const input =
      source.kind === 'remote' ? fs.readStream(path, signal) : createReadStream(path, { signal })
    const hash = createHash('sha256')
    const verify = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        hash.update(chunk)
        onBytes?.(chunk.length)
        callback(null, chunk)
      },
    })
    input.on('error', (error) => verify.destroy(error))
    const expected = await fs.exists(target)
    try {
      await fs.writeAtomic(
        target,
        input.pipe(verify),
        file.size,
        expected
          ? {
              size: expected.size,
              mode: expected.mode,
              uid: expected.uid,
              gid: expected.gid,
              mtime: expected.mtime,
            }
          : null,
        signal,
      )
    } finally {
      input.destroy()
    }
    if (
      hash.digest('hex') !== file.hash ||
      (await streamHash(fs.readStream(target, signal))) !== file.hash
    )
      throw new AppError(
        'TRANSFER_INTERRUPTED',
        'Source or uploaded content failed SHA-256 verification. Activation was stopped.',
      )
    await sftpCall<void>(
      (cb) => fs.sftp.chmod(target, file.mode & 0o755 || 0o644, (e) => cb(e, undefined)),
      signal,
    )
  }
  async writeJson(sessionId: string, path: string, value: unknown): Promise<void> {
    const buffer = Buffer.from(JSON.stringify(value, null, 2))
    const fs = this.fs(sessionId)
    const existing = await fs.exists(path)
    await fs.writeAtomic(
      path,
      Readable.from([buffer]),
      buffer.length,
      existing
        ? {
            size: existing.size,
            mode: existing.mode,
            uid: existing.uid,
            gid: existing.gid,
            mtime: existing.mtime,
          }
        : null,
    )
  }
  async writeText(sessionId: string, path: string, value: string, mode = 0o644): Promise<void> {
    const buffer = Buffer.from(value, 'utf8')
    const fs = this.fs(sessionId)
    const existing = await fs.exists(path)
    await fs.writeAtomic(
      path,
      Readable.from([buffer]),
      buffer.length,
      existing
        ? {
            size: existing.size,
            mode: existing.mode,
            uid: existing.uid,
            gid: existing.gid,
            mtime: existing.mtime,
          }
        : null,
    )
    await sftpCall<void>((cb) => fs.sftp.chmod(path, mode, (e) => cb(e, undefined)))
  }
}
