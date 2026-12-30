import assert from 'node:assert/strict'
import { test } from 'node:test'
import { PromptHistory, parameters } from '../src/prompt.ts'

const user = (content: string) => ({ role: 'user', content })

test('the first prompt is whole and a later one holds what is new', () => {
  const history = new PromptHistory()
  const tools = ['read', 'write']
  assert.deepEqual(history.next({ messages: [user('one')], tools }), { messages: [user('one')], tools })
  assert.deepEqual(history.next({ messages: [user('one'), user('two')], tools }), {
    earlier_messages: 1,
    messages: [user('two')],
  })
})

test('a prompt whose earlier messages changed is whole again', () => {
  const history = new PromptHistory()
  history.next({ messages: [user('one'), user('two')] })
  const messages = [user('a summary'), user('two'), user('three')]
  assert.deepEqual(history.next({ messages }), { messages })
})

test('a repeated prompt is whole', () => {
  const history = new PromptHistory()
  history.next({ messages: [user('one')] })
  assert.deepEqual(history.next({ messages: [user('one')] }), { messages: [user('one')] })
})

test('a change of the tools is recorded', () => {
  const history = new PromptHistory()
  history.next({ messages: [user('one')], tools: ['read'] })
  const next = history.next({ messages: [user('one'), user('two')], tools: ['read', 'write'] })
  assert.deepEqual(next.tools, ['read', 'write'])
})

test('settings keep zero and drop what is absent', () => {
  assert.deepEqual(parameters({ temperature: 0, topP: undefined, topK: 'many' }, 8_000), {
    hasResponseFormat: false,
    temperature: 0,
    maxTokens: 8_000,
  })
  assert.equal(parameters({}, undefined), undefined)
})
