import {
  defineExtension,
  type Extension,
  GenerationTask,
  hook,
  type RegistryReader,
} from '@earendil-works/pi-durable'
import { installedPluginGeneration } from '../plugins/runtime.ts'
import { validateComponentProviders } from '../settings/models.ts'
import { createDesktopExtensionRegistry } from './extension-composition.ts'
import { loadInstalledPackages, type PackageLoadOptions } from './packages.ts'

/** Failed resource cleanup must keep acquisition closed, not masquerade as retryable idle. */
export class PackageCleanupError extends AggregateError {}

/** Live, atomically published package registry and generation-boundary failure policy. */
export async function openLiveExtensions(
  options: PackageLoadOptions,
  host: readonly Extension[] = [],
) {
  const packages = await loadInstalledPackages(options)
  let failure: { error: unknown } | undefined
  try {
    await packages.refresh()
    const reload = defineExtension({
      name: 'howcode.package-reload',
      hooks: [
        hook(GenerationTask, {
          async afterTools() {
            // Durable reports hook exceptions instead of failing generation.
            // The live Models adapter also enforces this boundary's failure.
            await refresh()
          },
        }),
      ],
    })
    let current = createDesktopExtensionRegistry(packages.extensions, [reload, ...host])
    validateComponentProviders(packages.providers)()
    let pluginGeneration = installedPluginGeneration()
    const listeners = new Set<() => void>()
    const registry: RegistryReader = {
      snapshot: () => current.snapshot(),
      subscribe(listener) {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      },
    }
    async function refresh() {
      try {
        const packagesChanged = await packages.refresh((installed, providers) => {
          const next = createDesktopExtensionRegistry(installed, [reload, ...host])
          const publishProviders = validateComponentProviders(providers)
          return () => {
            publishProviders()
            current = next
            for (const listener of listeners) listener()
          }
        })
        if (packagesChanged === undefined) return
        if (!packagesChanged && pluginGeneration !== installedPluginGeneration()) {
          current = createDesktopExtensionRegistry(packages.extensions, [reload, ...host])
          for (const listener of listeners) listener()
        }
        pluginGeneration = installedPluginGeneration()
        failure = undefined
      } catch (error) {
        failure = { error }
        throw error
      }
    }
    return {
      packages,
      registry,
      refresh,
      assertReady() {
        if (failure !== undefined) throw failure.error
      },
    }
  } catch (error) {
    try {
      await packages.closeBeforeHarness()
      await packages.close()
    } catch (cleanup) {
      throw new PackageCleanupError([error, cleanup], 'Package startup and cleanup failed.')
    }
    throw error
  }
}
