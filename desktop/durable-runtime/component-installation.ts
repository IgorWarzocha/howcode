import { randomUUID } from 'node:crypto'
import { stat } from 'node:fs/promises'
import type { MarketplaceHost, MarketplaceInstalled } from '@howaboua/howcode-sdk/marketplace-host'
import { linkedDurablePackages } from '@howaboua/howcode-sdk/node/plugin-metadata'
import { checkComponentCompatibility } from '@howaboua/pi-durable-components'
import {
  inspectRegistryComponent,
  type VerifiedComponentPackage,
} from '@howaboua/pi-durable-components/node'
import {
  componentMutationScope,
  type InstalledPackage,
  type PackageManager,
} from '../../components/packages/service/index.ts'
import type { PackageOperationReceipt } from '../../shared/package-operation-contracts.ts'
import { componentCompatibility } from './component-grants.ts'

type Activation = readonly { source: string; revision: string }[]
type Preview = { token: string; verified: VerifiedComponentPackage }
const sourceLabels = { npm: 'npm', git: 'Git', local: 'Local' }

function requireCommitted(receipt: PackageOperationReceipt) {
  if (receipt.outcome === 'failed' || receipt.outcome === 'interrupted')
    throw new Error(receipt.error)
  if (receipt.outcome !== 'committed')
    throw new Error(`Component operation is ${receipt.outcome}. Retry the same request.`)
}

async function collisionReasons(manager: PackageManager, name: string) {
  const reasons = await Promise.all(
    (await manager.list()).map(async (installed) => {
      if (installed.name === name)
        return installed.component
          ? []
          : ['This package has a direct installation. Manage its original source in Components.']
      if (
        (await stat(installed.root)).isDirectory() &&
        (await linkedDurablePackages(installed.root)).some((dependency) => dependency.name === name)
      )
        return [
          'This package is supplied by an installed component. Manage its original source in Components.',
        ]
      return []
    }),
  )
  return reasons.flat()
}

async function reviewReasons(manager: PackageManager, verified: VerifiedComponentPackage) {
  const compatibility = checkComponentCompatibility(
    verified.manifest,
    await componentCompatibility(),
  )
  return [
    ...(compatibility.status === 'unsupported' ? compatibility.reasons : []),
    ...(await collisionReasons(manager, verified.manifest.name)),
  ]
}

function installedStatus(
  installed: InstalledPackage,
  active: Activation,
  failure: string | undefined,
): MarketplaceInstalled['activation'] {
  if (failure) return { status: 'failed', reason: failure }
  if (installed.component && !installed.component.enabled)
    return active.some((item) => item.source === installed.source)
      ? { status: 'pending', reason: 'Waiting for active work before disabling this component.' }
      : { status: 'inactive' }
  if (
    active.some((item) => item.source === installed.source && item.revision === installed.revision)
  )
    return { status: 'active' }
  return { status: 'pending', reason: 'Waiting for the native runtime to admit this installation.' }
}

/** Trusted archive review and receipt rejoin; installation still belongs to the package manager. */
export function createMarketplaceHost(
  manager: PackageManager,
  readActivation: () => Promise<Activation>,
): MarketplaceHost {
  // A fresh review supersedes the previous review of that package. Nothing is persisted
  // here: receipts outlive these archives, including across service restarts.
  const previews = new Map<string, Preview>()

  async function previous(
    requestId: string,
    kind: 'install' | 'enable' | 'disable',
    identity: { token: string } | { source: string },
  ) {
    if (!requestId) throw new Error('A component request ID is required.')
    const receipt = (await manager.operations()).find(
      (operation) =>
        operation.callerScope === componentMutationScope && operation.requestId === requestId,
    )
    if (!receipt) return false
    if (
      receipt.kind !== kind ||
      ('token' in identity
        ? receipt.approvedToken !== identity.token
        : receipt.source !== identity.source)
    )
      throw new Error('This request ID belongs to another component operation.')
    requireCommitted(receipt)
    return true
  }

  async function reviewedMutation(
    kind: 'install' | 'enable',
    input: { token: string; trust: true; requestId: string },
  ) {
    if (input.trust !== true)
      throw new Error('Explicit trust is required to run native component code.')
    // A lost response must rejoin its durable receipt even if its review was consumed,
    // superseded, or lost with the previous service process.
    if (await previous(input.requestId, kind, input)) return
    const preview = [...previews.values()].find((item) => item.token === input.token)
    if (!preview) throw new Error('This component review is no longer available. Review it again.')
    const reasons = await reviewReasons(manager, preview.verified)
    if (reasons.length > 0) throw new Error(reasons.join('\n'))
    const request = {
      verified: preview.verified,
      approvedToken: preview.token,
      requestId: input.requestId,
    }
    const receipt =
      kind === 'install'
        ? await manager.installVerified(request)
        : await manager.setComponentEnabled({ ...request, kind })
    requireCommitted(receipt)
    if (previews.get(preview.verified.manifest.name) === preview)
      previews.delete(preview.verified.manifest.name)
  }

  return {
    async inventory() {
      const installed = await manager.list()
      let active: Activation = []
      let failure: string | undefined
      try {
        active = await readActivation()
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error)
      }
      return installed.flatMap((item): MarketplaceInstalled[] => {
        if (!(item.name && item.version)) return []
        return [
          {
            name: item.name,
            version: item.version,
            source: item.component ? 'Marketplace' : sourceLabels[item.kind],
            managed: Boolean(item.component),
            enabled: item.component?.enabled ?? true,
            activation: installedStatus(item, active, failure),
          },
        ]
      })
    },
    async preflight(input) {
      const verified = await inspectRegistryComponent(
        { ...input, description: '' },
        { fetch: globalThis.fetch },
      )
      const reasons = await reviewReasons(manager, verified)
      const token = randomUUID()
      previews.set(verified.manifest.name, { token, verified })
      return { token, package: verified.manifest, integrity: verified.source.integrity, reasons }
    },
    install: (input) => reviewedMutation('install', input),
    enable: (input) => reviewedMutation('enable', input),
    async disable(input) {
      const source = `npm:${input.package}@${input.version}`
      if (await previous(input.requestId, 'disable', { source })) return
      requireCommitted(
        await manager.setComponentEnabled({
          kind: 'disable',
          name: input.package,
          version: input.version,
          requestId: input.requestId,
        }),
      )
    },
  }
}
