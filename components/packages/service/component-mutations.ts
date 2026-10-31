import { randomUUID } from 'node:crypto'
import { readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { linkedDurablePackages } from '@howaboua/howcode-sdk/node/plugin-metadata'
import { parseComponentPackage } from '@howaboua/pi-durable-components'
import type { VerifiedComponentPackage } from '@howaboua/pi-durable-components/node'
import { installVerifiedArchive } from './installation.ts'
import { runPackageOperation } from './operation-storage.ts'
import type { PackageRecord } from './state.ts'

export const componentMutationScope = 'component-marketplace'
export type VerifiedInstallationRequest = {
  verified: VerifiedComponentPackage
  requestId: string
  approvedToken: string
}
export type ComponentEnablementRequest =
  | (VerifiedInstallationRequest & { kind: 'enable' })
  | { kind: 'disable'; name: string; version: string; requestId: string }

type Options = {
  settings: string
  sources: string
  describe(record: PackageRecord): Promise<{ root: string; name?: string; version?: string }>
}

function target(record: PackageRecord) {
  if (!record.revision) throw new Error('Reviewed component has no installation revision.')
  return {
    source: record.source,
    revision: record.revision,
    ...(record.name === undefined ? {} : { name: record.name }),
  }
}

async function replacementRecords(
  records: PackageRecord[],
  name: string,
  describe: Options['describe'],
) {
  const inspected = await Promise.all(
    records.map(async (record) => {
      const installed = await describe(record)
      if (installed.name === name) {
        if (!record.component)
          throw new Error(
            'This package already has a direct installation. Manage its original source.',
          )
        return undefined
      }
      if ((await stat(installed.root)).isDirectory()) {
        const linked = await linkedDurablePackages(installed.root)
        if (linked.some((dependency) => dependency.name === name))
          throw new Error(
            'This package is supplied by an installed component. Manage its original source.',
          )
      }
      return record
    }),
  )
  return inspected.filter((record) => record !== undefined)
}

async function assertReviewedInstallation(
  component: NonNullable<PackageRecord['component']>,
  root: string,
  verified: VerifiedComponentPackage,
) {
  if (
    component.sha256 !== verified.source.sha256 ||
    component.integrity !== verified.source.integrity
  )
    throw new Error('The installed archive differs from the reviewed component.')
  const manifest = parseComponentPackage(
    JSON.parse(await readFile(join(root, 'package.json'), 'utf8')),
  )
  if (!isDeepStrictEqual(manifest, verified.manifest))
    throw new Error('Installed component metadata changed. Review the installation.')
}

function componentIdentity(input: ComponentEnablementRequest) {
  const name = input.kind === 'enable' ? input.verified.manifest.name : input.name
  const version = input.kind === 'enable' ? input.verified.manifest.version : input.version
  return { name, version, source: `npm:${name}@${version}` }
}

async function enablementRecord(
  records: PackageRecord[],
  input: ComponentEnablementRequest,
  identity: ReturnType<typeof componentIdentity>,
  describe: Options['describe'],
) {
  const record = records.find(
    (item) => item.name === identity.name && item.source === identity.source,
  )
  const component = record?.component
  if (!(record && component))
    throw new Error('The reviewed component version is not installed through Marketplace.')
  const installed = await describe(record)
  if (installed.version !== identity.version)
    throw new Error('Installed component version changed. Review it again.')
  if (input.kind === 'enable')
    await assertReviewedInstallation(component, installed.root, input.verified)
  const enabled = input.kind === 'enable'
  const next =
    component.enabled === enabled
      ? record
      : { ...record, revision: randomUUID(), component: { ...component, enabled } }
  return { record, next }
}

/** The existing inventory barrier and receipt journal own every reviewed mutation. */
export function createComponentMutations(options: Options) {
  return {
    async install(input: VerifiedInstallationRequest) {
      const { verified } = input
      const request = {
        kind: 'install' as const,
        source: `npm:${verified.manifest.name}@${verified.manifest.version}`,
        requestId: input.requestId,
        approvedToken: input.approvedToken,
      }
      return runPackageOperation(
        options.settings,
        request,
        { scope: componentMutationScope },
        (records) => {
          const location = randomUUID()
          const candidate: PackageRecord = {
            source: request.source,
            name: verified.manifest.name,
            location,
            revision: randomUUID(),
            component: {
              integrity: verified.source.integrity,
              sha256: verified.source.sha256,
              grants: [...verified.manifest.durable.requires],
              enabled: false,
            },
          }
          const directory = join(options.sources, location)
          return {
            targets: [target(candidate)],
            async run() {
              const remaining = await replacementRecords(
                records,
                verified.manifest.name,
                options.describe,
              )
              await installVerifiedArchive(verified, directory)
              await options.describe(candidate)
              return {
                packages: [...remaining, candidate],
                targets: [target(candidate)],
                value: undefined,
              }
            },
            cleanup: () => rm(directory, { recursive: true, force: true }),
          }
        },
      )
    },
    async enablement(input: ComponentEnablementRequest) {
      const identity = componentIdentity(input)
      const request = {
        kind: input.kind,
        source: identity.source,
        requestId: input.requestId,
        ...(input.kind === 'enable' ? { approvedToken: input.approvedToken } : {}),
      }
      return runPackageOperation(
        options.settings,
        request,
        { scope: componentMutationScope },
        (records) => ({
          targets: [],
          async run() {
            const { record, next } = await enablementRecord(
              records,
              input,
              identity,
              options.describe,
            )
            return {
              packages: records.map((item) => (item === record ? next : item)),
              targets: [target(next)],
              value: undefined,
            }
          },
        }),
      )
    },
  }
}
