export type Operation = {
  kind:
    'model' | 'small_model' | 'default_agent' | 'autoupdate' | 'mcp' | 'plugin' | 'diagnostics' | 'rollback'
  name?: string | null
  intent?: 'set' | 'enable' | 'disable' | 'remove'
  value?: string | boolean | null
  mode: 'additive' | 'managed' | 'force'
}

export type Result = 'unchanged' | 'updated' | 'restart_required' | 'conflict' | 'unsupported' | 'failed'
export type Work = { id: string; operation: Operation; recurring: boolean }
export type Config = Record<string, unknown>
export type State = {
  device: string
  target?: string
  /** Hash of the Hub origin. Absent in state written before this field existed. */
  hub?: string
  profiles?: Record<string, Pick<State, 'owned' | 'backup'>>
  owned: Record<string, unknown>
  completed: Record<string, Result>
  backup?: { before: string; after: string; owned: Record<string, unknown> }
}
