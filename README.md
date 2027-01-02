# context-guard

A Claude Code mod that lets the agent manage its own context. The agent sees how large its context is, compacts it by itself between two pieces of work, and may ask to go on with another model.

## Install

```sh
claude plugin marketplace add phvn-orga/context-guard
claude plugin install context-guard@context-guard
```

Turn automatic compaction off in `/config` (or set `"autoCompactEnabled": false`). Otherwise Claude Code may still compact in the middle of a step.

Linux and Windows are both supported.

## What it does

- **Tells the agent what a compaction is for**, so that it judges when one is worth it: with the first prompt of a conversation, then again after a compaction or a resume.
- **Tells it the size of its context**, in one line with each prompt, and during a long turn when a threshold is passed. Both go at the end of the conversation, so the prompt cache holds.
- **Gives it a tool to compact**, `mcp__context-guard__compact`. The agent decides when, without asking you. The compaction runs once its turn has ended, then the work resumes by itself.
- **Checks that the moment is safe**, and refuses otherwise, with the reason. When the reason does not depend on what the call says, the call is stopped before the agent writes its note.
- **Records every compaction**, whoever asked for it.

### What the agent is told

A compaction makes the requests that follow it cheaper, so it pays only when enough work is still to come in the conversation. The agent is told to:

- go on without compacting under 250k tokens, unless the work that follows calls for another model (said only when auto-model is installed);
- above, compact between two pieces of work when a long one follows, such as a new request that just came in;
- not compact when the work is finished or nearly so;
- send research to subagents when only its conclusion will be used.

| Size of the context | What the line with each prompt says |
|---|---|
| Under 250k tokens | Do not compact |
| From 250k | About how many requests a compaction takes to pay back, to compare with the work that remains |
| From three quarters of the model's window | The context is nearly full: compact before going on, if work remains |

On a model with a smaller window, the 250k come down to half of it.

A compaction has a cost: the summary to write, the new context to cache, the files to read again. Each request after it costs less, so it pays back after about 32 to 101 requests at 250k tokens, and 19 to 59 at 350k. The first figure counts a cache read at the API price of Opus 5.6, the second at 0.3 times that price, since its weight in a subscription's usage limit is not published. Both are estimates.

### The tool

| Field | Content |
|---|---|
| `note` | All that has to survive: decisions, state of the work, references. It joins the summary, and replaces the state an earlier summary gave: finished work is left out, decisions and constraints that still hold are kept. |
| `next` | The work to go on with, required. It becomes the prompt that resumes the work, or joins the turn of a prompt that arrived meanwhile. To compact with no work to follow, run `/compact` yourself. |
| `model`, `modelReason` | The model that work calls for, and why, when it is not the one that runs. |

The agent is told to write nothing elsewhere to prepare a compaction: no file, no `CLAUDE.md`, no memory, no issue.

### When it refuses

Before the note is written:

- The context is under the lower threshold. When auto-model is installed, the agent may call again in the same turn to ask for another model.
- A subagent or a workflow still runs. A background command or a monitor does not refuse: the agent is told it runs, and so is the summary.
- A question waits for you: a dialog is open, or an open topic of the [topics](https://github.com/phvn-orga/topics) register has one.
- A subagent makes the call: only the main conversation can be compacted.

On the whole call, where the checks above run again:

- `note` or `next` is empty.
- Another model is asked for without a reason, or the one asked for already runs and the context is under the lower threshold.
- A weaker model is asked for while an open topic calls for more.

A refused call also takes back a compaction accepted earlier in the same turn.

A prompt you send before the compaction starts goes first, and the compaction is dropped. If the compaction does not run for another reason, the agent is told why and goes on with what it had left to do.

A prompt that arrives during the compaction (yours, an approval, another mod's message) waits for its end. The agent then handles both in one turn: it reads the prompt, does the work it had left first, then handles the prompt. What you wrote wins when it changes or cancels that work. Several prompts from the same source share that turn. When their sources differ, such as one you typed and an approval, Claude Code runs them one by one: the first shares the turn, and the others follow in order.

### Another model

The mod does not change the model itself: it publishes the one asked for, and [auto-model](https://github.com/phvn-orga/auto-model) (0.4.0 or later) runs the work that resumes on it. Without auto-model, the model stays, and asking for another one does not lift the lower threshold.

When a prompt arrived during the compaction, the turn it shares with the work still runs on the model asked for. This takes auto-model 0.8.0 or later, which also reads the work to pick the effort.

## Command

`/context-guard` lists the ten latest compactions of all your sessions: who asked, the size and the model before and after, the note, what remained to do, and the files written during the turn that asked. The latest 200 are kept.

## Options

Set them with `/config` or at install.

| Option | Default | Description |
|---|---|---|
| `lowerThreshold` | `250000` | Context size, in tokens, from which a compaction may pay. Below it, one is refused unless it changes the model. |

## State it publishes

For other mods. Types are in `plugin/types/index.d.ts`.

| Key | Content |
|---|---|
| `askedModel` | The model asked for with the last compaction, as `{ model, reason }`, or null. Written before each prompt the mod sends to resume the work, and valid for that prompt alone: `prompt.submit` tells it by its origin, `{ kind: 'plugin', name: 'context-guard' }`. |
| `sharedTurn` | The last turn the work shared with a prompt that arrived during the compaction, as `{ turnId, work, asked }`, or null. Written before that turn's first request, and valid for that turn alone. |
| `compactions` | The compactions of the current conversation, the oldest first, those before a resume included: when, who asked, the size and the model before and after, the note, what remained to do, the files written. The size and the model after are null until the next response gives them. |
| `watch` | The mod's own bookkeeping: the compaction asked for, the background tasks that run. |

## Known limits

- A compaction the mod did not run is noticed from the context size, which the engine stops giving until the next response. Its asker reads `unknown` when nothing tells it.
- The files listed are those written with Edit, Write and NotebookEdit. A file written by a shell command is not listed.
- In a session nobody is at (`claude -p`, the SDK), the mod does nothing: such a session may exit before the work resumes.

## License

MIT
