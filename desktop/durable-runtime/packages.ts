import type { Context } from '@earendil-works/chord'
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Provider } from '@earendil-works/pi-ai/models'
import {
  type ConversationId,
  createRegistry,
  type Extension,
  type Harness,
  type Storage,
} from '@earendil-works/pi-durable'
import type { NotebookStoragePolicy } from '@howaboua/howcode-sdk/notebook-storage'
import { ComponentPreparationError, type PreparedComponents } from '@howaboua/pi-durable-components'
import { createPackageManager } from '../../components/packages/service/index.ts'
import { getDurableModels } from '../settings/models.ts'
import {
  assertComponentSelection,
  componentAdmission,
  prepareInstalledComponent,
  rejoinComponentInput,
} from './component-runtime.ts'
import { closeNotebooks, createNotebook } from './legacy-notebooks.ts'
import { packagesAreIdle } from './package-activity.ts'
import {
  type DurablePackage,
  durablePackageClosure,
  type PackageActivationOwner,
} from './package-closure.ts'
import { exportedExtensions, getDurableHostVersion, loadPackageModules } from './package-modules.ts'

import {
  closePackageResources,
  packageComponents as components,
  discardUnboundPackages,
  hasNotebookStorage,
  type LoadedPackage,
  maintainPackageStorage,
  retirePackageResources,
} from './package-resources.ts'

export interface PackageLoadOptions {
  directory: string
  cwd: string
  stateDirectory: string
  environmentId: string
  getNotebookStoragePolicy: () => NotebookStoragePolicy
  withAdmissionClosed: <T>(operation: () => Promise<T>) => Promise<T>
  hasPendingInputs: () => boolean
}

type PreparePublication = (extensions: Extension[], providers: Provider[]) => () => void

/** Incremental package generations. Retired resources stay alive until shutdown:
 * yielded notebook cells and old task phases may still own their definitions. */
export async function loadInstalledPackages(options: PackageLoadOptions) {
  const manager = createPackageManager({ ...options, hostVersion: await getDurableHostVersion() })
  let active: LoadedPackage[] = []
  let owners: PackageActivationOwner[] = []
  const retained: LoadedPackage[] = []
  const failedPreparations: PreparedComponents[] = []
  let harness: Harness | undefined
  let storage: Storage | undefined
  const models = await getDurableModels()
  let queue: Promise<unknown> = Promise.resolve()
  let closed = false
  const idle = async () =>
    (await packagesAreIdle(harness, BACKGROUND_CONTEXT)) && !options.hasPendingInputs()
  const cancelTask: Harness['abortTask'] = (id, context) => {
    if (!harness) throw new Error('Notebook runtime is not bound.')
    return harness.abortTask(id, context)
  }
  const allExtensions = (packages: LoadedPackage[]) => packages.flatMap((item) => item.extensions)
  const providers = (packages: LoadedPackage[]) =>
    components(packages).flatMap((item) => [...item.prepared.providers])
  const busyNotebooks = async () => {
    const tasks = harness ? (await harness.inspect(BACKGROUND_CONTEXT)).tasks : []
    return active.filter(
      (item) =>
        item.notebooks.length > 0 &&
        item.extensions.some((candidate) =>
          candidate.tasks?.some((definition) =>
            tasks.some((task) => task.record.kind === definition.definition.name),
          ),
        ),
    )
  }
  const load = async (installed: DurablePackage): Promise<LoadedPackage> => {
    const item: LoadedPackage = { installed, extensions: [], notebooks: [] }
    try {
      const component = await prepareInstalledComponent(
        installed.root,
        { ...options, models },
        async (context) => {
          if (!(await packagesAreIdle(harness, context)) || options.hasPendingInputs())
            throw new Error('Component retirement is waiting for admitted work to settle.')
        },
      )
      if (component) {
        item.component = component
        item.extensions = [...component.prepared.extensions]
        return item
      }
      const modules = await loadPackageModules(installed.root)
      for (const { path, loaded } of modules) {
        if (installed.name === '@howaboua/pi-durable-notebook') {
          const notebook = createNotebook(loaded, options, cancelTask)
          item.notebooks.push(notebook)
          item.extensions.push(notebook.extension)
          if (harness) notebook.bind(harness)
        } else item.extensions.push(...exportedExtensions(loaded, path, installed.linked))
      }
      return item
    } catch (error) {
      if (error instanceof ComponentPreparationError) {
        // Failed cleanup remains owned until shutdown; never lose its acquired resources.
        failedPreparations.push(error.prepared)
      }
      await closeNotebooks(item.notebooks)
      throw error
    }
  }
  const buildNext = async (installed: DurablePackage[], created: LoadedPackage[]) => {
    const busy = new Set(await busyNotebooks())
    const next: LoadedPackage[] = []
    for (const source of installed) {
      const previous = active.find(
        (candidate) =>
          candidate.installed.source === source.source &&
          (busy.has(candidate) ||
            (candidate.installed.root === source.root &&
              candidate.installed.revision === source.revision)),
      )
      const item = previous ?? (await load(source))
      if (!previous) created.push(item)
      next.push(item)
    }
    return next
  }
  const preserveBusy = (next: LoadedPackage[], busy: LoadedPackage[]) => {
    for (const item of busy) {
      const index = next.findIndex(
        (candidate) => candidate.installed.source === item.installed.source,
      )
      if (index === -1) next.splice(Math.min(active.indexOf(item), next.length), 0, item)
      else next[index] = item
    }
  }
  const validate = (candidates: Extension[]) => {
    const validation = createRegistry()
    const names = new Set<string>()
    for (const candidate of candidates) {
      if (names.has(candidate.name))
        throw new Error(`Duplicate installed extension: ${candidate.name}`)
      names.add(candidate.name)
      validation.install(candidate)
    }
  }
  const bindCreated = async (created: LoadedPackage[]) => {
    if (!(harness && storage)) return
    for (const item of created)
      await item.component?.prepared.bind({ harness, storage }, BACKGROUND_CONTEXT)
  }
  const discardCreated = async (created: LoadedPackage[], error: unknown) => {
    retained.push(...created)
    try {
      await discardUnboundPackages(created)
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], 'Package reload and cleanup failed.')
    }
    throw error
  }
  const publishGeneration = (
    next: LoadedPackage[],
    created: LoadedPackage[],
    nextOwners: PackageActivationOwner[],
    publish: () => void,
  ) => {
    publish()
    const selected = new Set(next)
    retained.push(...active.filter((item) => !selected.has(item)))
    retained.push(...created.filter((item) => !selected.has(item)))
    active = next
    owners = nextOwners
  }
  const admitGeneration = async (
    resolved: Awaited<ReturnType<typeof durablePackageClosure>>,
    created: LoadedPackage[],
    preparePublication: PreparePublication,
  ) => {
    // Construction is sequential so every partial candidate has an explicit cleanup owner.
    const next = await buildNext(resolved.packages, created)
    if (!(await idle())) {
      await discardUnboundPackages(created)
      return undefined
    }
    preserveBusy(next, await busyNotebooks())
    if (next.length === active.length && next.every((item, index) => item === active[index])) {
      retained.push(...created)
      owners = resolved.owners
      return false
    }
    const extensions = allExtensions(next)
    validate(extensions)
    const publish = preparePublication(extensions, providers(next))
    await bindCreated(created)
    if (!(await idle())) {
      retained.push(...created)
      return undefined
    }
    // Registry and Models are validated before binding, then published synchronously.
    publishGeneration(next, created, resolved.owners, publish)
    return true
  }
  const refreshGeneration = async (preparePublication: PreparePublication) => {
    if (closed) throw new Error('Installed packages are closed.')
    if (!(await idle())) return undefined
    const resolved = await durablePackageClosure(await manager.resolve())
    const created: LoadedPackage[] = []
    let changed: boolean | undefined
    try {
      changed = await admitGeneration(resolved, created, preparePublication)
    } catch (error) {
      return discardCreated(created, error)
    }
    if (changed !== undefined) await retirePackageResources(retained)
    return changed
  }
  const refresh = (
    preparePublication: PreparePublication = () => () => {
      /* Initial load has no host registry yet. */
    },
  ) => {
    const result = queue
      .catch(() => undefined)
      .then(() => options.withAdmissionClosed(() => refreshGeneration(preparePublication)))
    queue = result
    return result
  }
  return {
    get extensions() {
      return allExtensions(active)
    },
    get providers() {
      return providers(active)
    },
    defaultExclusions: () =>
      active.filter((item) => item.installed.component).flatMap((item) => item.extensions),
    assertSelection: (names: readonly string[]) =>
      assertComponentSelection(components(active), names),
    admissionFor: (names: readonly string[]) => componentAdmission(components(active), names),
    rejoinInput: (conversationId: ConversationId, requestId: string, context: Context) =>
      rejoinComponentInput(
        components([...active, ...retained]),
        conversationId,
        requestId,
        context,
      ),
    requiresBoardSelectionMigration: () => manager.requiresBoardSelectionMigration(),
    /** Exact inventory owners whose complete native closure reached this registry generation. */
    activeInventory() {
      return owners.flatMap((owner) => {
        if (owner.revision === undefined || owner.disabled) return []
        const ready = owner.dependencies.every((dependency) =>
          active.some(
            ({ installed }) =>
              installed.source === dependency.source &&
              installed.root === dependency.root &&
              installed.revision === dependency.revision,
          ),
        )
        return ready ? [{ source: owner.source, revision: owner.revision }] : []
      })
    },
    refresh,
    notebookStorage: {
      available: () => hasNotebookStorage([...active, ...retained]),
      maintainStorage() {
        const result = queue
          .catch(() => undefined)
          .then(async () => {
            if (closed) throw new Error('Installed packages are closed.')
            await maintainPackageStorage([...active, ...retained])
          })
        queue = result
        return result
      },
    },
    async closeBeforeHarness() {
      closed = true
      await queue.catch(() => undefined)
      await closePackageResources([...active, ...retained], failedPreparations, 'before')
    },
    async close() {
      closed = true
      await queue.catch(() => undefined)
      await closePackageResources([...active, ...retained], failedPreparations, 'after')
    },
    async bind(runtime: Harness, runtimeStorage: Storage) {
      harness = runtime
      storage = runtimeStorage
      for (const item of active) for (const notebook of item.notebooks) notebook.bind(runtime)
      for (const item of components(active))
        await item.prepared.bind({ harness, storage }, BACKGROUND_CONTEXT)
    },
  }
}
