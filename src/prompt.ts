import type { ModelParameterInput, ModelParameters } from 'mcpd-sdk'

/** One message of a prompt, in the shape that chat APIs use and mcpd shows as a conversation. */
export interface Message {
  role: string
  content: string
  name?: string
  reasoning?: string
  tool_calls?: { id: string; name: string; arguments?: unknown }[]
  tool_call_id?: string
}

/** What a model call is sent. */
export interface Prompt {
  messages: Message[]
  tools?: string[]
  parameters?: ModelParameters
}

export type PromptInput = Omit<Prompt, 'parameters'> & { earlier_messages?: number }

/**
 * The prompts of one turn. Each model call of an agent is sent the whole session again, so a turn of
 * fifty calls would store it fifty times. The first call holds the full prompt. A later one holds the
 * messages that are new, and says how many came before them. When the host changed the earlier
 * messages, the full prompt is recorded again.
 */
export class PromptHistory {
  #seen: string[] = []
  #tools = ''

  next({ messages, tools }: Omit<Prompt, 'parameters'>): PromptInput {
    const lines = messages.map((message) => JSON.stringify(message))
    const names = JSON.stringify(tools)
    const grown =
      this.#seen.length > 0 &&
      lines.length > this.#seen.length &&
      this.#seen.every((line, index) => line === lines[index])
    const earlier = grown ? this.#seen.length : 0
    const newTools = tools && names !== this.#tools
    this.#seen = lines
    this.#tools = names
    return {
      ...(earlier ? { earlier_messages: earlier } : {}),
      messages: messages.slice(earlier),
      ...(newTools ? { tools } : {}),
    }
  }
}

/** The sampling settings that are present and have the type that mcpd takes. */
export function parameters(
  options: Record<string, unknown>,
  maxTokens: unknown,
): ModelParameters | undefined {
  const number = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : undefined)
  const given: ModelParameterInput = {}
  const temperature = number(options.temperature)
  const topP = number(options.topP)
  const topK = number(options.topK)
  const max = number(maxTokens)
  const seed = number(options.seed)
  if (temperature !== undefined) given.temperature = temperature
  if (topP !== undefined) given.topP = topP
  if (topK !== undefined) given.topK = topK
  if (max !== undefined) given.maxTokens = max
  if (seed !== undefined) given.seed = seed
  return Object.keys(given).length ? { hasResponseFormat: false, ...given } : undefined
}
