/**
 * WEB BLUETOOTH, PROVIDED BY THE ANDROID APP — so the rest of the app never asks which one it has.
 *
 * The Android app (`androidapp/`) loads this same web app into a WebView, which has no Web Bluetooth.
 * It offers Android's own Bluetooth instead (`androidapp/.../Bluetooth.kt`, over `nativeBridge.ts`),
 * and `installAndroidBluetooth` turns that into the slice of the Web Bluetooth API this app uses —
 * `navigator.bluetooth.requestDevice` and `getDevices`, `BluetoothDevice.watchAdvertisements` and its
 * `advertisementreceived` event, the GATT server, service and characteristic, and
 * `BluetoothUUID.getService` — and nothing more.
 *
 * **BLUETOOTH CODE NEVER ASKS WHICH PLATFORM IT IS ON: EXTEND THE STAND-IN INSTEAD.** `link.ts`,
 * `advert.ts` and every view call Web Bluetooth exactly as they do in Chrome, so a Bluetooth feature
 * added later works on Android without anybody remembering that Android exists. (`IS_ANDROID_APP`
 * is for what is about the app itself: its About screen, and not offering to install the page.)
 * Where Android has no equivalent of something Chrome draws
 * itself — the device chooser — this module keeps the state (`chooserAtom`) and
 * `components/AndroidChooser.tsx` draws it.
 *
 * How the parts map:
 * - **The device id is the radio's address** (`00:1A:22:…`). Android can connect to an address it
 *   has never heard, so a device needs no scan before `connect()`.
 * - **The chooser and the grants.** Chrome asks the person to pick a device and remembers the pick;
 *   here the pick is made in `AndroidChooser`, and the grant is the address kept in `localStorage`
 *   (`GRANTS_KEY`), which is what `getDevices` hands back. An imported thermostat is granted by the
 *   import itself (`handleForImportedMac`): the file names its address, and on Android the address
 *   is all a grant is.
 * - **Adverts.** The native side runs one scan and reconciles it itself; this module only tells it
 *   what is wanted — the watched addresses and the open chooser's filters — and only when that
 *   changes, once per task. `advert.ts` re-arms a watch by aborting and re-watching in one tick, and
 *   that must not reach Android as a stop and a start: it throttles an app that starts scans often.
 * - **GATT.** One request per call. The native side runs one operation at a time per device, and
 *   `link.ts`'s `request()` queue still sits in front of it, so one write is in flight at a
 *   time, as in Chrome.
 */
import { atom, getDefaultStore } from 'jotai'

import { IS_ANDROID_APP, call, onEvent } from './nativeBridge'

type Filter = { name?: string; namePrefix?: string }

/** A device the open chooser has heard. */
type ChooserCandidate = { id: string; name: string | null; rssi: number }

/** The open chooser: what the caller asked for, what has been heard, and how to answer. Null when closed. */
export const chooserAtom = atom<{
  filters: Filter[]
  candidates: ChooserCandidate[]
  resolve: (d: BluetoothDevice) => void
  reject: (e: Error) => void
} | null>(null)

const store = getDefaultStore()
const GRANTS_KEY = 'android-bluetooth-grants'
const BASE_UUID_TAIL = '-0000-1000-8000-00805f9b34fb'

// ------------------------------------------------------------------------------------------------
// What the native scan should look for: derived, and sent only when it changes.
// ------------------------------------------------------------------------------------------------

let sent = ''
let lastSync: Promise<void> = Promise.resolve()
let queued: Promise<void> | null = null

/**
 * Tell Android what is wanted now, once per task. Resolves when Android has applied it, and rejects
 * when it cannot scan (no permission, Bluetooth off) — which is what `watchAdvertisements` and the
 * chooser then fail with, as they do in Chrome.
 */
function syncScan(): Promise<void> {
  queued ??= Promise.resolve().then(() => {
    queued = null
    const watch = [...devices.values()].filter((d) => d.watchingAdvertisements).map((d) => d.id)
    const wanted = { watch, chooser: store.get(chooserAtom)?.filters ?? null }
    const json = JSON.stringify(wanted)
    if (json === sent) return lastSync
    sent = json
    lastSync = call('bluetooth.scan', wanted).then(
      () => {},
      (e: unknown) => {
        sent = '' // not applied: the next change sends it again
        const error = e instanceof Error ? e : new Error(String(e))
        closeChooser(error)
        throw error
      },
    )
    return lastSync
  })
  return queued
}

// ------------------------------------------------------------------------------------------------
// The chooser, and the grants it records.
// ------------------------------------------------------------------------------------------------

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

/**
 * The reconnect handle for a thermostat an import names by address, or nothing in a browser. On
 * Android the address IS the handle, and holding it is the grant, so the imported row connects
 * without the chooser; Chrome has no such handle, and its rows wait for a pick.
 */
export const handleForImportedMac: ((mac: string) => string) | undefined = IS_ANDROID_APP
  ? (mac) => {
      const id = mac.toUpperCase()
      grant(id)
      return id
    }
  : undefined

/** A device the open chooser should list, with its latest signal strength. */
function addCandidate(id: string, name: string | null, rssi: number) {
  const open = store.get(chooserAtom)
  if (!open) return
  const others = open.candidates.filter((c) => c.id !== id)
  const at = open.candidates.findIndex((c) => c.id === id)
  const candidates = [...others]
  candidates.splice(at === -1 ? others.length : at, 0, { id, name, rssi })
  store.set(chooserAtom, { ...open, candidates })
}

/** The person picked a device in `AndroidChooser`. Chrome names the device from its chooser too. */
export function choose(id: string) {
  const open = store.get(chooserAtom)
  if (!open) return
  store.set(chooserAtom, null)
  grant(id)
  const device = deviceFor(id)
  device.name = open.candidates.find((c) => c.id === id)?.name ?? device.name
  open.resolve(device as unknown as BluetoothDevice)
  syncScan().catch(() => {})
}

/** The chooser was dismissed, or the scan behind it failed. */
export function closeChooser(
  error: Error = Object.assign(new Error('User cancelled the requestDevice() chooser.'), {
    name: 'NotFoundError',
  }),
) {
  const open = store.get(chooserAtom)
  if (!open) return
  store.set(chooserAtom, null)
  open.reject(error)
  syncScan().catch(() => {})
}

function requestDevice(options: { filters?: Filter[] }): Promise<BluetoothDevice> {
  if (store.get(chooserAtom)) return Promise.reject(new Error('A device chooser is already open.'))
  return new Promise((resolve, reject) => {
    store.set(chooserAtom, { filters: options.filters ?? [], candidates: [], resolve, reject })
    syncScan().catch(() => {}) // a scan that cannot run closes the chooser with its reason
  })
}

// ------------------------------------------------------------------------------------------------
// Device, GATT server, service, characteristic — the shapes link.ts and advert.ts use.
// ------------------------------------------------------------------------------------------------

const devices = new Map<string, AndroidDevice>()

function deviceFor(id: string): AndroidDevice {
  const d = devices.get(id) ?? new AndroidDevice(id)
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
      syncScan().catch(() => {})
    })
    this.watchingAdvertisements = true
    try {
      await syncScan()
    } catch (e) {
      this.watchingAdvertisements = false // as in Chrome: a watch that cannot run is refused
      throw e
    }
  }

  advertised(rssi: number, serviceData: unknown) {
    const map = new Map<string, DataView>()
    if (serviceData && typeof serviceData === 'object')
      for (const [uuid, v] of Object.entries(serviceData)) map.set(fullUuid(uuid), view(v))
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

  /** As in Chrome, `connected` changes before `connect()` resolves and before `disconnect()` returns. */
  async connect() {
    await call('bluetooth.connect', { deviceId: this.device.id })
    this.connected = true
    return this
  }

  disconnect() {
    this.connected = false
    void call('bluetooth.disconnect', { deviceId: this.device.id }).catch(() => {})
  }

  async getPrimaryService(uuid: string | number) {
    const serviceUuid = fullUuid(uuid)
    if ((await call('bluetooth.hasService', { deviceId: this.device.id, serviceUuid })) !== true)
      throw new Error(`The thermostat has no service ${serviceUuid}.`)
    const device = this.device
    return {
      uuid: serviceUuid,
      device,
      async getCharacteristic(c: string | number) {
        const ch = device.characteristic(serviceUuid, fullUuid(c))
        const props = (await call('bluetooth.characteristic', ch.address())) as { writeWithoutResponse: boolean }
        ch.properties = { writeWithoutResponse: props.writeWithoutResponse }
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
    this.value = view(await call('bluetooth.read', this.address()))
    return this.value
  }

  private async write(value: BufferSource, withoutResponse: boolean) {
    const b =
      value instanceof ArrayBuffer
        ? new Uint8Array(value)
        : new Uint8Array(value.buffer, value.byteOffset, value.byteLength)
    await call('bluetooth.write', { ...this.address(), value: Array.from(b), withoutResponse })
  }

  writeValueWithResponse(value: BufferSource) {
    return this.write(value, false)
  }

  writeValueWithoutResponse(value: BufferSource) {
    return this.write(value, true)
  }

  async startNotifications() {
    await call('bluetooth.notify', this.address())
    return this
  }

  receive(value: unknown) {
    this.value = view(value)
    this.dispatchEvent(new Event('characteristicvaluechanged'))
  }
}

/** Android sends bytes as a JSON array of 0-255. */
function view(v: unknown) {
  return new DataView(Uint8Array.from(v as number[]).buffer)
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

  // Android passes on only adverts this module asked for: a watched address, or a name the open
  // chooser accepts. So an unknown id here is a chooser candidate, and gets a device only if picked.
  onEvent('deviceFound', (d) => {
    const id = d.id as string
    const name = (d.name as string | null) ?? null
    const rssi = d.rssi as number
    addCandidate(id, name, rssi)
    const device = devices.get(id)
    if (!device) return
    if (name) device.name = name
    if (device.watchingAdvertisements) device.advertised(rssi, d.serviceData)
  })
  onEvent('connectionState', (d) => {
    const device = devices.get(d.deviceId as string)
    if (!device) return
    device.gatt.connected = d.state === 'connected'
    if (d.state === 'disconnected') device.dispatchEvent(new Event('gattserverdisconnected'))
  })
  onEvent('notification', (d) => {
    devices
      .get(d.deviceId as string)
      ?.characteristic(d.serviceUuid as string, d.characteristicUuid as string)
      .receive(d.value)
  })
  onEvent('scanError', (d) => {
    sent = '' // Android dropped the scan: the next change asks for it again
    closeChooser(new Error(d.message as string))
  })

  Object.defineProperty(navigator, 'bluetooth', {
    configurable: true,
    value: {
      requestDevice,
      getDevices: async () => grants().map((id) => deviceFor(id) as unknown as BluetoothDevice),
    },
  })
  const g = globalThis as Record<string, unknown>
  g.BluetoothDevice = AndroidDevice
  g.BluetoothUUID = { getService: fullUuid }
}
