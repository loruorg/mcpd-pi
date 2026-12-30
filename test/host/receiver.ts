// A stand-in for the mcpd daemon. It keeps the last state of each span, as the daemon does.
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { gunzipSync } from 'node:zlib'

/** A span as it is on the wire. */
export interface WireSpan {
  trace_id: string
  span_id: string
  parent_span_id?: string
  kind: string
  name: string
  status: string
  start_time: string
  end_time?: string
  duration_ns?: number
  is_root: boolean
  input?: unknown
  output?: unknown
  model?: string
  provider?: string
  usage?: {
    input_tokens: number
    output_tokens: number
    input_details: Record<string, number>
    output_details: Record<string, number>
  }
  cost?: { total_cost: number }
  model_parameters?: { max_tokens?: number }
  error?: { kind: string; message: string }
  attributes?: Record<string, unknown>
  metadata?: Record<string, unknown>
  tags?: string[]
  correlation: { project: string; session_id?: string; thread_id?: string; service_name?: string }
}

export type Mode = 'ok' | 'refuse' | 'hang'

export interface Receiver {
  url: string
  keys: Set<string>
  mode: Mode
  requests: number
  /** The body of each request, for a search over everything that left the machine. */
  bodies: string[]
  spans: () => WireSpan[]
  /** The spans of the trace that a prompt started. */
  trace: (prompt: string) => WireSpan[]
  close: () => void
}

export async function startReceiver(): Promise<Receiver> {
  const spans = new Map<string, WireSpan>()
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    receiver.requests++
    receiver.keys.add(req.headers.authorization ?? '')
    if (receiver.mode === 'hang') return
    if (receiver.mode === 'refuse') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end('{"code":"unauthorized","message":"this key is not known"}')
      return
    }
    const raw = Buffer.concat(chunks)
    const body = (req.headers['content-encoding'] === 'gzip' ? gunzipSync(raw) : raw).toString()
    receiver.bodies.push(body)
    const batch = JSON.parse(body) as { spans?: WireSpan[] }
    for (const span of batch.spans ?? []) spans.set(span.span_id, span)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"accepted":1,"rejected":0,"duplicate":0}')
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const receiver: Receiver = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    keys: new Set(),
    mode: 'ok',
    requests: 0,
    bodies: [],
    spans: () => [...spans.values()],
    trace: (prompt) => {
      const root = [...spans.values()].find((span) => span.is_root && span.input === prompt)
      return [...spans.values()]
        .filter((span) => root && span.trace_id === root.trace_id)
        .sort((a, b) => a.start_time.localeCompare(b.start_time))
    },
    close: () => {
      server.closeAllConnections()
      server.close()
    },
  }
  return receiver
}
