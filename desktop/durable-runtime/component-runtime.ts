import type { Context } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Models } from '@earendil-works/pi-ai'
import type { ConversationId } from '@earendil-works/pi-durable'
import type { NotebookStoragePolicy } from '@howaboua/howcode-sdk/notebook-storage'
import {
  type ComponentPackage,
  type PreparedComponents,
  parseComponentPackage,
  prepareComponents,
} from '@howaboua/pi-durable-components'
import { componentCapabilities, componentCompatibility } from './component-grants.ts'
import { loadComponentModule, readDurablePackageManifest } from './package-modules.ts'

export type InstalledComponentRuntime = {
  manifest: ComponentPackage
  prepared: PreparedComponents
  stateNamespaces: ReadonlySet<string>
}

/** Metadata admission precedes all descriptor module evaluation. */
export async function prepareInstalledComponent(
  root: string,
  host: {
    directory: string
    environmentId: string
    models: Models
    getNotebookStoragePolicy: () => NotebookStoragePolicy
  },
  whenIdle: (context: Context) => Promise<void>,
): Promise<InstalledComponentRuntime | undefined> {
  const metadata = await readDurablePackageManifest(root)
  if (metadata.durable === undefined) return undefined
  const manifest = parseComponentPackage(metadata)
  const stateNamespaces = new Set<string>()
  const prepared = await prepareComponents(
    [{ manifest, load: () => loadComponentModule(root, manifest.name) }],
    {
      capabilities: componentCapabilities(manifest.durable, { ...host, stateNamespaces }),
      compatibility: await componentCompatibility(),
      whenIdle,
    },
    BACKGROUND_CONTEXT,
  )
  if (prepared.skipped.length > 0) {
    await prepared.discardUnbound(BACKGROUND_CONTEXT)
    throw new Error(
      `${manifest.name}: ${prepared.skipped.flatMap((item) => item.reasons).join('; ')}`,
    )
  }
  return { manifest, prepared, stateNamespaces }
}

/** Sessions own individual generations; selection alternatives cross those owners. */
export function assertComponentSelection(
  components: readonly InstalledComponentRuntime[],
  names: readonly string[],
) {
  const selected = new Set(names)
  const groups = new Map<string, string>()
  for (const { manifest, prepared } of components) {
    const ownNames = prepared.extensions
      .map((extension) => extension.name)
      .filter((name) => selected.has(name))
    prepared.assertSelection(ownNames)
    const group = manifest.durable.selectionGroup
    if (!group || ownNames.length === 0) continue
    const previous = groups.get(group)
    if (previous)
      throw new Error(`Select one component from group ${group}: ${previous} and ${manifest.name}`)
    groups.set(group, manifest.name)
  }
}

export function componentAdmission(
  components: readonly InstalledComponentRuntime[],
  names: readonly string[],
) {
  assertComponentSelection(components, names)
  const selected = new Set(names)
  const admissions = components.flatMap(({ prepared }) => {
    const ownNames = prepared.extensions
      .map((extension) => extension.name)
      .filter((name) => selected.has(name))
    if (ownNames.length === 0) return []
    const admission = prepared.admissionFor(ownNames)
    return admission ? [admission] : []
  })
  if (admissions.length > 1) throw new Error('Multiple selected component admission handlers.')
  return admissions[0]
}

/** Receipt ownership survives selection changes and retained generation retirement. */
export async function rejoinComponentInput(
  components: readonly InstalledComponentRuntime[],
  conversationId: ConversationId,
  requestId: string,
  context: Context,
) {
  for (const { prepared } of components) {
    if (
      prepared.status === 'prepared' ||
      prepared.status === 'closed' ||
      prepared.status === 'bind-failed'
    )
      continue
    const admission = prepared.admissionFor(prepared.extensions.map((extension) => extension.name))
    const input = await admission?.rejoin?.(conversationId, requestId, context)
    if (input) return input
  }
  return undefined
}
