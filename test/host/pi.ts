// Runs the real pi in RPC mode, in an agent folder of its own.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { environment } from './environment.ts'

const root = resolve(import.meta.dirname, '../..')

/** The script of pi, which Node runs. The other files that npm makes for it differ between systems. */
const script = process.env.PI ?? join(root, 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js')

/** How a shell starts it. */
export const command = `"${process.execPath}" "${script}"`

export interface Home {
  /** Makes a folder with a git repository on the branch `topic/one`. */
  folder: (name: string) => string
  start: (folder: string) => Pi
  /** Runs one prompt and ends, as `pi -p` does. Gives what pi wrote to its error output. */
  print: (folder: string, text: string) => Promise<string>
  remove: () => void
}

export interface Pi {
  send: (command: { type: string } & Record<string, unknown>) => Promise<Record<string, unknown>>
  /** The records that pi wrote, such as events and notices. */
  records: Record<string, unknown>[]
  errors: () => string
  /** Stops pi as a client does, and gives the time that took. */
  stop: () => Promise<number>
}

export function makeHome(
  model: string,
  mcpd: Record<string, unknown>,
  settings: Record<string, unknown> = {},
): Home {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'pi-mcpd-')))
  const agent = join(home, 'agent')
  mkdirSync(agent)
  writeFileSync(
    join(agent, 'models.json'),
    JSON.stringify({
      providers: {
        stub: {
          baseUrl: `${model}/v1`,
          api: 'openai-completions',
          apiKey: 'none',
          models: [
            {
              id: 'stub-1',
              reasoning: true,
              contextWindow: 100_000,
              maxTokens: 8_000,
              cost: { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 },
            },
          ],
        },
      },
    }),
  )
  writeFileSync(
    join(agent, 'settings.json'),
    JSON.stringify({
      defaultProvider: 'stub',
      defaultModel: 'stub-1',
      packages: [process.env.PI_PACKAGE ?? root],
      retry: { baseDelayMs: 100 },
      // The sessions of the tests are short, and pi must still find something to compact.
      compaction: { keepRecentTokens: 1 },
      mcpd,
      ...settings,
    }),
  )
  const env = {
    ...environment(home),
    PI_CODING_AGENT_DIR: agent,
    ...(process.env.PI_PACKAGE ? {} : { PI_OFFLINE: '1' }),
  }
  const run = (folder: string, args: string[]) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: folder,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    // Without this, a test that fails before it stops pi would keep the test process alive.
    const kill = () => child.kill('SIGKILL')
    process.once('exit', kill)
    child.once('exit', () => process.off('exit', kill))
    return child
  }
  return {
    folder: (name) => {
      const folder = join(home, name)
      mkdirSync(folder)
      execFileSync('git', ['init', '-q', '-b', 'topic/one'], { cwd: folder })
      return folder
    },
    start: (folder) => connect(run(folder, ['--mode', 'rpc'])),
    print: async (folder, text) => {
      const child = run(folder, ['-p', text])
      const errors = collect(child)
      child.stdin.end()
      await exit(child)
      return errors()
    },
    remove: () => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  }
}

type Running = ReturnType<typeof spawn> & {
  stdin: NonNullable<ChildProcess['stdin']>
  stdout: NonNullable<ChildProcess['stdout']>
  stderr: NonNullable<ChildProcess['stderr']>
}

function collect(child: Running): () => string {
  let text = ''
  child.stderr.on('data', (chunk: Buffer) => {
    text += chunk
  })
  return () => text
}

function connect(child: Running): Pi {
  const records: Record<string, unknown>[] = []
  const waiting = new Map<unknown, (record: Record<string, unknown>) => void>()
  const errors = collect(child)
  let rest = ''
  child.stdout.on('data', (chunk: Buffer) => {
    const lines = (rest + chunk).split('\n')
    rest = lines.pop() ?? ''
    for (const line of lines) {
      const record = JSON.parse(line) as Record<string, unknown>
      records.push(record)
      if (record.type === 'response') waiting.get(record.id)?.(record)
    }
  })
  let count = 0
  return {
    records,
    errors,
    send: (command) =>
      new Promise((done, fail) => {
        const id = `request-${++count}`
        waiting.set(id, (record) => {
          waiting.delete(id)
          if (record.success) done(record)
          else fail(new Error(`${command.type}: ${String(record.error)}`))
        })
        child.stdin.write(`${JSON.stringify({ id, ...command })}\n`)
      }),
    stop: async () => {
      const from = Date.now()
      child.stdin.end()
      await exit(child)
      return Date.now() - from
    },
  }
}

function exit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((done) => {
    const force = setTimeout(() => child.kill('SIGKILL'), 30_000)
    child.once('exit', () => {
      clearTimeout(force)
      done()
    })
  })
}

export async function until(test: () => boolean, what: string, limit = 60_000) {
  const end = Date.now() + limit
  while (!test()) {
    if (Date.now() > end) throw new Error(`Waited ${limit} ms for ${what}`)
    await new Promise((done) => setTimeout(done, 50))
  }
}
