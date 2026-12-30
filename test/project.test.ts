import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { Project } from '../src/project.ts'

let folder: string
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.com', ...args], { cwd }).toString()

before(() => {
  folder = mkdtempSync(join(tmpdir(), 'pi-mcpd-project-'))
})
after(() => rmSync(folder, { recursive: true, force: true }))

test('reads the branch of a repository, a folder in it, a worktree and a detached head', () => {
  const main = join(folder, 'main')
  mkdirSync(join(main, 'src'), { recursive: true })
  git(main, 'init', '-q', '-b', 'topic/one')
  const project = new Project(main)
  assert.equal(project.folder, 'main')
  assert.equal(project.branch(), 'topic/one')
  assert.equal(new Project(join(main, 'src')).folder, 'main')
  assert.equal(new Project(join(main, 'src')).branch(), 'topic/one')

  git(main, 'commit', '-q', '--allow-empty', '-m', 'first')
  git(main, 'worktree', 'add', '-q', '-b', 'topic/two', join(folder, 'second'))
  assert.equal(new Project(join(folder, 'second')).branch(), 'topic/two')

  git(main, 'checkout', '-q', '--detach')
  assert.equal(project.branch(), git(main, 'rev-parse', 'HEAD').slice(0, 7))
})

test('a folder without git has no branch', () => {
  const plain = join(folder, 'plain')
  mkdirSync(plain)
  assert.equal(new Project(plain).folder, 'plain')
  assert.equal(new Project(plain).branch(), undefined)
})
