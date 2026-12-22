import { anySignal, readBytes } from '../gateway.js'
import type { Work } from './types.js'

// Only fixed stage labels and numeric HTTP status codes may reach diagnostics.
export class ManagementError extends Error {}

export function client(origin: string, key: string, signal: AbortSignal) {
  async function post(endpoint: 'sync' | 'report', payload: object) {
    const response = await fetch(origin + '/dashboard/api/fleet-management/' + endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: anySignal([signal, AbortSignal.timeout(10000)]),
      headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }).catch(() => {
      throw new ManagementError(endpoint + ' could not reach Hub')
    })
    if (!response.ok) throw new ManagementError(endpoint + ' HTTP ' + response.status)
    return response
  }
  return {
    async sync(payload: object): Promise<Work[]> {
      const bytes = await readBytes(await post('sync', payload), 256 * 1024)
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
      await post('report', payload)
    },
  }
}
