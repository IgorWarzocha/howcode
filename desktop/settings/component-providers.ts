import type { MutableModels, Provider } from '@earendil-works/pi-ai/models'

/** Owns only component registrations; configured and builtin providers are reserved. */
export class ComponentProviders {
  private owner: { models: MutableModels; reserved: Set<string> } | undefined
  private providers = new Map<string, Provider>()

  attach(models: MutableModels): void {
    const reserved = new Set(models.getProviders().map((provider) => provider.id))
    this.assertAvailable(this.providers, reserved)
    for (const provider of this.providers.values()) models.setProvider(provider)
    this.owner = { models, reserved }
  }

  validate(providers: readonly Provider[]): () => void {
    const staged = new Map<string, Provider>()
    for (const provider of providers) {
      if (!provider.id.trim()) throw new Error('Component provider ID must not be empty.')
      if (staged.has(provider.id))
        throw new Error(`Duplicate component provider ID: ${provider.id}`)
      staged.set(provider.id, provider)
    }
    this.assertAvailable(staged, this.requireOwner().reserved)

    return () => {
      const { models, reserved } = this.requireOwner()
      // Directory changes can replace the configured catalogue between staging and publication.
      this.assertAvailable(staged, reserved)
      for (const id of this.providers.keys()) models.deleteProvider(id)
      for (const provider of staged.values()) models.setProvider(provider)
      this.providers = staged
    }
  }

  private requireOwner() {
    if (!this.owner) throw new Error('Component providers require initialized models.')
    return this.owner
  }

  private assertAvailable(providers: ReadonlyMap<string, Provider>, reserved: ReadonlySet<string>) {
    for (const [id, provider] of providers) {
      if (provider.id !== id) throw new Error(`Component provider ID changed after staging: ${id}`)
      if (reserved.has(id))
        throw new Error(`Component provider conflicts with a builtin or configured provider: ${id}`)
    }
  }
}
