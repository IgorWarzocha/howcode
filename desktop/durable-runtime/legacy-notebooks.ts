import type { Extension, Harness } from '@earendil-works/pi-durable'
import type { NotebookStoragePolicy } from '@howaboua/howcode-sdk/notebook-storage'
import type { RecordValue } from './package-modules.ts'

export interface NotebookAdapter {
  extension: Extension
  bind(harness: Harness): void
  close(): Promise<void>
  maintainStorage?: () => Promise<void>
}
type NotebookFactory = (options: {
  stateDirectory: string
  native: { environmentId: string }
  shell: { backend: unknown }
  cancelTask: Harness['abortTask']
  getStoragePolicy: () => NotebookStoragePolicy
}) => NotebookAdapter

export function createNotebook(
  loaded: RecordValue,
  options: {
    stateDirectory: string
    environmentId: string
    getNotebookStoragePolicy: () => NotebookStoragePolicy
  },
  cancelTask: Harness['abortTask'],
): NotebookAdapter {
  const { createNotebookMode, createNodeShellBackend } = loaded
  if (typeof createNotebookMode !== 'function' || typeof createNodeShellBackend !== 'function')
    throw new Error('Notebook package lacks its public factories.')
  return (createNotebookMode as NotebookFactory)({
    stateDirectory: options.stateDirectory,
    native: { environmentId: options.environmentId },
    shell: { backend: createNodeShellBackend({ environmentId: options.environmentId }) },
    cancelTask,
    getStoragePolicy: options.getNotebookStoragePolicy,
  })
}

export async function closeNotebooks(notebooks: NotebookAdapter[]) {
  const results = await Promise.allSettled(notebooks.map((notebook) => notebook.close()))
  const errors = results
    .filter((result) => result.status === 'rejected')
    .map((result) => result.reason)
  if (errors.length > 0) throw new AggregateError(errors, 'Failed to close installed packages.')
}
