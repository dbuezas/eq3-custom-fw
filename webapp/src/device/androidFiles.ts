/**
 * FILE DOWNLOADS AND UPLOADS, PROVIDED BY THE ANDROID APP — the same trick as `androidBluetooth.ts`.
 *
 * A WebView neither downloads a `blob:` link nor opens a picker for `<input type="file">`. The
 * Android app offers both through a bridge (`window.ThermostatFiles`,
 * `androidapp/.../AndroidFileJavascriptBridge.kt`), and `installAndroidFiles` routes the two
 * browser gestures the app already makes to it, so the code that exports and imports the list stays
 * the browser code:
 *
 * - `a.click()` on a link with `download` and a `blob:` address → Android's "save as" dialog.
 *   The blob is remembered when its URL is created, because the caller revokes the URL as soon as
 *   `click()` returns.
 * - `input.click()` on `<input type="file">` → Android's file picker; the chosen file is handed to
 *   the input as if the browser had, and a `change` event is fired.
 */
import { IS_ANDROID_APP } from './androidBluetooth'

declare global {
  interface Window {
    ThermostatFiles?: { postMessage: (message: string) => void }
  }
}

type Reply = { type: 'response'; id: string; ok: boolean; result?: unknown; error?: { message?: string } }

const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>()
let sequence = 0

function call(method: 'openImport' | 'saveExport', params: object): Promise<unknown> {
  const id = `web-file-${++sequence}`
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject })
    window.ThermostatFiles!.postMessage(JSON.stringify({ id, method, params }))
  })
}

function onReply(e: Event) {
  const m = (e as CustomEvent).detail as Reply | undefined
  const w = m?.type === 'response' ? pending.get(m.id) : undefined
  if (!m || !w) return
  pending.delete(m.id)
  if (m.ok) w.resolve(m.result)
  else w.reject(new Error(m.error?.message || 'Android file operation failed.'))
}

export function installAndroidFiles() {
  if (!IS_ANDROID_APP || !window.ThermostatFiles) return
  window.addEventListener('thermostat-file-message', onReply)

  const blobs = new Map<string, Blob>()
  const createObjectURL = URL.createObjectURL.bind(URL)
  URL.createObjectURL = (obj: Blob | MediaSource) => {
    const url = createObjectURL(obj)
    if (obj instanceof Blob) blobs.set(url, obj)
    return url
  }
  const revokeObjectURL = URL.revokeObjectURL.bind(URL)
  URL.revokeObjectURL = (url: string) => {
    revokeObjectURL(url)
    // Kept a moment longer than the URL: the save below reads the blob asynchronously.
    setTimeout(() => blobs.delete(url), 60_000)
  }

  const anchorClick = HTMLAnchorElement.prototype.click
  HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
    const blob = this.download ? blobs.get(this.href) : undefined
    if (!blob) return anchorClick.call(this)
    void blob
      .text()
      .then((contents) => call('saveExport', { contents }))
      .catch((e: unknown) => console.error('Android could not save the file.', e))
  }

  const inputClick = HTMLInputElement.prototype.click
  HTMLInputElement.prototype.click = function (this: HTMLInputElement) {
    if (this.type !== 'file') return inputClick.call(this)
    void call('openImport', {}).then(
      (contents) => {
        if (typeof contents !== 'string') return // the picker was dismissed
        const files = new DataTransfer()
        files.items.add(new File([contents], 'thermostats.json', { type: 'application/json' }))
        this.files = files.files
        this.dispatchEvent(new Event('change', { bubbles: true }))
      },
      (e: unknown) => console.error('Android could not open the file.', e),
    )
  }
}
