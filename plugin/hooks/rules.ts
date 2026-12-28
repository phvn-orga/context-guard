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

export type Thresholds = { lower: number; upper: number }

const DEFAULTS: Thresholds = { lower: 150_000, upper: 300_000 }

/** The two thresholds from the options; an upper one under the lower one counts as equal to it. */
export const thresholdsFrom = (options: Readonly<Record<string, unknown>>): Thresholds => {
  const read = (v: unknown, otherwise: number) => (typeof v === 'number' && v > 0 ? v : otherwise)
  const lower = read(options.lowerThreshold, DEFAULTS.lower)
  return { lower, upper: Math.max(lower, read(options.upperThreshold, DEFAULTS.upper)) }
}

/** The thresholds held to the model's window, so that both are met before it is full. */
export const withinWindow = (t: Thresholds, window: number): Thresholds => ({ lower: Math.min(t.lower, window * 0.5), upper: Math.min(t.upper, window * 0.75) })

/** How many thresholds this size is over: 0, 1 or 2. */
export const levelOf = (tokens: number, t: Thresholds): 0 | 1 | 2 => (tokens >= t.upper ? 2 : tokens >= t.lower ? 1 : 0)

const k = (tokens: number) => `${Math.round(tokens / 1000)}k`

/** The tool's full name, as TOOL.name gives it under this plugin. */
export const TOOL_FULL_NAME = 'mcp__context-guard__compact'

/** The line that tells the agent the size of its context, and what that size calls for. */
export const sizeText = (tokens: number, t: Thresholds): string =>
  [
    `Context: ${k(tokens)} tokens.`,
    `Context: ${k(tokens)} tokens, over ${k(t.lower)}. Send research to subagents when only its conclusion will be used, and compact between two topics (${TOOL_FULL_NAME}).`,
    `Context: ${k(tokens)} tokens, over ${k(t.upper)}. Finish the step under way, then compact (${TOOL_FULL_NAME}).`,
  ][levelOf(tokens, t)]!

// ---- The tool ----

export const TOOL = {
  name: 'compact',
  description: [
    'Compacts this conversation: a summary takes the place of what was said so far, so that each request costs less. You decide when, without asking the person. It runs once your turn has ended; if something remains to do at once, the work then resumes by itself.',
    'When: between two topics or two finished steps, never in the middle of one. The size of your context comes with each prompt, and says when it calls for a compaction.',
    'note: all that has to survive, since it joins the summary and nothing else does: the decisions and why they were taken, the state of the work, what the person asked that still holds, and the references needed to go on (paths, branches, URLs, ids, commands). Write nothing elsewhere to prepare a compaction: no file, no CLAUDE.md, no memory, no issue, created or edited for the occasion. Work in progress stays where it already lives: the branch, the tracking item, the register of topics.',
    'next: what you do right after, as an instruction to yourself. Leave it out when nothing remains to do at once: the session then waits for the person.',
    'model, with modelReason: only for a long run of work clearly above or below the model you run on, which you already know and start at once with next. The person is not asked, and a weaker model holds for that work only. Leave it out otherwise: the model stays. A short heavy task goes to a subagent on a stronger model instead.',
    'Rather than letting the context grow, send research to a subagent when only its conclusion will be used afterwards. Material you will work on stays in the session.',
    'After the call, end your turn. The call is refused, with the reason, when the context is still small (unless you ask for another model), when a subagent or a workflow still runs, or when a question waits for the person. A prompt the person sends before the compaction starts goes first and drops it.',
  ].join('\n'),
  inputSchema: {
    type: 'object',
    properties: {
      note: { type: 'string', description: 'What has to survive: decisions, state of the work, references.' },
      next: { type: 'string', description: 'What remains to do at once, as an instruction; left out when nothing does.' },
      model: { type: 'string', enum: [...MODELS], description: 'The model that work calls for, when it is not the one you run on.' },
      modelReason: { type: 'string', description: 'Why that work calls for it.' },
    },
    required: ['note'],
  },
}

/** A call of the tool, read. */
export type Ask = { note: string; next: string | null; asked: ContextGuardAskedModel | null }

/** A call's input as an ask, or what is wrong with it. */
export const askFrom = (input: unknown): Ask | { error: string } => {
  const v = (input ?? {}) as Record<string, unknown>
  const text = (x: unknown) => (typeof x === 'string' ? x.trim() : '')
  const [note, next, reason] = [text(v.note), text(v.next), text(v.modelReason)]
  if (!note) return { error: 'note is empty: it is all that joins the summary. Give the decisions, the state of the work and the references needed to go on.' }
  if (v.model === undefined || v.model === null || v.model === '') return { note, next: next || null, asked: null }
  if (!isModel(v.model)) return { error: `model is one of ${MODELS.join(', ')}.` }
  if (!next) return { error: 'a model is asked for the work that follows at once, and next names none: say what it is, or leave model out.' }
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
    ...(s.isAsking ? ['a question is open on the person\'s screen: wait for the answer.'] : []),
    ...questions.map(t => `a question waits for the person on the topic "${t.label}" (${t.questions.join('; ')}): the answer needs what was said before it.`),
  ]
}

/** Why a compaction is refused, each reason apart; empty when it is accepted. `current`: the model that runs. */
export const refusalsOf = (ask: Ask, s: Situation & { tokens: number | null; current: ContextGuardFamily | null; canChangeModel: boolean }, t: Thresholds): string[] => {
  // The model that already runs is no change.
  const asked = ask.asked && ask.asked.model !== s.current ? ask.asked.model : null
  const isWeaker = asked !== null && s.current !== null && tierOf(asked) < tierOf(s.current)
  const above = isWeaker ? s.topics.filter(x => x.model !== null && tierOf(x.model) > tierOf(asked)) : []
  return [
    ...blockersOf(s),
    ...above.map(x => `the open topic "${x.label}" calls for ${x.model}, above ${asked}: leave model out, or update the topic if its remaining work calls for less.`),
    ...((asked === null || !s.canChangeModel) && (s.tokens === null || s.tokens < t.lower)
      ? [`the context holds ${s.tokens === null ? 'too little to be measured' : `${k(s.tokens)} tokens`}, under the ${k(t.lower)} from which a compaction pays: go on.${asked !== null ? ' auto-model is not installed, so the model cannot change.' : ''}`]
      : []),
  ]
}

export const refusalText = (reasons: readonly string[]): string => `No compaction: ${reasons.join(' Also, ')}`

/** What the agent reads when its compaction is accepted. */
export const acceptedText = (ask: Ask, tasks: readonly ContextGuardTask[] = []): string =>
  [
    'The compaction runs once this turn has ended',
    ask.next === null ? ', then the session waits for the person.' : `, then the work resumes with your next${ask.asked ? `, on ${ask.asked.model} when auto-model is installed` : ''}.`,
    tasks.length ? ` Still running in the background (${named(tasks)}): the summary will say so. Stop with TaskStop what is no longer needed.` : '',
    ' End your turn now, with a line to the person on where the work stands.',
  ].join('')

/** What the summarizer is told: the note is the agent's, and joins the summary whole. */
export const instructionsText = (note: string, tasks: readonly ContextGuardTask[] = []): string =>
  `The agent whose work this is left the note below for after the compaction. Carry all of it into the summary, its decisions and references word for word, and do not contradict it.\n\n<note>\n${note}${tasks.length ? `\n\nStill running in the background: ${named(tasks)}` : ''}\n</note>`

/** The prompt that resumes the work when the compaction did not run. */
export const notRunText = (why: string, next: string | null): string => `The compaction you asked for did not run: ${why}${next === null ? '' : `\n\nWhat you had left to do: ${next}`}`

/** The prompt that resumes the work when the person wrote during the compaction: their words may have changed the plan. */
export const resumeAfterPersonText = (next: string): string =>
  `Before the compaction, you had this left to do: ${next}\n\nThe person wrote since. Do it only if it still agrees with what they said.`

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
