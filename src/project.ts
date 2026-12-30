import { existsSync, readFileSync } from 'node:fs'
import { basename, dirname, resolve } from 'node:path'

/** The project that a session works in: the git repository around its folder, or the folder itself. */
export class Project {
  readonly folder: string
  readonly #git: string | undefined

  constructor(directory: string) {
    const root = repository(directory)
    this.folder = basename(root ?? directory) || directory
    this.#git = root && resolve(root, '.git')
  }

  /** The branch that is checked out now, or the short commit of a detached head. No git process is started. */
  branch(): string | undefined {
    if (!this.#git) return undefined
    // In a worktree or a submodule, `.git` is a file that names the real folder.
    const link = read(this.#git)?.match(/^gitdir: (.+)$/m)?.[1]
    const head = read(resolve(link ? resolve(dirname(this.#git), link) : this.#git, 'HEAD'))
    if (!head) return undefined
    return head.startsWith('ref: ') ? head.replace(/^ref: (refs\/heads\/)?/, '') : head.slice(0, 7)
  }
}

function repository(directory: string): string | undefined {
  if (existsSync(resolve(directory, '.git'))) return directory
  const parent = dirname(directory)
  return parent === directory ? undefined : repository(parent)
}

function read(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8').trim()
  } catch {
    // The file is absent or is a folder. Both mean that there is no answer here.
    return undefined
  }
}
