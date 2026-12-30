import { expect, test } from 'claude-code/testing'

import type { ContextGuardCompaction, ContextGuardTask } from '../types'
import { STOPPED_INPUT, TOOL, askFrom, earlyRefusalsOf, endedTasks, instructionsText, isWrittenByPerson, openTopicsFrom, paybackOf, ranText, refusalsOf, sizeText, standingText, stillRunning, stoppedText, taskOf, thresholdsFrom, tracesText } from '../hooks/rules'
import type { Ask, Situation, TopicView } from '../hooks/rules'

const NOW = 1_800_000_000_000
const T = { lower: 250_000, full: 750_000 }
const SMALL = { lower: 100_000, full: 150_000 }

test('the lower threshold comes from the option, 250k without it, and is held to half the window', () => {
  expect(thresholdsFrom({}, 1_000_000)).toEqual(T)
  expect(thresholdsFrom({ lowerThreshold: 100_000 }, 1_000_000)).toEqual({ lower: 100_000, full: 750_000 })
  expect(thresholdsFrom({ lowerThreshold: 900_000 }, 1_000_000)).toEqual({ lower: 500_000, full: 750_000 })
  for (const lowerThreshold of [0, 'big']) expect(thresholdsFrom({ lowerThreshold }, 1_000_000)).toEqual(T)
  expect(thresholdsFrom({}, 200_000)).toEqual(SMALL)
})

test('without auto-model, another model is no reason to compact a small context', () => {
  expect(refusalsOf(on('haiku'), at({ tokens: 90_000, canChangeModel: false }), T)[0]).toContain('auto-model is not installed')
})

test('a remote subagent is followed, and blocks', () => {
  const remote = taskOf('Agent', { description: 'port it' }, { status: 'remote_launched', taskId: 'r1' }, NOW)!
  expect(refusalsOf(plain, at({ tasks: [remote] }), T)[0]).toContain('r1: port it')
})

test('the standing instructions give the threshold in force, and the exception for another model only with auto-model', () => {
  expect(standingText(T, false)).toBe(
    "The size of this conversation's context comes with each prompt. A compaction makes the requests that follow it cheaper, so it pays only when enough work is still to come here. Under 250k tokens, go on without compacting. Above, compact between two pieces of work when a long one follows, such as a new request that just came in. When the work is finished or nearly so, do not compact: this conversation may not be used again. Send research to subagents when only its conclusion will be used.",
  )
  expect(standingText(T, true)).toContain('Under 250k tokens, go on without compacting, unless the work that follows calls for another model. Above,')
  expect(standingText(SMALL, false)).toContain('Under 100k tokens')
})

test('the size line says not to compact, then what a compaction takes to pay back, then that the context is nearly full', () => {
  expect(sizeText(84_400, T, false)).toBe('Context: 84k tokens, under 250k: do not compact.')
  expect(sizeText(249_000, T, true)).toBe('Context: 249k tokens, under 250k: do not compact, unless the work that follows calls for another model.')
  for (const canChangeModel of [true, false]) {
    expect(sizeText(250_000, T, canChangeModel)).toBe('Context: 250k tokens. A compaction pays back after about 32 to 101 more requests: compare with the work that remains.')
    expect(sizeText(749_000, T, canChangeModel)).toContain('A compaction pays back after about')
    expect(sizeText(750_000, T, canChangeModel)).toBe('Context: 750k tokens: it is nearly full. If work remains, compact before going on.')
  }
  expect(sizeText(99_000, SMALL, false)).toBe('Context: 99k tokens, under 100k: do not compact.')
  expect(sizeText(150_000, SMALL, false)).toContain('nearly full')
})

test('a compaction pays back sooner the larger the context, and never when it frees less than what is read again', () => {
  expect([150_000, 200_000, 250_000, 300_000, 400_000].map(paybackOf)).toEqual([[117, 379], [49, 159], [32, 101], [23, 74], [16, 49]])
  expect(paybackOf(114_000)).toBeNull()
  expect(sizeText(100_000, SMALL, false)).toBe('Context: 100k tokens. At this size, a compaction costs more than it saves.')
})

test("the tool's description reaches the model whole, and leaves when to compact to the instructions", () => {
  expect(TOOL.description.length).toBeLessThan(4096)
  expect(TOOL.description).toContain('leave out what is finished')
  expect(TOOL.description).not.toContain('threshold')
  expect(TOOL.description).not.toContain('refused')
  expect(TOOL.inputSchema.required).toEqual(['note', 'next'])
})

test('a call is read, and refused when its note or its next is empty, or its model comes without a reason', () => {
  expect(askFrom({ note: ' the plan ', next: ' the tests ' })).toEqual({ note: 'the plan', next: 'the tests', asked: null })
  expect(askFrom({ note: 'n', next: 'rename', model: 'haiku', modelReason: 'thirty renames' })).toEqual({ note: 'n', next: 'rename', asked: { model: 'haiku', reason: 'thirty renames' } })
  const error = (input: object) => (askFrom(input) as { error: string }).error
  expect(error({ note: ' ' })).toContain('note is empty')
  for (const input of [{ note: 'n' }, { note: 'n', next: ' ' }, { note: 'n', model: 'haiku', modelReason: 'r' }]) expect(error(input)).toContain('next is empty')
  expect(error({ note: 'n', next: 'x', model: 'haiku' })).toContain('modelReason is empty')
  expect(error({ note: 'n', next: 'x', model: 'gpt', modelReason: 'r' })).toContain('model is one of haiku')
})

const topic = (label: string, model: TopicView['model'], questions: string[] = []): TopicView => ({ label, model, questions })
const at = (over: Partial<Situation & { tokens: number | null; current: 'haiku' | 'sonnet' | 'opus' | null; canChangeModel: boolean }> = {}) => ({ agents: [], tasks: [], isAsking: false, topics: [], tokens: 400_000, current: 'opus' as const, canChangeModel: true, ...over })
const plain: Ask = { note: 'n', next: 'x', asked: null }
const on = (model: 'haiku' | 'sonnet' | 'opus' | 'fable'): Ask => ({ note: 'n', next: 'x', asked: { model, reason: 'r' } })
const task = (over: Partial<ContextGuardTask> = {}): ContextGuardTask => ({ id: 'b1', tool: 'Bash', description: 'the build', endsAt: null, ...over })

test('a compaction is accepted over the lower threshold, refused under it or when the size is unknown', () => {
  expect(refusalsOf(plain, at(), T)).toEqual([])
  expect(refusalsOf(plain, at({ tokens: 90_000 }), T)).toEqual(['the context holds 90k tokens, under the 250k from which a compaction pays: go on.'])
  expect(refusalsOf(plain, at({ tokens: null }), T)).toHaveLength(1)
  expect(refusalsOf(plain, at({ tokens: 250_000 }), T)).toEqual([])
  expect(refusalsOf(plain, at({ tokens: 120_000 }), SMALL)).toEqual([])
})

test('a call that begins is refused for what does not depend on its arguments, its size left out when it was already said', () => {
  expect(earlyRefusalsOf(at(), T, false)).toEqual([])
  expect(earlyRefusalsOf(at({ tokens: 90_000 }), T, false)).toHaveLength(1)
  expect(earlyRefusalsOf(at({ tokens: 90_000 }), T, true)).toEqual([])
  expect(earlyRefusalsOf(at({ tokens: 90_000, isAsking: true }), T, true)).toHaveLength(1)
  // Were a stopped call taken for a whole one, it would still be refused.
  expect(askFrom(STOPPED_INPUT)).toHaveProperty('error')
})

test('a stopped call says so, and only tells to call again for another model when that gets past the refusal', () => {
  expect(stoppedText(['it is small.'], false)).toBe('No compaction: it is small. The call was stopped before its note was written, and a placeholder stands for it. The compaction can wait.')
  expect(stoppedText(['it is small.'], true)).toContain('Only if the work that follows calls for another model, call again with model.')
})

test('another model is worth a compaction whatever the size; the one that runs is not', () => {
  expect(refusalsOf(on('haiku'), at({ tokens: 90_000 }), T)).toEqual([])
  expect(refusalsOf(on('fable'), at({ tokens: 90_000 }), T)).toEqual([])
  expect(refusalsOf(on('opus'), at({ tokens: 90_000 }), T)).toHaveLength(1)
})

test('a weaker model is refused while an open topic calls for more; a stronger one never is', () => {
  const topics = [topic('design', 'opus'), topic('renames', 'haiku')]
  expect(refusalsOf(on('haiku'), at({ topics }), T)).toEqual(['the open topic "design" calls for opus, above haiku: leave model out, or update the topic if its remaining work calls for less.'])
  expect(refusalsOf(on('sonnet'), at({ topics: [topic('renames', 'haiku')] }), T)).toEqual([])
  expect(refusalsOf(on('sonnet'), at({ topics, current: 'haiku' }), T)).toEqual([])
})

test('running subagents, workflows and waiting questions each refuse, all said at once', () => {
  const said = refusalsOf(plain, at({ agents: ['find callers'], tasks: [task(), task({ id: 'w1', tool: 'Workflow', description: 'review' })], isAsking: true, topics: [topic('cache', 'opus', ['Redis or in memory?'])] }), T)
  expect(said).toHaveLength(4)
  expect(said[0]).toContain('a subagent still runs (find callers)')
  expect(said[1]).toContain('a workflow or a remote subagent still runs (w1: review)')
  expect(said[2]).toContain("a question is open on the person's screen")
  expect(said[3]).toContain('the topic "cache" (Redis or in memory?)')
  for (const question of said.slice(2)) expect(question.toLowerCase()).toContain('as it is, and wait for the answer')
})

test("the topics mod's open topics are read with their level and questions; anything else reads as none", () => {
  const register = [
    { label: 'design', state: 'awaiting', model: 'opus', asks: [{ step: 'Choose', question: 'Redis?' }, { step: 'x' }] },
    { label: 'old', state: 'done', model: 'opus' },
    { label: 'lost', state: 'active', model: 'gpt' },
    null,
  ]
  expect(openTopicsFrom(register)).toEqual([topic('design', 'opus', ['Redis?']), topic('lost', null)])
  for (const other of [undefined, null, 'x', {}]) expect(openTopicsFrom(other)).toEqual([])
})

test('a call that leaves a task running is known by its result, and a monitor ends by itself', () => {
  expect(taskOf('Bash', { command: 'make', description: 'the build' }, { stdout: '', backgroundTaskId: 'b1' }, NOW)).toEqual(task())
  expect(taskOf('PowerShell', { command: 'make' }, { backgroundTaskId: 'b1' }, NOW)).toEqual(task({ tool: 'PowerShell', description: 'make' }))
  expect(taskOf('Monitor', { description: 'logs' }, { taskId: 'm1', timeoutMs: 5000, persistent: false }, NOW)).toEqual({ id: 'm1', tool: 'Monitor', description: 'logs', endsAt: NOW + 5000 })
  expect(taskOf('Monitor', { description: 'logs' }, { taskId: 'm1', timeoutMs: 0, persistent: true }, NOW)?.endsAt).toBeNull()
  expect(taskOf('Workflow', {}, { status: 'async_launched', taskId: 'w1', workflowName: 'review' }, NOW)).toMatchObject({ id: 'w1', description: 'review' })
  // A foreground command, another tool with a taskId, a failed call.
  for (const none of [taskOf('Bash', {}, { stdout: 'ok' }, NOW), taskOf('TaskCreate', {}, { taskId: '1' }, NOW), taskOf('Bash', {}, undefined, NOW)]) expect(none).toBeNull()
  expect(stillRunning([task(), task({ id: 'm1', endsAt: NOW - 1 }), task({ id: 'm2', endsAt: NOW + 1 })], NOW).map(t => t.id)).toEqual(['b1', 'm2'])
})

test('a notification ends its task only when it gives a status; several may come in one prompt', () => {
  const end = (id: string) => `<task-notification>\n<task-id>${id}</task-id>\n<status>completed</status>\n<summary>done</summary>\n</task-notification>`
  expect(endedTasks(`${end('b1')}\n${end('b2')}`)).toEqual(['b1', 'b2'])
  expect(endedTasks('<task-notification>\n<task-id>m1</task-id>\n<event>tick</event>\n</task-notification>')).toEqual([])
  expect(endedTasks('<status>completed</status>')).toEqual([])
})

test("the person's prompts are those they typed, sent from a phone, or gave a mod to pass on", () => {
  for (const origin of [{ kind: 'composer' }, { kind: 'bridge' }, { kind: 'plugin', asUser: true }]) expect(isWrittenByPerson({ origin })).toBe(true)
  for (const origin of [{ kind: 'plugin' }, { kind: 'task-notification' }, { kind: 'peer' }]) expect(isWrittenByPerson({ origin })).toBe(false)
  expect(isWrittenByPerson({ isMeta: true, origin: { kind: 'composer' } })).toBe(false)
})

test('the summarizer is given the note whole, in place of the state of an earlier summary', () => {
  const text = instructionsText('branch x, PR 9')
  expect(text).toContain('<note>\nbranch x, PR 9\n</note>')
  expect(text).toContain('in place of the one an earlier summary in this conversation gave')
  expect(text).toContain('keep from that summary only the decisions and constraints that still hold')
  expect(text).toContain('Leave out of every section the finished work the note does not mention')
  expect(text).toContain('leave out those whose work is finished, and keep the constraints they gave')
})

const compaction = (over: Partial<ContextGuardCompaction> = {}): ContextGuardCompaction => ({
  at: NOW, session: 's1', cwd: '/work/repo', by: 'agent', tokensBefore: 312_000, tokensAfter: 48_000, modelBefore: 'claude-opus-5-6', modelAfter: 'claude-haiku-5-5',
  asked: { model: 'haiku', reason: 'thirty renames' }, note: 'the plan\nthe branch', next: 'rename', files: ['/work/repo/a.ts'], ...over,
})

test('the command lists the compactions, the last one first, with all that was recorded', () => {
  const text = tracesText([compaction({ at: NOW - 60_000, by: 'person', tokensAfter: null, asked: null, note: '', next: null, files: [] }), compaction()])
  expect(text).toBe(
    [
      '2027-01-15 08:00 UTC, asked by the agent, in /work/repo',
      '  Size: 312k → 48k',
      '  Model: Opus 5.6 → Haiku 5.5, asked for Haiku: thirty renames',
      '  Note: the plan',
      '    the branch',
      '  Next: rename',
      '  Files written in that turn: /work/repo/a.ts',
      '',
      '2027-01-15 07:59 UTC, asked by the person, in /work/repo',
      '  Size: 312k → not measured',
      '  Model: Opus 5.6 → Haiku 5.5',
      '  Note: none',
      '  Files written in that turn: none',
    ].join('\n'),
  )
  expect(tracesText([])).toBe('No compaction recorded yet.')
  expect(tracesText(Array.from({ length: 12 }, (_, i) => compaction({ at: NOW + i })))).toContain('2 older ones are kept.')
})

test('one line says a compaction ran, who asked and for which model', () => {
  expect(ranText(compaction())).toBe('Context compacted from 312k tokens, asked by the agent, to go on with Haiku (thirty renames). /context-guard shows the note.')
  expect(ranText(compaction({ by: 'mod', mod: 'auto-model', asked: null }))).toContain('asked by auto-model.')
})
