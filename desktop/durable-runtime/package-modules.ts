import { glob, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { Extension } from '@earendil-works/pi-durable'
import { createJiti } from 'jiti'
import { hasPackageUi } from '../../components/packages/service/index.ts'

export const hostPackages = [
  '@earendil-works/pi-durable',
  '@earendil-works/chord',
  '@earendil-works/pi-ai',
]
const wildcardKey = /\/\*$/
const wildcardTarget = /\/\*.*$/
const extensionFile = /\.(?:[cm]?[jt]s)$/
export type RecordValue = Record<string, unknown> & {
  version?: unknown
  exports?: unknown
  import?: unknown
  default?: unknown
  name?: unknown
  pi?: unknown
  durable?: unknown
  extensions?: unknown
  main?: unknown
}
function record(value: unknown): value is RecordValue {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export async function readDurablePackageManifest(root: string): Promise<RecordValue> {
  try {
    const value: unknown = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'))
    if (!record(value)) throw new Error(`Invalid package.json: ${root}`)
    return value
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      (error.code === 'ENOENT' || error.code === 'ENOTDIR')
    )
      return {}
    throw error
  }
}

/** Resolve public subpaths to host files before Jiti evaluates package code. Native
 * loading preserves the same module identities used by the host's ESM imports. */
function exportTarget(value: unknown): unknown {
  return typeof value === 'string'
    ? value
    : record(value)
      ? (value.import ?? value.default)
      : undefined
}

export async function getDurableHostVersion(): Promise<string> {
  const entry = fileURLToPath(import.meta.resolve('@earendil-works/pi-durable'))
  const metadata = await readDurablePackageManifest(dirname(dirname(entry)))
  if (typeof metadata.version !== 'string')
    throw new Error('Cannot determine host Pi Durable version.')
  return metadata.version
}

async function hostLoader() {
  const alias: Record<string, string> = {}
  const hosts = await Promise.all(
    hostPackages.map(async (name) => {
      const entry = fileURLToPath(import.meta.resolve(name))
      const root = dirname(dirname(entry))
      return { name, entry, root, metadata: await readDurablePackageManifest(root) }
    }),
  )
  for (const { name, entry, root, metadata } of hosts) {
    if (record(metadata.exports)) {
      for (const [subpath, conditions] of Object.entries(metadata.exports)) {
        const target = exportTarget(conditions)
        if (typeof target !== 'string') continue
        const key = subpath === '.' ? name : `${name}/${subpath.slice(2)}`
        alias[key.replace(wildcardKey, '')] = resolve(root, target.replace(wildcardTarget, ''))
      }
    }
    alias[name] = entry
  }
  return {
    hostVersion: await getDurableHostVersion(),
    loader: createJiti(import.meta.url, {
      alias,
      nativeModules: hostPackages,
      interopDefault: false,
      tryNative: false,
      moduleCache: false,
      fsCache: false,
    }),
  }
}

function extension(value: unknown): value is Extension {
  return (
    record(value) &&
    typeof value.name === 'string' &&
    Object.keys(value).every((key) =>
      ['name', 'tools', 'sections', 'hooks', 'wraps', 'tasks'].includes(key),
    )
  )
}

async function configuredEntrypoints(root: string, paths: string[]): Promise<string[]> {
  const include = paths.filter((path) => !path.startsWith('!'))
  const exclude = paths.filter((path) => path.startsWith('!')).map((path) => path.slice(1))
  const matches: string[] = []
  for await (const path of glob(include, { cwd: root, exclude })) {
    const absolute = resolve(root, path)
    if ((await stat(absolute)).isFile()) matches.push(absolute)
  }
  if (matches.length === 0) throw new Error(`No extension files matched pi.extensions in ${root}`)
  return [...new Set(matches)].sort()
}

async function defaultEntrypoints(root: string, target: unknown): Promise<string[]> {
  if (target === undefined && (await hasPackageUi(root))) {
    try {
      await stat(join(root, 'index.js'))
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return []
      throw error
    }
  }
  return [resolve(root, typeof target === 'string' ? target : 'index.js')]
}

async function entrypoints(root: string, metadata: RecordValue): Promise<string[]> {
  if ((await stat(root)).isFile()) return [root]
  const pi = metadata.pi
  if (record(pi) && 'extensions' in pi) {
    if (!(Array.isArray(pi.extensions) && pi.extensions.every((path) => typeof path === 'string')))
      throw new Error(`Invalid pi.extensions in ${root}`)
    return configuredEntrypoints(root, pi.extensions)
  }
  try {
    const entries = await readdir(join(root, 'extensions'), { withFileTypes: true })
    const paths = entries
      .filter((entry) => entry.isFile() && extensionFile.test(entry.name))
      .map((entry) => join(root, 'extensions', entry.name))
      .sort()
    if (paths.length > 0) return paths
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) throw error
  }
  const exports = metadata.exports
  const primary = record(exports) && '.' in exports ? exports['.'] : exports
  const target = exportTarget(primary) ?? metadata.main
  return defaultEntrypoints(root, target)
}

export function exportedExtensions(loaded: RecordValue, path: string, linked = false): Extension[] {
  const candidates = extension(loaded.default)
    ? [loaded.default]
    : [...new Set(Object.values(loaded).filter(extension))]
  if (candidates.length === 0 && !linked)
    throw new Error(`No supported Durable Extension export in ${path}`)
  return candidates
}

export async function loadPackageModules(root: string) {
  const [{ loader }, metadata] = await Promise.all([hostLoader(), readDurablePackageManifest(root)])
  const paths = await entrypoints(root, metadata)
  return Promise.all(
    paths.map(async (path) => ({
      path,
      loaded: await loader.import<RecordValue>(path),
    })),
  )
}

/** Resolve only the descriptor's public ESM export, never a guessed factory file. */
export async function loadComponentModule(root: string, name: string) {
  const { loader } = await hostLoader()
  const url = loader.esmResolve(`${name}/component`, pathToFileURL(join(root, 'package.json')).href)
  const path = await realpath(fileURLToPath(url))
  const inside = relative(await realpath(root), path)
  if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
    throw new Error(`Component export escapes its installed package: ${name}`)
  return loader.import<unknown>(path)
}
