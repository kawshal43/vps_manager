import { posix } from 'node:path'
import {
  DEFAULT_RETAINED_ASSET_HOURS,
  isContentHashedAsset,
  isProtected,
} from '../../domain/websites/policy'
import type { FileEntry, RetainedAsset, UpdateMethod } from '../../domain/websites/types'

export interface StaticReleaseValidation {
  entryPage: string
  referencedAssets: string[]
  missingAssets: string[]
  staleCompressed: string[]
  retainedAssets: RetainedAsset[]
}

function normalizeAssetUrl(raw: string, baseHref: string): string | null {
  const trimmed = raw.trim()
  if (
    !trimmed ||
    trimmed.startsWith('#') ||
    trimmed.startsWith('//') ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ||
    trimmed.includes('{{') ||
    trimmed.includes('<%') ||
    trimmed.includes('%PUBLIC_URL%') ||
    trimmed.includes('${')
  )
    return null
  const withoutQuery = trimmed.split(/[?#]/)[0]
  if (!withoutQuery || withoutQuery === '/') return null
  const joined = withoutQuery.startsWith('/')
    ? withoutQuery.slice(1)
    : posix.join(baseHref, withoutQuery)
  const normalized = posix.normalize(joined).replace(/^\/+/, '')
  if (!normalized || normalized.startsWith('..') || normalized === '.') return null
  return normalized
}

export function extractHtmlAssets(html: string): string[] {
  const baseMatch = /<base\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(html)
  const rawBase = baseMatch?.[1] ?? baseMatch?.[2] ?? ''
  const baseHref =
    rawBase && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawBase)
      ? rawBase.replace(/^\/+/, '').replace(/\/+$/, '')
      : ''
  const assets = new Set<string>()
  const tagRegex = /<(script|link|img|source)\b([^>]*)>/gi
  let match: RegExpExecArray | null
  while ((match = tagRegex.exec(html))) {
    const tag = match[1].toLowerCase()
    const attrs = match[2]
    if (tag === 'link') {
      const relMatch = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs)
      const rel = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? '').toLowerCase()
      if (
        rel &&
        ![
          'stylesheet',
          'modulepreload',
          'preload',
          'icon',
          'shortcut icon',
          'apple-touch-icon',
          'manifest',
        ].some((allowed) => rel.includes(allowed))
      )
        continue
    }
    const attrName = tag === 'link' ? 'href' : 'src'
    const attrRegex = new RegExp(`\\b${attrName}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, 'i')
    const valMatch = attrRegex.exec(attrs)
    const raw = valMatch?.[1] ?? valMatch?.[2]
    if (!raw) continue
    const normalized = normalizeAssetUrl(raw, baseHref)
    if (normalized) assets.add(normalized)
  }
  return [...assets].sort()
}

export function detectStaleCompressed(
  currentFiles: FileEntry[],
  incomingFiles: FileEntry[],
  assembledFiles: FileEntry[],
  method: UpdateMethod,
): string[] {
  const assembledMap = new Map(assembledFiles.map((f) => [f.path, f]))
  const currentMap = new Map(currentFiles.map((f) => [f.path, f]))
  const incomingMap = new Map(incomingFiles.map((f) => [f.path, f]))
  const stale = new Set<string>()
  for (const file of assembledFiles) {
    for (const suffix of ['.gz', '.br']) {
      const sidecar = file.path + suffix
      if (!assembledMap.has(sidecar)) continue
      if (method === 'partial') {
        const baseUpdated =
          incomingMap.has(file.path) &&
          currentMap.get(file.path)?.hash !== incomingMap.get(file.path)?.hash
        if (baseUpdated && !incomingMap.has(sidecar)) {
          stale.add(
            `${sidecar} (precompressed version would become stale because ${file.path} changed without updating ${sidecar})`,
          )
        }
      }
    }
    if (file.path.endsWith('.gz') || file.path.endsWith('.br')) {
      const base = file.path.replace(/\.(?:gz|br)$/, '')
      if (!assembledMap.has(base)) {
        stale.add(`${file.path} (precompressed file has no matching uncompressed asset ${base})`)
      }
    }
  }
  return [...stale].sort()
}

export function selectRetainedHashedAssets(
  currentFiles: FileEntry[],
  assembledFiles: FileEntry[],
  previousRetained: RetainedAsset[] = [],
  windowHours = DEFAULT_RETAINED_ASSET_HOURS,
  now = Date.now(),
): RetainedAsset[] {
  if (windowHours <= 0) return []
  const nextPaths = new Set(assembledFiles.map((f) => f.path))
  const retained = new Map<string, RetainedAsset>()
  for (const prev of previousRetained) {
    if (
      !nextPaths.has(prev.path) &&
      !isProtected(prev.path) &&
      isContentHashedAsset(prev.path) &&
      Date.parse(prev.expiresAt) > now
    ) {
      retained.set(prev.path, prev)
    }
  }
  const expiresAt = new Date(now + windowHours * 3600_000).toISOString()
  for (const file of currentFiles) {
    if (!nextPaths.has(file.path) && !retained.has(file.path) && isContentHashedAsset(file.path)) {
      retained.set(file.path, {
        path: file.path,
        hash: file.hash,
        size: file.size,
        mode: file.mode,
        expiresAt,
      })
    }
  }
  return [...retained.values()].sort((a, b) => a.path.localeCompare(b.path)).slice(0, 500)
}

export function validateStaticReleaseSet(
  entryHtml: string,
  currentFiles: FileEntry[],
  incomingFiles: FileEntry[],
  assembledFiles: FileEntry[],
  method: UpdateMethod,
  previousRetained: RetainedAsset[] = [],
  retainHours = DEFAULT_RETAINED_ASSET_HOURS,
): StaticReleaseValidation {
  const assembledPaths = new Set(assembledFiles.map((f) => f.path))
  const referencedAssets = extractHtmlAssets(entryHtml)
  const missingAssets = referencedAssets.filter((asset) => {
    if (assembledPaths.has(asset)) return false
    // Also allow directory index references like /docs/ -> docs/index.html
    if (assembledPaths.has(posix.join(asset, 'index.html'))) return false
    return true
  })
  const staleCompressed = detectStaleCompressed(currentFiles, incomingFiles, assembledFiles, method)
  const retainedAssets =
    method === 'full'
      ? selectRetainedHashedAssets(currentFiles, assembledFiles, previousRetained, retainHours)
      : []
  return {
    entryPage: 'index.html',
    referencedAssets,
    missingAssets,
    staleCompressed,
    retainedAssets,
  }
}
