type AndroidFileReply = {
  type: 'response'
  id: string
  ok: boolean
  result?: unknown
  error?: { message?: string }
}

declare global {
  interface Window {
    ThermostatFiles?: {
      postMessage: (message: string) => void
    }
  }
}

const pending = new Map<
  string,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>()
let listening = false
let sequence = 0

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function receiveMessage(event: Event) {
  if (!(event instanceof CustomEvent) || !isRecord(event.detail)) return
  const message = event.detail
  if (message.type !== 'response' || typeof message.id !== 'string' || typeof message.ok !== 'boolean') {
    return
  }

  const waiter = pending.get(message.id)
  if (!waiter) return
  pending.delete(message.id)
  const reply = message as AndroidFileReply
  if (reply.ok) {
    waiter.resolve(reply.result)
  } else {
    waiter.reject(new Error(reply.error?.message || 'Android file operation failed.'))
  }
}

function request(method: 'openImport' | 'saveExport', params: object): Promise<unknown> {
  const bridge = window.ThermostatFiles
  if (!bridge) return Promise.reject(new Error('The Android file bridge is unavailable.'))
  ensureListening()

  const id = `web-file-${Date.now()}-${++sequence}`
  return new Promise<unknown>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pending.delete(id)
      reject(new Error('Android did not answer the file request.'))
    }, 120_000)

    pending.set(id, {
      resolve: (value) => {
        window.clearTimeout(timer)
        resolve(value)
      },
      reject: (error) => {
        window.clearTimeout(timer)
        reject(error)
      },
    })

    try {
      bridge.postMessage(JSON.stringify({ id, method, params }))
    } catch (error) {
      pending.delete(id)
      window.clearTimeout(timer)
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

function ensureListening() {
  if (!listening && typeof window !== 'undefined') {
    window.addEventListener('thermostat-file-message', receiveMessage)
    listening = true
  }
}

export async function openAndroidImportFile(): Promise<string | null> {
  const result = await request('openImport', {})
  if (result === null) return null
  if (typeof result !== 'string') throw new Error('Android returned an invalid file.')
  return result
}

export async function saveAndroidExportFile(contents: string): Promise<boolean> {
  const result = await request('saveExport', { contents })
  if (result === null) return false
  if (result !== true) throw new Error('Android did not confirm the file was saved.')
  return true
}
