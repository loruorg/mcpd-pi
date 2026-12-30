# pi-mcpd

An extension that records what [pi](https://pi.dev) does in [mcpd](https://mcpd.sh). Each prompt becomes one trace with
the model calls, the tool calls, the shell output, the file changes and the sub-agents, and with the tokens, the time
and the cost of each step.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="store/run-dark.png" />
  <img alt="A run of pi in mcpd: eight model calls and seven tool calls on one timeline, with the edit that fixes a failing test open beside it" src="store/run.png" />
</picture>

mcpd is open source. You run it yourself as one binary, or use the hosted version. Model calls do not pass through it,
so pi keeps working when mcpd is down.

## Install

Start mcpd on your machine:

```sh
docker run -p 4317:4317 -v mcpd-data:/data ghcr.io/loruorg/mcpd
```

Add the extension to pi:

```sh
pi install git:github.com/loruorg/mcpd-pi
```

Send a prompt in pi, then open http://localhost:4317/app.

## Settings

Without settings, the extension sends to `http://localhost:4317` and uses no key. For another address or the hosted mcpd,
set the variables where you start pi, or add `mcpd` to `~/.pi/agent/settings.json`. An ingest key of the hosted version
comes from [mcpd.sh/app](https://mcpd.sh/app).

```json
{
  "mcpd": {
    "endpoint": "https://api.mcpd.sh",
    "apiKey": "YOUR_INGEST_KEY"
  }
}
```

| Setting    | Variable                | Default                 |                                                            |
| ---------- | ----------------------- | ----------------------- | ---------------------------------------------------------- |
| `endpoint` | `MCPD_ENDPOINT`         | `http://localhost:4317` | The address of mcpd                                        |
| `apiKey`   | `MCPD_API_KEY`          | none                    | An ingest key                                              |
| `project`  | `MCPD_PROJECT`          | `default`               | The project on your own mcpd. A hosted key has its project |
| `content`  | `MCPD_CAPTURE_PAYLOADS` | `true`                  | `false` leaves prompts, answers and tool data out          |

A setting wins over its variable. A project can have its own `mcpd` settings in `.pi/settings.json`.

## What it records

- The prompt, the last answer, the project folder and the git branch. Folder and branch are tags, so you can filter the
  runs by them.
- Each model call: the model, the provider, the thinking level, the answer with its reasoning, the tokens with the cached
  and the reasoning tokens, the cost, the time to the first token and the stop reason. A request that pi repeats is there
  with its error.
- The first model call of a prompt holds the system prompt, the names of the tools and all messages. A later call holds
  the messages that are new and the number of messages before them.
- Each tool call: its input, its output or its error, the exit code of a command and the patch of an edit. pi treats a
  command with an exit code other than 0 as an error, and so does the trace.
- The summary that pi writes when it compacts a session.
- A prompt that you stop is `cancelled`.

The prompts of a pi session have the same thread id, so mcpd shows the session as one conversation. The cost is the one
that pi reports. When pi has no price for a model, mcpd uses its own price book.

pi has no sub-agents of its own. When an extension or a command starts another `pi` process, and that process loads this
extension too, its work is in the same trace, under the tool call that started it.

Pictures in a prompt are named and not sent.

## Privacy

The extension sends its data to the `endpoint` that you set and nowhere else. It has no telemetry. mcpd removes the
secrets that its [redaction rules](https://mcpd.sh/docs/privacy) know before it stores a run.

`"content": false` keeps the prompts, the answers, the tool inputs and outputs and the error texts on your machine. The
models, the tool names, the times, the tokens, the costs, the folder name and the branch are still sent.

## When no run appears

The extension shows one notice in pi when mcpd does not answer or refuses the key. With `pi -p`, the notice is on the error
output. It never stops pi or waits for the network. It holds up to 2,000 steps in memory, and pi waits up to two seconds
for the last ones when it exits.

## Develop

```sh
npm ci
npm run lint
npm run check
npm test
npm run test:pi
```

The last command runs the extension in the real pi against a model server that follows a script.

Questions go to the [issues](https://github.com/loruorg/mcpd-pi/issues) or to hi@mcpd.sh. The
[integration page](https://mcpd.sh/integrations/pi) shows what a run looks like.

## Star History

<a href="https://gitdebt.com/loruorg/mcpd-pi?ref=readme">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.gitdebt.com/api/repos/loruorg/mcpd-pi/chart.svg?theme=dark&animate=1" />
    <img alt="Cumulative GitHub stars for loruorg/mcpd-pi over time" src="https://api.gitdebt.com/api/repos/loruorg/mcpd-pi/chart.svg?theme=light&animate=1" />
  </picture>
</a>

## Contributors

<a href="https://gitdebt.com/loruorg/mcpd-pi?ref=readme">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="https://api.gitdebt.com/api/repos/loruorg/mcpd-pi/stats/contributors.svg?theme=dark&animate=1" />
    <img alt="Everyone who has landed commits in loruorg/mcpd-pi, ranked by commit count" src="https://api.gitdebt.com/api/repos/loruorg/mcpd-pi/stats/contributors.svg?theme=light&animate=1" />
  </picture>
</a>

## License

[Apache-2.0](LICENSE)
