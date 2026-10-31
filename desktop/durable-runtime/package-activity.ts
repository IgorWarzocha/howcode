import type { Context } from '@earendil-works/chord'
import type { Harness } from '@earendil-works/pi-durable'

/** Resident/blocked definitions are not foreground work and may live until Harness close. */
export async function packagesAreIdle(harness: Harness | undefined, context: Context) {
  if (!harness) return true
  const inspection = await harness.inspect(context)
  return !(
    inspection.tasks.some((task) => !task.record.background && task.state.kind !== 'blocked') ||
    inspection.submissions.some((submission) => submission.type === 'input')
  )
}
