import { getCurrentTools, getSystemMessageText, type Message as HostMessage } from '@earendil-works/pi-ai'
import {
  convertToLlm,
  type ExtensionAPI,
  type ExtensionContext,
  type ToolExecutionEndEvent,
  VERSION,
} from '@earendil-works/pi-coding-agent'
import { formatTraceparent, parseTraceparent } from 'mcpd-sdk'
import { type Connection, connect } from './client.ts'
import { Project } from './project.ts'
import type { Message, Prompt } from './prompt.ts'
import { type Failure, type Session, type Tokens, Tracker } from './tracker.ts'

type Assistant = Extract<HostMessage, { role: 'assistant' }>

/**
 * Names the step that a `pi` process belongs to, the conversation, and the process that wrote it.
 * Sub-agents of pi are processes that a tool starts, and they inherit it. A new session in the same
 * process finds it too, and is no sub-agent.
 */
const PARENT = 'PI_MCPD_PARENT'

/** What one session of pi needs. pi loads the extension again for each session. */
interface Recording {
  connection: Connection
  session: Session
  prompt?: Prompt
  compaction?: number
}

export default function mcpd(pi: ExtensionAPI): void {
  let recording: Recording | undefined

  const on = (work: (recording: Recording) => void) => {
    const current = recording
    if (current) current.connection.guard(() => work(current))
  }

  // The factory also runs in commands that start no session, so the client starts here.
  pi.on('session_start', (_, ctx) => {
    const settings = (pi.getSettings() as { mcpd?: Record<string, unknown> }).mcpd ?? {}
    const connection = connect('pi', settings, VERSION, (line) => warn(ctx, line))
    connection.guard(() => {
      const project = new Project(ctx.cwd)
      const tracker = new Tracker('pi', connection.client, project, connection.content)
      const session = tracker.session(ctx.sessionManager.getSessionId())
      const [trace, conversation, writer] = (process.env[PARENT] ?? '').split(' ')
      const parent = parseTraceparent(trace)
      if (parent && conversation && writer !== String(process.pid))
        session.startedElsewhere(parent, conversation)
      recording = { connection, session }
    })
  })

  pi.on('session_shutdown', async () => {
    const closing = recording
    recording = undefined
    if (!closing) return
    closing.connection.guard(() => closing.session.end(Date.now()))
    await closing.connection.close()
  })

  pi.on('before_agent_start', (event) =>
    on(({ session }) => {
      // An extension started this run, for example to report the result of a job. A prompt of the user
      // comes as a message.
      if (event.messageType === 'custom')
        session.prompt({ at: Date.now(), text: text(event.message.content), synthetic: true })
    }),
  )

  pi.on('context_with_system', (event) =>
    on((current) => {
      current.prompt = prompt(event.messages)
    }),
  )

  pi.on('message_start', ({ message }) =>
    on((current) => {
      if (message.role === 'user')
        current.session.prompt({ at: message.timestamp, text: text(message.content) })
      if (message.role === 'assistant') start(current, message)
    }),
  )

  pi.on('message_update', ({ message }) =>
    on(({ session }) => {
      if (message.role === 'assistant') session.firstToken(String(message.timestamp), Date.now())
    }),
  )

  pi.on('message_end', ({ message }) =>
    on((current) => {
      if (message.role !== 'assistant') return
      // A request that fails at once has an end and no start.
      start(current, message)
      end(current.session, message)
    }),
  )

  pi.on('tool_execution_start', ({ toolCallId, toolName, args, parentToolCallId }) =>
    on(({ session, connection }) => {
      session.toolStart(toolCallId, {
        at: Date.now(),
        name: toolName,
        input: args,
        ...(parentToolCallId ? { within: parentToolCallId } : {}),
      })
      if (!session.place || !connection.client.enabled) return
      const { traceId, spanId } = session.place
      process.env[PARENT] = [
        formatTraceparent({ traceId, spanId, sampled: true }),
        session.conversation,
        process.pid,
      ].join(' ')
    }),
  )

  pi.on('tool_execution_end', (event) =>
    on(({ session }) => {
      const { output, exit } = result(event.result)
      session.toolEnd(event.toolCallId, {
        at: Date.now(),
        output,
        ...(exit === undefined ? {} : { exit }),
        ...(event.isError ? { failure: { kind: 'tool', message: text(event.result?.content) } } : {}),
      })
    }),
  )

  pi.on('agent_settled', ({ aborted }) =>
    on(({ session }) =>
      session.end(
        Date.now(),
        aborted ? { kind: 'aborted', message: 'stopped by the user', cancelled: true } : undefined,
      ),
    ),
  )

  pi.on('session_before_compact', () =>
    on((current) => {
      current.compaction = Date.now()
    }),
  )

  pi.on('session_compact', ({ compactionEntry, fromExtension }, ctx) =>
    on((current) => {
      const { model } = ctx
      if (fromExtension || !model) return
      const { usage, summary } = compactionEntry
      const at = Date.now()
      current.session.aside('compaction', {
        from: current.compaction ?? at,
        at,
        model: model.id,
        provider: model.provider,
        output: summary,
        ...(usage ? { tokens: tokens(usage), cost: usage.cost.total } : {}),
      })
    }),
  )
}

/** One line in the interface, or on the error output when pi has none. Standard output can be a protocol. */
function warn(ctx: ExtensionContext, line: string): void {
  if (ctx.hasUI) ctx.ui.notify(line, 'warning')
  else console.error(line)
}

function start(current: Recording, message: Assistant): void {
  const id = String(message.timestamp)
  current.session.modelStart(id, {
    at: message.timestamp,
    model: message.model,
    provider: message.provider,
    variant: message.thinkingLevel,
  })
  if (current.prompt) current.session.modelInput(id, current.prompt)
  delete current.prompt
}

function end(session: Session, message: Assistant): void {
  const id = String(message.timestamp)
  for (const [index, part] of message.content.entries()) {
    if (part.type === 'text') session.text(id, String(index), part.text)
    if (part.type === 'thinking' && part.thinking) session.reasoning(id, String(index), part.thinking)
  }
  const failure = failed(message)
  session.modelEnd(id, {
    at: message.durationMs === undefined ? Date.now() : message.timestamp + message.durationMs,
    tokens: tokens(message.usage),
    cost: message.usage.cost.total,
    finish: message.rawStopReason ?? message.stopReason,
    continues: message.stopReason === 'toolUse',
    calls: toolCalls(message),
    failure,
  })
  // pi can repeat the request. The next call clears this, and otherwise the turn ends with it.
  if (failure) session.fail(failure)
}

function failed({ stopReason, errorMessage }: Assistant): Failure | undefined {
  if (stopReason !== 'error' && stopReason !== 'aborted') return undefined
  return {
    kind: stopReason,
    message: errorMessage ?? stopReason,
    cancelled: stopReason === 'aborted',
  }
}

/** pi counts the reasoning in the output. */
function tokens({ input, output, reasoning = 0, cacheRead, cacheWrite }: Assistant['usage']): Tokens {
  return { input, output: output - reasoning, reasoning, cache: { read: cacheRead, write: cacheWrite } }
}

/** Pictures are named and left out: they would be stored again with each prompt. */
function text(content: string | readonly { type: string; text?: string; mimeType?: string }[] | undefined) {
  if (typeof content === 'string') return content
  return (content ?? [])
    .flatMap((part) => {
      if (part.type === 'text') return [part.text ?? '']
      return part.type === 'image' ? [`[image: ${part.mimeType}]`] : []
    })
    .join('\n')
}

/** A request, with the messages as pi sends them to the provider. */
function prompt(transcript: Parameters<typeof convertToLlm>[0]): Prompt {
  return {
    messages: convertToLlm(transcript).map(plain),
    tools: getCurrentTools(transcript).map((tool) => tool.name),
  }
}

function plain(message: HostMessage): Message {
  switch (message.role) {
    case 'system':
      return { role: 'system', content: getSystemMessageText(message) }
    case 'user':
      return { role: 'user', content: text(message.content) }
    case 'toolResult':
      return {
        role: 'tool',
        name: message.toolName,
        tool_call_id: message.toolCallId,
        content: text(message.content),
      }
    case 'assistant': {
      const reasoning = message.content
        .flatMap((part) => (part.type === 'thinking' && part.thinking ? [part.thinking] : []))
        .join('\n\n')
      const calls = toolCalls(message)
      return {
        role: 'assistant',
        content: text(message.content),
        ...(reasoning ? { reasoning } : {}),
        ...(calls.length ? { tool_calls: calls } : {}),
      }
    }
  }
}

function toolCalls({ content }: Assistant) {
  return content.flatMap((part) =>
    part.type === 'toolCall' ? [{ id: part.id, name: part.name, arguments: part.arguments }] : [],
  )
}

/** The text that the model reads, with the patch of a changed file and the exit code of a command. */
function result(value: ToolExecutionEndEvent['result']): { output: unknown; exit?: number } {
  const { content, details, structuredContent } = (value ?? {}) as {
    content?: { type: string; text?: string }[]
    details?: { patch?: unknown }
    structuredContent?: { exit_code?: unknown }
  }
  const output = text(content)
  const patch = details?.patch
  const exit = structuredContent?.exit_code
  return {
    output: typeof patch === 'string' && patch ? { content: output, patch } : output,
    ...(typeof exit === 'number' ? { exit } : {}),
  }
}
