import assert from 'node:assert/strict'
import { after, before, describe, type TestContext, test } from 'node:test'
import { type Home, makeHome, type Pi, until } from './pi.ts'
import { type Receiver, startReceiver, type WireSpan } from './receiver.ts'
import { type Stub, startStub } from './stub-model.ts'

const of = (spans: WireSpan[], kind: string, name?: string) =>
  spans.filter((span) => span.kind === kind && (!name || span.name === name))

const only = <T>(items: T[]): T => {
  assert.equal(items.length, 1)
  return items[0] as T
}

let stub: Stub
before(async () => {
  stub = await startStub()
})
after(() => stub.close())

describe('pi', () => {
  let mcpd: Receiver
  let home: Home
  let folder: string
  let pi: Pi

  before(async () => {
    mcpd = await startReceiver()
    home = makeHome(stub.url, { endpoint: mcpd.url, apiKey: 'key-1', project: 'shop' })
    folder = home.folder('shop-site')
    pi = home.start(folder)
  })
  after(async () => {
    await pi.stop()
    home.remove()
    mcpd.close()
  })

  /** Sends a prompt and waits until its trace has ended with `answers` answers of the model. */
  const run = async (text: string, answers: number) => {
    await pi.send({ type: 'prompt', message: text })
    await until(() => {
      const spans = mcpd.trace(text)
      return (
        of(spans, 'model_generation', 'chat stub-1').length >= answers && spans.every((span) => span.end_time)
      )
    }, `the trace of ${text}`).catch((error: Error) => {
      const seen = mcpd.spans().map((span) => `${span.trace_id} ${span.kind} ${span.name} ${span.end_time}`)
      throw new Error(`${error.message}\n${seen.slice(-12).join('\n')}`)
    })
    return mcpd.trace(text)
  }
  const id = async () => ((await pi.send({ type: 'get_state' })).data as { sessionId: string }).sessionId

  test('records a turn with its model calls and tools', async () => {
    const spans = await run('[edit] Write a note.', 4)
    const session = await id()
    const root = only(spans.filter((span) => span.is_root))
    assert.equal(root.kind, 'agent_run')
    assert.equal(root.name, 'pi')
    assert.equal(root.status, 'ok')
    assert.equal(root.output, 'I wrote the note.')
    assert.deepEqual(root.tags, ['shop-site', 'topic/one'])
    assert.deepEqual(root.metadata, { folder: 'shop-site', branch: 'topic/one', session })
    assert.deepEqual(mcpd.keys, new Set(['Bearer key-1']))
    for (const { correlation, trace_id } of spans) {
      assert.equal(trace_id, root.trace_id)
      assert.equal(correlation.project, 'shop')
      assert.equal(correlation.session_id, session)
      assert.equal(correlation.thread_id, session)
      assert.equal(correlation.service_name, 'pi')
    }

    const [first, second, , last] = of(spans, 'model_generation') as [WireSpan, WireSpan, WireSpan, WireSpan]
    assert.equal(first.parent_span_id, root.span_id)
    assert.equal(first.model, 'stub-1')
    assert.equal(first.provider, 'stub')
    assert.equal(first.usage?.input_tokens, 1000)
    assert.equal(first.usage?.output_tokens, 50)
    assert.equal(first.usage?.input_details.cache_read, 400)
    assert.equal(first.usage?.output_details.reasoning, 10)
    assert.equal(first.cost?.total_cost.toFixed(5), '0.00178')
    assert.equal(typeof first.attributes?.['mcpd.time_to_first_token_ms'], 'number')
    const prompt = first.input as { messages: { role: string; content: string }[]; tools: string[] }
    assert.deepEqual(
      prompt.messages.map((message) => message.role),
      ['system', 'user'],
    )
    assert.match(prompt.messages[0]?.content ?? '', /pi/)
    assert.equal(prompt.messages[1]?.content, '[edit] Write a note.')
    assert.ok(prompt.tools.includes('bash'))
    const answer = first.output as Record<string, unknown>
    assert.equal(answer.content, 'I list the files.')
    assert.equal(answer.reasoning, 'First I look at the folder.')
    assert.equal((answer.tool_calls as { name: string }[])[0]?.name, 'bash')
    const later = second.input as { earlier_messages: number; messages: { role: string }[] }
    assert.equal(later.earlier_messages, 2)
    assert.deepEqual(
      later.messages.map((message) => message.role),
      ['assistant', 'tool'],
    )
    assert.deepEqual(last.attributes?.['gen_ai.response.finish_reasons'], ['stop'])

    const [bash, write, edit] = of(spans, 'tool_call') as [WireSpan, WireSpan, WireSpan]
    assert.deepEqual(bash.input, { command: 'echo listed' })
    assert.equal(bash.output, 'listed\n')
    assert.equal(bash.attributes?.exit_code, 0)
    assert.equal(bash.parent_span_id, root.span_id)
    assert.equal(write.name, 'write')
    assert.equal(write.status, 'ok')
    assert.match((edit.output as { patch: string }).patch, /\+a better note/)
    assert.ok((first.end_time ?? '') <= bash.start_time)
  })

  test('puts the prompts of a session in one conversation', async () => {
    const [root] = await run('[hello] Two.', 1)
    assert.equal(root?.correlation.thread_id, await id())
    const call = only(of(mcpd.trace('[hello] Two.'), 'model_generation'))
    const { messages, earlier_messages } = call.input as { messages: unknown[]; earlier_messages?: number }
    assert.equal(earlier_messages, undefined)
    assert.ok(messages.length > 5, 'the first call of a turn holds the full prompt')
  })

  test('records tools that run at the same time', async () => {
    const [one, two] = of(await run('[parallel] Go.', 2), 'tool_call') as [WireSpan, WireSpan]
    assert.deepEqual([one.output, two.output].sort(), ['one\n', 'two\n'])
    assert.ok(two.start_time < (one.end_time ?? ''))
  })

  test('records the error of a tool', async () => {
    const spans = await run('[missing] Read it.', 2)
    const read = only(of(spans, 'tool_call'))
    assert.equal(read.status, 'ok', 'the model reads the error, so the run goes on')
    assert.match(read.error?.message ?? '', /no[\\/]such[\\/]file\.txt/)
    assert.equal(spans.find((span) => span.is_root)?.status, 'ok')
  })

  test('records the exit code of a command', async () => {
    const bash = only(of(await run('[exit] Run it.', 2), 'tool_call'))
    assert.equal(bash.attributes?.exit_code, 3)
    assert.equal(bash.status, 'ok')
    assert.ok(bash.error)
    assert.match(String(bash.output), /broken/)
  })

  test('records the error of a model call', async () => {
    const spans = await run('[refused] No.', 1)
    const call = only(of(spans, 'model_generation'))
    assert.equal(spans.find((span) => span.is_root)?.status, 'error')
    assert.equal(call.status, 'error')
    assert.match(call.error?.message ?? '', /the stub refuses this prompt/)
    assert.equal(call.usage, undefined)
  })

  test('records a request that pi repeats', async () => {
    const spans = await run('[overloaded] Try again.', 2)
    assert.deepEqual(
      of(spans, 'model_generation').map((span) => span.status),
      ['error', 'ok'],
    )
    assert.equal(spans.find((span) => span.is_root)?.status, 'ok')
  })

  test('nests a pi that a tool starts', async () => {
    const spans = await run('[agent] Ask an agent.', 3)
    const tool = only(of(spans, 'tool_call'))
    const child = only(of(spans, 'agent_run').filter((span) => !span.is_root))
    assert.equal(child.parent_span_id, tool.span_id)
    assert.equal(child.input, '[hello] Greet the parent.')
    assert.equal(child.output, 'Hello from the stub.')
    assert.equal(child.correlation.thread_id, await id())
    assert.notEqual(child.metadata?.session, await id())
  })

  test('marks a turn that someone stops', async () => {
    await pi.send({ type: 'prompt', message: '[slow] Count.' })
    await until(() => of(mcpd.trace('[slow] Count.'), 'model_generation').length > 0, 'the model call')
    await pi.send({ type: 'abort' })
    await until(() => mcpd.trace('[slow] Count.').every((span) => span.end_time), 'the end of the turn')
    const spans = mcpd.trace('[slow] Count.')
    assert.equal(spans.find((span) => span.is_root)?.status, 'cancelled')
    assert.equal(only(of(spans, 'model_generation')).status, 'cancelled')
  })

  test('gives a follow-up a trace of its own and joins a prompt that steers', async () => {
    await pi.send({ type: 'prompt', message: '[parallel] First.' })
    await pi.send({ type: 'steer', message: 'Be quick.' })
    await pi.send({ type: 'follow_up', message: '[hello] Second.' })
    await until(
      () => mcpd.trace('[hello] Second.').some((span) => span.is_root && span.end_time),
      'the second trace',
    )
    const first = mcpd.trace('[parallel] First.')
    assert.equal(of(first, 'model_generation').length, 2)
    assert.match(JSON.stringify(of(first, 'model_generation')[1]?.input), /Be quick\./)
    assert.equal(first.find((span) => span.is_root)?.output, 'Both commands ran.')
    assert.equal(mcpd.trace('Be quick.').length, 0)
  })

  test('records a compaction', async () => {
    await run('[hello] Remember this.', 1)
    await pi.send({ type: 'compact' })
    const calls = () => of(mcpd.trace('[hello] Remember this.'), 'model_generation', 'compaction')
    await until(() => calls().some((span) => span.end_time), 'the compaction')
    const call = only(calls())
    // pi can ask for a summary of the older part and one of the newer part.
    assert.ok((call.usage?.input_tokens ?? 0) >= 1000)
    assert.match(String(call.output), /Greet the user/)
  })

  test('keeps two sessions at the same time apart', async () => {
    const other = home.start(home.folder('other-site'))
    try {
      await Promise.all([
        pi.send({ type: 'prompt', message: '[parallel] Left.' }),
        other.send({ type: 'prompt', message: '[parallel] Right.' }),
      ])
      const texts = ['[parallel] Left.', '[parallel] Right.']
      await until(
        () =>
          texts.every((text) => {
            const spans = mcpd.trace(text)
            return of(spans, 'model_generation').length === 2 && spans.every((span) => span.end_time)
          }),
        'both traces',
      )
      const folders = texts.map((text) => mcpd.trace(text).find((span) => span.is_root)?.metadata?.folder)
      assert.deepEqual(folders, ['shop-site', 'other-site'])
      for (const text of texts) assert.equal(of(mcpd.trace(text), 'tool_call').length, 2)
    } finally {
      await other.stop()
    }
  })

  test('goes on after a new session', async () => {
    const before = await id()
    await pi.send({ type: 'new_session' })
    const [root] = await run('[hello] In a new session.', 1)
    assert.notEqual(root?.correlation.thread_id, before)
  })

  test('sends the trace of a pi that ends after one prompt', async () => {
    await home.print(folder, '[hello] Only once.')
    const spans = mcpd.trace('[hello] Only once.')
    assert.equal(spans.length, 2)
    assert.ok(spans.every((span) => span.end_time))
  })
})

test('records a command of PowerShell and the pi that it starts', {
  skip: process.platform === 'win32' ? false : 'pi has this tool on Windows only',
}, async (t) => {
  const mcpd = await startReceiver()
  t.after(() => mcpd.close())
  const home = makeHome(stub.url, { endpoint: mcpd.url }, { defaultTools: ['read', 'powershell'] })
  t.after(() => home.remove())
  await home.print(home.folder('shop-site'), '[powershell] Run it.')
  const spans = mcpd.trace('[powershell] Run it.')
  const shell = only(of(spans, 'tool_call'))
  assert.equal(shell.name, 'powershell')
  assert.equal(shell.attributes?.exit_code, 3)
  assert.match(String(shell.output), /Hello from the stub/)
  assert.equal(only(of(spans, 'agent_run').filter((span) => !span.is_root)).parent_span_id, shell.span_id)
  assert.ok(spans.every((span) => span.end_time))
})

describe('pi with a mcpd that does not work', () => {
  const start = (t: TestContext, settings: Record<string, unknown>) => {
    const home = makeHome(stub.url, settings)
    const folder = home.folder('shop-site')
    const pi = home.start(folder)
    t.after(async () => {
      await pi.stop()
      home.remove()
    })
    return { home, folder, pi }
  }

  const settled = (pi: Pi) => pi.records.some((record) => record.type === 'agent_settled')
  const notices = (pi: Pi) =>
    pi.records
      .filter((record) => record.type === 'extension_ui_request' && record.method === 'notify')
      .map((record) => String(record.message))

  test('says once that the daemon is down', async (t) => {
    const { home, folder, pi } = start(t, { endpoint: 'http://127.0.0.1:9' })
    await pi.send({ type: 'prompt', message: '[edit] Write a note.' })
    await until(() => settled(pi) && notices(pi).length > 0, 'the notice')
    // A second notice would come with the next batch.
    await new Promise((done) => setTimeout(done, 3_000))
    assert.match(only(notices(pi)), /no answer from http:\/\/127\.0\.0\.1:9\. Start mcpd, or set endpoint/)
    const errors = await home.print(folder, '[hello] Print.')
    assert.equal(errors.split('runs are not recorded').length, 2)
  })

  test('says once that the key is wrong', async (t) => {
    const mcpd = await startReceiver()
    t.after(() => mcpd.close())
    mcpd.mode = 'refuse'
    const { pi } = start(t, { endpoint: mcpd.url, apiKey: 'not-the-key' })
    await pi.send({ type: 'prompt', message: '[edit] Write a note.' })
    await until(() => settled(pi) && notices(pi).length > 0, 'the notice')
    await new Promise((done) => setTimeout(done, 2_000))
    assert.match(only(notices(pi)), /refused the key\. Set apiKey to an ingest key/)
    assert.doesNotMatch(only(notices(pi)), /not-the-key/)
  })

  test('works and stops when the daemon never answers', async (t) => {
    const mcpd = await startReceiver()
    t.after(() => mcpd.close())
    mcpd.mode = 'hang'
    const { pi } = start(t, { endpoint: mcpd.url })
    await pi.send({ type: 'prompt', message: '[edit] Write a note.' })
    await until(() => settled(pi), 'the end of the run')
    const took = await pi.stop()
    assert.ok(took < 6_000, `pi took ${took} ms to stop`)
  })

  test('leaves the content out', async (t) => {
    const mcpd = await startReceiver()
    t.after(() => mcpd.close())
    const { pi } = start(t, { endpoint: mcpd.url, content: false })
    for (const message of ['[edit] Keep this secret.', '[missing] And this.']) {
      pi.records.length = 0
      await pi.send({ type: 'prompt', message })
      await until(() => settled(pi), 'the end of the run')
    }
    await pi.stop()
    const sent = mcpd.bodies.join('\n')
    for (const text of ['Keep this secret', 'I wrote the note', 'echo listed', 'note.txt', 'file.txt'])
      assert.ok(!sent.includes(text), `${text} was sent`)
    const spans = mcpd.spans()
    assert.ok(spans.every((span) => span.input === undefined && span.output === undefined))
    assert.equal(of(spans, 'model_generation')[0]?.usage?.input_tokens, 1000)
    assert.ok(only(spans.filter((span) => span.name === 'read')).error)
  })
})
