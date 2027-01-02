// What the mod does with the engine: tells the main thread the size of its
// context and what a compaction is for, takes its request for one, runs it once
// the turn has ended and resumes the work, and records every compaction, its own
// or not. A request that would be refused whatever it says is stopped as it begins.
//
// The engine refuses a compaction while a turn runs, so a request waits in
// the mod's state for the turn's end. `session.compact` and `classic.Stop`
// do not reach the mods of some accounts: a compaction the mod did not run is
// noticed from the engine's usage figures, which give no size from a
// compaction to the next response, and the background tasks are followed from
// the calls that start them and the notifications that end them.
//
// Prompts that arrive during a compaction wait for its end, then go ahead of any
// prompt the mod submits: in one turn when they come from the same source, else
// one by one. So the work to resume joins the first turn they start, and is a
// prompt of the mod only when none waits.
//
// register.ts wires the engine's events to the functions below.

import { atom, read, update } from 'claude-code'
import type { EngineInterface } from 'claude-code'

import type { ContextGuardAskedModel, ContextGuardAsker, ContextGuardCompaction, ContextGuardPending, ContextGuardSharedTurn, ContextGuardWatch } from '../types'
import {
  DROPPED_TEXT,
  TOOL,
  TRACES_KEEP,
  STOPPED_INPUT,
  TOOL_FULL_NAME,
  acceptedText,
  askFrom,
  blockersOf,
  earlyRefusalsOf,
  endedTasks,
  familyOf,
  instructionsText,
  lastingTasks,
  isWrittenByPerson,
  levelOf,
  notRunText,
  openTopicsFrom,
  ranText,
  refusalText,
  resumeFirstText,
  resumeLaterText,
  refusalsOf,
  sizeText,
  standingText,
  stillRunning,
  stoppedText,
  taskOf,
  thresholdsFrom,
  tracesText,
} from './rules'
import type { Situation, Thresholds } from './rules'

type $ = EngineInterface

// Other mods' values, read without depending on them: typed `unknown` here,
// so each is checked as it is read.
declare module 'claude-code' {
  interface PluginState {
    topics: { register: unknown }
    'auto-model': { picker: unknown }
  }
}

// Plain, with no shape tag: auto-model reads it as it is.
const askedModel = atom({ plugin: 'context-guard', key: 'askedModel' } as const, null as ContextGuardAskedModel | null)
const sharedTurn = atom({ plugin: 'context-guard', key: 'sharedTurn' } as const, null as ContextGuardSharedTurn | null)
// Change the tag when the fields change: a value an earlier version stored outlives a reload.
const EMPTY: ContextGuardWatch = { session: null, pending: null, tasks: [] }
const watch = atom({ plugin: 'context-guard', key: 'watch' } as const, EMPTY, { shape: 'watch-2' })
// Plain too: other mods show it.
const compactions = atom({ plugin: 'context-guard', key: 'compactions' } as const, [] as ContextGuardCompaction[])

function patch($: $, change: Partial<ContextGuardWatch>) {
  return update($, watch, w => ({ ...w, ...change }))
}

let options: Readonly<Record<string, unknown>> = {}

export function readOptions(given: Readonly<Record<string, unknown>>) {
  options = given
}

// ---- What lives only as long as the module ----

// Off in a session nobody is at (`claude -p`, the SDK): it may exit at the end
// of the turn, before a compaction could resume the work.
let isOn = false
let isTurnRunning = false
// A compaction of this mod is under way, and the person sent a prompt since it was asked of the engine.
let isCompacting = false
let hasPersonWritten = false
// The work to resume, from the compaction on, until a turn or a prompt of the mod takes it.
type Work = { text: string; asked: ContextGuardAskedModel | null }
let left: Work | null = null
// The work given as a row, until a response shows that a request carried it: a turn stopped before leaves it to the next.
let given: Work | null = null
// A prompt of the person is dropping the request, and the person pressed Stop since the compaction was asked for.
let isDropping = false
let isStopped = false
// The size and the model of the main thread's last response; a null size: none yet, or none since a compaction.
let last: { tokens: number | null; model: string | null } = { tokens: null, model: null }
// The level of the last size the agent was told: a long turn is told again only past the next threshold.
let toldLevel = 0
// The agent was told what a compaction is for, in the conversation as it stands.
let isTaught = false
// The calls stopped as they began, by id, with what each is answered.
const stoppedCalls = new Map<string, string>()
// The size stopped a call of this turn, which may be made again for another model.
let isSizeSaid = false
// The files the running turn wrote.
let files: string[] = []
// The trace whose size and model after wait for the next response.
let unmeasured: { key: string; trace: ContextGuardCompaction } | null = null
// A `/compact` that was run, by whom and with what to keep, until the compaction is noticed or a request shows there was none.
let commanded: { by: ContextGuardAsker; mod?: string; note: string } | null = null

const EDIT_TOOLS = ['Edit', 'Write', 'NotebookEdit']
const RUNNING = ['pending', 'running', 'waiting']

async function sizeNow($: $): Promise<number | null> {
  return (await $.session.usage()).context.tokens ?? null
}

// The thresholds for the model that runs.
async function thresholdsNow($: $): Promise<Thresholds> {
  return thresholdsFrom(options, (await $.session.usage()).context.window)
}

/** A row the agent reads and the person does not see; it rides the next request. */
function tell($: $, text: string) {
  return $.session.append({ message: { type: 'user', content: [{ type: 'text', text }] } })
}

// ---- The conversation ----

/** `session.start`, a reload of the mod included. */
export async function start($: $, isInteractive: boolean) {
  isOn = isInteractive
  if (!isOn) return
  isTurnRunning = (await $.session.info()).state?.status === 'busy'
  // A reload stays in the conversation, whose compactions are read back all the same.
  if (!(await enter($))) await publish($)
  // A resumed conversation, or a reload: its size is known before the first response.
  last = { ...last, tokens: await sizeNow($) }
  await $.tool.register({ ...TOOL, isDeferred: false })
  await $.command.register({ name: 'context-guard', description: 'Lists the latest compactions: who asked, the size and the model before and after, the note' })
  void purge($).catch(() => undefined)
  // Asked for before the reload, whose timer went with it.
  if ((await read($, watch)).pending && !isTurnRunning) $.clock.after(0, () => void run($).catch(() => undefined))
}

// Another conversation (a /clear, a resume) starts over, but for the background tasks, which go on.
// False when it is still the same one.
async function enter($: $): Promise<boolean> {
  const id = await $.session.id()
  if ((await read($, watch)).session === id) return false
  forget()
  left = null
  given = null
  await patch($, { session: id, pending: null })
  await publish($)
  return true
}

/** The rows were swapped (a /clear, a resume, a rewind): the size known is not theirs. */
export function forget() {
  last = { tokens: null, model: last.model }
  toldLevel = 0
  isTaught = false
  unmeasured = null
}

/** `session.load`, once it ran. */
export async function loaded($: $) {
  if (!isOn) return
  const waiting = unmeasured
  forget()
  // A rewind stays in the conversation: its last compaction still waits for a response.
  if (!(await enter($))) unmeasured = waiting
}

// ---- The tool ----

async function situation($: $): Promise<Situation> {
  const [agents, info, register, now] = await Promise.all([
    $.agent.list(),
    $.session.info(),
    $.state.get({ plugin: 'topics', key: 'register' }).then(r => r.value, () => undefined),
    $.clock.now(),
  ])
  return {
    agents: agents.filter(a => RUNNING.includes(a.status)).map(a => a.description),
    tasks: stillRunning((await read($, watch)).tasks, now),
    isAsking: info.state?.status === 'waiting',
    topics: openTopicsFrom(register),
  }
}

// The model the main thread runs on: what auto-model sends its requests out
// with when it is there, since the response that makes the call has not ended.
async function modelNow($: $) {
  const picker = await $.state.get({ plugin: 'auto-model', key: 'picker' }).then(r => r.value as any, () => undefined)
  return { current: familyOf(picker?.value?.applied?.model) ?? familyOf(last.model), canChangeModel: Boolean(picker) }
}

const SUBAGENT_REFUSAL = `${TOOL.name} is the main thread's: a subagent's context goes with it.`

/** The agent's call. */
export async function onTool($: $, input: any, agentId: string | undefined) {
  const stopped = stoppedCalls.get(input.tool_use_id)
  stoppedCalls.delete(input.tool_use_id)
  if (agentId !== undefined) return { deny: stopped ?? SUBAGENT_REFUSAL }
  if (stopped !== undefined) return refuse($, stopped)
  const ask = askFrom(input)
  if ('error' in ask) return refuse($, ask.error)
  const now = { ...(await situation($)), tokens: await sizeNow($), ...(await modelNow($)) }
  const refusals = refusalsOf(ask, now, await thresholdsNow($))
  if (refusals.length > 0) return refuse($, refusalText(refusals))
  await patch($, { pending: { ...ask, files: null } })
  return { result: acceptedText(ask, lastingTasks(now.tasks)) }
}

// The last call counts: one accepted earlier in the turn does not run after this answer.
async function refuse($: $, why: string) {
  await patch($, { pending: null })
  return { deny: why }
}

// What a call that begins is refused with whatever its arguments, which are not written yet; null when they decide.
async function earlyRefusal($: $, agentId: string | undefined): Promise<string | null> {
  if (agentId !== undefined) return SUBAGENT_REFUSAL
  const now = { ...(await situation($)), tokens: await sizeNow($) }
  const limits = await thresholdsNow($)
  const { canChangeModel } = await modelNow($)
  const reasons = earlyRefusalsOf(now, limits, canChangeModel && isSizeSaid)
  if (reasons.length === 0) return null
  const isSmall = now.tokens === null || now.tokens < limits.lower
  if (isSmall) isSizeSaid = true
  return stoppedText(reasons, isSmall && canChangeModel)
}

const parsed = (json: string): unknown => {
  try {
    return JSON.parse(json || '{}')
  } catch {
    return {}
  }
}

/**
 * The response to a request of any loop. It passes unchanged, up to a call of
 * the tool that would be refused whatever its arguments: that call is given
 * placeholder ones and the response ends there, before the note is written.
 */
export async function* respond($: $, e: any, next: any): AsyncGenerator<any, any> {
  if (!isOn) return yield* next(e)
  let answer = ''
  const calls: { name: string; json: string }[] = []
  const stream = next(e)
  for await (const chunk of stream) {
    if (e.agentId === undefined && ['text', 'thinking', 'tool'].includes(chunk.kind)) given = null
    if (chunk.kind === 'text') answer += chunk.text
    if (chunk.kind === 'input' && calls.length > 0) calls.at(-1)!.json += chunk.json
    if (chunk.kind === 'tool') {
      // A check that fails leaves the call to the one on the whole of it.
      const refusal = chunk.name === TOOL_FULL_NAME ? await earlyRefusal($, e.agentId).catch(() => null) : null
      if (refusal !== null) {
        // Kept first: the engine runs the call as soon as it has the chunks.
        stoppedCalls.set(chunk.id, refusal)
        const { index, id, name } = chunk
        // Without the engine's `ref`, which stands for the call it was still receiving.
        yield { kind: 'tool', index, id, name }
        yield { kind: 'input', index, json: JSON.stringify(STOPPED_INPUT) }
        yield { kind: 'stop', stopReason: 'tool_use', usage: null }
        // Leaving the loop closes the stream beneath, and the model's request with it.
        const toolUses = [...calls.map(c => ({ name: c.name, input: parsed(c.json) })), { name, input: STOPPED_INPUT }]
        return { turnId: e.turnId, index: e.index, answer, toolUses, stopReason: 'tool_use', usage: null }
      }
      calls.push({ name: chunk.name, json: '' })
    }
    yield chunk
  }
  return await stream.result
}

// ---- Running it ----

/** `turn.start` of the main thread. */
export async function turnStarted($: $, turnId: string) {
  isTurnRunning = true
  isSizeSaid = false
  files = []
  await teach($)
  // The turn may start before the engine answers for the compaction: the size, known until then and gone, tells that it ran.
  if (left && (!isCompacting || (last.tokens !== null && (await sizeNow($)) === null))) await join($)
  // Before the turn's first request, where auto-model picks its model.
  const work = given
  if (work) await update($, sharedTurn, () => ({ turnId, work: work.text, asked: work.asked }))
}

/** `turn.complete` of the main thread, once the other hooks are done. */
export async function turnEnded($: $, reason: string) {
  isTurnRunning = false
  if (!isOn) return
  const { pending } = await read($, watch)
  if (!pending) return
  if (reason === 'aborted') {
    await drop($, 'the turn was cut short.')
    return
  }
  const written = files
  // Off the state as it stands: a prompt of the person may have dropped the request meanwhile.
  await update($, watch, w => (w.pending?.files === null ? { ...w, pending: { ...w.pending, files: written } } : w))
  // The engine compacts between two turns only, out of this hook.
  $.clock.after(0, () => void run($).catch(() => undefined))
}

async function run($: $) {
  const now = await situation($)
  const blockers = blockersOf(now)
  // Read last: a prompt of the person meanwhile drops the request.
  const { pending } = await read($, watch)
  if (!pending || isTurnRunning || isCompacting || isDropping) return
  if (blockers.length > 0) {
    await patch($, { pending: null })
    // At once: what blocks may itself keep the session busy.
    return submit($, { text: notRunText(blockers.join(' Also, '), pending.next), asked: null })
  }
  const before = last
  left = { text: pending.next, asked: pending.asked }
  const ran = await compact($, instructionsText(pending.note, lastingTasks(now.tasks)))
  // A turn came first: the person's drops the request, any other is waited for.
  if (ran === 'turn') return hasPersonWritten ? drop($, 'a prompt of the person came first.') : undefined
  if (ran === 'stopped') return drop($, 'the person stopped it.')
  if (ran !== null) return giveUp($, pending, ran.failure)
  await record($, { by: 'agent', note: pending.note, next: pending.next, asked: pending.asked, files: pending.files ?? [] }, before)
  await resume($)
}

// The compaction itself: null once it ran, `turn` when one runs, `stopped` by the person, or why it failed.
async function compact($: $, instructions: string): Promise<null | 'turn' | 'stopped' | { failure: string }> {
  isCompacting = true
  hasPersonWritten = false
  isStopped = false
  try {
    const { skip } = await $.session.compact({ instructions })
    if (skip !== undefined) {
      left = null
      return isStopped ? 'stopped' : { failure: skip }
    }
    // Before anything else hears of it: neither the size nor the request may be taken again.
    last = { ...last, tokens: null }
    await patch($, { pending: null })
    return null
  } catch (err) {
    left = null
    if (isStopped || (err as Error)?.name === 'AbortError') return 'stopped'
    // A queued prompt makes the session busy before its turn starts.
    if (isTurnRunning || (await $.session.info()).state?.status === 'busy') return 'turn'
    return { failure: err instanceof Error ? err.message : String(err) }
  } finally {
    isCompacting = false
  }
}

/** `session.stop`: the person took over. The work no turn took yet goes with their next prompt. */
export function stopped($: $) {
  isStopped = true
  if (!isCompacting) void join($)
}

async function drop($: $, why: string) {
  await patch($, { pending: null })
  await tell($, notRunText(why, null))
}

// Gives the work to the turn that starts, or to the next one: the row rides its first request. One that is refused leaves the work for later.
async function join($: $) {
  const work = left
  left = null
  if (!work) return
  const isGiven = await tell($, resumeFirstText(work.text)).then(r => r.deny === undefined, () => false)
  if (isGiven) given = work
  else left = { ...work, text: resumeLaterText(work.text) }
}

// Submits the work, unless a prompt that waited goes first: the session is then
// busy before its turn starts. Tried again each time the session is idle, since
// that prompt may be refused, or start no turn.
async function resume($: $) {
  if (!left || isCompacting) return
  const status = (await $.session.info()).state?.status
  if (!left || status === 'busy' || status === 'waiting') return
  const work = left
  left = null
  await submit($, work)
}

// What auto-model reads of a prompt that resumes the work is written before it.
async function submit($: $, { text, asked }: Work) {
  await update($, askedModel, () => asked)
  const refusal = await $.prompt.submit({ text }).then(
    r => r.drop,
    err => (err instanceof Error ? err.message : String(err)),
  )
  if (refusal === undefined) return
  $.ui.log(`context-guard: the work did not resume (${refusal}). Send any prompt to go on.`)
  await tell($, `This prompt of yours was refused, so the work did not resume: ${text}`)
}

// The compaction did not run: the agent, which ended its turn for it, goes on all the same.
async function giveUp($: $, pending: ContextGuardPending, why: string) {
  // Set before anything else: a prompt that waited may start its turn meanwhile.
  left = { text: notRunText(why, pending.next), asked: null }
  await patch($, { pending: null })
  await resume($)
}

// ---- Prompts ----

/**
 * `prompt.submit`: what the agent reads beside the prompt, the size of its
 * context and what became of the compaction it asked for.
 */
export async function onPrompt($: $, e: any): Promise<{ lines: string[]; dropped: ContextGuardPending | null }> {
  if (!isOn) return { lines: [], dropped: null }
  const isBefore = isWrittenByPerson(e) && !isCompacting
  if (isWrittenByPerson(e)) hasPersonWritten = true
  if (isBefore) isDropping = true
  try {
    return await readPrompt($, e, isBefore)
  } finally {
    if (isBefore) isDropping = false
  }
}

/** The prompt that dropped a request was itself refused: the request stands again. */
export async function restore($: $, dropped: ContextGuardPending) {
  await update($, watch, w => ({ ...w, pending: w.pending ?? dropped }))
  if (!isTurnRunning) $.clock.after(0, () => void run($).catch(() => undefined))
}

async function readPrompt($: $, e: any, isBefore: boolean) {
  await enter($)
  // auto-model sends the prompt it held right after the compaction the person accepted.
  await notice($, e.origin?.kind === 'plugin' && e.origin.name === 'auto-model' ? { by: 'mod', mod: 'auto-model' } : { by: 'unknown' })
  const ended = e.origin?.kind === 'task-notification' ? endedTasks(e.text) : []
  if (ended.length > 0) await endTasks($, ended)
  const lines: string[] = []
  const dropped = isBefore ? (await read($, watch)).pending : null
  if (dropped) {
    await patch($, { pending: null })
    lines.push(DROPPED_TEXT)
  }
  // During a compaction, the size is the one before it, and the prompt goes after.
  const tokens = isCompacting || commanded ? null : await sizeNow($)
  if (tokens !== null) {
    const limits = await thresholdsNow($)
    toldLevel = levelOf(tokens, limits)
    lines.push(sizeText(tokens, limits, (await modelNow($)).canChangeModel))
  }
  return { lines, dropped }
}

// ---- Requests ----

/** Before a request of the main thread: a compaction since the last one, inside a turn, is the engine's. */
export async function stepStarts($: $) {
  if (!isOn) return
  await notice($, { by: 'engine' })
  commanded = null
  await teach($)
}

// What a compaction is for, told once. At the turn's start, it goes with the
// turn's first request, whoever sent the prompt; during a request, with the next.
async function teach($: $) {
  if (!isOn || isTaught) return
  isTaught = true
  try {
    const { deny } = await tell($, standingText(await thresholdsNow($), (await modelNow($)).canChangeModel))
    if (deny !== undefined) isTaught = false
  } catch {
    isTaught = false
  }
}

/** After a request of the main thread: its size, told when it goes past a threshold and the turn goes on. */
export async function stepEnded($: $, model: string | undefined, goesOn: boolean) {
  if (!isOn) return
  const tokens = await sizeNow($)
  last = { tokens, model: model ?? last.model }
  await measure($)
  if (tokens === null) return
  const limits = await thresholdsNow($)
  const level = levelOf(tokens, limits)
  if (level <= toldLevel || !goesOn) return
  toldLevel = level
  await tell($, sizeText(tokens, limits, (await modelNow($)).canChangeModel))
}

// ---- Tool calls: the files the turn writes, the background tasks ----

/** Any tool call of the main thread, once it ran. */
export async function toolEnded($: $, e: any, r: any) {
  if (!isOn) return
  if (EDIT_TOOLS.includes(e.tool) && r.deny === undefined && r.isError !== true) {
    const path = e.file_path ?? e.notebook_path
    if (typeof path === 'string' && !files.includes(path)) files = [...files, path]
  }
  // Stopped, or already gone when the call fails.
  if (e.tool === 'TaskStop' && r.deny === undefined) return endTasks($, [e.task_id ?? e.shell_id])
  const task = taskOf(e.tool, e, r.result, await $.clock.now())
  if (task) await update($, watch, w => ({ ...w, tasks: [...w.tasks, task] }))
}

/**
 * A record of the message queue. A task the person stops from the terminal
 * starts no turn: its notification is queued and never goes as a prompt.
 */
export async function queued($: $, content: readonly { type: string; text?: string }[]) {
  if (!isOn) return
  const ended = endedTasks(content.map(b => (b.type === 'text' ? b.text : '')).join('\n'))
  if (ended.length > 0) await endTasks($, ended)
}

function endTasks($: $, ids: readonly unknown[]) {
  return update($, watch, w => ({ ...w, tasks: w.tasks.filter(t => !ids.includes(t.id)) }))
}

// ---- Traces, one key each in the store: sessions write at the same time ----

const PREFIX = 'compaction:'

async function record($: $, c: Pick<ContextGuardCompaction, 'by' | 'mod' | 'note' | 'next' | 'asked' | 'files'>, before: typeof last) {
  last = { tokens: null, model: before.model }
  toldLevel = 0
  isTaught = false
  const [at, session, cwd] = await Promise.all([$.clock.now(), $.session.id(), $.session.cwd()])
  const trace: ContextGuardCompaction = { at, session, cwd, ...c, tokensBefore: before.tokens, tokensAfter: null, modelBefore: before.model, modelAfter: null }
  const key = `${PREFIX}${at}:${session}`
  unmeasured = { key, trace }
  $.ui.log(ranText(trace))
  await update($, compactions, all => [...all, trace])
  // A store that does not take it costs the trace, never the work that resumes.
  await $.store.set(key, trace).catch(() => undefined)
}

async function measure($: $) {
  if (unmeasured === null || last.tokens === null) return
  const { key, trace } = unmeasured
  unmeasured = null
  const measured = { ...trace, tokensAfter: last.tokens, modelAfter: last.model }
  await update($, compactions, all => all.map(c => (c.at === trace.at ? measured : c)))
  await $.store.set(key, measured).catch(() => undefined)
}

// The conversation's compactions, read back from the store: none when it cannot be read.
async function publish($: $) {
  const id = await $.session.id()
  const traces = (await readTraces($, id).catch(() => [])).sort((a, b) => a.trace.at - b.trace.at)
  await update($, compactions, () => traces.map(t => t.trace))
  // No response since the last one: the next measures it.
  const latest = traces.at(-1)
  if (latest?.trace.tokensAfter === null && (await sizeNow($)) === null) unmeasured = latest
}

// A compaction this mod did not run: the size known is gone. `who`: who asked, when no command told.
async function notice($: $, who: { by: ContextGuardAsker; mod?: string }) {
  if (last.tokens === null || isCompacting || (await sizeNow($)) !== null) return
  // Another call may have recorded it meanwhile.
  if (last.tokens === null || isCompacting) return
  const asker = commanded ?? { ...who, note: '' }
  commanded = null
  await record($, { ...asker, next: null, asked: null, files: [] }, last)
}

/** `/compact`, typed by the person or run by a mod: heard before it runs. */
export function compactCommanded(e: { args?: string; origin?: { kind: string; name?: string } }) {
  commanded = { ...(e.origin?.kind === 'plugin' ? { by: 'mod', mod: e.origin.name } : { by: 'person' }), note: e.args ?? '' }
}

/** The session is idle: a `/compact` has ended, and a request it or a queued prompt held back can run, as can the work to resume. */
export async function idle($: $) {
  if (!isOn) return
  if (commanded) await notice($, { by: 'unknown' })
  if (left) $.clock.after(0, () => void resume($).catch(() => undefined))
  if ((await read($, watch)).pending?.files && !isTurnRunning) $.clock.after(0, () => void run($).catch(() => undefined))
}

// Of every conversation, or of one.
async function readTraces($: $, session?: string): Promise<{ key: string; trace: ContextGuardCompaction }[]> {
  const keys = (await $.store.keys()).filter(key => key.startsWith(PREFIX) && (session === undefined || key.endsWith(`:${session}`)))
  const traces = await Promise.all(keys.map(async key => ({ key, trace: (await $.store.get(key)) as ContextGuardCompaction | undefined })))
  // Another session may have purged one meanwhile.
  return traces.filter((t): t is { key: string; trace: ContextGuardCompaction } => t.trace !== undefined)
}

async function purge($: $) {
  const traces = (await readTraces($)).sort((a, b) => b.trace.at - a.trace.at)
  for (const { key } of traces.slice(TRACES_KEEP)) await $.store.delete(key)
}

/** `/context-guard`. */
export async function listTraces($: $): Promise<string> {
  return tracesText((await readTraces($)).map(t => t.trace))
}
