import { isAbsolute, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Models } from '@earendil-works/pi-ai'
import { resolvePackageRoot } from '@howaboua/howcode-sdk/node/plugin-metadata'
import type { NotebookStoragePolicy } from '@howaboua/howcode-sdk/notebook-storage'
import {
  ComponentCapabilities,
  type ComponentCompatibility,
  type ComponentDescriptor,
  modelsCapability,
  networkCapability,
  nodeExecutionCapability,
  stateCapability,
  storagePolicyCapability,
} from '@howaboua/pi-durable-components'
import { hostPackages, readDurablePackageManifest } from './package-modules.ts'

const supported = [
  modelsCapability.id,
  networkCapability.id,
  nodeExecutionCapability.id,
  stateCapability.id,
  storagePolicyCapability.id,
]

/** Actual runtime peers, not the versions requested by a component's manifest. */
export async function componentCompatibility(): Promise<ComponentCompatibility> {
  const from = fileURLToPath(new URL('.', import.meta.url))
  const peers = await Promise.all(
    [...hostPackages, '@modelcontextprotocol/sdk'].map(async (name) => {
      const root = await resolvePackageRoot(name, from)
      const manifest = await readDurablePackageManifest(root)
      if (typeof manifest.version !== 'string')
        throw new Error(`Cannot determine host runtime version: ${name}`)
      return [name, manifest.version] as const
    }),
  )
  return { runtime: 'node', peers: Object.fromEntries(peers), capabilities: new Set(supported) }
}

function namespaceDirectory(directory: string, namespace: string) {
  if (!namespace || isAbsolute(namespace)) throw new Error('Invalid component state namespace.')
  const root = resolve(directory)
  const target = resolve(root, namespace)
  const path = relative(root, target)
  if (!path || path === '..' || path.startsWith(`..${sep}`) || isAbsolute(path))
    throw new Error('Component state namespace must be inside the application data directory.')
  return target
}

/** Trusted native grants. These are explicit authorities, not a Node sandbox. */
export function componentCapabilities(
  descriptor: ComponentDescriptor,
  host: {
    directory: string
    environmentId: string
    models: Models
    stateNamespaces: Set<string>
    getNotebookStoragePolicy: () => NotebookStoragePolicy
  },
) {
  const capabilities = new ComponentCapabilities()
  const requested = new Set(descriptor.requires)
  if (requested.has(modelsCapability.id)) capabilities.provide(modelsCapability, host.models)
  if (requested.has(stateCapability.id))
    capabilities.provide(stateCapability, {
      directory: (namespace) => {
        const directory = namespaceDirectory(host.directory, namespace)
        host.stateNamespaces.add(namespace)
        return directory
      },
    })
  if (requested.has(stateCapability.id) || requested.has(storagePolicyCapability.id))
    capabilities.provide(storagePolicyCapability, {
      policy(namespace) {
        if (namespace !== 'notebook')
          throw new Error(`No storage policy is available for namespace: ${namespace}`)
        return host.getNotebookStoragePolicy()
      },
    })
  if (requested.has(networkCapability.id))
    capabilities.provide(networkCapability, {
      fetch: globalThis.fetch,
      nativeSockets: { environmentId: host.environmentId },
    })
  if (requested.has(nodeExecutionCapability.id)) {
    const { ComSpec: commandShell, SHELL: posixShell } = process.env
    capabilities.provide(nodeExecutionCapability, {
      environmentId: host.environmentId,
      env: { ...process.env },
      defaultShell:
        process.platform === 'win32' ? (commandShell ?? 'cmd.exe') : (posixShell ?? '/bin/sh'),
    })
  }
  return capabilities
}
