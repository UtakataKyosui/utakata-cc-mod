export type AspectKey =
  | 'requirements'
  | 'prior-art'
  | 'packages'
  | 'fit'
  | 'cost'
  | 'build-scope'
  | 'effort'
  | 'risks'

export type AspectStatus = 'doing' | 'done' | 'skipped'

export type AspectNote = { status: AspectStatus; summary: string; detail: string }

export type Research = {
  topic: string
  startedAt: string
  notes: Partial<Record<AspectKey, AspectNote>>
}

declare module 'claude-code' {
  interface PluginState {
    'task-flow-haiku': { research: Research | null }
  }
}
