import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** What Windows programs and PowerShell do not start without. */
const WINDOWS = [
  'PATHEXT',
  'SystemRoot',
  'SystemDrive',
  'ComSpec',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'PROCESSOR_ARCHITECTURE',
]

/** The variables of a program that is tested. Its home is the folder `home`, and it sees no setting of the user. */
export function environment(home: string): Record<string, string> {
  const path = process.env.PATH ?? ''
  if (process.platform !== 'win32') return { PATH: path, HOME: home, TMPDIR: tmpdir() }
  return {
    PATH: path,
    USERPROFILE: home,
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    TEMP: tmpdir(),
    TMP: tmpdir(),
    ...Object.fromEntries(WINDOWS.map((name) => [name, process.env[name] ?? ''])),
  }
}
