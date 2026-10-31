import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context'
import type { Extension } from '@earendil-works/pi-durable'
import type { PreparedComponents } from '@howaboua/pi-durable-components'
import type { InstalledComponentRuntime } from './component-runtime.ts'
import { closeNotebooks, type NotebookAdapter } from './legacy-notebooks.ts'
import type { DurablePackage } from './package-closure.ts'

export interface LoadedPackage {
  installed: DurablePackage
  extensions: Extension[]
  notebooks: NotebookAdapter[]
  component?: InstalledComponentRuntime
}

export const packageComponents = (packages: readonly LoadedPackage[]) =>
  packages.flatMap((item) => (item.component ? [item.component] : []))

const notebookComponents = (packages: readonly LoadedPackage[]) =>
  packageComponents(packages).filter((item) => item.stateNamespaces.has('notebook'))

export const hasNotebookStorage = (packages: readonly LoadedPackage[]) =>
  packages.some((item) => item.notebooks.length > 0) || notebookComponents(packages).length > 0

/** Failed candidates own no registry slots. Bound candidates remain retained until shutdown. */
export async function discardUnboundPackages(packages: readonly LoadedPackage[]) {
  for (const { prepared } of packageComponents(packages)) {
    if (prepared.status === 'prepared') await prepared.discardUnbound(BACKGROUND_CONTEXT)
  }
  await closeNotebooks(packages.flatMap((item) => item.notebooks))
}

/** Only idle cleanup may run on removal; native retained resources survive until Harness close. */
export async function retirePackageResources(packages: readonly LoadedPackage[]) {
  for (const { prepared } of packageComponents(packages)) {
    if (prepared.status === 'bound' || prepared.status === 'retiring')
      await prepared.retire(BACKGROUND_CONTEXT)
    else if (prepared.status === 'prepared') await prepared.discardUnbound(BACKGROUND_CONTEXT)
  }
}

/** Maintenance spans every writer generation, not just currently visible components. */
export async function maintainPackageStorage(packages: readonly LoadedPackage[]) {
  if (!hasNotebookStorage(packages)) throw new Error('Notebook is not installed.')
  for (const { prepared } of notebookComponents(packages)) {
    if (prepared.instances.some(({ instance }) => !instance.maintain))
      throw new Error('A loaded Notebook state owner has no storage maintenance contract.')
  }
  const maintainers = packages
    .flatMap((item) => item.notebooks)
    .map((notebook) => {
      if (typeof notebook.maintainStorage !== 'function')
        throw new Error(
          'An older Notebook generation is still loaded. Update Notebook and let the backend reload before applying storage changes.',
        )
      return notebook.maintainStorage.bind(notebook)
    })
  const outcomes = await Promise.allSettled([
    ...maintainers.map((maintain) => maintain()),
    ...packageComponents(packages).map(({ prepared }) => prepared.maintain(BACKGROUND_CONTEXT)),
  ])
  const failures = outcomes
    .filter((outcome) => outcome.status === 'rejected')
    .map((outcome) => outcome.reason)
  if (failures.length > 0)
    throw new AggregateError(failures, 'Notebook storage maintenance failed.', {
      cause: failures[0],
    })
}

export async function closePackageResources(
  packages: readonly LoadedPackage[],
  failed: readonly PreparedComponents[],
  phase: 'before' | 'after',
) {
  const prepared = [...packageComponents(packages).map((item) => item.prepared), ...failed]
  for (const component of prepared) {
    if (component.status === 'prepared') await component.discardUnbound(BACKGROUND_CONTEXT)
    else if (phase === 'before') await component.closeBeforeHarness(BACKGROUND_CONTEXT)
    else await component.closeAfterHarness(BACKGROUND_CONTEXT)
  }
  if (phase === 'after') await closeNotebooks(packages.flatMap((item) => item.notebooks))
}
