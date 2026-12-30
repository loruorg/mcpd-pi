import { Mcpd } from 'mcpd-sdk'

/** The settings of the user. Each one wins over its environment variable. */
export interface Options {
  /** Where mcpd is. `MCPD_ENDPOINT`, or http://localhost:4317. */
  endpoint?: string
  /** An ingest key. `MCPD_API_KEY`. */
  apiKey?: string
  /** The mcpd project. `MCPD_PROJECT`, or `default`. */
  project?: string
  /** `false` leaves prompts, answers and tool data out. `MCPD_CAPTURE_PAYLOADS`. */
  content?: boolean
}

/** How long the host may wait for the last spans when it stops. */
const EXIT_LIMIT_MS = 2_000

export interface Connection {
  client: Mcpd
  content: boolean
  /** Runs a piece of our code. A fault in it must never reach the host, and one line is enough. */
  guard: (work: () => void) => void
  close: () => Promise<void>
}

export function connect(
  name: string,
  options: Record<string, unknown>,
  version: string | undefined,
  warn: (line: string) => void,
): Connection {
  const { endpoint, apiKey, project, content } = read(options, warn)
  let reported: number | undefined
  let faulty = false
  const client: Mcpd = new Mcpd({
    ...(endpoint ? { endpoint } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(project ? { project } : {}),
    ...(content === undefined ? {} : { capturePayloads: content }),
    serviceName: name,
    ...(version ? { serviceVersion: version } : {}),
    // A prompt can be some megabytes, and the daemon refuses a request over 32 MiB.
    batchSize: 4,
    maxQueue: 2_000,
    flushIntervalMs: 1_000,
    flushOnExit: false,
    onError: (message, error) => {
      // One line for each outage. The next one is due when something was stored in between.
      const { exported } = client.stats()
      if (reported === exported) return
      reported = exported
      warn(error === undefined ? message : `mcpd: runs are not recorded: ${reason(error, client.endpoint)}`)
    },
  })
  return {
    client,
    content: content ?? !/^(0|false|no|off)$/i.test(process.env.MCPD_CAPTURE_PAYLOADS ?? ''),
    guard: (work) => {
      try {
        work()
      } catch (error) {
        if (!faulty) warn(`mcpd: could not record a step: ${messageOf(error)}`)
        faulty = true
      }
    },
    close: async () => {
      let timer: NodeJS.Timeout | undefined
      const limit = new Promise((resolve) => {
        timer = setTimeout(resolve, EXIT_LIMIT_MS)
      })
      await Promise.race([client.shutdown(), limit])
      clearTimeout(timer)
    },
  }
}

function read(options: Record<string, unknown>, warn: (line: string) => void): Options {
  const text = (name: 'endpoint' | 'apiKey' | 'project') => {
    const value = options[name]
    // A placeholder that finds nothing gives an empty string.
    if (value === undefined || value === '') return {}
    if (typeof value === 'string') return { [name]: value.trim() }
    warn(`mcpd ignores the option "${name}": it must be a string`)
    return {}
  }
  const { content } = options
  if (content !== undefined && typeof content !== 'boolean')
    warn('mcpd ignores the option "content": it must be true or false')
  return {
    ...text('endpoint'),
    ...text('apiKey'),
    ...text('project'),
    ...(typeof content === 'boolean' ? { content } : {}),
  }
}

function reason(error: unknown, endpoint: string): string {
  const status = (error as { status?: unknown } | undefined)?.status
  if (status === 401 || status === 403)
    return `${endpoint} refused the key. Set apiKey to an ingest key of the project.`
  if (typeof status === 'number') return `${endpoint} answered ${status}. ${messageOf(error)}`
  return `no answer from ${endpoint}. Start mcpd, or set endpoint to its address.`
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
