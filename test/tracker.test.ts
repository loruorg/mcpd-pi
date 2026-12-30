import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Mcpd, RecordingSink, type Span } from 'mcpd-sdk'
import { Project } from '../src/project.ts'
import { Tracker } from '../src/tracker.ts'

const model = { model: 'm', provider: 'p' }

function setup(content = true) {
  const sink = new RecordingSink()
  const client = new Mcpd({ sink, project: 'shop', capturePayloads: content, flushOnExit: false })
  const tracker = new Tracker('agent', client, new Project('/work/site'), content)
  const spans = async (): Promise<Span[]> => {
    await client.flush()
    return [...new Map(sink.spans.map((span) => [span.spanId, span])).values()]
  }
  return { tracker, spans }
}

test('a prompt that comes during the work joins the turn', async () => {
  const { tracker, spans } = setup()
  const session = tracker.session('s')
  session.prompt({ at: 1_000, text: 'first' })
  session.modelStart('a', { at: 1_100, ...model })
  session.modelEnd('a', { at: 1_200, continues: true })
  session.prompt({ at: 1_250, text: 'steer' })
  session.modelStart('b', { at: 1_300, ...model })
  session.modelEnd('b', { at: 1_400 })
  session.prompt({ at: 1_500, text: 'second' })
  session.end(1_600)
  const roots = (await spans()).filter((span) => span.isRoot)
  assert.deepEqual(
    roots.map((span) => span.input),
    ['first', 'second'],
  )
  assert.equal(roots[0]?.durationNs, 400e6, 'the first turn ends with its last work')
})

test('a notice goes on with the turn, which ends later', async () => {
  const { tracker, spans } = setup()
  const session = tracker.session('s')
  session.prompt({ at: 1_000, text: 'first' })
  session.end(2_000)
  session.end(3_000)
  assert.equal((await spans())[0]?.durationNs, 1_000e6, 'only the first end counts')
  session.prompt({ at: 4_000, text: 'result of the agent', synthetic: true })
  session.end(5_000)
  const all = await spans()
  assert.equal(all.length, 1)
  assert.equal(all[0]?.durationNs, 4_000e6)
})

test('a session that starts without a prompt still gets a trace', async () => {
  const { tracker, spans } = setup()
  const session = tracker.session('s')
  session.modelStart('a', { at: 1_000, ...model })
  session.modelEnd('a', { at: 1_100 })
  session.end(1_200)
  assert.deepEqual(
    (await spans()).map((span) => span.kind),
    ['agent_run', 'model_generation'],
  )
})

test('a call without a price has no cost, so the daemon prices it', async () => {
  const { tracker, spans } = setup()
  const session = tracker.session('s')
  const tokens = { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 1 } }
  session.modelStart('a', { at: 1_000, ...model })
  session.modelEnd('a', { at: 1_100, tokens, cost: 0 })
  const call = (await spans()).find((span) => span.kind === 'model_generation')
  assert.equal(call?.cost, undefined)
  assert.deepEqual(call?.usage, {
    inputTokens: 14,
    outputTokens: 7,
    totalTokens: 21,
    inputDetails: { text: 10, cacheRead: 3, cacheWrite: 1 },
    outputDetails: { text: 5, reasoning: 2 },
  })
})

test('without content, an error gives its class only', async () => {
  const { tracker, spans } = setup(false)
  const session = tracker.session('s')
  session.prompt({ at: 1_000, text: 'private' })
  session.toolStart('t', { at: 1_100, name: 'read', input: { path: '/private' } })
  session.toolEnd('t', {
    at: 1_200,
    failure: { kind: 'tool.execution', message: 'File not found: /private' },
  })
  session.end(1_300)
  const all = await spans()
  assert.ok(!JSON.stringify(all).includes('private'))
  assert.equal(all.find((span) => span.kind === 'tool_call')?.error?.message, 'tool.execution')
})

test('a turn whose call failed and was repeated is not a failed turn', async () => {
  const { tracker, spans } = setup()
  const session = tracker.session('s')
  session.prompt({ at: 1_000, text: 'first' })
  session.modelStart('a', { at: 1_100, ...model })
  session.modelEnd('a', { at: 1_200, failure: { kind: 'error', message: 'overloaded' } })
  session.fail({ kind: 'error', message: 'overloaded' })
  session.modelStart('b', { at: 1_300, ...model })
  session.modelEnd('b', { at: 1_400 })
  session.end(1_500)
  assert.deepEqual(
    (await spans()).map((span) => span.status),
    ['ok', 'error', 'ok'],
  )
})

test('a call beside no turn has a trace that ends', async () => {
  const { tracker, spans } = setup()
  tracker.session('s').aside('compaction', { from: 1_000, at: 2_000, ...model })
  const all = await spans()
  assert.equal(all.length, 2)
  assert.ok(all.every((span) => span.endTime))
})

test('a session of another process belongs to its step', async () => {
  const { tracker, spans } = setup()
  const parent = { traceId: 'a'.repeat(32), spanId: 'b'.repeat(16) }
  const session = tracker.session('child')
  session.startedElsewhere(parent, 'main')
  session.prompt({ at: 1_000, text: 'task' })
  session.toolStart('one', { at: 1_100, name: 'bash' })
  const tool = session.place
  session.toolStart('two', { at: 1_200, name: 'bash' })
  const both = session.place
  session.end(2_000)
  const [root, first] = await spans()
  assert.equal(root?.traceId, parent.traceId)
  assert.equal(root?.parentSpanId, parent.spanId)
  assert.equal(root?.isRoot, false)
  assert.equal(root?.correlation.threadId, 'main')
  assert.equal(tool?.spanId, first?.spanId)
  assert.equal(both?.spanId, root?.spanId, 'with two tools at work, the turn is the parent')
})
