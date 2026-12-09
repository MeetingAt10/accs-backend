import serverless from 'serverless-http'

import { app, type RunDaily } from './app.js'
import { isScheduledEvent } from './jobs.js'
import { flushTelemetry } from './telemetry.js'

const inner = serverless(app)

// Lambda freezes once the handler returns, so queued traces and logs are sent before that.
// The daily EventBridge event (src/jobs.ts) is not an HTTP request: it runs the scheduled job and logs what it did.
export const handler: typeof inner = async (event, context) => {
  try {
    if (isScheduledEvent(event)) {
      const result = await (app.locals.runDaily as RunDaily)()
      console.log(JSON.stringify({ level: 'info', message: 'Scheduled job finished', ...result }))
      return result as never
    }
    return await inner(event, context)
  } finally { await flushTelemetry() }
}
