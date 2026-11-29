export type AndroidNameFilter = {
  exactName?: string
  namePrefix?: string
}

export type AndroidScanRequest = {
  nameFilters: AndroidNameFilter[]
  serviceDataUuids: string[]
}

export type AndroidGattCharacteristic = {
  serviceUuid: string
  characteristicUuid: string
}

export type AndroidWriteMode = 'WITH_RESPONSE' | 'WITHOUT_RESPONSE'

type AndroidReply = {
  type: 'response'
  id: string
  ok: boolean
  error?: { message?: string }
  result?: unknown
}

type AndroidEvent = {
  type: 'event'
  event: string
  data: unknown
}

type AndroidMessage = AndroidReply | AndroidEvent

declare global {
  interface Window {
    ThermostatBluetooth?: {
      postMessage: (message: string) => void
    }
  }
}

const pending = new Map<
  string,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>()
const listeners = new Set<(event: AndroidEvent) => void>()
let listening = false
let sequence = 0

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function parseMessage(value: unknown): AndroidMessage | null {
  if (!isRecord(value)) return null
  if (value.type === 'response' && typeof value.id === 'string' && typeof value.ok === 'boolean') {
    return value as AndroidReply
  }
  if (value.type === 'event' && typeof value.event === 'string') return value as AndroidEvent
  return null
}

function receiveMessage(event: Event) {
  if (!(event instanceof CustomEvent)) return
  const message = parseMessage(event.detail)
  if (!message) return

  if (message.type === 'event') {
    for (const listener of listeners) listener(message)
    return
  }

  const waiter = pending.get(message.id)
  if (!waiter) return
  pending.delete(message.id)
  if (message.ok) {
    waiter.resolve(message.result)
  } else {
    waiter.reject(new Error(message.error?.message || 'Native Bluetooth operation failed.'))
  }
}

function request(method: string, params: object): Promise<unknown> {
  const bridge = window.ThermostatBluetooth
  if (!bridge) return Promise.reject(new Error('The Android Bluetooth bridge is unavailable.'))
  if (!listening) {
    window.addEventListener('thermostat-native-message', receiveMessage)
    listening = true
  }

  const id = `web-${Date.now()}-${++sequence}`
  return new Promise<unknown>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pending.delete(id)
      reject(new Error('Android did not answer the Bluetooth request.'))
    }, 15_000)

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

export const hasAndroidBluetoothBridge = () =>
  typeof window !== 'undefined' && !!window.ThermostatBluetooth

export const startAndroidScan = async (scan: AndroidScanRequest) => {
  await request('startScan', scan)
}

export const stopAndroidScan = async () => {
  await request('stopScan', {})
}

export const connectAndroidDevice = async (deviceId: string) => {
  await request('connect', { deviceId })
}

export const disconnectAndroidDevice = async (deviceId: string) => {
  await request('disconnect', { deviceId })
}

function isByte(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 255
}

function isByteArray(value: unknown): value is number[] {
  return Array.isArray(value) && value.every(isByte)
}

export async function readAndroidCharacteristic(
  deviceId: string,
  characteristic: AndroidGattCharacteristic,
): Promise<Uint8Array> {
  const value = await request('read', { deviceId, ...characteristic })
  if (!isByteArray(value)) throw new Error('Android returned an invalid Bluetooth value.')
  return Uint8Array.from(value)
}

export const writeAndroidCharacteristic = async (
  deviceId: string,
  characteristic: AndroidGattCharacteristic,
  value: ArrayLike<number>,
  mode: AndroidWriteMode,
) => {
  await request('write', { deviceId, ...characteristic, value: Array.from(value), mode })
}

export const setAndroidNotifications = async (
  deviceId: string,
  characteristic: AndroidGattCharacteristic,
  enabled: boolean,
) => {
  await request('setNotifications', { deviceId, ...characteristic, enabled })
}

export function listenToAndroidBluetooth(
  listener: (event: AndroidEvent) => void,
): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}
