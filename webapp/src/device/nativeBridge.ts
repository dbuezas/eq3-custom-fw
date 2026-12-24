/**
 * THE ONE CHANNEL TO THE ANDROID APP, when this page runs inside it (its Kotlin half is
 * `androidapp/.../NativeBridge.kt`). In a browser `IS_ANDROID_APP` is false and nothing here runs.
 *
 * A request is `call('area.method', params)` and resolves with Android's answer. Android's own news
 * (an advert, a notification, a dropped link) arrives as an event, handed to whoever `onEvent`
 * registered for its name. Bounding a request in time is the caller's job: `link.ts` bounds every
 * GATT step, and the native side answers every request it is given.
 */
declare global {
  interface Window {
    ThermostatNative?: { postMessage: (message: string) => void }
  }
}

export const IS_ANDROID_APP = typeof window !== 'undefined' && !!window.ThermostatNative

type Message =
  | { type: 'response'; id: string; ok: boolean; result?: unknown; error?: { message?: string } }
  | { type: 'event'; event: string; data: Record<string, unknown> }

const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
const listeners = new Map<string, (data: Record<string, unknown>) => void>()
let sequence = 0

export function call(method: string, params: object = {}): Promise<unknown> {
  const id = String(++sequence)
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    window.ThermostatNative!.postMessage(JSON.stringify({ id, method, params }))
  })
}

export function onEvent(event: string, listener: (data: Record<string, unknown>) => void) {
  listeners.set(event, listener)
}

if (IS_ANDROID_APP) {
  window.addEventListener('thermostat-native-message', (e) => {
    const m = (e as CustomEvent<Message>).detail
    if (m.type === 'event') return listeners.get(m.event)?.(m.data)
    const w = pending.get(m.id)
    if (!w) return
    pending.delete(m.id)
    if (m.ok) w.resolve(m.result)
    else w.reject(new Error(m.error?.message || 'Android could not do that.'))
  })
}
