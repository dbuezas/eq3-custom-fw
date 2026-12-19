/**
 * WEB BLUETOOTH, PROVIDED BY THE ANDROID APP — so the rest of the app never asks which one it has.
 *
 * The Android app (`androidapp/`) loads this same web app into a WebView, which has no Web Bluetooth.
 * It exposes Android's own Bluetooth stack instead, as a message bridge (`window.ThermostatBluetooth`,
 * `androidapp/.../BluetoothJavascriptBridge.kt`). `installAndroidBluetooth` turns that bridge into
 * the slice of the Web Bluetooth API this app uses — `navigator.bluetooth.requestDevice` and
 * `getDevices`, `BluetoothDevice.watchAdvertisements` and its `advertisementreceived` event, the GATT
 * server, service and characteristic, and `BluetoothUUID.getService` — and nothing more.
 *
 * **ONE PLATFORM CHECK, HERE, RATHER THAN ONE PER FEATURE.** `link.ts`, `advert.ts` and every view
 * call Web Bluetooth exactly as they do in Chrome, so a feature added later works on Android without
 * anybody remembering that Android exists. Where Android has no equivalent of something Chrome draws
 * itself — the device chooser — this module keeps the state (`chooserAtom`) and
 * `components/AndroidChooser.tsx` draws it.
 *
 * How the parts map:
 * - **The chooser and the grants.** Chrome asks the person to pick a device and remembers the pick
 *   per origin. Here the pick is made in `AndroidChooser` from a live scan, and the grant is the
 *   device id kept in `localStorage` (`GRANTS_KEY`), which is what `getDevices` hands back.
 * - **The device id** is the Android app's: a hash of the radio's address
 *   (`AndroidBluetoothDeviceId.kt`), stable across launches, opaque like Chrome's.
 * - **Adverts.** One unfiltered native scan runs while anything is watched or the chooser is open;
 *   each result is delivered to the watched device as an `advertisementreceived` event carrying the
 *   same fields Chrome's does (`device`, `rssi`, `serviceData`).
 * - **GATT.** One request per call, answered by id. The native side queues its operations one at a
 *   time per device, and `link.ts`'s `request()` queue still sits in front of it, so the one-write-
 *   in-flight rule (`webapp/README.md`) holds unchanged.
 * - **Connecting** needs the radio's address, which Android learns from a scan result; the native
 *   `connect` waits for one. `link.ts`'s `openLink` already waits until a device has been heard.
 */
import { atom, getDefaultStore } from 'jotai'

declare global {
  interface Window {
    ThermostatBluetooth?: { postMessage: (message: string) => void }
  }
}

export const IS_ANDROID_APP = typeof window !== 'undefined' && !!window.ThermostatBluetooth

/** A device the open chooser has heard, newest reading first-come order. */
export type ChooserCandidate = { id: string; name: string | null; rssi: number; lastSeenAt: number }

/** The open chooser: what the caller asked to see, and what has been heard so far. Null when closed. */
export const chooserAtom = atom<{ candidates: ChooserCandidate[] } | null>(null)

const store = getDefaultStore()
const GRANTS_KEY = 'android-bluetooth-grants'
const BASE_UUID_TAIL = '-0000-1000-8000-00805f9b34fb'

// ------------------------------------------------------------------------------------------------
// The bridge: one request per call, matched by id; everything else arrives as an event.
// ------------------------------------------------------------------------------------------------

type NativeEvent = { type: 'event'; event: string; data: Record<string, unknown> }
type NativeReply = { type: 'response'; id: string; ok: boolean; error?: { message?: string }; result?: unknown }

const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
let sequence = 0

function call(method: string, params: object = {}, timeoutMs = 15_000): Promise<unknown> {
  const id = `web-${++sequence}`
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pending.delete(id)
      reject(new Error(`Android did not answer the Bluetooth request (${method}).`))
    }, timeoutMs)
    pending.set(id, {
      resolve: (v) => (window.clearTimeout(timer), resolve(v)),
      reject: (e) => (window.clearTimeout(timer), reject(e)),
    })
    try {
      window.ThermostatBluetooth!.postMessage(JSON.stringify({ id, method, params }))
    } catch (e) {
      pending.delete(id)
      window.clearTimeout(timer)
      reject(e instanceof Error ? e : new Error(String(e)))
    }
  })
}

function onNativeMessage(e: Event) {
  const m = (e as CustomEvent).detail as NativeReply | NativeEvent | undefined
  if (m?.type === 'response') {
    const w = pending.get(m.id)
    if (!w) return
    pending.delete(m.id)
    if (m.ok) w.resolve(m.result)
    else w.reject(new Error(m.error?.message || 'Android Bluetooth operation failed.'))
  } else if (m?.type === 'event' && m.data && typeof m.data === 'object') {
    onNativeEvent(m.event, m.data)
  }
}

function onNativeEvent(event: string, d: Record<string, unknown>) {
  if (event === 'deviceFound' && typeof d.id === 'string' && typeof d.rssi === 'number') {
    const name = typeof d.name === 'string' ? d.name : null
    const device = deviceFor(d.id, name)
    heardChooser(d.id, name, d.rssi)
    if (device.watchingAdvertisements) device.advertised(d.rssi, d.serviceData)
  } else if (event === 'connectionState' && typeof d.deviceId === 'string') {
    const device = devices.get(d.deviceId)
    if (!device) return
    device.gatt.connected = d.state === 'connected'
    if (d.state === 'disconnected') device.dispatchEvent(new Event('gattserverdisconnected'))
  } else if (event === 'notification' && typeof d.deviceId === 'string') {
    devices
      .get(d.deviceId)
      ?.characteristic(String(d.serviceUuid), String(d.characteristicUuid))
      .receive(bytes(d.value))
  } else if (event === 'scanError') {
    scanning = false
    const why = typeof d.message === 'string' ? d.message : 'Android Bluetooth scanning failed.'
    closeChooser(new Error(why))
  }
}

// ------------------------------------------------------------------------------------------------
// Scanning: one native scan, on while anything needs it.
// ------------------------------------------------------------------------------------------------

let scanning = false

function wantScan() {
  return store.get(chooserAtom) !== null || [...devices.values()].some((d) => d.watchingAdvertisements)
}

/** Start or stop the native scan to match what is wanted now. Called after every change to that. */
function reconcileScan(): Promise<void> {
  const want = wantScan()
  if (want === scanning) return Promise.resolve()
  scanning = want
  return want
    ? call('startScan', { nameFilters: [], serviceDataUuids: [] }, 120_000).then(
        () => {},
        (e: unknown) => {
          scanning = false
          throw e
        },
      )
    : call('stopScan').then(() => {})
}

// ------------------------------------------------------------------------------------------------
// The chooser, and the grants it records.
// ------------------------------------------------------------------------------------------------

type Filter = { name?: string; namePrefix?: string }
let choosing: { filters: Filter[]; resolve: (d: BluetoothDevice) => void; reject: (e: Error) => void } | null =
  null

function grants(): string[] {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(GRANTS_KEY) ?? '[]')
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
  } catch {
    return []
  }
}

function grant(id: string) {
  const g = grants()
  if (!g.includes(id)) localStorage.setItem(GRANTS_KEY, JSON.stringify([...g, id]))
}

function heardChooser(id: string, name: string | null, rssi: number) {
  const open = store.get(chooserAtom)
  if (!open || !choosing) return
  const wanted = choosing.filters.some(
    (f) => (f.name !== undefined && f.name === name) || (f.namePrefix !== undefined && !!name?.startsWith(f.namePrefix)),
  )
  if (!wanted) return
  const seen = { id, name, rssi, lastSeenAt: Date.now() }
  const rest = open.candidates.filter((c) => c.id !== id)
  const at = open.candidates.findIndex((c) => c.id === id)
  store.set(chooserAtom, {
    candidates: at === -1 ? [...rest, seen] : open.candidates.map((c) => (c.id === id ? seen : c)),
  })
}

/** The person picked a device in `AndroidChooser`. */
export function choose(id: string) {
  const c = choosing
  if (!c) return
  choosing = null
  store.set(chooserAtom, null)
  grant(id)
  c.resolve(deviceFor(id) as unknown as BluetoothDevice)
  void reconcileScan().catch(() => {})
}

/** The chooser was dismissed, or the scan behind it failed. */
export function closeChooser(
  error: Error = Object.assign(new Error('User cancelled the requestDevice() chooser.'), {
    name: 'NotFoundError',
  }),
) {
  const c = choosing
  if (!c) return
  choosing = null
  store.set(chooserAtom, null)
  c.reject(error)
  void reconcileScan().catch(() => {})
}

async function requestDevice(options: { filters?: Filter[] }): Promise<BluetoothDevice> {
  if (choosing) throw new Error('A device chooser is already open.')
  const chosen = new Promise<BluetoothDevice>((resolve, reject) => {
    choosing = { filters: options.filters ?? [], resolve, reject }
  })
  store.set(chooserAtom, { candidates: [] })
  reconcileScan().catch((e: unknown) => closeChooser(e instanceof Error ? e : new Error(String(e))))
  return chosen
}

// ------------------------------------------------------------------------------------------------
// Device, GATT server, service, characteristic — the shapes link.ts and advert.ts use.
// ------------------------------------------------------------------------------------------------

const devices = new Map<string, AndroidDevice>()

function deviceFor(id: string, name: string | null = null): AndroidDevice {
  const d = devices.get(id) ?? new AndroidDevice(id)
  if (name) d.name = name
  devices.set(id, d)
  return d
}

class AndroidDevice extends EventTarget {
  name: string | null = null
  watchingAdvertisements = false
  readonly gatt: AndroidGattServer
  private readonly chars = new Map<string, AndroidCharacteristic>()
  readonly id: string

  constructor(id: string) {
    super()
    this.id = id
    this.gatt = new AndroidGattServer(this)
  }

  async watchAdvertisements(options?: { signal?: AbortSignal }) {
    options?.signal?.addEventListener('abort', () => {
      this.watchingAdvertisements = false
      void reconcileScan().catch(() => {})
    })
    this.watchingAdvertisements = true
    await reconcileScan()
  }

  advertised(rssi: number, serviceData: unknown) {
    const map = new Map<string, DataView>()
    if (serviceData && typeof serviceData === 'object')
      for (const [uuid, v] of Object.entries(serviceData)) map.set(fullUuid(uuid), view(bytes(v)))
    this.dispatchEvent(Object.assign(new Event('advertisementreceived'), { device: this, rssi, serviceData: map }))
  }

  characteristic(service: string, uuid: string) {
    const key = `${fullUuid(service)}:${fullUuid(uuid)}`
    const c = this.chars.get(key) ?? new AndroidCharacteristic(this, fullUuid(service), fullUuid(uuid))
    this.chars.set(key, c)
    return c
  }
}

class AndroidGattServer {
  connected = false
  readonly device: AndroidDevice
  constructor(device: AndroidDevice) {
    this.device = device
  }

  async connect() {
    await call('connect', { deviceId: this.device.id }, 75_000)
    this.connected = true
    return this
  }

  disconnect() {
    void call('disconnect', { deviceId: this.device.id }).catch(() => {})
  }

  async getPrimaryService(uuid: string | number) {
    const serviceUuid = fullUuid(uuid)
    const exists = await call('hasService', { deviceId: this.device.id, serviceUuid })
    if (exists !== true) throw new Error(`The connected device does not provide service ${serviceUuid}.`)
    const device = this.device
    return {
      uuid: serviceUuid,
      device,
      async getCharacteristic(c: string | number) {
        const ch = device.characteristic(serviceUuid, fullUuid(c))
        const caps = (await call('getCharacteristicCapabilities', ch.address())) as {
          writeWithoutResponse?: boolean
        } | null
        ch.properties = { writeWithoutResponse: !!caps?.writeWithoutResponse }
        return ch
      },
    }
  }
}

class AndroidCharacteristic extends EventTarget {
  properties = { writeWithoutResponse: false }
  value: DataView | null = null
  readonly device: AndroidDevice
  readonly serviceUuid: string
  readonly uuid: string

  constructor(device: AndroidDevice, serviceUuid: string, uuid: string) {
    super()
    this.device = device
    this.serviceUuid = serviceUuid
    this.uuid = uuid
  }

  address() {
    return { deviceId: this.device.id, serviceUuid: this.serviceUuid, characteristicUuid: this.uuid }
  }

  async readValue() {
    this.value = view(bytes(await call('read', this.address())))
    return this.value
  }

  private async write(value: BufferSource, mode: 'WITH_RESPONSE' | 'WITHOUT_RESPONSE') {
    const b =
      value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    await call('write', { ...this.address(), value: Array.from(b), mode })
  }

  writeValueWithResponse(value: BufferSource) {
    return this.write(value, 'WITH_RESPONSE')
  }

  writeValueWithoutResponse(value: BufferSource) {
    return this.write(value, 'WITHOUT_RESPONSE')
  }

  async startNotifications() {
    await call('setNotifications', { ...this.address(), enabled: true }, 300_000)
    return this
  }

  async stopNotifications() {
    await call('setNotifications', { ...this.address(), enabled: false })
    return this
  }

  receive(value: number[]) {
    this.value = view(value)
    this.dispatchEvent(new Event('characteristicvaluechanged'))
  }
}

function bytes(v: unknown): number[] {
  if (!Array.isArray(v) || !v.every((x) => Number.isInteger(x) && x >= 0 && x <= 255))
    throw new Error('Android returned an invalid Bluetooth value.')
  return v as number[]
}

function view(b: ArrayLike<number>) {
  return new DataView(Uint8Array.from(b).buffer)
}

/** Web Bluetooth's own canonical form: lower-case, and a 16-bit alias widened onto the base UUID. */
function fullUuid(u: string | number): string {
  if (typeof u === 'number') return `0000${u.toString(16).padStart(4, '0')}${BASE_UUID_TAIL}`
  const s = u.toLowerCase()
  return /^[\da-f]{4}$/.test(s) ? `0000${s}${BASE_UUID_TAIL}` : s
}

// ------------------------------------------------------------------------------------------------

/** Install the stand-in. Called once, before anything reads `navigator.bluetooth`. */
export function installAndroidBluetooth() {
  if (!IS_ANDROID_APP) return
  window.addEventListener('thermostat-native-message', onNativeMessage)
  // The app stops the native scan when it goes to the background (MainActivity.onStop) and fires
  // `focus` when it comes back, so the scan is put back to what is wanted then.
  window.addEventListener('focus', () => {
    scanning = false
    void reconcileScan().catch(() => {})
  })
  const g = globalThis as Record<string, unknown>
  Object.defineProperty(navigator, 'bluetooth', {
    configurable: true,
    value: {
      requestDevice,
      getDevices: async () => grants().map((id) => deviceFor(id) as unknown as BluetoothDevice),
    },
  })
  g.BluetoothDevice = AndroidDevice
  g.BluetoothUUID = { getService: fullUuid, getCharacteristic: fullUuid }
}
