import { expect, mock, test } from 'claude-code/testing'

import type { ContextGuardCompaction } from '../types'

const NOW = 1_800_000_000_000
const TOOL = 'mcp__context-guard__compact'
const OPUS = 'claude-opus-5-6'
const TAUGHT = "The size of this conversation's context comes with each prompt."

type World = {
  /** The size the engine gives; undefined before a first response and after a compaction. */
  tokens?: number
  /** The model the requests are answered on. */
  model?: string
  agents?: { id: string; status: string; description: string }[]
  status?: 'busy' | 'waiting' | 'idle'
  topics?: unknown
  /** What auto-model publishes as the model that runs; absent: the mod is not there. */
  autoModel?: string
  /** The window of the model that runs. */
  window?: number
  /** The size and the window cannot be read. */
  isUsageBroken?: boolean
  /** The subagents cannot be listed. */
  isAgentListBroken?: boolean
  store?: Record<string, unknown>
  /** Why the engine skips the compaction, or what runs as it is asked. */
  skip?: string
  onCompact?: () => unknown
  /** What runs while the compactions are being published. */
  onPublish?: () => unknown
  /** Why the engine refuses a prompt. */
  refuses?: string
  /** The store takes nothing and gives nothing. */
  isStoreBroken?: boolean
  /** A mod above refuses the rows given to the agent. */
  isRowRefused?: boolean
}

// Stands for the engine beneath the mod: what it measures, runs and keeps.
const engine = (on: any, world: World = {}) => {
  const w: World = { tokens: 400_000, model: OPUS, status: 'idle', ...world }
  const store: Record<string, any> = { ...world.store }
  const seen = {
    submitted: [] as { text: string; askedModel: unknown }[],
    compactions: [] as string[],
    told: [] as string[],
    /** What a compaction is for, each time the agent was told. */
    taught: [] as string[],
    /** The tool calls the engine was still receiving when their request was closed. */
    closed: [] as string[],
    logged: [] as string[],
    /** The context each prompt entered with. */
    contexts: [] as (readonly string[] | undefined)[],
    registered: [] as string[],
  }
  const state: Record<string, any> = {}
  let version = 1
  let session = 's1'
  const clock = mock.clock(on, { now: NOW })
  on('tool.register', (_: any, e: any) => (seen.registered.push(e.name), { value: { tool: `mcp__context-guard__${e.name}` } }))
  on('command.register', (_: any, e: any) => (seen.registered.push(`/${e.name}`), { value: { command: e.name } }))
  on('session.id', () => ({ value: session }))
  on('session.cwd', () => ({ value: '/work/repo' }))
  on('session.info', () => ({ value: { state: { status: w.status } } }))
  on('session.usage', () => {
    if (w.isUsageBroken) throw new Error('unreadable')
    return { value: { startedAt: 0, context: { window: w.window ?? 1_000_000, ...(w.tokens === undefined ? {} : { tokens: w.tokens }) }, rateLimits: [] } }
  })
  on('agent.list', () => {
    if (w.isAgentListBroken) throw new Error('unreadable')
    return { value: w.agents ?? [] }
  })
  on('state.get', (_: any, e: any, next: any) => {
    if (e.plugin === 'topics') return { value: { value: w.topics, version: 1 } }
    if (e.plugin === 'auto-model') return { value: { value: w.autoModel && { shape: 'x', value: { applied: { model: w.autoModel } } }, version: 1 } }
    if (e.plugin === 'context-guard') return { value: { value: state[e.key], version: state[e.key] === undefined ? 0 : version } }
    return next(e)
  })
  on('state.set', async (_: any, e: any, next: any) => {
    if (e.plugin !== 'context-guard') return next(e)
    if (e.key === 'compactions') await w.onPublish?.()
    state[e.key] = e.value
    version += 1
    return { value: { isSet: true, version } }
  })
  on('store.get', (_: any, e: any) => ({ value: store[e.key] }))
  on('store.set', (_: any, e: any) => {
    if (w.isStoreBroken) throw new Error('full')
    store[e.key] = e.value
    return { value: undefined }
  })
  on('store.delete', (_: any, e: any) => (delete store[e.key], { value: undefined }))
  on('store.keys', () => {
    if (w.isStoreBroken) throw new Error('unreadable')
    return { value: Object.keys(store) }
  })
  on('session.append', (_: any, e: any, next: any) => {
    const { text } = e.message.content[0]
    if (w.isRowRefused) return { deny: 'refused' }
    ;(text.startsWith(TAUGHT) ? seen.taught : seen.told).push(text)
    return next(e)
  })
  on('ui.log', (_: any, e: any) => (seen.logged.push(e.text), { value: undefined }))
  on('session.compact', async (_: any, e: any) => {
    seen.compactions.push(e.instructions)
    await w.onCompact?.()
    if (w.skip) return { skip: w.skip }
    w.tokens = undefined
    return { messages: [{ role: 'user', text: 'summary', toolUses: [] }], tokensBefore: 1, tokensAfter: 1 }
  })
  // The command answers before its compaction has run.
  on('command.run', { command: 'compact' }, () => ({ text: '' }))
  on('session.stop', (_: any, e: any) => ({ isTurnRunning: e.isTurnRunning }))
  on('session.state', (_: any, e: any) => ({ status: e.status }))
  on('prompt.submit', (_: any, e: any) => {
    if (e.origin?.kind === 'plugin' && e.origin.name === 'context-guard') seen.submitted.push({ text: e.text, askedModel: state.askedModel })
    else seen.contexts.push(e.context)
    return w.refuses ? { drop: w.refuses } : { text: e.text }
  })
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('turn.start', (_: any, e: any) => ({ turnId: e.turnId }))
  on('turn.complete', (_: any, e: any) => ({ text: e.answer }))
  on('turn.step', async function* (_: any, e: any) {
    const { size, toolUses = [], calls = [] } = steps.shift() ?? {}
    if (size !== undefined) w.tokens = size
    if (calls.length > 0) yield { kind: 'text', index: 0, text: 'Compacting.', ref: 1 }
    for (const [i, call] of calls.entries()) {
      let isWhole = false
      try {
        yield { kind: 'tool', index: i + 1, id: call.id, name: call.name, ref: 10 + i }
        yield { kind: 'input', index: i + 1, json: JSON.stringify(call.input), ref: 20 + i }
        isWhole = true
      } finally {
        if (!isWhole) seen.closed.push(call.id)
      }
    }
    if (calls.length > 0) yield { kind: 'stop', stopReason: 'tool_use', usage: null, ref: 30 }
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [...toolUses, ...calls.map(c => ({ name: c.name, input: c.input }))], stopReason: 'end_turn', usage: { model: w.model } }
  })
  on('tool.call', { tool: 'Bash' }, () => ({ result: { stdout: '', stderr: '', interrupted: false, backgroundTaskId: 'b1' } }))
  on('tool.call', { tool: 'TaskStop' }, () => ({ result: { message: 'stopped', task_id: 'b1', task_type: 'local_bash' } }))
  on('tool.call', { tool: 'Write' }, (_: any, e: any) => ({ result: { type: 'create', filePath: e.file_path, content: '', structuredPatch: [], originalFile: null } }))
  // What the next requests answer: the size they bring the context to, the tools they call.
  const steps: { size?: number; toolUses?: object[]; calls?: { id: string; name: string; input: object }[] }[] = []
  return {
    w,
    seen,
    store,
    state,
    clock,
    steps,
    setSession: (id: string) => (session = id),
    traces: () => Object.values(store) as ContextGuardCompaction[],
    published: () => state.compactions as ContextGuardCompaction[],
  }
}

const start = ($: any, isInteractive = true) => $.session.start({ cwd: '/work/repo', surface: 'terminal', isInteractive } as any)
const request = async ($: any, index = 0, agentId?: string) => {
  const stream = $.turn.step({ turnId: 't1', index, model: OPUS, effort: 'high', messageCount: 3, ...(agentId ? { agentId } : {}) })
  const chunks: any[] = []
  for (;;) {
    const { done, value } = await stream.next()
    if (done) return { chunks, result: value }
    chunks.push(value)
  }
}
const typed = ($: any, text: string, over: object = {}) => $.prompt.submit({ text, origin: { kind: 'composer' }, wait: false, ...over } as any)
const begin = async ($: any) => {
  await $.turn.start({ text: 'go', turnId: 't1' } as any)
  await request($)
}
const end = ($: any, reason = 'answer') => $.turn.complete({ turnId: 't1', answer: 'done', durationMs: 1, isAborted: reason === 'aborted', reason } as any)
const ask = ($: any, over: object = {}, agentId?: string) => $.tool.call({ tool: TOOL, note: 'the decisions', next: 'go on', ...over, ...(agentId ? { agentId } : {}) } as any)

// A main turn in which the agent asks for a compaction, up to its end.
const compactingTurn = async ($: any, clock: any, over: object = {}) => {
  await begin($)
  const r = await ask($, over)
  await end($)
  await clock.settle()
  return r
}

test('the agent asks for a compaction: it runs once the turn has ended, with the note, then the work resumes', async ($, on) => {
  const { seen, clock } = engine(on)
  await start($)
  await begin($)
  const r: any = await ask($, { next: 'write the tests' })
  expect(r.result).toContain('runs once this turn has ended, then the work resumes with your next.')
  await clock.settle()
  expect(seen.compactions).toEqual([])
  await end($)
  await clock.settle()
  expect(seen.compactions).toHaveLength(1)
  expect(seen.compactions[0]).toContain('<note>\nthe decisions\n</note>')
  expect(seen.submitted).toEqual([{ text: 'write the tests', askedModel: null }])
  // Asked once, run once.
  await end($)
  await clock.settle()
  expect(seen.compactions).toHaveLength(1)
})

test('the model asked for is published before the prompt that resumes the work, and taken back by the next compaction', async ($, on) => {
  const { w, seen, clock } = engine(on)
  await start($)
  await compactingTurn($, clock, { next: 'rename them', model: 'haiku', modelReason: 'thirty renames' })
  w.tokens = 400_000
  await compactingTurn($, clock, { next: 'go on' })
  expect(seen.submitted).toEqual([
    { text: 'rename them', askedModel: { model: 'haiku', reason: 'thirty renames' } },
    { text: 'go on', askedModel: null },
  ])
})

// ---- The checks: each refuses, and the refusal reaches the agent ----

for (const [what, world, said] of [
  ['the context is under the lower threshold', { tokens: 90_000 }, 'the context holds 90k tokens, under the 250k'],
  ['a subagent still runs', { agents: [{ id: 'a1', status: 'running', description: 'find callers' }, { id: 'a2', status: 'completed', description: 'old' }] }, 'a subagent still runs (find callers)'],
  ['a dialog is open', { status: 'waiting' }, "a question is open on the person's screen"],
  ['a topic waits for the person', { topics: [{ label: 'cache', state: 'awaiting', model: 'opus', asks: [{ step: 'Choose', question: 'Redis?' }] }] }, 'a question waits for the person on the topic "cache" (Redis?)'],
] as const) {
  test(`refused when ${what}, and nothing is compacted`, async ($, on) => {
    const { seen, clock } = engine(on, world as World)
    await start($)
    const r: any = await compactingTurn($, clock)
    expect(r.deny).toContain('No compaction: ')
    expect(r.deny).toContain(said)
    expect(seen.compactions).toEqual([])
  })
}

for (const tokens of [90_000, 300_000, 800_000]) {
  test(`refused at ${tokens / 1000}k tokens when no work follows`, async ($, on) => {
    const { seen, clock } = engine(on, { tokens })
    await start($)
    const r: any = await compactingTurn($, clock, { next: '' })
    expect(r.deny).toContain('next is empty')
    expect(seen.compactions).toEqual([])
  })
}

test('a refused call takes back the one accepted earlier in the turn', async ($, on) => {
  const { seen, clock } = engine(on, { tokens: 300_000 })
  await start($)
  await begin($)
  await ask($, { next: 'write the tests' })
  expect(((await ask($, { next: '' })) as any).deny).toContain('next is empty')
  await end($)
  await clock.settle()
  expect(seen.compactions).toEqual([])
  expect(seen.submitted).toEqual([])
})

test('refused to a subagent', async ($, on) => {
  engine(on)
  await start($)
  expect(((await ask($, {}, 'a1')) as any).deny).toContain("the main thread's")
})

test('a background command does not refuse: the agent and the summary are told, until its notification or its stop', async ($, on) => {
  const { seen, clock } = engine(on)
  await start($)
  const said = async () => ((await ask($)) as any).result
  const run = () => $.tool.call({ tool: 'Bash', command: 'make', description: 'the build', run_in_background: true } as any)
  await begin($)
  await run()
  expect(await said()).toContain('Still running in the background (b1: the build)')
  await $.prompt.submit({ text: '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>', origin: { kind: 'task-notification' }, wait: false, turnId: 't1' } as any)
  expect(await said()).not.toContain('Still running')
  await run()
  await $.tool.call({ tool: 'TaskStop', task_id: 'b1' } as any)
  expect(await said()).not.toContain('Still running')
  await run()
  await end($)
  await clock.settle()
  expect(seen.compactions).toHaveLength(1)
  expect(seen.compactions[0]).toContain('Still running in the background: b1: the build')
})

test('a task stopped from the terminal is heard from the message queue, with no prompt to carry its notification', async ($, on) => {
  const { seen, clock, state } = engine(on)
  await start($)
  await begin($)
  await $.tool.call({ tool: 'Bash', command: 'make', description: 'the build', run_in_background: true } as any)
  const text = '<task-notification>\n<task-id>b1</task-id>\n<status>killed</status>\n</task-notification>'
  await $.session.append({ message: { type: 'user', role: 'user', content: [{ type: 'text', text }] }, door: 'queue', origin: { kind: 'engine' }, uuid: 'q1' } as any)
  expect(state.watch.value.tasks).toEqual([])
  await ask($)
  await end($)
  await clock.settle()
  expect(seen.compactions[0]).not.toContain('Still running')
})

test('a weaker model is refused while an open topic calls for more, read against the model auto-model runs the session on', async ($, on) => {
  const { w } = engine(on, { topics: [{ label: 'design', state: 'active', model: 'opus' }] })
  await start($)
  await begin($)
  const call = async (model: string) => ((await ask($, { next: 'go', model, modelReason: 'r' })) as any).deny
  expect(await call('sonnet')).toContain('the open topic "design" calls for opus, above sonnet')
  // Up from haiku, sonnet is a stronger model.
  w.autoModel = 'claude-haiku-5-5'
  expect(await call('sonnet')).toBeUndefined()
})

// ---- A call refused as it begins, before its note is written ----

const call = (over: object = {}, id = 'c1') => ({ id, name: TOOL, input: { note: 'the decisions', next: 'write the tests', ...over } })
const READ = { id: 'r1', name: 'Read', input: { file_path: '/a' } }
const kinds = (chunks: any[]) => chunks.map(c => (c.kind === 'tool' ? c.name : c.kind))
// The engine runs a call with the arguments its chunks give.
const run = ($: any, chunks: any[], agentId?: string) => {
  const { id, index } = chunks.findLast(c => c.kind === 'tool')
  const input = JSON.parse(chunks.filter(c => c.kind === 'input' && c.index === index).map(c => c.json).join(''))
  return $.tool.call({ tool: TOOL, tool_use_id: id, ...input, ...(agentId ? { agentId } : {}) } as any) as Promise<{ deny?: string; result?: string }>
}

const QUESTION = [{ label: 'cache', state: 'awaiting', model: 'opus', asks: [{ step: 'Choose', question: 'Redis?' }] }]

for (const [what, world, said, agentId] of [
  ['the context is under the lower threshold', { tokens: 90_000 }, 'the context holds 90k tokens, under the 250k'],
  ['a subagent still runs', { agents: [{ id: 'a1', status: 'running', description: 'find callers' }] }, 'a subagent still runs (find callers)'],
  ['a dialog is open', { status: 'waiting' }, "a question is open on the person's screen: leave it as it is"],
  ['a topic waits for the person', { topics: QUESTION }, 'a question waits for the person on the topic "cache" (Redis?)'],
  ['a subagent makes it', {}, "the main thread's", 'a1'],
] as [string, World, string, string?][]) {
  test(`a call is stopped before its note when ${what}`, async ($, on) => {
    const { seen, steps, clock } = engine(on, world)
    await start($)
    steps.push({ calls: [READ, call()] })
    const { chunks, result } = await request($, 0, agentId)
    expect(kinds(chunks)).toEqual(['text', 'Read', 'input', TOOL, 'input', 'stop'])
    expect(JSON.stringify(chunks)).not.toContain('the decisions')
    // The engine's handle would stand for the call it was still receiving.
    expect(chunks.slice(3).every(c => c.ref === undefined)).toBe(true)
    expect(seen.closed).toEqual(['c1'])
    expect(result).toMatchObject({ answer: 'Compacting.', stopReason: 'tool_use', toolUses: [{ name: 'Read', input: { file_path: '/a' } }, { name: TOOL }] })
    expect((await run($, chunks, agentId)).deny).toContain(said)
    await end($)
    await clock.settle()
    expect(seen.compactions).toEqual([])
  })
}

test('a call that nothing refuses as it begins passes unchanged, and compacts', async ($, on) => {
  const { seen, steps, clock } = engine(on, { topics: [{ label: 'cache', state: 'active', model: 'opus', asks: [] }] })
  await start($)
  await begin($)
  steps.push({ calls: [call()] })
  const { chunks } = await request($, 1)
  expect(chunks.map(c => c.ref)).toEqual([1, 10, 20, 30])
  expect((await run($, chunks)).result).toContain('runs once this turn has ended')
  await end($)
  await clock.settle()
  expect(seen.closed).toEqual([])
  expect(seen.compactions[0]).toContain('the decisions')
})

test('under the lower threshold, a second call of the turn may ask for another model, and is stopped again in the next turn', async ($, on) => {
  const { steps } = engine(on, { tokens: 90_000, autoModel: OPUS })
  await start($)
  await begin($)
  const again = async (over: object = {}) => {
    steps.push({ calls: [call(over)] })
    return run($, (await request($, 1)).chunks)
  }
  expect((await again()).deny).toContain('Only if the work that follows calls for another model, call again with model.')
  expect((await again({ model: 'haiku', modelReason: 'thirty renames' })).result).toContain('on haiku')
  // Without a model, the whole call is refused for its size.
  expect((await again()).deny).toBe('No compaction: the context holds 90k tokens, under the 250k from which a compaction pays: go on.')
  await end($)
  await begin($)
  expect((await again()).deny).toContain('stopped before its note was written')
})

test('without auto-model, every call under the lower threshold is stopped, and none is told to ask for a model', async ($, on) => {
  const { seen, steps } = engine(on, { tokens: 90_000 })
  await start($)
  await begin($)
  for (const id of ['c1', 'c2']) {
    steps.push({ calls: [call({}, id)] })
    expect((await run($, (await request($, 1)).chunks)).deny).not.toContain('call again')
  }
  expect(seen.closed).toEqual(['c1', 'c2'])
})

test('a check that fails as the call begins lets it through to the one on the whole call', async ($, on) => {
  const { w, seen, steps } = engine(on, { tokens: 90_000, isAgentListBroken: true })
  await start($)
  steps.push({ calls: [call()] })
  const { chunks } = await request($)
  expect(seen.closed).toEqual([])
  expect(JSON.stringify(chunks)).toContain('the decisions')
  w.isAgentListBroken = false
  expect((await run($, chunks)).deny).toContain('the context holds 90k tokens')
})

test('a stopped call takes back the compaction accepted earlier in the turn', async ($, on) => {
  const { w, seen, steps, clock } = engine(on)
  await start($)
  await begin($)
  await ask($)
  w.agents = [{ id: 'a1', status: 'running', description: 'find callers' }]
  steps.push({ calls: [call()] })
  await run($, (await request($, 1)).chunks)
  w.agents = []
  await end($)
  await clock.settle()
  expect(seen.compactions).toEqual([])
})

// ---- What comes between the request and the compaction ----

for (const [when, turnId] of [['during the turn', 't1'], ['right after it', undefined]] as const) {
  test(`a prompt of the person ${when} goes first: the compaction is dropped, and the agent told with that prompt`, async ($, on) => {
    const { seen, clock } = engine(on)
    await start($)
    await begin($)
    await ask($, { next: 'write the tests' })
    if (turnId) await typed($, 'wait, look at this', { turnId })
    await end($)
    if (!turnId) await typed($, 'wait, look at this')
    await clock.settle()
    expect(seen.compactions).toEqual([])
    expect(seen.submitted).toEqual([])
    expect(seen.contexts[0]?.[0]).toContain('The compaction you asked for is dropped')
  })
}

test('a notification does not drop it: the compaction waits for the turn the notification started', async ($, on) => {
  const { seen, clock } = engine(on)
  await start($)
  await begin($)
  await ask($, { next: 'write the tests' })
  await end($)
  await $.prompt.submit({ text: 'CI passed', origin: { kind: 'plugin', name: 'ci-watch' }, wait: false } as any)
  await $.turn.start({ text: 'CI passed', turnId: 't2' } as any)
  await clock.settle()
  expect(seen.compactions).toEqual([])
  await $.turn.complete({ turnId: 't2', answer: 'ok', durationMs: 1, isAborted: false, reason: 'answer' } as any)
  await clock.settle()
  expect(seen.compactions).toHaveLength(1)
})

// The engine refuses a compaction from the moment a queued prompt goes, before the mod hears its turn start.
const TURN_FIRST = () => {
  throw new Error('a turn is in flight; the conversation compacts between turns')
}

test('a queued prompt that goes as the compaction is asked of the engine is waited for, without a word to the agent', async ($, on) => {
  const { w, seen, clock } = engine(on, { onCompact: TURN_FIRST })
  await start($)
  await begin($)
  await ask($, { next: 'write the tests' })
  w.status = 'busy'
  await end($)
  await clock.settle()
  expect(seen.submitted).toEqual([])
  expect(seen.told).toEqual([])
  w.onCompact = undefined
  w.status = 'idle'
  await $.turn.start({ text: 'CI passed', turnId: 't2' } as any)
  await $.turn.complete({ turnId: 't2', answer: 'ok', durationMs: 1, isAborted: false, reason: 'answer' } as any)
  await clock.settle()
  expect(seen.compactions).toHaveLength(2)
  expect(seen.submitted.map(s => s.text)).toEqual(['write the tests'])
})

test('a prompt the person sends at that very moment drops it, and nothing is sent on its behalf', async ($, on) => {
  const { w, seen, clock } = engine(on)
  await start($)
  await begin($)
  await ask($, { next: 'write the tests' })
  w.onCompact = () => {
    w.status = 'busy'
    return typed($, 'wait, look at this').then(TURN_FIRST)
  }
  await end($)
  await clock.settle()
  await end($)
  await clock.settle()
  expect(seen.compactions).toHaveLength(1)
  expect(seen.submitted).toEqual([])
  expect(seen.told.at(-1)).toContain('did not run: a prompt of the person came first')
})

test('a turn cut short drops it, and the agent reads so', async ($, on) => {
  const { seen, clock } = engine(on)
  await start($)
  await begin($)
  await ask($, { next: 'write the tests' })
  await end($, 'aborted')
  await clock.settle()
  expect(seen.compactions).toEqual([])
  expect(seen.told.at(-1)).toContain('did not run: the turn was cut short')
})

test('a compaction the engine does not run, or one a subagent started since would break, still lets the work go on', async ($, on) => {
  const { w, seen, clock, traces } = engine(on, { skip: 'nothing to compact' })
  await start($)
  await compactingTurn($, clock, { next: 'write the tests', model: 'haiku', modelReason: 'r' })
  expect(seen.submitted[0]).toEqual({ text: 'The compaction you asked for did not run: nothing to compact\n\nWhat you had left to do: write the tests', askedModel: null })
  await begin($)
  await ask($, { next: 'write the tests' })
  w.agents = [{ id: 'a1', status: 'running', description: 'find callers' }]
  // As the engine says it while a subagent runs, with no prompt waiting.
  w.status = 'busy'
  await end($)
  await clock.settle()
  expect(seen.compactions).toHaveLength(1)
  expect(seen.submitted[1]?.text).toContain('did not run: a subagent still runs (find callers)')
  expect(traces()).toEqual([])
})

test('a refused prompt of the person leaves the request standing', async ($, on) => {
  const { w, seen, clock } = engine(on)
  await start($)
  await begin($)
  await ask($, { next: 'write the tests' })
  await end($)
  w.refuses = 'blocked'
  await typed($, 'wait')
  w.refuses = undefined
  await clock.settle()
  expect(seen.compactions).toHaveLength(1)
  expect(seen.submitted.map(s => s.text)).toEqual(['write the tests'])
})

// ---- Prompts that arrive during the compaction ----

// As the engine runs them: a prompt that waits keeps the session busy past the
// compaction, then goes in a turn of its own, or in none when it is refused.
const waits = (w: World) => (w.onCompact = () => void (w.status = 'busy'))
const goes = async ($: any, { w, clock }: { w: World; clock: any }, prompt: object, { isLast = true, reason = 'answer' } = {}) => {
  const r = await $.prompt.submit({ wait: false, ...prompt } as any)
  if (r.drop === undefined) {
    await $.turn.start({ text: 'go', turnId: 't1' } as any)
    if (reason !== 'aborted') await request($)
    await end($, reason)
  }
  if (isLast) w.status = 'idle'
  await $.session.state({ status: 'idle' } as any)
  await clock.settle()
}
const TYPED = { text: 'what is left?', origin: { kind: 'composer' } }
const CI_PASSED = { text: 'CI passed', origin: { kind: 'plugin', name: 'ci-watch' } }

for (const [who, prompt] of [
  ['the person', TYPED],
  ['an approval', { text: 'I approve request 4', origin: { kind: 'plugin', name: 'approvals', asUser: true } }],
  ['another mod', CI_PASSED],
] as const) {
  test(`a prompt of ${who} that waited for the compaction shares its turn with the work to resume, which comes first and is given once`, async ($, on) => {
    const world = engine(on)
    const { w, seen, clock } = world
    await start($)
    waits(w)
    await compactingTurn($, clock, { next: 'write the tests' })
    expect(seen.submitted).toEqual([])
    await $.prompt.submit({ wait: false, ...prompt } as any)
    await $.turn.start({ text: prompt.text, turnId: 't1' } as any)
    // Before the turn's first request, which carries it.
    expect(seen.told).toHaveLength(1)
    expect(seen.told[0]).toContain('do the work below first, then handle them')
    expect(seen.told[0]).toContain("When the person's words change or cancel this work, follow them.")
    expect(seen.told[0]).toContain('write the tests')
    await request($)
    await end($)
    w.status = 'idle'
    await $.session.state({ status: 'idle' } as any)
    await clock.settle()
    expect(seen.submitted).toEqual([])
    expect(seen.told).toHaveLength(1)
    expect(seen.compactions).toHaveLength(1)
  })
}

test('several prompts that waited and go in one turn share it with the work, given once', async ($, on) => {
  const world = engine(on)
  const { w, seen, clock } = world
  await start($)
  waits(w)
  await compactingTurn($, clock, { next: 'write the tests' })
  await typed($, 'what is left?')
  await goes($, world, TYPED)
  expect(seen.told).toHaveLength(1)
  expect(seen.submitted).toEqual([])
})

test('of several prompts that waited and go one by one, the first shares its turn with the work, which the others do not hear of', async ($, on) => {
  const world = engine(on)
  const { w, seen, clock } = world
  await start($)
  waits(w)
  await compactingTurn($, clock, { next: 'write the tests' })
  await goes($, world, TYPED, { isLast: false })
  expect(seen.told).toHaveLength(1)
  await goes($, world, CI_PASSED)
  expect(seen.told).toHaveLength(1)
  expect(seen.submitted).toEqual([])
})

test('a prompt that waited and is refused leaves the work to the next one that waited, or to a prompt of the mod', async ($, on) => {
  const world = engine(on)
  const { w, seen, clock } = world
  const refused = async (isLast: boolean) => {
    w.refuses = 'blocked'
    // The refusal is the waiting prompt's alone.
    await $.prompt.submit({ wait: false, ...TYPED } as any)
    w.refuses = undefined
    if (isLast) w.status = 'idle'
    await $.session.state({ status: 'idle' } as any)
    await clock.settle()
  }
  await start($)
  waits(w)
  await compactingTurn($, clock, { next: 'write the tests' })
  await refused(false)
  expect(seen.submitted).toEqual([])
  await goes($, world, CI_PASSED)
  expect(seen.told).toHaveLength(1)
  expect(seen.submitted).toEqual([])
  w.tokens = 400_000
  await compactingTurn($, clock, { next: 'write the docs', model: 'haiku', modelReason: 'r' })
  await refused(true)
  expect(seen.submitted).toEqual([{ text: 'write the docs', askedModel: { model: 'haiku', reason: 'r' } }])
  expect(seen.told).toHaveLength(1)
})

test('a turn the person stops before its first request is not followed by a prompt of the mod: the row it was given waits for the next one', async ($, on) => {
  const world = engine(on)
  const { w, seen, clock } = world
  await start($)
  waits(w)
  await compactingTurn($, clock, { next: 'write the tests' })
  await goes($, world, TYPED, { reason: 'aborted' })
  expect(seen.told).toHaveLength(1)
  expect(seen.submitted).toEqual([])
})

test('a Stop before the turn took the work leaves it to the next prompt, and the mod sends none', async ($, on) => {
  const { w, seen, clock } = engine(on)
  await start($)
  waits(w)
  await compactingTurn($, clock, { next: 'write the tests' })
  await typed($, 'what is left?')
  await $.session.stop({ isTurnRunning: false } as any)
  w.status = 'idle'
  await $.session.state({ status: 'idle' } as any)
  await clock.settle()
  expect(seen.submitted).toEqual([])
  expect(seen.told).toHaveLength(1)
  expect(seen.told[0]).toContain('do the work below first')
})

test('a turn that comes before the compaction is not given the work, even when an earlier compaction left no size', async ($, on) => {
  const { w, seen, clock } = engine(on)
  await start($)
  await begin($)
  await ask($, { next: 'write the tests' })
  await $.command.run({ command: 'compact', args: '', origin: { kind: 'composer' } } as any)
  await end($)
  w.tokens = undefined
  w.onCompact = async () => {
    w.status = 'busy'
    await $.turn.start({ text: 'CI passed', turnId: 't2' } as any)
    TURN_FIRST()
  }
  await $.session.state({ status: 'idle' } as any)
  await clock.settle()
  expect(seen.compactions).toHaveLength(1)
  expect(seen.told).toEqual([])
})

test('the turn that shares the work is published with it and the model asked for, and so is the next one when it was stopped before a response', async ($, on) => {
  const world = engine(on)
  const { w, seen, clock, state, steps } = world
  const shared = (turnId: string) => ({ turnId, work: 'rename them', asked: { model: 'haiku', reason: 'thirty renames' } })
  await start($)
  waits(w)
  await compactingTurn($, clock, { next: 'rename them', model: 'haiku', modelReason: 'thirty renames' })
  await $.turn.start({ text: 'what is left?', turnId: 't2' } as any)
  expect(state.sharedTurn).toEqual(shared('t2'))
  await end($, 'aborted')
  // The row still waits for a request.
  await $.turn.start({ text: 'go on', turnId: 't3' } as any)
  expect(state.sharedTurn).toEqual(shared('t3'))
  expect(seen.told.filter(text => text.includes('rename them'))).toHaveLength(1)
  // Cut after the response began: no usage tells it, but the agent read the row.
  steps.push({ calls: [call()] })
  w.agents = [{ id: 'a1', status: 'running', description: 'find callers' }]
  await request($)
  await end($, 'aborted')
  await $.turn.start({ text: 'thanks', turnId: 't4' } as any)
  expect(state.sharedTurn).toEqual(shared('t3'))
})

test('a turn that starts before the mod hears that the compaction ran is given the work all the same', async ($, on) => {
  const { w, seen, clock } = engine(on)
  await start($)
  w.onCompact = async () => {
    w.status = 'busy'
    w.tokens = undefined
    await typed($, 'what is left?')
    await $.turn.start({ text: 'what is left?', turnId: 't1' } as any)
  }
  await compactingTurn($, clock, { next: 'write the tests' })
  expect(seen.told.filter(text => text.includes('write the tests'))).toHaveLength(1)
  await end($)
  w.status = 'idle'
  await $.session.state({ status: 'idle' } as any)
  await clock.settle()
  expect(seen.submitted).toEqual([])
})

test('a row that is refused leaves the work to a prompt of the mod, once the turn has ended, unless what was said since changes it', async ($, on) => {
  const world = engine(on)
  const { w, seen, clock } = world
  await start($)
  waits(w)
  await compactingTurn($, clock, { next: 'write the tests' })
  w.isRowRefused = true
  await goes($, world, TYPED)
  expect(seen.submitted).toHaveLength(1)
  expect(seen.submitted[0]?.text).toContain('only if it still agrees with what the person wrote since')
  expect(seen.submitted[0]?.text).toContain('write the tests')
})

test('the work does not follow into another conversation, opened by a command that waited for the compaction', async ($, on) => {
  const world = engine(on)
  const { w, seen, clock } = world
  await start($)
  waits(w)
  await compactingTurn($, clock, { next: 'write the tests' })
  world.setSession('s2')
  await goes($, world, TYPED)
  expect(seen.told).toEqual([])
  expect(seen.submitted).toEqual([])
})

test('a compaction that did not run leaves the work to the prompt that waited, with the reason', async ($, on) => {
  const world = engine(on, { skip: 'nothing to compact' })
  const { w, seen, clock } = world
  await start($)
  waits(w)
  await compactingTurn($, clock, { next: 'write the tests' })
  await goes($, world, TYPED)
  expect(seen.told).toHaveLength(1)
  expect(seen.told[0]).toContain('did not run: nothing to compact\n\nWhat you had left to do: write the tests')
  expect(seen.submitted).toEqual([])
})

test('a compaction the person stops does not start the agent again', async ($, on) => {
  const { w, seen, clock } = engine(on)
  await start($)
  w.onCompact = async () => {
    await $.session.stop({ isTurnRunning: false } as any)
    throw new Error('stopped')
  }
  await compactingTurn($, clock, { next: 'write the tests' })
  expect(seen.submitted).toEqual([])
  expect(seen.told.at(-1)).toContain('the person stopped it')
})

test('an API error at the end of the turn still compacts and resumes', async ($, on) => {
  const { seen, clock } = engine(on)
  await start($)
  await begin($)
  await ask($, { next: 'write the tests' })
  await end($, 'error')
  await clock.settle()
  expect(seen.submitted.map(s => s.text)).toEqual(['write the tests'])
})

test('a resuming prompt that is refused is said to the person and to the agent', async ($, on) => {
  const { w, seen, clock } = engine(on)
  await start($)
  w.refuses = 'a Stop stands'
  await compactingTurn($, clock, { next: 'write the tests' })
  expect(seen.logged.at(-1)).toContain('the work did not resume (a Stop stands)')
  expect(seen.told.at(-1)).toContain('write the tests')
})

test('a request held back by something other than a turn runs once the session is idle', async ($, on) => {
  const { w, seen, clock } = engine(on, { onCompact: TURN_FIRST })
  await start($)
  await begin($)
  await ask($, { next: 'write the tests' })
  w.status = 'busy'
  await end($)
  await clock.settle()
  w.onCompact = undefined
  w.status = 'idle'
  await $.session.state({ status: 'idle' } as any)
  await clock.settle()
  expect(seen.submitted.map(s => s.text)).toEqual(['write the tests'])
})

test('a compaction heard twice at once is recorded once, and a resumed session knows its size', async ($, on) => {
  const { w, traces } = engine(on)
  await start($)
  await $.command.run({ command: 'compact', args: 'keep the plan', origin: { kind: 'composer' } } as any)
  w.tokens = undefined
  await Promise.all([$.session.state({ status: 'idle' } as any), typed($, 'go on')])
  expect(traces()).toMatchObject([{ by: 'person', tokensBefore: 400_000 }])
})

// ---- What a compaction is for, told ----

test('the agent is told with its first prompt, not with the second, nor by a subagent\'s request', async ($, on) => {
  const { seen } = engine(on, { tokens: 90_000 })
  await start($)
  await request($, 0, 'a1')
  expect(seen.taught).toEqual([])
  // Before the turn's first request: a row told during a request goes with the next one.
  await $.turn.start({ text: 'go', turnId: 't1' } as any)
  expect(seen.taught).toHaveLength(1)
  expect(seen.taught[0]).toContain('Under 250k tokens, go on without compacting. Above')
  await request($, 1)
  await end($)
  await begin($)
  expect(seen.taught).toHaveLength(1)
})

test('a read that fails leaves it to be told later', async ($, on) => {
  const { w, seen } = engine(on)
  await start($)
  w.isUsageBroken = true
  await $.turn.start({ text: 'go', turnId: 't1' } as any)
  expect(seen.taught).toEqual([])
  w.isUsageBroken = false
  await $.turn.start({ text: 'go', turnId: 't2' } as any)
  expect(seen.taught).toHaveLength(1)
})

test('it is told the threshold of the model that runs, and of the exception when auto-model is there', async ($, on) => {
  const { seen } = engine(on, { tokens: 90_000, window: 200_000, autoModel: OPUS })
  await start($)
  await begin($)
  expect(seen.taught[0]).toContain('Under 100k tokens, go on without compacting, unless the work that follows calls for another model.')
})

test('it is told again after a compaction: its own, or one of the engine during a turn', async ($, on) => {
  const { w, seen, clock } = engine(on)
  await start($)
  await compactingTurn($, clock)
  expect(seen.taught).toHaveLength(1)
  await begin($)
  expect(seen.taught).toHaveLength(2)
  w.tokens = 400_000
  await request($, 1)
  w.tokens = undefined
  await request($, 2)
  expect(seen.taught).toHaveLength(3)
})

test('it is told again in another conversation, and in one resumed', async ($, on) => {
  const world = engine(on)
  await start($)
  await begin($)
  await swap($, world, 's2')
  await begin($)
  await swap($, world, 's1')
  await begin($)
  expect(world.seen.taught).toHaveLength(3)
})

// ---- The size, told ----

test('each prompt comes with the size of the context, once it is known', async ($, on) => {
  const { w, seen } = engine(on, { tokens: undefined })
  await start($)
  await typed($, 'hello')
  w.tokens = 84_000
  await typed($, 'go on', { context: ['from another mod'] })
  w.tokens = 287_000
  await $.prompt.submit({ text: 'CI passed', origin: { kind: 'plugin', name: 'ci-watch' }, wait: false } as any)
  expect(seen.contexts[0]).toBeUndefined()
  expect(seen.contexts[1]).toEqual(['from another mod', 'Context: 84k tokens, under 250k: do not compact.'])
  expect(seen.contexts[2]?.[0]).toContain('Context: 287k tokens. A compaction pays back after about')
})

test('a long turn is told once when it goes past each threshold, not in its last request', async ($, on) => {
  const { seen, steps } = engine(on, { tokens: 100_000 })
  await start($)
  await typed($, 'go')
  const more = [{ id: 'u1', name: 'Read', input: {} }]
  steps.push({ size: 240_000, toolUses: more }, { size: 260_000, toolUses: more }, { size: 270_000, toolUses: more }, { size: 760_000, toolUses: more })
  // A subagent's requests are not the main thread's.
  steps.unshift({ size: 300_000, toolUses: more })
  await request($, 0, 'a1')
  for (let i = 0; i < 4; i += 1) await request($, i)
  expect(seen.told).toHaveLength(2)
  expect(seen.told[0]).toContain('Context: 260k tokens. A compaction pays back')
  expect(seen.told[1]).toContain('Context: 760k tokens: it is nearly full.')
})

test('a turn that ends past a threshold leaves it to the next prompt', async ($, on) => {
  const { seen, steps } = engine(on, { tokens: 100_000 })
  await start($)
  steps.push({ size: 260_000 })
  await request($)
  expect(seen.told).toEqual([])
})

// ---- Traces ----

test('a compaction is recorded with who asked, the note, the files of the turn, and what the next response measures', async ($, on) => {
  const { w, seen, clock, steps, traces } = engine(on)
  await start($)
  await begin($)
  await $.tool.call({ tool: 'Write', file_path: '/work/repo/a.ts', content: 'x' } as any)
  await ask($, { next: 'rename them', model: 'haiku', modelReason: 'thirty renames' })
  await end($)
  await clock.settle()
  const kept = { at: NOW, session: 's1', cwd: '/work/repo', by: 'agent', note: 'the decisions', next: 'rename them', asked: { model: 'haiku', reason: 'thirty renames' }, files: ['/work/repo/a.ts'], tokensBefore: 400_000, modelBefore: OPUS }
  expect(traces()).toEqual([{ ...kept, tokensAfter: null, modelAfter: null } as any])
  expect(seen.logged).toEqual(['Context compacted from 400k tokens, asked by the agent, to go on with Haiku (thirty renames). /context-guard shows the note.'])
  w.model = 'claude-haiku-5-5'
  steps.push({ size: 48_000 })
  await request($)
  expect(traces()).toEqual([{ ...kept, tokensAfter: 48_000, modelAfter: 'claude-haiku-5-5' } as any])
  const r: any = await $.command.run({ command: 'context-guard', args: '' } as any)
  expect(r.text).toContain('Size: 400k → 48k')
})

test("the person's /compact is recorded as theirs, with what they asked to keep", async ($, on) => {
  const { w, seen, traces } = engine(on)
  await start($)
  await begin($)
  await end($)
  await $.command.run({ command: 'compact', args: 'keep the plan', origin: { kind: 'composer' } } as any)
  // Queued behind it: the size is still the one before, which the prompt will not meet.
  await typed($, 'then go on')
  expect(seen.contexts).toEqual([undefined])
  expect(traces()).toEqual([])
  w.tokens = undefined
  await $.session.state({ status: 'idle' } as any)
  expect(traces()).toMatchObject([{ by: 'person', note: 'keep the plan', tokensBefore: 400_000, files: [] }])
})

test('a /compact that compacted nothing leaves no trace, nor its name to the next compaction', async ($, on) => {
  const { w, traces } = engine(on)
  await start($)
  await begin($)
  await $.command.run({ command: 'compact', args: '', origin: { kind: 'composer' } } as any)
  await $.session.state({ status: 'idle' } as any)
  await request($)
  expect(traces()).toEqual([])
  w.tokens = undefined
  await request($, 1)
  expect(traces()).toMatchObject([{ by: 'engine' }])
})

for (const [by, how] of [
  ['mod', ($: any) => $.prompt.submit({ text: 'held', origin: { kind: 'plugin', name: 'auto-model', asUser: true }, wait: false })],
  ['engine', ($: any) => request($, 1)],
  ['unknown', ($: any) => typed($, 'go on')],
] as const) {
  test(`a compaction seen from the size gone is recorded once, asked by: ${by}`, async ($, on) => {
    const { w, traces } = engine(on)
    await start($)
    await begin($)
    w.tokens = undefined
    await how($)
    expect(traces()).toMatchObject([{ by, note: '', tokensBefore: 400_000 }])
    expect(traces()[0]?.mod).toBe(by === 'mod' ? 'auto-model' : undefined)
  })
}

test('another conversation is no compaction, and forgets the one asked for', async ($, on) => {
  const { w, seen, clock, setSession, traces } = engine(on)
  await start($)
  await begin($)
  await ask($, { next: 'write the tests' })
  setSession('s2')
  w.tokens = undefined
  await $.prompt.submit({ text: 'CI passed', origin: { kind: 'plugin', name: 'ci-watch' }, wait: false } as any)
  await end($)
  await clock.settle()
  expect(traces()).toEqual([])
  expect(seen.compactions).toEqual([])
})

const trace = (at: number): ContextGuardCompaction => ({ at, session: 's0', cwd: '/work/repo', by: 'person', tokensBefore: null, tokensAfter: null, modelBefore: null, modelAfter: null, asked: null, note: '', next: null, files: [] })

test('the store keeps the latest 200 compactions', async ($, on) => {
  const old = Object.fromEntries(Array.from({ length: 203 }, (_, i) => [`compaction:${NOW - i}:s0`, trace(NOW - i)]))
  const { store } = engine(on, { store: { ...old, other: 1 } })
  await start($)
  const r: any = await $.command.run({ command: 'context-guard', args: '' } as any)
  expect(r.text).toContain('older ones are kept')
  expect(Object.keys(store)).toHaveLength(201)
  expect(store[`compaction:${NOW - 202}:s0`]).toBeUndefined()
  expect(store.other).toBe(1)
})

// ---- What other mods read: the compactions of the conversation ----

const stored = (...traces: ContextGuardCompaction[]) => Object.fromEntries(traces.map(t => [`compaction:${t.at}:${t.session}`, t]))
// A /clear or a resume, met at the next prompt: the kit cannot raise
// `session.load`, whose `{ id }` only the engine answers, and both enter the
// conversation the same way. Its size is unknown before its first response.
const swap = async ($: any, { w, setSession }: { w: World; setSession: (id: string) => string }, id: string) => {
  setSession(id)
  w.tokens = undefined
  await typed($, 'hello')
}
const EARLIER = { ...trace(NOW - 2000), tokensBefore: 310_000, tokensAfter: 40_000 }
const LATER = { ...trace(NOW - 1000), tokensBefore: 290_000, tokensAfter: 52_000 }
const ELSEWHERE = { ...trace(NOW - 1500), session: 's9' }

test('a compaction is published as it is recorded, then with what the next response measures', async ($, on) => {
  const { w, clock, steps, traces, published } = engine(on)
  await start($)
  expect(published()).toEqual([])
  await compactingTurn($, clock, { next: 'go on' })
  expect(published()).toMatchObject([{ at: NOW, session: 's1', by: 'agent', note: 'the decisions', next: 'go on', tokensBefore: 400_000, tokensAfter: null, modelAfter: null }])
  expect(published()).toEqual(traces())
  w.model = 'claude-haiku-5-5'
  steps.push({ size: 48_000 })
  await request($)
  expect(published()).toMatchObject([{ at: NOW, tokensAfter: 48_000, modelAfter: 'claude-haiku-5-5' }])
  expect(published()).toEqual(traces())
})

test('a session started on a resumed conversation publishes its own compactions, the oldest first', async ($, on) => {
  const { clock, setSession, published } = engine(on, { store: stored(LATER, ELSEWHERE, EARLIER) })
  setSession('s0')
  await start($)
  expect(published()).toEqual([EARLIER, LATER])
  await compactingTurn($, clock)
  expect(published()).toMatchObject([EARLIER, LATER, { at: NOW, session: 's0' }])
})

test('a /clear empties them, and a resume brings them back', async ($, on) => {
  const world = engine(on)
  const { clock, traces, published } = world
  await start($)
  await compactingTurn($, clock)
  expect(published()).toHaveLength(1)
  await swap($, world, 's2')
  expect(published()).toEqual([])
  await swap($, world, 's1')
  expect(published()).toHaveLength(1)
  expect(published()).toEqual(traces())
})

test('a conversation left right after its compaction has it measured once resumed', async ($, on) => {
  const world = engine(on)
  const { clock, steps, traces, published } = world
  await start($)
  await compactingTurn($, clock)
  await swap($, world, 's2')
  await swap($, world, 's1')
  steps.push({ size: 48_000 })
  await request($)
  expect(published()).toMatchObject([{ at: NOW, tokensBefore: 400_000, tokensAfter: 48_000, modelAfter: OPUS }])
  expect(published()).toEqual(traces())
})

test('a conversation left while its compaction is being published still has it stored', async ($, on) => {
  const world = engine(on)
  const { w, clock, traces } = world
  await start($)
  w.onPublish = async () => {
    w.onPublish = undefined
    await swap($, world, 's2')
  }
  await compactingTurn($, clock)
  expect(w.onPublish).toBeUndefined()
  expect(traces()).toMatchObject([{ at: NOW, session: 's1', tokensBefore: 400_000 }])
})

test('a compaction whose response was missed is not given the size of a later one', async ($, on) => {
  const missed = { ...LATER, tokensAfter: null }
  const { steps, setSession, published } = engine(on, { tokens: 180_000, store: stored(missed) })
  setSession('s0')
  await start($)
  steps.push({ size: 190_000 })
  await request($)
  expect(published()).toEqual([missed])
})

test('a store that fails keeps neither the tool, nor the work that resumes, nor the publication from going on', async ($, on) => {
  const { seen, clock, steps, published } = engine(on, { isStoreBroken: true })
  await start($)
  expect(seen.registered).toContain('compact')
  expect(published()).toEqual([])
  await compactingTurn($, clock, { next: 'go on' })
  expect(seen.submitted).toHaveLength(1)
  steps.push({ size: 48_000 })
  await request($)
  expect(published()).toMatchObject([{ at: NOW, tokensAfter: 48_000 }])
})

// ---- Where nobody is at the prompt ----

test('in a session nobody is at, the mod adds no tool and tells nothing', async ($, on) => {
  const { seen, published } = engine(on)
  await start($, false)
  await typed($, 'hello')
  await request($)
  expect(seen.contexts).toEqual([undefined])
  expect(seen.taught).toEqual([])
  expect(seen.registered).toEqual([])
  expect(published()).toBeUndefined()
})
