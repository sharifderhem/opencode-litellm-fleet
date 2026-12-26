import { readBytes, withTimeout } from '../gateway.js'
import type { Work } from './types.js'

// Only fixed stage labels and numeric HTTP status codes may reach diagnostics.
export class ManagementError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message)
  }
}

// Hubs released before model tags were accepted reject the whole check-in over one `x:free` ID.
function withoutTaggedModels(payload: object) {
  let changed = false
  const text = JSON.stringify(payload, (key, value) => {
    if (!['model', 'small_model'].includes(key) || typeof value !== 'string' || !value.includes(':'))
      return value
    changed = true
    return undefined
  })
  return changed ? text : undefined
}

export function client(origin: string, key: string, signal: AbortSignal) {
  let omitTagged = false
  async function post<T>(
    endpoint: 'sync' | 'report',
    payload: object,
    read: (response: Response) => Promise<T>,
  ): Promise<T> {
    const reduced = withoutTaggedModels(payload)
    try {
      return await withTimeout(10000, signal, async (linked) => {
        const response = await fetch(origin + '/dashboard/api/fleet-management/' + endpoint, {
          method: 'POST',
          redirect: 'error',
          signal: linked,
          headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
          body: (omitTagged && reduced) || JSON.stringify(payload),
        }).catch(() => {
          throw new ManagementError(endpoint + ' could not reach Hub')
        })
        if (!response.ok) throw new ManagementError(endpoint + ' HTTP ' + response.status, response.status)
        return read(response)
      })
    } catch (error) {
      if (!(error instanceof ManagementError) || error.status !== 422 || !reduced || omitTagged) throw error
      omitTagged = true
      return post(endpoint, payload, read)
    }
  }
  return {
    async sync(payload: object): Promise<Work[]> {
      const bytes = await post('sync', payload, (response) => readBytes(response, 256 * 1024))
      const { actions } = JSON.parse(new TextDecoder().decode(bytes)) as { actions: Work[] }
      const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
      if (
        !Array.isArray(actions) ||
        actions.length > 256 ||
        actions.some(
          (a) =>
            !uuid.test(a.id) ||
            typeof a.recurring !== 'boolean' ||
            !a.operation ||
            typeof a.operation !== 'object' ||
            (a.recurring && ['diagnostics', 'rollback'].includes(a.operation.kind)),
        ) ||
        new Set(actions.map((a) => a.id)).size !== actions.length
      )
        throw new ManagementError('Invalid assignments')
      return actions
    },
    async report(payload: object) {
      await post('report', payload, async () => {})
    },
  }
}
