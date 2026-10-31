import { stat } from 'node:fs/promises'
import { howcodeMetadata, linkedDurablePackages } from '@howaboua/howcode-sdk/node/plugin-metadata'
import type { InstalledPackage } from '../../components/packages/service/index.ts'
import { createPackageIdentity } from './package-identity.ts'
import { hostPackages, readDurablePackageManifest } from './package-modules.ts'

export type DurablePackage = InstalledPackage & { linked?: boolean }
export type PackageActivationOwner = {
  source: string
  revision: string | undefined
  disabled: boolean
  dependencies: DurablePackage[]
}
export async function durablePackageClosure(installed: InstalledPackage[]) {
  const result: DurablePackage[] = []
  const roots = new Map<string, DurablePackage>()
  const identity = createPackageIdentity(hostPackages)
  const fingerprints = new Map<string, string>()
  const add = (item: DurablePackage) => {
    if (item.name) {
      const previous = roots.get(item.name)
      if (previous) {
        if (previous.root === item.root) return previous
        if (
          previous.linked &&
          item.linked &&
          fingerprints.has(previous.root) &&
          fingerprints.get(previous.root) === fingerprints.get(item.root)
        )
          return previous
        throw new Error(
          `Multiple resolved identities for Durable package ${item.name}: ${previous.root} and ${item.root}`,
        )
      }
      roots.set(item.name, item)
    }
    result.push(item)
    return item
  }
  const closures = await Promise.all(
    installed.map(async (owner): Promise<DurablePackage[]> => {
      if (owner.component?.enabled === false) return []
      if ((await stat(owner.root)).isFile()) return [owner]
      const metadata = await readDurablePackageManifest(owner.root)
      const howcode = howcodeMetadata(metadata, owner.root)
      const entries: DurablePackage[] =
        !howcode || metadata.pi !== undefined || metadata.durable !== undefined ? [owner] : []
      if (!howcode) return entries
      const linked = await linkedDurablePackages(owner.root)
      return entries.concat(
        linked.map((dependency) => ({
          ...dependency,
          linked: true,
          kind: owner.kind,
          source: `${owner.source}#${dependency.name}`,
          ...(owner.revision === undefined ? {} : { revision: owner.revision }),
        })),
      )
    }),
  )
  const byName = new Map<string, DurablePackage[]>()
  for (const item of closures.flat()) {
    if (!item.name) continue
    const named = byName.get(item.name) ?? []
    named.push(item)
    byName.set(item.name, named)
  }
  const comparedRoots = new Set(
    [...byName.values()].flatMap((items) =>
      new Set(items.filter((item) => item.linked).map((item) => item.root)).size > 1
        ? items.filter((item) => item.linked).map((item) => item.root)
        : [],
    ),
  )
  await Promise.all(
    [...comparedRoots].map(async (root) => {
      fingerprints.set(root, await identity(root))
    }),
  )
  const owners = installed.map((owner, index): PackageActivationOwner => {
    const closure = closures[index]
    if (!closure) throw new Error(`Missing native dependency closure: ${owner.source}`)
    return {
      source: owner.source,
      revision: owner.revision,
      disabled: owner.component?.enabled === false,
      dependencies: closure.map(add),
    }
  })
  return { packages: result, owners }
}
