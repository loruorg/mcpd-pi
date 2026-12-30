# pi-mcpd

- `src/extension.ts` translates the events of pi. `src/tracker.ts` turns them into spans. It knows nothing of pi, so a rule
  about turns, steps or times belongs there.
- `tracker.ts`, `prompt.ts`, `project.ts` and `client.ts` are the same files in
  [mcpd-opencode](https://github.com/loruorg/mcpd-opencode). Change both.
- pi runs the TypeScript in `src` as it is. There is no build, and imports name the `.ts` file.
- The extension has one dependency of its own, `mcpd-sdk`. pi supplies its packages, so they are peer dependencies.
- Nothing may throw into pi, wait for the network in a handler or write to standard output, which can be a protocol.
- A change of what is recorded needs a test in `test/host/pi.test.ts`, which runs the real pi.
