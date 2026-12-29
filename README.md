# context-guard

A Claude Code mod that lets the agent manage its own context. The agent sees how large its context is, compacts it by itself between two steps, and may ask to go on with another model.

## Install

```sh
claude plugin marketplace add phvn-orga/context-guard
claude plugin install context-guard@context-guard
```

Turn automatic compaction off in `/config` (or set `"autoCompactEnabled": false`). Otherwise Claude Code may still compact in the middle of a step.

Linux and Windows are both supported.

## What it does

- **Tells the agent the size of its context**, in one line with each prompt, and during a long turn when a threshold is passed. From the lower threshold, the line also says about how many requests a compaction takes to pay back. The line goes at the end of the conversation, so the prompt cache holds.
- **Gives the agent a tool to compact**, `mcp__context-guard__compact`. The agent decides when, without asking you. The compaction runs once its turn has ended. If something remains to do at once, the work then resumes by itself.
- **Checks that the moment is safe**, and refuses otherwise, with the reason.
- **Records every compaction**, whoever asked for it.

| Size of the context | What the agent is told to do |
|---|---|
| Under 250k tokens | Go on: a compaction is refused, unless it changes the model |
| From 250k | Send research to subagents. Compact between two topics, when enough work remains to pay it back, and not when the next step works on the files just read |
| From 350k | Finish the step under way, then compact |

On a model with a smaller window, the thresholds come down to half and three quarters of it.

A compaction has a cost: the summary to write, the new context to cache, the files to read again. Each request after it costs less, so it pays back after about 32 to 101 requests at 250k tokens, and 19 to 59 at 350k. The first figure counts a cache read at the API price of Opus 5.6, the second at 0.3 times that price, since its weight in a subscription's usage limit is not published. Both are estimates.

### The tool

| Field | Content |
|---|---|
| `note` | All that has to survive: decisions, state of the work, references. It joins the summary, and replaces the state an earlier summary gave: finished work is left out, decisions and constraints that still hold are kept. |
| `next` | What remains to do at once. It becomes the prompt that resumes the work. Without it, the session waits for you, and the compaction is refused under the upper threshold. |
| `model`, `modelReason` | The model that work calls for, and why, when it is not the one that runs. |

The agent is told to write nothing elsewhere to prepare a compaction: no file, no `CLAUDE.md`, no memory, no issue.

### When it refuses

- The context is under the lower threshold, and no other model is asked for.
- The context is between the two thresholds, and nothing remains to do at once.
- A subagent or a workflow still runs. A background command or a monitor does not refuse: the agent is told it runs, and so is the summary.
- A question waits for you: a dialog is open, or an open topic of the [topics](https://github.com/phvn-orga/topics) register has one.
- A model is asked for with nothing to do at once, or without a reason.
- A weaker model is asked for while an open topic calls for more.

A refused call also takes back a compaction accepted earlier in the same turn.

A prompt you send before the compaction starts goes first, and the compaction is dropped. If the compaction does not run for another reason, the agent is told why and goes on with what it had left to do.

### Another model

The mod does not change the model itself: it publishes the one asked for, and [auto-model](https://github.com/phvn-orga/auto-model) (0.4.0 or later) runs the work that resumes on it. Without auto-model, the model stays, and asking for another one does not lift the lower threshold.

## Command

`/context-guard` lists the ten latest compactions of all your sessions: who asked, the size and the model before and after, the note, what remained to do, and the files written during the turn that asked. The latest 200 are kept.

## Options

Set them with `/config` or at install.

| Option | Default | Description |
|---|---|---|
| `lowerThreshold` | `250000` | Context size, in tokens, from which the agent delegates research and compacts between two topics, when enough work remains. |
| `upperThreshold` | `350000` | Context size, in tokens, from which the agent finishes the step under way, then compacts. Under `lowerThreshold`, it counts as equal to it. |

## State it publishes

For other mods. Types are in `plugin/types/index.d.ts`.

| Key | Content |
|---|---|
| `askedModel` | The model asked for with the last compaction, as `{ model, reason }`, or null. Written before each prompt the mod sends to resume the work, and valid for that prompt alone: `prompt.submit` tells it by its origin, `{ kind: 'plugin', name: 'context-guard' }`. |
| `compactions` | The compactions of the current conversation, the oldest first, those before a resume included: when, who asked, the size and the model before and after, the note, what remained to do, the files written. The size and the model after are null until the next response gives them. |
| `watch` | The mod's own bookkeeping: the compaction asked for, the background tasks that run. |

## Known limits

- A compaction the mod did not run is noticed from the context size, which the engine stops giving until the next response. Its asker reads `unknown` when nothing tells it.
- The files listed are those written with Edit, Write and NotebookEdit. A file written by a shell command is not listed.
- In a session nobody is at (`claude -p`, the SDK), the mod does nothing: such a session may exit before the work resumes.

## License

MIT
