import { sendLabReminders } from './lab.js'
import type { Repository } from './store.js'

// Scheduled work (9 December 2026, the proposal's portals). Once a day an EventBridge rule invokes the API's Lambda with
// `{ "source": "accs.scheduler", "task": "daily" }` (accs-architecture, api.yaml). The Lambda handler sends that event
// here instead of to Express (src/lambda.ts). The laboratory due-date and overdue reminders are the first daily task;
// they come with the Lab Equipment portal.

export type ScheduledEvent = { source: 'accs.scheduler'; task: 'daily' }
export const isScheduledEvent = (event: unknown): event is ScheduledEvent =>
  !!event && typeof event === 'object' && (event as Record<string, unknown>).source === 'accs.scheduler' && (event as Record<string, unknown>).task === 'daily'

/** One piece of daily work. It returns how many things it did (reminders sent, records changed). */
export type DailyTask = { name: string; run(repository: Repository, now: Date): Promise<number> }
/** The daily work, in order. */
export const dailyTasks: DailyTask[] = [{ name: 'laboratory reminders', run: sendLabReminders }]

export type DailyResult = { task: 'daily'; at: string; results: ({ name: string; done: number } | { name: string; error: string })[] }

/**
 * Runs every daily task. A task that fails is recorded and the rest still run, so one broken portal never stops the
 * reminders of another. The caller logs the result.
 */
export async function runDailyJob(repository: Repository, now = new Date(), tasks: readonly DailyTask[] = dailyTasks): Promise<DailyResult> {
  const results: DailyResult['results'] = []
  for (const task of tasks) {
    try {
      results.push({ name: task.name, done: await task.run(repository, now) })
    } catch (error) {
      results.push({ name: task.name, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { task: 'daily', at: now.toISOString(), results }
}
