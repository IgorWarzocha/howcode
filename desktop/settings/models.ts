import path from 'node:path'
import type { Models } from '@earendil-works/pi-ai'
import type { MutableModels, Provider } from '@earendil-works/pi-ai/models'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import type { ComposerModel } from '../../shared/desktop-contracts.ts'
import { ComponentProviders } from './component-providers.ts'
import { FileCredentialStore } from './credentials.ts'
import { liveModels } from './live-models.ts'
import { getAgentDirectory } from './paths.ts'
import { applyProviderConfiguration } from './provider-config.ts'

let current: { directory: string; models: MutableModels } | undefined
let acquisition = Promise.resolve()
const componentProviders = new ComponentProviders()
const sharedModels = liveModels(() => {
  if (!current) throw new Error('Model access is unavailable.')
  return current.models
})

export async function getDurableModels(): Promise<Models> {
  const pending = acquisition.then(async () => {
    const directory = getAgentDirectory()
    if (current?.directory !== directory) {
      const models = builtinModels({
        credentials: new FileCredentialStore(path.join(directory, 'auth.json')),
      })
      await applyProviderConfiguration(models, directory)
      componentProviders.attach(models)
      current = { directory, models }
    }
  })
  // Failed configuration remains retryable without allowing concurrent owners.
  acquisition = pending.catch(() => undefined)
  await pending
  return sharedModels
}

/** Validate without mutation, then publish synchronously alongside the component registry. */
export function validateComponentProviders(providers: readonly Provider[]): () => void {
  return componentProviders.validate(providers)
}

export async function getComposerModels(): Promise<ComposerModel[]> {
  const models = await getDurableModels()
  return (await models.getAvailable()).map((model) => ({
    provider: model.provider,
    id: model.id,
    name: model.name,
    reasoning: Boolean(model.reasoning),
    input: [...model.input],
  }))
}
