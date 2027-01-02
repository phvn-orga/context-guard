// context-guard's rules, pure so the tests pin each one: what the agent is
// told of its context, the tool it asks for a compaction with, what a call of
// it is refused for, which background tasks still run, and how a trace reads.

import type { ContextGuardAskedModel, ContextGuardCompaction, ContextGuardFamily, ContextGuardTask } from '../types'

export const MODELS: readonly ContextGuardFamily[] = ['haiku', 'sonnet', 'opus', 'fable']

const isModel = (v: unknown): v is ContextGuardFamily => (MODELS as readonly unknown[]).includes(v)

/** The family of a model alias or id (`claude-opus-5-6` is `opus`); null for none of the four. */
export const familyOf = (model: unknown): ContextGuardFamily | null =>
  (typeof model === 'string' && MODELS.find(m => model.toLowerCase().includes(m))) || null

const tierOf = (model: ContextGuardFamily) => MODELS.indexOf(model)

// ---- The size of the context ----

/** `lower`: the size from which a compaction may pay. `full`: the size from which the model's window is nearly full. */
export type Thresholds = { lower: number; full: number }

const LOWER = 250_000

/** The thresholds for the model's window, from the options: the lower one is held to half of it. */
export const thresholdsFrom = (options: Readonly<Record<string, unknown>>, window: number): Thresholds => {
  const v = options.lowerThreshold
  return { lower: Math.min(typeof v === 'number' && v > 0 ? v : LOWER, window * 0.5), full: window * 0.75 }
}

/** How many thresholds this size is over: 0, 1 or 2. */
export const levelOf = (tokens: number, t: Thresholds): 0 | 1 | 2 => (tokens >= t.full ? 2 : tokens >= t.lower ? 1 : 0)

const k = (tokens: number) => `${Math.round(tokens / 1000)}k`

/** The tool's full name, as TOOL.name gives it under this plugin. */
export const TOOL_FULL_NAME = 'mcp__context-guard__compact'

// What a compaction costs, in input-token equivalents at the prices of Opus 5.6:
// the summary written (output, 5 times an input token), then the new context and
// the files read again (cache writes, twice one). Measured on two days of sessions.
const TOKENS_AFTER = 80_000
const TOKENS_REREAD = 34_000
const COMPACTION_COST = 5_300 * 5 + 54_000 * 2 + TOKENS_REREAD * 2
// A cache read, at the API price and at 0.3 times it: its weight in a subscription's usage limit is not published.
const CACHE_READS = [0.05, 0.015] as const

/** How many requests a compaction at this size takes to pay back, at each weight of a cache read; null when it never does. */
export const paybackOf = (tokens: number): [number, number] | null => {
  const saved = tokens - TOKENS_AFTER - TOKENS_REREAD
  if (saved <= 0) return null
  const [low, high] = CACHE_READS.map(read => Math.round((COMPACTION_COST + tokens * read) / (saved * read)))
  return [low!, high!]
}

// The one reason to compact a small context; auto-model is what changes the model.
const unlessModel = (canChangeModel: boolean) => (canChangeModel ? ', unless the work that follows calls for another model' : '')

/** What the agent is told once per conversation, and again after a compaction: what a compaction is for, so that it judges when. */
export const standingText = (t: Thresholds, canChangeModel: boolean): string =>
  [
    "The size of this conversation's context comes with each prompt.",
    'A compaction makes the requests that follow it cheaper, so it pays only when enough work is still to come here.',
    `Under ${k(t.lower)} tokens, go on without compacting${unlessModel(canChangeModel)}.`,
    'Above, compact between two pieces of work when a long one follows, such as a new request that just came in.',
    'When the work is finished or nearly so, do not compact: this conversation may not be used again.',
    'Send research to subagents when only its conclusion will be used.',
  ].join(' ')

/** The line that tells the agent the size of its context, with the figures to judge by. */
export const sizeText = (tokens: number, t: Thresholds, canChangeModel: boolean): string => {
  const size = `Context: ${k(tokens)} tokens`
  const level = levelOf(tokens, t)
  if (level === 0) return `${size}, under ${k(t.lower)}: do not compact${unlessModel(canChangeModel)}.`
  if (level === 2) return `${size}: it is nearly full. If work remains, compact before going on.`
  const payback = paybackOf(tokens)
  return payback
    ? `${size}. A compaction pays back after about ${payback[0]} to ${payback[1]} more requests: compare with the work that remains.`
    : `${size}. At this size, a compaction costs more than it saves.`
}

// ---- The tool ----

export const TOOL = {
  name: 'compact',
  description: [
    'Compacts this conversation: a summary takes the place of what was said so far, so that each request costs less. You decide when, without asking the person. It runs once your turn has ended, then the work resumes by itself with next.',
    'note: all that has to survive, since it joins the summary and nothing else does: the decisions and constraints that still hold and why, the state of the work, what the person asked that still holds, and the references needed to go on (paths, branches, URLs, ids, commands). It replaces the state an earlier summary gave: write it anew rather than adding to it, and leave out what is finished, unless what remains depends on it. Write nothing elsewhere to prepare a compaction: no file, no CLAUDE.md, no memory, no issue, created or edited for the occasion. Work in progress stays where it already lives: the branch, the tracking item, the register of topics.',
    'next: what you do right after, as an instruction to yourself: the step to go on with, or the request that just came in.',
    'model, with modelReason: only for a long run of work clearly above or below the model you run on, which you already know and start at once with next. The person is not asked, and a weaker model holds for that work only. Leave it out otherwise: the model stays. A short heavy task goes to a subagent on a stronger model instead.',
    'After the call, end your turn. A prompt the person sends before the compaction starts goes first and drops it.',
  ].join('\n'),
  inputSchema: {
    type: 'object',
    properties: {
      note: { type: 'string', description: 'What has to survive: decisions, state of the work, references.' },
      next: { type: 'string', description: 'The work to go on with, as an instruction.' },
      model: { type: 'string', enum: [...MODELS], description: 'The model that work calls for, when it is not the one you run on.' },
      modelReason: { type: 'string', description: 'Why that work calls for it.' },
    },
    required: ['note', 'next'],
  },
}

/** A call of the tool, read. */
export type Ask = { note: string; next: string; asked: ContextGuardAskedModel | null }

/** A call's input as an ask, or what is wrong with it. */
export const askFrom = (input: unknown): Ask | { error: string } => {
  const v = (input ?? {}) as Record<string, unknown>
  const text = (x: unknown) => (typeof x === 'string' ? x.trim() : '')
  const [note, next, reason] = [text(v.note), text(v.next), text(v.modelReason)]
  if (!note) return { error: 'note is empty: it is all that joins the summary. Give the decisions, the state of the work and the references needed to go on.' }
  if (!next) return { error: 'next is empty: a compaction pays only through the work that follows it. Give that work, or go on without compacting.' }
  if (v.model === undefined || v.model === null || v.model === '') return { note, next, asked: null }
  if (!isModel(v.model)) return { error: `model is one of ${MODELS.join(', ')}.` }
  if (!reason) return { error: `modelReason is empty: say why that work calls for ${v.model}.` }
  return { note, next, asked: { model: v.model, reason } }
}

/** A topic of the topics mod's register, reduced to what this mod reads. */
export type TopicView = { label: string; model: ContextGuardFamily | null; questions: string[] }

/** The open topics of the register as read off the topics mod's state (`{ plugin: 'topics', key: 'register' }`); none for anything else. */
export const openTopicsFrom = (value: unknown): TopicView[] =>
  (Array.isArray(value) ? value : []).flatMap(t => {
    if (typeof t?.label !== 'string' || t.state === 'done') return []
    const asks = Array.isArray(t.asks) ? t.asks : []
    return [{ label: t.label, model: familyOf(t.model), questions: asks.flatMap((a: any) => (typeof a?.question === 'string' ? [a.question] : [])) }]
  })

/** What the session is doing, as the checks read it. */
export type Situation = {
  /** The descriptions of the subagents that still run, and the background tasks. */
  agents: readonly string[]
  tasks: readonly ContextGuardTask[]
  /** A dialog is open on the person's screen. */
  isAsking: boolean
  topics: readonly TopicView[]
}

// A workflow runs subagents, whose reports the work waits for; a command or a monitor may last as long as the session.
const isWorkflow = (t: ContextGuardTask) => t.tool === 'Workflow' || t.tool === 'Agent'
const named = (tasks: readonly ContextGuardTask[]) => tasks.map(t => `${t.id}: ${t.description}`).join('; ')

/** The background tasks a compaction does not wait for: the agent is told of them. */
export const lastingTasks = (tasks: readonly ContextGuardTask[]): ContextGuardTask[] => tasks.filter(t => !isWorkflow(t))

/** What stands in the way of any compaction, now or once the turn has ended. */
export const blockersOf = (s: Situation): string[] => {
  const questions = s.topics.filter(t => t.questions.length > 0)
  const workflows = s.tasks.filter(isWorkflow)
  return [
    ...(s.agents.length ? [`${s.agents.length === 1 ? 'a subagent still runs' : `${s.agents.length} subagents still run`} (${s.agents.join('; ')}): wait for the report.`] : []),
    ...(workflows.length ? [`a workflow or a remote subagent still runs (${named(workflows)}): wait for its end.`] : []),
    ...(s.isAsking ? ['a question is open on the person\'s screen: leave it as it is, and wait for the answer.'] : []),
    ...questions.map(t => `a question waits for the person on the topic "${t.label}" (${t.questions.join('; ')}): the answer needs what was said before it. Leave the question as it is, and wait for the answer.`),
  ]
}

/** Why this size alone refuses a compaction; none from the lower threshold on. */
const tooSmall = (tokens: number | null, t: Thresholds): string[] =>
  tokens === null || tokens < t.lower
    ? [`the context holds ${tokens === null ? 'too little to be measured' : `${k(tokens)} tokens`}, under the ${k(t.lower)} from which a compaction pays: go on.`]
    : []

/** Why a compaction is refused, each reason apart; empty when it is accepted. `current`: the model that runs. */
export const refusalsOf = (ask: Ask, s: Situation & { tokens: number | null; current: ContextGuardFamily | null; canChangeModel: boolean }, t: Thresholds): string[] => {
  // The model that already runs is no change.
  const asked = ask.asked && ask.asked.model !== s.current ? ask.asked.model : null
  const isWeaker = asked !== null && s.current !== null && tierOf(asked) < tierOf(s.current)
  const above = isWeaker ? s.topics.filter(x => x.model !== null && tierOf(x.model) > tierOf(asked)) : []
  return [
    ...blockersOf(s),
    ...above.map(x => `the open topic "${x.label}" calls for ${x.model}, above ${asked}: leave model out, or update the topic if its remaining work calls for less.`),
    ...(asked === null || !s.canChangeModel ? tooSmall(s.tokens, t).map(why => `${why}${asked !== null ? ' auto-model is not installed, so the model cannot change.' : ''}`) : []),
  ]
}

export const refusalText = (reasons: readonly string[]): string => `No compaction: ${reasons.join(' Also, ')}`

// ---- A call stopped as it begins ----

/** Why a call is refused whatever its arguments, known as it begins. `skipsSize`: the size is left to the check of the whole call. */
export const earlyRefusalsOf = (s: Situation & { tokens: number | null }, t: Thresholds, skipsSize: boolean): string[] => [...blockersOf(s), ...(skipsSize ? [] : tooSmall(s.tokens, t))]

/** What the agent reads of a call stopped as it began. `mayAskModel`: calling again for another model gets past the size. */
export const stoppedText = (reasons: readonly string[], mayAskModel: boolean): string =>
  `${refusalText(reasons)} The call was stopped before its note was written, and a placeholder stands for it. The compaction can wait.${mayAskModel ? ' Only if the work that follows calls for another model, call again with model.' : ''}`

/** The arguments of a stopped call, in place of those the agent did not write. The tool's schema takes them, and the whole call's check refuses them. */
export const STOPPED_INPUT = { note: '(stopped before it was written)', next: '' }

/** What the agent reads when its compaction is accepted. */
export const acceptedText = (ask: Ask, tasks: readonly ContextGuardTask[] = []): string =>
  [
    'The compaction runs once this turn has ended',
    `, then the work resumes with your next${ask.asked ? `, on ${ask.asked.model} when auto-model is installed` : ''}.`,
    tasks.length ? ` Still running in the background (${named(tasks)}): the summary will say so. Stop with TaskStop what is no longer needed.` : '',
    ' End your turn now, with a line to the person on where the work stands.',
  ].join('')

/** What the summarizer is told: the note is the agent's, joins the summary whole, and replaces the state an earlier summary gave. */
export const instructionsText = (note: string, tasks: readonly ContextGuardTask[] = []): string =>
  `The agent whose work this is left the note below for after the compaction. Carry all of it into the summary, its decisions and references word for word, and do not contradict it. It gives the current state of the work, in place of the one an earlier summary in this conversation gave: keep from that summary only the decisions and constraints that still hold. Leave out of every section the finished work the note does not mention: its files, its errors, its checks. The list of the person's messages follows the same rule: leave out those whose work is finished, and keep the constraints they gave.\n\n<note>\n${note}${tasks.length ? `\n\nStill running in the background: ${named(tasks)}` : ''}\n</note>`

/** The prompt that resumes the work when the compaction did not run. */
export const notRunText = (why: string, next: string | null): string => `The compaction you asked for did not run: ${why}${next === null ? '' : `\n\nWhat you had left to do: ${next}`}`

/** The row that gives the work to resume to the turn other prompts started. `work`: what the mod's own prompt would have said. */
export const resumeFirstText = (work: string): string =>
  `One or more prompts arrived before you could resume your work, and started this turn. Read them all, do the work below first, then handle them. When the person's words change or cancel this work, follow them.\n\nThe work to resume: ${work}`

/** The prompt that resumes the work when the turn that went first could not be given it. */
export const resumeLaterText = (work: string): string => `Resume the work below, only if it still agrees with what the person wrote since.\n\n${work}`

export const DROPPED_TEXT = 'The compaction you asked for is dropped: this prompt came first. Ask again when it is due.'

// ---- Background tasks ----

// Which field of a tool's result holds the id of the task it left running.
const TASK_ID: Record<string, string> = { Bash: 'backgroundTaskId', PowerShell: 'backgroundTaskId', Monitor: 'taskId', Workflow: 'taskId', Agent: 'taskId' }

/** The background task a tool call left running, from its input and its result; null for none. */
export const taskOf = (tool: string, input: Record<string, unknown>, result: unknown, now: number): ContextGuardTask | null => {
  const r = (result ?? {}) as Record<string, unknown>
  const id = TASK_ID[tool] === undefined ? undefined : r[TASK_ID[tool]!]
  if (typeof id !== 'string') return null
  const said = [input.description, input.command, r.workflowName].find(x => typeof x === 'string' && x !== '')
  const endsAt = tool === 'Monitor' && r.persistent !== true && typeof r.timeoutMs === 'number' ? now + r.timeoutMs : null
  return { id, tool, description: String(said ?? tool).slice(0, 80), endsAt }
}

/** The ids of the tasks a prompt says ended: a notification gives a status with the end alone, not with an event on the way. */
export const endedTasks = (text: string): string[] =>
  [...text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)].flatMap(([, body]) => {
    const id = /<task-id>([^<]+)<\/task-id>/.exec(body!)?.[1]
    return id !== undefined && /<status>[^<]+<\/status>/.test(body!) ? [id] : []
  })

/** The tasks that still run now. */
export const stillRunning = (tasks: readonly ContextGuardTask[], now: number): ContextGuardTask[] => tasks.filter(t => t.endsAt === null || t.endsAt > now)

// ---- Prompts ----

/** Whether the person wrote a submitted prompt: typed, sent from their phone, or passed on by a mod as their own words. */
export const isWrittenByPerson = (e: { isMeta?: true; origin?: { kind: string; asUser?: boolean } }): boolean =>
  !e.isMeta && (e.origin?.kind === 'composer' || e.origin?.kind === 'bridge' || (e.origin?.kind === 'plugin' && e.origin.asUser === true))

// ---- Traces ----

/** How many compactions the store keeps, the latest, and how many the command lists. */
export const TRACES_KEEP = 200
export const TRACES_LISTED = 10

/** A model as a person reads it: `Opus 5.6` from an id, `Opus` from an alias. */
const modelLabel = (model: string): string => {
  const [, family = model, major, minor] = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(model) ?? []
  return `${family.charAt(0).toUpperCase()}${family.slice(1)}${major ? ` ${major}.${minor}` : ''}`
}

const ASKERS: Record<ContextGuardCompaction['by'], string> = {
  agent: 'the agent',
  person: 'the person',
  mod: 'a mod',
  engine: 'Claude Code',
  unknown: 'unknown',
}

/** Who asked, in words. */
export const askerText = (c: Pick<ContextGuardCompaction, 'by' | 'mod'>): string => (c.by === 'mod' && c.mod ? c.mod : ASKERS[c.by])

/** The line of the conversation that says a compaction ran. */
export const ranText = (c: ContextGuardCompaction): string =>
  `Context compacted${c.tokensBefore === null ? '' : ` from ${k(c.tokensBefore)} tokens`}, asked by ${askerText(c)}${c.asked ? `, to go on with ${modelLabel(c.asked.model)} (${c.asked.reason})` : ''}. /context-guard shows the note.`

const indent = (text: string) => text.split('\n').join('\n    ')

const traceText = (c: ContextGuardCompaction): string => {
  const size = (n: number | null) => (n === null ? 'not measured' : k(n))
  const model = (m: string | null) => (m === null ? '?' : modelLabel(m))
  return [
    `${new Date(c.at).toISOString().slice(0, 16).replace('T', ' ')} UTC, asked by ${askerText(c)}, in ${c.cwd}`,
    `  Size: ${size(c.tokensBefore)} → ${size(c.tokensAfter)}`,
    `  Model: ${model(c.modelBefore)} → ${model(c.modelAfter)}${c.asked ? `, asked for ${modelLabel(c.asked.model)}: ${c.asked.reason}` : ''}`,
    `  Note: ${c.note ? indent(c.note) : 'none'}`,
    ...(c.next === null ? [] : [`  Next: ${indent(c.next)}`]),
    `  Files written in that turn: ${c.files.length ? c.files.join(', ') : 'none'}`,
  ].join('\n')
}

/** The latest compactions, for `/context-guard`, the last one first. */
export const tracesText = (traces: readonly ContextGuardCompaction[]): string => {
  if (traces.length === 0) return 'No compaction recorded yet.'
  const latest = [...traces].sort((a, b) => b.at - a.at)
  const more = latest.length > TRACES_LISTED ? `\n\n${latest.length - TRACES_LISTED} older ones are kept.` : ''
  return `${latest.slice(0, TRACES_LISTED).map(traceText).join('\n\n')}${more}`
}
