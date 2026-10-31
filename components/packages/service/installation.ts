import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual, promisify } from 'node:util'
import { parseComponentPackage } from '@howaboua/pi-durable-components'
import type { VerifiedComponentPackage } from '@howaboua/pi-durable-components/node'
import type { PackageSource } from './source.ts'

const run = promisify(execFile)

export async function requireBun(): Promise<void> {
  try {
    await run('bun', ['--version'])
  } catch (error) {
    throw new Error(
      'Bun is required to install npm and git packages. Install Bun and ensure it is on PATH.',
      { cause: error },
    )
  }
}

export async function installManaged(
  source: Exclude<PackageSource, { kind: 'local' }>,
  target: string,
): Promise<string> {
  if (source.kind === 'npm') {
    await mkdir(target, { recursive: true })
    await writeFile(
      join(target, 'package.json'),
      JSON.stringify({
        private: true,
        dependencies: { [source.name]: source.spec.slice(source.name.length + 1) || 'latest' },
      }),
    )
    await run('bun', ['install', '--omit=peer'], { cwd: target })
    return join(target, 'node_modules', source.name)
  }
  await run('git', ['clone', '--', source.url, target])
  if (source.ref !== undefined) {
    await run('git', ['fetch', 'origin', source.ref], { cwd: target })
    await run('git', ['checkout', '--detach', 'FETCH_HEAD'], { cwd: target })
  }
  try {
    await stat(join(target, 'package.json'))
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return target
    throw error
  }
  await run('bun', ['install', '--omit=peer'], { cwd: target })
  return target
}

/** Consume the reviewed archive, never resolve the package name a second time. */
export async function installVerifiedArchive(verified: VerifiedComponentPackage, target: string) {
  const digest = createHash('sha256').update(verified.archive).digest('hex')
  if (digest !== verified.source.sha256) throw new Error('Reviewed component bytes changed.')
  await requireBun()
  await mkdir(target, { recursive: true })
  const archiveName = `component-${digest.slice(0, 8)}.tgz`
  await writeFile(join(target, archiveName), verified.archive, { flag: 'wx' })
  await writeFile(
    join(target, 'package.json'),
    JSON.stringify({
      private: true,
      dependencies: { [verified.manifest.name]: `file:./${archiveName}` },
    }),
    { flag: 'wx' },
  )
  // Trust was reviewed before reaching this boundary. This is not a script sandbox.
  await run('bun', ['install', '--omit=peer'], { cwd: target })
  const root = join(target, 'node_modules', verified.manifest.name)
  const manifest = parseComponentPackage(
    JSON.parse(await readFile(join(root, 'package.json'), 'utf8')),
  )
  if (!isDeepStrictEqual(manifest, verified.manifest))
    throw new Error('Installed component metadata differs from the reviewed archive.')
  return root
}
