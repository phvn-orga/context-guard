// What context-guard publishes, for other mods. Self-contained, as a contract
// must be: no import.

/** A model family, weakest and cheapest first. */
export type ContextGuardFamily = 'haiku' | 'sonnet' | 'opus' | 'fable'

/** The model the agent asked for with a compaction, for the work it goes on with, and why, in its words. */
export type ContextGuardAskedModel = { model: ContextGuardFamily; reason: string }

/** A turn another prompt started, which the work left before a compaction joined. */
export type ContextGuardSharedTurn = {
  turnId: string
  /** The work, as the agent reads it. */
  work: string
  /** The model asked for with the compaction; null when it asked for none. */
  asked: ContextGuardAskedModel | null
}

/** Who asked for a compaction: the agent with this mod's tool, the person with `/compact`, another mod, the engine during a turn, or unknown. */
export type ContextGuardAsker = 'agent' | 'person' | 'mod' | 'engine' | 'unknown'

/** One compaction, as its trace keeps it. */
export type ContextGuardCompaction = {
  /** When it ended (ms). */
  at: number
  /** The conversation (`$.session.id()`), and the folder the session was in. */
  session: string
  cwd: string
  by: ContextGuardAsker
  /** The mod's name, when `by` is `mod`. */
  mod?: string
  /** Tokens in context at the last response before it, and at the first one after; null when not measured. */
  tokensBefore: number | null
  tokensAfter: number | null
  /** The model of those two responses. */
  modelBefore: string | null
  modelAfter: string | null
  /** The model the agent asked for; null when it asked for none. */
  asked: ContextGuardAskedModel | null
  /** What the summary was told to keep. */
  note: string
  /** What the agent had left to do at once; null for nothing. */
  next: string | null
  /** The files Edit, Write and NotebookEdit wrote during the turn that asked for it. */
  files: string[]
}

/** A compaction the agent asked for, until the turn ends. */
export type ContextGuardPending = {
  note: string
  next: string
  asked: ContextGuardAskedModel | null
  /** The files the turn that asked for it wrote; null until that turn has ended. */
  files: string[] | null
}

/** A background task of the main thread that still runs, as far as the mod heard. */
export type ContextGuardTask = {
  id: string
  /** The tool that started it, and what it said it does. */
  tool: string
  description: string
  /** When it stops by itself (ms); null when it does not say. */
  endsAt: number | null
}

/** This mod's bookkeeping, which outlives a reload of it. */
export type ContextGuardWatch = {
  /** The conversation it is about. */
  session: string | null
  pending: ContextGuardPending | null
  tasks: ContextGuardTask[]
}

declare module 'claude-code' {
  interface PluginState {
    'context-guard': {
      /**
       * The model asked for with the last compaction; null when it asked for
       * none. Written before each prompt this mod submits to resume the work:
       * it holds for that prompt alone, which `prompt.submit` tells by its
       * origin, `{ kind: 'plugin', name: 'context-guard' }`. Work that joins
       * the turn of another prompt has no such prompt: see `sharedTurn`.
       */
      askedModel: ContextGuardAskedModel | null
      /**
       * The last turn the work joined, written at its `turn.start`, so before
       * its first request. It holds for the turn of that `turnId` alone.
       */
      sharedTurn: ContextGuardSharedTurn | null
      /**
       * The compactions of the current conversation, the oldest first, those
       * before a resume included. The last one's size and model after it are
       * null until the next response.
       */
      compactions: ContextGuardCompaction[]
      watch: Shaped<ContextGuardWatch>
    }
  }
}
