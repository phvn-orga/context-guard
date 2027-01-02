// The mod's root: wires the engine's events to guard.ts. Each hook hears the
// main thread alone, but for a subagent's call of the tool. None keeps an event
// from going on: only the tool refuses, and it says why.

import type { Register } from 'claude-code'

import { compactCommanded, forget, idle, listTraces, loaded, onPrompt, onTool, queued, readOptions, respond, restore, start, stepEnded, stepStarts, stopped, toolEnded, turnEnded, turnStarted } from './guard'

export const register: Register = (on, options) => {
  readOptions(options)

  on('session.start', async ($, e, next) => {
    const r = await next(e)
    await start($, e.isInteractive)
    return r
  })

  on('session.load', async ($, e, next) => {
    const r = await next(e)
    if (r.skip === undefined) await loaded($).catch(() => forget())
    return r
  }).catch(($, e, next) => next(e))

  on('tool.call', { tool: 'mcp__context-guard__compact' }, ($, e) => onTool($, e, e.agentId)).catch(($, e, next) => ({
    deny: `context-guard failed (${next.error?.message ?? 'unknown'}): no compaction was asked for.`,
  }))

  on('tool.call', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId === undefined) await toolEnded($, e, r).catch(() => undefined)
    return r
  }).catch(($, e, next) => next(e))

  on('prompt.submit', async ($, e, next) => {
    const { lines, dropped } = await onPrompt($, e).catch(() => ({ lines: [], dropped: null }))
    const r = await next(lines.length > 0 ? { ...e, context: [...(e.context ?? []), ...lines] } : e)
    if (r.drop !== undefined && dropped) await restore($, dropped).catch(() => undefined)
    return r
  }).catch(($, e, next) => next(e))

  // The matcher is needed: without one, a mod placed before this one that rewrites rows gets the hook skipped.
  on('session.append', { door: 'queue' }, async ($, e, next) => {
    const r = await next(e)
    if (e.agentId === undefined) await queued($, e.message.content).catch(() => undefined)
    return r
  }).catch(($, e, next) => next(e))

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) await turnStarted($, e.turnId).catch(() => undefined)
    return next(e)
  })

  on('turn.step', async function* ($, e, next) {
    if (e.agentId !== undefined) return yield* respond($, e, next)
    await stepStarts($).catch(() => undefined)
    const r = yield* respond($, e, next)
    await stepEnded($, r?.usage?.model, (r?.toolUses?.length ?? 0) > 0).catch(() => undefined)
    return r
  })

  on('turn.complete', async ($, e, next) => {
    const r = await next(e)
    if (e.agentId === undefined) await turnEnded($, e.reason).catch(() => undefined)
    return r
  })

  on('command.run', { command: 'compact' }, ($, e, next) => {
    compactCommanded(e)
    return next(e)
  }).catch(($, e, next) => next(e))

  on('session.stop', ($, e, next) => {
    stopped($)
    return next(e)
  })

  on('session.state', { status: 'idle' }, async ($, e, next) => {
    await idle($).catch(() => undefined)
    return next(e)
  })

  on('command.run', { command: 'context-guard' }, async $ => ({ text: await listTraces($), isTextDisplayOnly: true as const }))
}
