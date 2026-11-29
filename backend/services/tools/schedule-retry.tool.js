import { createMessage } from '../../db/queries/messages.queries.js';
import { markActionScheduled } from '../../db/queries/scheduled-retries.queries.js';

/**
 * Schedules a deferred payment retry.
 *
 * When the caller passes the id of the action row recording this call (`actionId`), that row becomes
 * a durable scheduled-retry job (feature #19) that the retry scheduler worker executes when due,
 * through the normal RecoveryOrchestrator and Policy Engine. All times are UTC.
 */
export async function executeScheduleRetry(params) {
  const delayHours = params.delayHours || 4;
  const delayMinutes = Number.isInteger(params.retryDelayMinutes) && params.retryDelayMinutes > 0
    ? params.retryDelayMinutes
    : delayHours * 60;
  const scheduledTime = params.retryAt
    ? new Date(params.retryAt)
    : new Date(Date.now() + delayMinutes * 60 * 1000);
  if (Number.isNaN(scheduledTime.getTime())) {
    throw new Error(`Invalid retryAt '${params.retryAt}' for schedule_retry`);
  }
  const reason = params.reason || 'Deferred retry scheduled for optimal success window';

  console.log(`[Tool: schedule_retry] Scheduling retry for transaction ${params.transactionId} at ${scheduledTime.toISOString()}`);

  let job = null;
  if (params.actionId) {
    job = await markActionScheduled(params.actionId, scheduledTime.toISOString(), {
      dueAt: scheduledTime.toISOString(),
      transactionId: params.transactionId,
      reason,
    });
  }

  await createMessage({
    transactionId: params.transactionId,
    eventTaken: 'retry_scheduled',
    channel: 'scheduler',
    details: {
      action: 'schedule_retry',
      scheduledFor: scheduledTime.toISOString(),
      reason,
      ...(job ? { jobId: job.id } : {}),
    },
  });

  return {
    scheduled: true,
    status: 'scheduled',
    scheduledFor: scheduledTime.toISOString(),
    reason: params.reason || `Retry deferred for ${delayHours} hours`,
    ...(job ? { jobId: job.id } : {}),
  };
}
