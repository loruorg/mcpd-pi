import type { Mcpd, Span, SpanKind, SpanStatus, TokenUsage } from 'mcpd-sdk'
import { newSpanId, newTraceId } from 'mcpd-sdk'
import type { Project } from './project.ts'
import { type Message, type Prompt, PromptHistory } from './prompt.ts'

/** `input` leaves the cached tokens out, and `output` leaves the reasoning out. */
export interface Tokens {
  input: number
  output: number
  reasoning: number
  cache: { read: number; write: number }
}

/** A step of this trace, or of the process that started this one. */
export interface Parent {
  traceId: string
  spanId: string
}

export interface Failure {
  /** The class of the error, which holds no text from the session. */
  kind: string
  message: string
  /** Someone stopped the work. That is not a fault of the step. */
  cancelled?: boolean
  /**
   * The model reads it and goes on, as with a command that exits with 1. mcpd
   * marks the step as failed and not the run.
   */
  handled?: boolean
}

/** Sessions kept in memory. A server that runs for weeks must not hold each one it ever saw. */
const MAX_SESSIONS = 500

/** One recorded span. It is sent when it starts and again when it changes, so a crash keeps what there was. */
class Step {
  readonly span: Span
  readonly #tracker: Tracker

  constructor(
    tracker: Tracker,
    parent: Parent | undefined,
    kind: SpanKind,
    name: string,
    at: number,
    fields: Partial<Span>,
  ) {
    this.#tracker = tracker
    const startTime = time(at)
    this.span = {
      traceId: parent?.traceId ?? newTraceId(),
      spanId: newSpanId(),
      ...(parent ? { parentSpanId: parent.spanId } : {}),
      kind,
      name,
      startTime,
      receivedAt: startTime,
      status: 'unset',
      isRoot: parent === undefined,
      isEvent: false,
      correlation: { project: tracker.client.project },
      ...fields,
    }
    this.save()
  }

  get traceId(): string {
    return this.span.traceId
  }

  get spanId(): string {
    return this.span.spanId
  }

  get open(): boolean {
    return this.span.endTime === undefined
  }

  set(fields: Partial<Span>): void {
    Object.assign(this.span, fields)
    this.save()
  }

  attributes(fields: Record<string, unknown>): void {
    this.set({ attributes: { ...(this.span.attributes as object | undefined), ...fields } })
  }

  end(at: number, failure?: Failure, fields: Partial<Span> = {}): void {
    const start = Date.parse(this.span.startTime)
    const end = Math.max(start, at)
    const status: SpanStatus =
      failure === undefined || failure.handled ? 'ok' : failure.cancelled ? 'cancelled' : 'error'
    this.set({
      ...fields,
      endTime: time(end),
      durationNs: (end - start) * 1e6,
      status,
      ...(failure && !failure.cancelled
        ? {
            error: {
              kind: failure.kind,
              // The text of a failure can quote a file or a command, so it follows the content setting.
              message: this.#tracker.content ? failure.message || failure.kind : failure.kind,
            },
          }
        : {}),
    })
  }

  save(): void {
    this.#tracker.client.record({ ...this.span })
  }
}

interface ToolRequest {
  id: string
  name: string
  arguments?: unknown
}

interface ModelCall {
  step: Step
  /** It answers the prompt. Other calls have the name of what they are for, such as `compaction`. */
  answers: boolean
  text: Map<string, string>
  reasoning: Map<string, string>
  calls: ToolRequest[]
  retries: { attempt: number; error: string }[]
}

interface Turn {
  step: Step
  history: PromptHistory
  models: Map<string, ModelCall>
  tools: Map<string, { step: Step; call: ModelCall | undefined }>
  /** The model has given its last answer, so the next prompt is a new turn. */
  settled: boolean
  /** Work goes on. The host can say more than once that it stopped, and only the first time counts. */
  working: boolean
  answer?: string
  failure?: Failure | undefined
  lastAt: number
}

export interface ModelStart {
  at: number
  model: string
  provider: string
  variant?: string | undefined
  name?: string
}

export interface ModelEnd {
  at: number
  tokens?: Tokens | undefined
  cost?: number | undefined
  finish?: string | undefined
  /** More calls follow, because the model asked for tools. */
  continues?: boolean
  /** The tools that the model asked for, when `toolStart` does not name the call. */
  calls?: ToolRequest[]
  failure?: Failure | undefined
}

/** One session of the agent, as a sequence of turns. A turn is a prompt and all work that answers it. */
export class Session {
  readonly id: string
  /** The conversation a session belongs to: its own, or that of the session that started it. */
  conversation: string
  agent: string | undefined
  #parent: Parent | undefined
  #turn: Turn | undefined
  readonly #tracker: Tracker

  constructor(tracker: Tracker, id: string) {
    this.#tracker = tracker
    this.id = id
    this.conversation = id
  }

  /** The step that a sub-agent of this session belongs to: the tool call that starts it, or the turn. */
  #anchor(tool?: string): Step | undefined {
    const turn = this.#turn
    if (!turn) return undefined
    if (tool) return turn.tools.get(tool)?.step
    return [...turn.tools.values()].findLast(({ step }) => step.open)?.step ?? turn.step
  }

  /** Record this session under a tool call of the session that started it. */
  startedBy(parent: Session, tool?: string): void {
    this.#parent = parent.#anchor(tool) ?? this.#parent
    this.conversation = parent.conversation
  }

  /** Record this session under a step of another process. */
  startedElsewhere(parent: Parent, conversation: string): void {
    this.#parent = parent
    this.conversation = conversation
  }

  /** Where a process that this session starts now belongs: the tool that runs, or the turn. */
  get place(): Parent | undefined {
    const turn = this.#turn
    if (!turn) return undefined
    const open = [...turn.tools.values()].filter(({ step }) => step.open)
    return open.length === 1 && open[0] ? open[0].step : turn.step
  }

  /**
   * A prompt reached the agent. It starts a turn, except when the agent is in the middle of one: then
   * the prompt steers that turn. `synthetic` is a notice from the host, such as the result of a
   * background agent, and goes on with the turn that caused it.
   */
  prompt(input: { at: number; text: string; synthetic?: boolean }): void {
    const turn = this.#turn
    if (turn && (input.synthetic || !turn.settled)) {
      turn.settled = false
      turn.working = true
      return
    }
    if (turn?.step.open) this.end(turn.lastAt)
    this.#begin(input.at, input.text)
  }

  #begin(at: number, input?: string): Turn {
    const agent = this.agent
    const { project } = this.#tracker
    const branch = project.branch()
    const step = this.#tracker.step(
      this.#parent,
      'agent_run',
      this.#parent ? (agent ?? this.#tracker.name) : this.#tracker.name,
      at,
      {
        correlation: {
          project: this.#tracker.client.project,
          sessionId: this.conversation,
          threadId: this.conversation,
        },
        entityKind: 'agent',
        ...(agent ? { entityName: agent } : {}),
        ...(input === undefined ? {} : { input }),
        metadata: { folder: project.folder, ...(branch ? { branch } : {}), session: this.id },
        ...(this.#parent ? {} : { tags: [project.folder, ...(branch ? [branch] : [])] }),
      },
    )
    this.#turn = {
      step,
      history: new PromptHistory(),
      models: new Map(),
      tools: new Map(),
      settled: false,
      working: true,
      lastAt: at,
    }
    return this.#turn
  }

  #active(at: number): Turn {
    const turn = this.#turn ?? this.#begin(at)
    turn.lastAt = Math.max(turn.lastAt, at)
    return turn
  }

  #child(kind: SpanKind, name: string, at: number, fields: Partial<Span>, parent?: Step): Step {
    const turn = this.#active(at)
    return this.#tracker.step(parent ?? turn.step, kind, name, at, {
      correlation: turn.step.span.correlation,
      ...fields,
    })
  }

  modelStart(id: string, input: ModelStart): void {
    const turn = this.#active(input.at)
    // A host can use the same message again when it repeats a request that failed.
    if (turn.models.has(id)) return
    turn.failure = undefined
    turn.settled = false
    turn.working = true
    const step = this.#child('model_generation', input.name ?? `chat ${input.model}`, input.at, {
      model: input.model,
      provider: input.provider,
      ...(input.variant ? { metadata: { variant: input.variant } } : {}),
    })
    turn.models.set(id, {
      step,
      answers: input.name === undefined,
      text: new Map(),
      reasoning: new Map(),
      calls: [],
      retries: [],
    })
  }

  /** What the model call `id` is sent, or the call that is open when no id is known. */
  modelInput(id: string | undefined, prompt: Prompt): void {
    const turn = this.#turn
    if (!turn) return
    const call = id ? turn.models.get(id) : [...turn.models.values()].findLast(({ step }) => step.open)
    if (!call) return
    call.step.set({
      ...(this.#tracker.content ? { input: turn.history.next(prompt) } : {}),
      ...(prompt.parameters ? { modelParameters: prompt.parameters } : {}),
    })
  }

  firstToken(id: string, at: number): void {
    const step = this.#turn?.models.get(id)?.step
    if (!step || (step.span.attributes as Record<string, unknown> | undefined)?.[FIRST_TOKEN]) return
    step.attributes({ [FIRST_TOKEN]: Math.max(0, at - Date.parse(step.span.startTime)) })
  }

  text(id: string, part: string, text: string): void {
    this.#turn?.models.get(id)?.text.set(part, text)
  }

  reasoning(id: string, part: string, text: string): void {
    this.#turn?.models.get(id)?.reasoning.set(part, text)
  }

  retry(id: string | undefined, attempt: number, error: string): void {
    const calls = this.#turn?.models
    const call = id ? calls?.get(id) : [...(calls?.values() ?? [])].at(-1)
    if (!call) return
    call.retries.push({ attempt, error: this.#tracker.content ? error : 'error' })
    call.step.attributes({ retries: call.retries })
  }

  modelEnd(id: string, end: ModelEnd): void {
    const turn = this.#turn
    const call = turn?.models.get(id)
    if (!turn || !call) return
    turn.lastAt = Math.max(turn.lastAt, end.at)
    turn.settled = end.continues !== true
    const content = [...call.text.values()].join('\n\n')
    const reasoning = [...call.reasoning.values()].join('\n\n')
    if (content && call.answers) turn.answer = content
    if (end.calls) call.calls.push(...end.calls)
    const output: Message = {
      role: 'assistant',
      content,
      ...(reasoning ? { reasoning } : {}),
      ...(call.calls.length ? { tool_calls: call.calls } : {}),
    }
    if (end.finish) call.step.attributes({ 'gen_ai.response.finish_reasons': [end.finish] })
    call.step.end(end.at, end.failure, {
      ...(content || reasoning || call.calls.length ? { output } : {}),
      ...usage(end.tokens, end.cost),
    })
  }

  /** A model call that the host makes beside the turn, such as the one that names the session. */
  aside(
    name: string,
    input: ModelStart & ModelEnd & { from: number; output?: string },
  ): (output: string) => void {
    const alone = this.#turn === undefined
    const step = this.#child('model_generation', name, input.from, {
      model: input.model,
      provider: input.provider,
    })
    step.end(input.at, input.failure, {
      ...(input.output === undefined ? {} : { output: input.output }),
      ...usage(input.tokens, input.cost),
    })
    if (alone) this.end(input.at)
    return (output) => step.set({ output })
  }

  toolStart(
    id: string,
    input: { at: number; name: string; model?: string; within?: string; input?: unknown },
  ): void {
    const turn = this.#active(input.at)
    if (turn.tools.has(id)) return
    const call = input.model ? turn.models.get(input.model) : undefined
    call?.calls.push({ id, name: input.name, arguments: input.input })
    const parent = input.within ? turn.tools.get(input.within)?.step : undefined
    const step = this.#child(
      'tool_call',
      input.name,
      input.at,
      { entityKind: 'tool', entityName: input.name, input: input.input },
      parent,
    )
    turn.tools.set(id, { step, call })
  }

  /** The id of the open call of a tool. */
  openTool(name: string): string | undefined {
    const tools = [...(this.#turn?.tools ?? [])]
    return tools.findLast(([, { step }]) => step.open && step.span.name === name)?.[0]
  }

  toolEnd(
    id: string,
    end: { at: number; output?: unknown; exit?: number; failure?: Failure | undefined },
  ): void {
    const turn = this.#turn
    const step = turn?.tools.get(id)?.step
    if (!turn || !step) return
    turn.lastAt = Math.max(turn.lastAt, end.at)
    if (end.exit !== undefined) step.attributes({ exit_code: end.exit })
    const failure = end.failure && { ...end.failure, handled: !end.failure.cancelled }
    step.end(end.at, failure, end.output === undefined ? {} : { output: end.output })
  }

  /** The turn failed. The session goes idle after it, which ends the turn. */
  fail(failure: Failure): void {
    if (this.#turn?.step.open) this.#turn.failure = failure
  }

  /** The agent stopped working. A later notice can go on with the turn, which then ends again. */
  end(at: number, failure?: Failure): void {
    const turn = this.#turn
    if (!turn?.working) return
    const reason = failure ?? turn.failure
    for (const { step } of [...turn.models.values(), ...turn.tools.values()])
      if (step.open) step.end(at, reason ?? { kind: 'interrupted', message: 'interrupted', cancelled: true })
    turn.settled = true
    turn.working = false
    turn.failure = undefined
    turn.step.end(at, reason, turn.answer === undefined ? {} : { output: turn.answer })
  }
}

const FIRST_TOKEN = 'mcpd.time_to_first_token_ms'

export class Tracker {
  /** The name of the agent, which is the name of each trace. */
  readonly name: string
  readonly client: Mcpd
  readonly project: Project
  /** Whether prompts, answers, tool data and error texts may leave the machine. */
  readonly content: boolean
  readonly #sessions = new Map<string, Session>()

  constructor(name: string, client: Mcpd, project: Project, content: boolean) {
    this.name = name
    this.client = client
    this.project = project
    this.content = content
  }

  step(parent: Parent | undefined, kind: SpanKind, name: string, at: number, fields: Partial<Span>): Step {
    return new Step(this, parent, kind, name, at, fields)
  }

  has(id: string): boolean {
    return this.#sessions.has(id)
  }

  session(id: string): Session {
    const known = this.#sessions.get(id)
    // The map keeps the order of use, so the first key is the session that was idle for longest.
    if (known) this.#sessions.delete(id)
    const session = known ?? new Session(this, id)
    this.#sessions.set(id, session)
    if (this.#sessions.size > MAX_SESSIONS) {
      const oldest = this.#sessions.keys().next().value
      if (oldest !== undefined) this.#sessions.delete(oldest)
    }
    return session
  }
}

function time(at: number): string {
  return new Date(at).toISOString()
}

/** mcpd counts the cached tokens in the input and the reasoning in the output. */
function usage(tokens: Tokens | undefined, cost: number | undefined): Partial<Span> {
  if (!tokens) return {}
  const { input, output, reasoning, cache } = tokens
  // A request that failed has counts of zero, which are not a measurement.
  if (input + output + reasoning + cache.read + cache.write === 0) return {}
  const total: TokenUsage = {
    inputTokens: input + cache.read + cache.write,
    outputTokens: output + reasoning,
    totalTokens: input + cache.read + cache.write + output + reasoning,
    inputDetails: { text: input, cacheRead: cache.read, cacheWrite: cache.write },
    outputDetails: { text: output, reasoning },
  }
  return {
    usage: total,
    // The host says 0 when it has no price for a model. Without a cost, mcpd uses its own price book.
    ...(cost ? { cost: { currency: 'USD', totalCost: cost, isEstimated: false } } : {}),
  }
}
