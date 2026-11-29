import { atom, getDefaultStore } from 'jotai'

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

export type AndroidCharacteristicCapabilities = {
  read: boolean
  write: boolean
  writeWithoutResponse: boolean
  notify: boolean
  indicate: boolean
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

export type AndroidDeviceCandidate = {
  id: string
  name: string | null
  rssi: number
  lastSeenAt: number
}

export const androidCandidatesAtom = atom<AndroidDeviceCandidate[]>([])
export const androidSelectionActiveAtom = atom(false)
export const androidScanErrorAtom = atom<string | null>(null)
const store = getDefaultStore()

declare global {
  interface Window {
    ThermostatBluetooth?: {
      postMessage: (message: string) => void
      deviceIdForAddress?: (address: string) => string
    }
  }
}

const pending = new Map<
  string,
  { resolve: (value: unknown) => void; reject: (error: Error) => void }
>()
const listeners = new Set<(event: AndroidEvent) => void>()
const nativeDevices = new Map<string, AndroidBluetoothDevice>()
const discoveredAt = new Map<string, number>()
const discoveryWaiters = new Map<string, Set<() => void>>()
let selection:
  | {
      filters: AndroidScanRequest
      resolve: (device: AndroidDeviceCandidate) => void
      reject: (error: Error) => void
    }
  | undefined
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
    receiveNativeEvent(message)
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

function receiveNativeEvent(event: AndroidEvent) {
  if (!isRecord(event.data)) return
  const data = event.data

  if (event.event === 'deviceFound') {
    if (typeof data.id !== 'string' || typeof data.rssi !== 'number') return
    const seenAt = Date.now()
    const candidate: AndroidDeviceCandidate = {
      id: data.id,
      name: typeof data.name === 'string' ? data.name : null,
      rssi: data.rssi,
      lastSeenAt: seenAt,
    }
    getAndroidBluetoothDevice(candidate.id, candidate.name)
    discoveredAt.set(candidate.id, seenAt)
    for (const waiter of discoveryWaiters.get(candidate.id) ?? []) waiter()
    discoveryWaiters.delete(candidate.id)

    if (selection && matchesAndroidScan(data, selection.filters)) {
      const current = store.get(androidCandidatesAtom)
      const index = current.findIndex((item) => item.id === candidate.id)
      const updated =
        index === -1
          ? [...current, candidate]
          : current.map((item, itemIndex) =>
              itemIndex === index
                ? { ...item, name: candidate.name, rssi: candidate.rssi, lastSeenAt: seenAt }
                : item,
            )
      store.set(androidCandidatesAtom, updated)
    }
    return
  }

  if (event.event === 'connectionState') {
    if (typeof data.deviceId !== 'string' || typeof data.state !== 'string') return
    const device = nativeDevices.get(data.deviceId)
    if (!device) return
    device.gattServer.connected = data.state === 'connected'
    if (data.state === 'disconnected') {
      device.dispatchEvent(new Event('gattserverdisconnected'))
    }
    return
  }

  if (event.event === 'notification') {
    if (
      typeof data.deviceId !== 'string' ||
      typeof data.serviceUuid !== 'string' ||
      typeof data.characteristicUuid !== 'string' ||
      !isByteArray(data.value)
    ) {
      return
    }
    nativeDevices
      .get(data.deviceId)
      ?.characteristic(data.serviceUuid, data.characteristicUuid)
      .receive(data.value)
    return
  }

  if (event.event === 'scanError') {
    const message = typeof data.message === 'string' ? data.message : 'Android Bluetooth scanning failed.'
    store.set(androidScanErrorAtom, message)
    cancelAndroidDeviceSelection(new Error(message))
  }
}

function matchesAndroidScan(data: Record<string, unknown>, scan: AndroidScanRequest) {
  const name = typeof data.name === 'string' ? data.name : null
  const nameMatch = scan.nameFilters.some(
    (filter) =>
      (filter.exactName !== undefined && filter.exactName === name) ||
      (filter.namePrefix !== undefined && name?.startsWith(filter.namePrefix)),
  )
  const serviceData =
    isRecord(data.serviceData) && data.serviceData !== null ? data.serviceData : {}
  const serviceDataMatch = scan.serviceDataUuids.some((uuid) =>
    Object.keys(serviceData).some((key) => key.toLowerCase() === uuid.toLowerCase()),
  )
  return nameMatch || serviceDataMatch
}

function request(method: string, params: object, timeoutMs = 15_000): Promise<unknown> {
  const bridge = window.ThermostatBluetooth
  if (!bridge) return Promise.reject(new Error('The Android Bluetooth bridge is unavailable.'))
  ensureListening()

  const id = `web-${Date.now()}-${++sequence}`
  return new Promise<unknown>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pending.delete(id)
      reject(new Error('Android did not answer the Bluetooth request.'))
    }, timeoutMs)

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

export function androidDeviceIdForMac(mac: string): string {
  const deviceId = window.ThermostatBluetooth?.deviceIdForAddress?.(mac)
  if (!deviceId || !/^[\da-f]{32}$/.test(deviceId)) {
    throw new Error('Android could not create a device ID from the imported MAC address.')
  }
  return deviceId
}

function ensureListening() {
  if (!listening && typeof window !== 'undefined') {
    window.addEventListener('thermostat-native-message', receiveMessage)
    listening = true
  }
}

export const startAndroidScan = async (scan: AndroidScanRequest) => {
  store.set(androidScanErrorAtom, null)
  try {
    await request('startScan', scan, 120_000)
  } catch (error) {
    store.set(
      androidScanErrorAtom,
      error instanceof Error ? error.message : String(error),
    )
    throw error
  }
}

export async function chooseAndroidDevice(scan: AndroidScanRequest): Promise<AndroidDeviceCandidate> {
  ensureListening()
  if (selection) throw new Error('A Bluetooth device selection is already active.')
  store.set(androidScanErrorAtom, null)
  store.set(androidCandidatesAtom, [])
  store.set(androidSelectionActiveAtom, true)
  const chosen = new Promise<AndroidDeviceCandidate>((resolve, reject) => {
    selection = { filters: scan, resolve, reject }
  })
  try {
    await request('startScan', scan, 120_000)
  } catch (error) {
    cancelAndroidDeviceSelection(error instanceof Error ? error : new Error(String(error)))
  }
  return chosen
}

export function selectAndroidDevice(deviceId: string) {
  const candidate = store.get(androidCandidatesAtom).find((item) => item.id === deviceId)
  if (!candidate || !selection) return
  const current = selection
  selection = undefined
  store.set(androidSelectionActiveAtom, false)
  current.resolve(candidate)
}

export function cancelAndroidDeviceSelection(
  error = new Error('Bluetooth device selection cancelled.'),
) {
  if (!selection) return
  const current = selection
  selection = undefined
  store.set(androidSelectionActiveAtom, false)
  current.reject(error)
}

export const stopAndroidScan = async () => {
  await request('stopScan', {})
}

export const connectAndroidDevice = async (deviceId: string) => {
  await request('connect', { deviceId }, 75_000)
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

export async function getAndroidCharacteristicCapabilities(
  deviceId: string,
  characteristic: AndroidGattCharacteristic,
): Promise<AndroidCharacteristicCapabilities> {
  const value = await request('getCharacteristicCapabilities', { deviceId, ...characteristic })
  if (
    !isRecord(value) ||
    !['read', 'write', 'writeWithoutResponse', 'notify', 'indicate'].every(
      (key) => typeof value[key] === 'boolean',
    )
  ) {
    throw new Error('Android returned invalid Bluetooth characteristic capabilities.')
  }
  return value as AndroidCharacteristicCapabilities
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
  await request('setNotifications', { deviceId, ...characteristic, enabled }, enabled ? 300_000 : 15_000)
}

export function listenToAndroidBluetooth(
  listener: (event: AndroidEvent) => void,
): () => void {
  ensureListening()
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function getAndroidBluetoothDevice(deviceId: string, name?: string | null): BluetoothDevice {
  const device = nativeDevices.get(deviceId) ?? new AndroidBluetoothDevice(deviceId, name ?? null)
  if (name) device.name = name
  nativeDevices.set(deviceId, device)
  return device as unknown as BluetoothDevice
}

export function waitForAndroidDevice(
  deviceId: string,
  timeoutMs = 30_000,
): Promise<BluetoothDevice | null> {
  ensureListening()
  const lastSeen = discoveredAt.get(deviceId)
  if (lastSeen !== undefined && Date.now() - lastSeen <= 5_000) {
    return Promise.resolve(getAndroidBluetoothDevice(deviceId))
  }
  return new Promise((resolve) => {
    const waiter = () => {
      clearTimeout(timer)
      discoveryWaiters.get(deviceId)?.delete(waiter)
      resolve(getAndroidBluetoothDevice(deviceId))
    }
    const timer = window.setTimeout(() => {
      discoveryWaiters.get(deviceId)?.delete(waiter)
      resolve(null)
    }, timeoutMs)
    const waiters = discoveryWaiters.get(deviceId) ?? new Set<() => void>()
    waiters.add(waiter)
    discoveryWaiters.set(deviceId, waiters)
  })
}

class AndroidBluetoothDevice extends EventTarget {
  readonly id: string
  name: string | null
  readonly gattServer: AndroidGattServer
  readonly gatt: BluetoothRemoteGATTServer
  private readonly characteristics = new Map<string, AndroidBluetoothGattCharacteristic>()
  private readonly services = new Map<string, AndroidGattService>()

  constructor(id: string, name: string | null) {
    super()
    this.id = id
    this.name = name
    this.gattServer = new AndroidGattServer(this)
    this.gatt = this.gattServer as unknown as BluetoothRemoteGATTServer
  }

  service(uuid: string) {
    const normalized = normalizeGattUuid(uuid)
    const service = this.services.get(normalized) ?? new AndroidGattService(this, normalized)
    this.services.set(normalized, service)
    return service
  }

  characteristic(serviceUuid: string, characteristicUuid: string) {
    const key = `${normalizeGattUuid(serviceUuid)}:${normalizeGattUuid(characteristicUuid)}`
    const characteristic =
      this.characteristics.get(key) ??
      new AndroidBluetoothGattCharacteristic(
        this,
        normalizeGattUuid(serviceUuid),
        normalizeGattUuid(characteristicUuid),
      )
    this.characteristics.set(key, characteristic)
    return characteristic
  }
}

class AndroidGattServer {
  connected = false
  private readonly device: AndroidBluetoothDevice

  constructor(device: AndroidBluetoothDevice) {
    this.device = device
  }

  async connect() {
    await connectAndroidDevice(this.device.id)
    this.connected = true
    return this as unknown as BluetoothRemoteGATTServer
  }

  disconnect() {
    void disconnectAndroidDevice(this.device.id)
      .then(() => {
        this.connected = false
      })
      .catch((error: unknown) => console.error('Android Bluetooth disconnect failed.', error))
  }

  async getPrimaryService(uuid: string) {
    const exists = await request('hasService', {
      deviceId: this.device.id,
      serviceUuid: normalizeGattUuid(uuid),
    })
    if (exists !== true) throw new Error(`The connected device does not provide service ${uuid}.`)
    return this.device.service(uuid) as unknown as BluetoothRemoteGATTService
  }
}

class AndroidGattService {
  readonly device: AndroidBluetoothDevice
  readonly uuid: string

  constructor(device: AndroidBluetoothDevice, uuid: string) {
    this.device = device
    this.uuid = uuid
  }

  async getCharacteristic(uuid: string) {
    const characteristicUuid = normalizeGattUuid(uuid)
    const characteristic = this.device.characteristic(this.uuid, characteristicUuid)
    const capabilities = await getAndroidCharacteristicCapabilities(this.device.id, {
      serviceUuid: this.uuid,
      characteristicUuid,
    })
    characteristic.updateCapabilities(capabilities)
    return characteristic as unknown as BluetoothRemoteGATTCharacteristic
  }
}

class AndroidBluetoothGattCharacteristic extends EventTarget {
  readonly service: BluetoothRemoteGATTService
  readonly uuid: string
  properties = { writeWithoutResponse: false }
  value: DataView | null = null
  private readonly device: AndroidBluetoothDevice

  constructor(
    device: AndroidBluetoothDevice,
    serviceUuid: string,
    characteristicUuid: string,
  ) {
    super()
    this.device = device
    this.service = device.service(serviceUuid) as unknown as BluetoothRemoteGATTService
    this.uuid = characteristicUuid
  }

  async readValue() {
    const bytes = await readAndroidCharacteristic(this.device.id, {
      serviceUuid: this.service.uuid,
      characteristicUuid: this.uuid,
    })
    this.value = dataView(bytes)
    return this.value
  }

  async writeValueWithResponse(value: BufferSource) {
    await writeAndroidCharacteristic(
      this.device.id,
      { serviceUuid: this.service.uuid, characteristicUuid: this.uuid },
      bytesFromBuffer(value),
      'WITH_RESPONSE',
    )
  }

  async writeValueWithoutResponse(value: BufferSource) {
    await writeAndroidCharacteristic(
      this.device.id,
      { serviceUuid: this.service.uuid, characteristicUuid: this.uuid },
      bytesFromBuffer(value),
      'WITHOUT_RESPONSE',
    )
  }

  async startNotifications() {
    await setAndroidNotifications(
      this.device.id,
      { serviceUuid: this.service.uuid, characteristicUuid: this.uuid },
      true,
    )
    return this as unknown as BluetoothRemoteGATTCharacteristic
  }

  async stopNotifications() {
    await setAndroidNotifications(
      this.device.id,
      { serviceUuid: this.service.uuid, characteristicUuid: this.uuid },
      false,
    )
    return this as unknown as BluetoothRemoteGATTCharacteristic
  }

  updateCapabilities(capabilities: AndroidCharacteristicCapabilities) {
    this.properties = { writeWithoutResponse: capabilities.writeWithoutResponse }
  }

  receive(value: number[]) {
    this.value = dataView(Uint8Array.from(value))
    this.dispatchEvent(new Event('characteristicvaluechanged'))
  }
}

function dataView(bytes: Uint8Array) {
  const copy = bytes.slice()
  return new DataView(copy.buffer)
}

function bytesFromBuffer(value: BufferSource) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0))
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice()
  }
  throw new Error('Unsupported Bluetooth write buffer.')
}

function normalizeGattUuid(uuid: string) {
  const normalized = uuid.toLowerCase()
  if (/^[0-9a-f]{4}$/.test(normalized)) {
    return `0000${normalized}-0000-1000-8000-00805f9b34fb`
  }
  return normalized
}
