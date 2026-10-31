import type { Context } from '@earendil-works/chord'
import type { Conversation, InputSubmissionDraft } from '@earendil-works/pi-durable'
import type { AcceptedWork, InputSemantics } from '@howaboua/howcode-sdk/input-delivery'
import type { ComponentInput } from '@howaboua/pi-durable-components'
import { watchRuntimeConversation } from './chats.ts'
import { validateAcceptedWork } from './delivery-lineage.ts'
import {
  assertDurableAdmissionOpen,
  getDurableRuntime,
  getRuntimeComponentAdmission,
  rejoinRuntimeComponentInput,
  resolveConversation,
  runtimeContext,
  withDurableInputSubmission,
} from './host.ts'
import { observeHumanInput } from './input-admission.ts'
import { setupActionOrigin, stampInputOrigin, type TrustedInputOrigin } from './input-origin.ts'

async function placedInput(input: ComponentInput, context: Context) {
  const placement = await input.waitForSubmission(context)
  if (placement.status === 'aborted')
    throw new Error(placement.reason ?? 'Component input was aborted before native submission.')
  if (placement.status === 'failed') throw new Error(placement.message)
  const submission = await (await getDurableRuntime()).submission(placement.submissionId, context)
  if (!submission) throw new Error('The component input native receipt is missing.')
  return submission
}

async function submitSelectedInput(
  conversation: Conversation,
  draft: InputSubmissionDraft,
  context: Context,
) {
  const agent = await conversation.agent(context)
  const admission = await getRuntimeComponentAdmission(
    agent.extensions.map((extension) => extension.name),
  )
  if (!admission) return conversation.submit(draft, context)
  const input = await admission.submit(conversation.id, draft, context)
  // Placement is the receipt boundary; waiting for the managed task would wait for the answer.
  return placedInput(input, context)
}

/** Transport adapters must supply a host-derived origin; model roles carry no authority. */
export async function submitTrustedInput(
  conversation: Conversation,
  request: Omit<InputSubmissionDraft, 'type'> & {
    origin: TrustedInputOrigin
    semantics?: InputSemantics
    acceptedWork?: { source: string; reference: AcceptedWork }
  },
  context: Context,
) {
  if (request.requestId) {
    const existing = await conversation.commit(
      (tx) => tx.submissionByRequest(conversation.id, request.requestId ?? ''),
      context,
    )
    if (existing) {
      if (existing.type !== 'input')
        throw new Error('The request identity belongs to a passive write.')
      // Ordinary ingress retries should use the same native handle, not run prompt observation again.
      const submission = await (await getDurableRuntime()).submission(existing.id, context)
      if (!submission) throw new Error('The native input receipt is missing.')
      return submission
    }
    const managed = await rejoinRuntimeComponentInput(conversation.id, request.requestId, context)
    if (managed) return placedInput(managed, context)
  }
  const accepted = request.acceptedWork
  if (accepted)
    await conversation.commit(
      (tx) =>
        validateAcceptedWork(
          tx,
          accepted.reference,
          String(conversation.id),
          accepted.source,
          'continuation',
        ),
      context,
    )
  else assertDurableAdmissionOpen()
  const at = Date.now()
  const submission = await withDurableInputSubmission(
    () =>
      submitSelectedInput(
        conversation,
        {
          type: 'input',
          content: request.content,
          ...(request.requestId === undefined ? {} : { requestId: request.requestId }),
          ...(request.whenBusy === undefined ? {} : { whenBusy: request.whenBusy }),
          entry: stampInputOrigin(request.origin, at, request.entry, request.semantics),
        },
        context,
      ),
    Boolean(accepted),
  )
  if (request.origin.kind === 'human-composer') {
    // Native submit has no public transaction hook. Observe only after the real receipt exists;
    // recovery repairs from its trusted entry, rather than inventing pre-acceptance human activity.
    await conversation
      .commit((tx) => observeHumanInput(tx, String(conversation.id), at), context)
      .catch((error: unknown) =>
        console.error('Human prompt observation failed after native acceptance:', error),
      )
  }
  return submission
}

/** Dedicated explicit setup request, not a prompt or a proactive producer exemption. */
export async function submitSetupInput(
  request: {
    conversationId: string
    requestId: string
    message: string
  },
  beforeSubmit: () => Promise<void>,
): Promise<void> {
  const conversation = await resolveConversation(request.conversationId)
  const existing = await conversation.commit(
    (tx) => tx.submissionByRequest(conversation.id, request.requestId),
    runtimeContext,
  )
  if (existing) {
    if (existing.type !== 'input') throw new Error('The setup request belongs to a passive write.')
    return
  }
  await beforeSubmit()
  await submitTrustedInput(
    conversation,
    {
      content: request.message,
      requestId: request.requestId,
      whenBusy: 'followUp',
      origin: setupActionOrigin(),
      semantics: { kind: 'operational', label: 'Assistant setup' },
    },
    runtimeContext,
  )
  await watchRuntimeConversation({ conversationId: request.conversationId })
}
