/**
 * Putting firmware on a thermostat — both chips, both directions.
 *
 * ================================================================================================
 * THE THERMOSTAT IS FLASHED FIRST, IN BOTH DIRECTIONS
 * ================================================================================================
 * Why is at the foot of this file, beside the order itself.
 *
 * **THE STEP BETWEEN THEM IS A WIRE CONTRACT, not an address**: `cmd 0x00`'s reply carries the
 * version byte (`FW_MOD` in `protocol.ts`), so the flow reads it back after the thermostat step and
 * STOPS if it is not what was asked for. Stopping half-way is a safe state, so the failure path is
 * "stop and say so", never "press on".
 *
 * **ONE CONNECTION SPANS BOTH STEPS.** The thermostat reboots into its bootloader for its own flash
 * and comes back on the new image, and none of that touches the radio chip the link is actually
 * terminated on. The radio's step is the one that ends the connection, because that chip reboots
 * into the image it just took — expected, and the last thing the flow does.
 *
 * ================================================================================================
 * WHAT THIS MODULE IS AND IS NOT
 * ================================================================================================
 * It is the PROTOCOL: the payload parsing, the frame shapes, the state machines and their verdicts,
 * with the transport handed in. That is what makes it testable without a device, and the tests hold
 * it to the byte sequences `../../../recovery-tools/flash.py` sends.
 */

/* ---- the thermostat: chunk-at-a-time over the command characteristic --------------------------- */

/**
 * An OTA payload is a run of length-prefixed chunks: two bytes of length, then that many bytes.
 *
 * A trailing fragment that claims more than remains is dropped rather than sent — the file ends,
 * and a short chunk would be padded into something the bootloader would reject at best.
 */
export function parseChunks(raw: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = []
  for (let i = 0; i < raw.length; ) {
    const n = ((raw[i]! << 8) | raw[i + 1]!) + 2
    if (n > raw.length - i) break
    out.push(raw.slice(i, i + n))
    i += n
  }
  return out
}

/** The payloads are stored as hex text, which is what the eQ-3 updater shipped. */
export function unhexPayload(text: string): Uint8Array {
  const s = text.trim()
  const out = new Uint8Array(s.length >> 1)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(i * 2, i * 2 + 2), 16)
  return out
}

/** `cmd 0xa0` — leave the application and enter the bootloader. */
export const ENTER_OTA = [0xa0]
/** The bootloader answers its own id. */
export const isOtaMode = (b: Uint8Array) => b.length > 0 && b[0] === 0xa0

/**
 * One chunk becomes a run of `a1 <seq> <14 payload>` writes, zero-padded to fourteen.
 *
 * They go out back to back and only the CHUNK is acknowledged — that is the protocol, not an
 * oversight, and it is why the thermostat's flash is fast while its command channel is one at a
 * time.
 */
export function chunkPackets(chunk: Uint8Array): number[][] {
  const out: number[][] = []
  for (let off = 0, seq = 0; off < chunk.length; off += 14, seq++) {
    // `Array.from`, because `chunk` is a Uint8Array and this needs a real array to pad below —
    // a typed array has a fixed length and `push` would be silently ignored.
    const part = Array.from(chunk.subarray(off, off + 14))
    while (part.length < 14) part.push(0)
    out.push([0xa1, seq, ...part])
  }
  return out
}

/** The bootloader's check, over all but the length. 0 is a chunk it takes. */
export function chunkCrc(chunk: ArrayLike<number>): number {
  let crc = 0xffff
  for (let i = 2; i < chunk.length; i++) {
    crc ^= chunk[i]! << 8
    for (let k = 0; k < 8; k++) crc = (crc & 0x8000 ? (crc << 1) ^ 0x8005 : crc << 1) & 0xffff
  }
  return crc
}

/** 14 bytes to complete `chunk` with that no loss of its last packets, or of any one, makes good. */
export function fillerFor(chunk: Uint8Array): number[] {
  const packets = chunkPackets(chunk).map((p) => p.slice(2))
  const need = packets.length
  const left = packets.slice(1).flatMap((_, k) => [
    packets.slice(0, k + 1),
    packets.filter((_p, i) => i !== k + 1),
  ])
  const size = need * 14 - 2
  for (let salt = 0; salt < 256; salt++) {
    const filler = [size >> 8, size & 255, ...Array<number>(12).fill(salt)]
    const complete = (p: number[][]) => [...p, ...Array<number[]>(need - p.length).fill(filler)].flat()
    if (left.every((p) => chunkCrc(complete(p).slice(0, chunk.length))) && chunkCrc(complete([])))
      return filler
  }
  throw new Error('no filler fits this chunk')
}

export type ChunkVerdict = 'ok' | 'nack' | 'finished' | 'first' | null

/**
 * What the bootloader says to a chunk: `a1 22` taken, `a1 33` damaged, `a1 44` finished, and `a0 11`
 * "I have started over, send me the FIRST chunk". Anything else is not an answer to a chunk, the
 * per-packet receipt `a1 11` and the status push included.
 */
export function chunkVerdict(b: Uint8Array): ChunkVerdict {
  if (isOtaMode(b)) return 'first'
  if (b.length < 2 || b[0] !== 0xa1) return null
  if (b[1] === 0x22) return 'ok'
  if (b[1] === 0x33) return 'nack'
  if (b[1] === 0x44) return 'finished'
  return null
}

/** Bytes delivered, bytes in all, and what is happening if that is worth a sentence. */
export type FlashProgress = (done: number, total: number, note?: string) => void

/** What a thermostat transfer needs of the connection. `link.ts` has the real one. */
export type Wire = {
  /** One write, in the clear. Rejects when it is refused or the connection is gone. */
  write: (bytes: ArrayLike<number>) => Promise<void>
  /** The next frame the thermostat sends, or null if none comes within `ms`. */
  reply: (ms: number) => Promise<Uint8Array | null>
  /** Throw away the frames that are waiting to be read. */
  forget: () => void
  wait: (ms: number) => Promise<void>
  now: () => number
  /** Whether the connection is still there. */
  up: () => boolean
}

const KNOCK_GAP_MS = 4_000
const KNOCKS = 15
const ANSWER_MS = 3_000
const FILLER_MS = 500
/** In a row, without one chunk taken in between. */
const SETTLES = 3
const SILENCE_MS = 35_000
/** Times it may ask for the first chunk again. */
const BEGINNINGS = 3

/**
 * Send the thermostat's image, and get over lost packets and lost answers on this connection.
 *
 * `../../../recovery-tools/flash.py` follows the same rules with the same numbers. They come from how
 * the bootloader behaves:
 *
 * - **A chunk may be sent again only after `a1 33`.** After a missing answer or a refused write the
 *   bootloader has either taken the chunk or is in the middle of it, and then a repeat is refused.
 * - **It counts bytes, so it can be asked which of the two it is.** A filler packet stands in for a
 *   missing one, and when the count is full it finds the chunk damaged and says `a1 33`. If it had
 *   the whole chunk, the first filler begins a new one, whose length says that it needs as many
 *   fillers as the chunk has packets. So the number of fillers before `a1 33` tells what was
 *   missing, and the update goes on from there. See `settle`.
 * - **The chunk a filler completes must not pass the check.** It has only 16 bits, and in the
 *   simulator a wrong chunk that passes leaves the bootloader hanging. So `fillerFor` tries the
 *   filler first.
 * - What that cannot put right, and a lost connection, ends the transfer: starting again is left to
 *   the person. The bootloader waits 30 s for a chunk, gives up and restarts, 34 s in all on my
 *   thermostat, and then wants the FIRST chunk.
 * - `a0 11` in answer to a chunk wants the first chunk, now, without another `a0`.
 * - An `a0` does not end an update that broke off: the bootloader takes it for data. But something
 *   answers `a0 11` all the same, so that answer is no proof. The first chunk is: if it is not taken,
 *   say nothing until the bootloader has given up, and ask again. That is what lets a person who
 *   tries again at once get in.
 * - `a1 44` before the last chunk is not the end. It is the old firmware starting again.
 *
 * Resolves when the image was delivered; the version read afterwards decides. Rejects with what to
 * tell the person.
 */
export async function sendThermostat(
  w: Wire,
  payload: Uint8Array,
  onProgress: FlashProgress,
  say: (line: string) => void,
): Promise<void> {
  const raw = parseChunks(payload)
  const chunks = raw.map(chunkPackets)
  if (!chunks.length) throw new Error('that payload has no chunks in it — is it the right file?')
  const total = payload.length

  /** The first frame `want` has an answer for, within `ms` in all. Everything else is skipped. */
  const listen = async <T>(ms: number, want: (b: Uint8Array) => T | null): Promise<T | null> => {
    const until = w.now() + ms
    for (;;) {
      const b = await w.reply(Math.max(0, until - w.now()))
      const got = b && want(b)
      if (got) return got
      if (!b && w.now() >= until) return null
    }
  }

  const enter = async () => {
    for (let i = 0; i < KNOCKS; i++) {
      w.forget()
      await w.write(ENTER_OTA)
      if (await listen(KNOCK_GAP_MS, (b) => isOtaMode(b) || null)) {
        await w.wait(2_000) // let answers to earlier ones arrive
        return true
      }
    }
    return false
  }

  /** The chunk to go on with after something was lost in chunk `index`. null: it cannot go on. */
  const settle = async (index: number, sent: number): Promise<number | null> => {
    const need = chunks[index]!.length // packets in it, so fillers for a whole one
    const filler = fillerFor(raw[index]!)
    let taken = false
    let fillers = 0
    let v: ChunkVerdict = null
    for (;;) {
      if (v === null) {
        if (fillers === need) return null
        await w.write([0xa1, fillers, ...filler])
        fillers++
        v = await listen(fillers < need ? FILLER_MS : ANSWER_MS, chunkVerdict)
      } else if (v === 'first') return 0
      else if (v === 'finished') {
        return index === chunks.length - 1 && sent === need ? chunks.length : null
      } else if (v === 'nack') {
        return taken || (fillers === need && sent === need) ? index + 1 : index
      } else {
        // It came late, so the fillers belong to a new chunk.
        taken = true
        fillers = 0
        v = null
      }
    }
  }

  /** How many packets of a chunk were handed over. Rejects only when the connection is gone. */
  const handOver = async (packets: number[][]) => {
    for (const [sent, pkt] of packets.entries()) {
      try {
        await w.write(pkt)
      } catch (e) {
        if (!w.up()) throw e
        say(`firmware: a write was refused (${e instanceof Error ? e.message : String(e)})`)
        return sent
      }
    }
    return packets.length
  }

  /** null when it is done, or what stopped it; NOT_BEGUN if the first chunk was not taken. */
  const sendAll = async (): Promise<string | null> => {
    let begun = 0
    let settles = 0
    let refused = false
    for (let index = 0; index < chunks.length; ) {
      const name = `chunk ${index + 1} of ${chunks.length}`
      w.forget() // this chunk's answer, not a stale one
      const sent = await handOver(chunks[index]!)
      const v = sent < chunks[index]!.length ? null : await listen(ANSWER_MS, chunkVerdict)
      if (index === 0 && !begun && chunks.length > 1 && v !== 'ok' && v !== 'first') return NOT_BEGUN
      if (v === null) {
        const at = ++settles <= SETTLES ? await settle(index, sent) : null
        if (at === null) return `no answer to ${name}`
        say(`firmware: no answer to ${name}, going on from chunk ${at + 1}`)
        if (at > index) settles = 0
        if (at === 0 && index > 0) begun++
        index = at
        refused = false
      } else if (v === 'finished') {
        return index === chunks.length - 1 ? null : `the thermostat restarted at ${name}`
      } else if (v === 'first') {
        begun++
        say(`firmware: at ${name} the thermostat asked for the first one again`)
        index = 0
        refused = false
      } else if (v === 'nack') {
        if (refused) return `${name} was refused twice`
        refused = true
      } else {
        index++
        refused = false
        settles = 0
      }
      if (begun >= BEGINNINGS) return `the thermostat started over ${begun} times`
      onProgress(Math.round((index / chunks.length) * total), total)
    }
    return null
  }

  onProgress(0, total, 'asking the thermostat to enter its bootloader')
  let trouble: string | null
  try {
    let began = 0
    const once = async () => {
      if (!(await enter())) throw new Error('the thermostat did not answer for a minute')
      onProgress(0, total, 'sending the thermostat’s firmware')
      began = w.now()
      return await sendAll()
    }
    trouble = await once()
    if (trouble === NOT_BEGUN) {
      say('firmware: the first chunk was not taken, waiting for an update that broke off')
      onProgress(0, total, 'still busy with an update that broke off, waiting 35 seconds')
      await w.wait(SILENCE_MS)
      trouble = await once()
    }
    if (trouble === null) {
      // The achieved rate, because it differs a lot from one phone to the next.
      const s = (w.now() - began) / 1000
      say(`firmware: thermostat ${total} B in ${Math.round(s)} s (${Math.round(total / s)} B/s)`)
      onProgress(total, total, 'the thermostat has the whole image')
      return
    }
  } catch (e) {
    trouble = w.up() ? (e instanceof Error ? e.message : String(e)) : 'the connection was lost'
  }
  throw new Error(`${trouble}.\n${HOW_TO_GO_ON}`)
}

const NOT_BEGUN = 'the thermostat did not take the first chunk'

/** What a person does after an update that stopped. Short, or it is not read; a radio draws a new PIN when it starts. */
export const HOW_TO_GO_ON =
  'DO NOT REMOVE THE BATTERIES. That can change the pairing PIN, and the display cannot show it while it says UPD.\n' +
  'Keep this device paired. Connect again if needed, then install again.'

/* ---- the radio chip: WICED Smart OTA ----------------------------------------------------------- */

const bitrev = (v: number, bits: number) => {
  let r = 0
  for (let i = 0; i < bits; i++) r = (r << 1) | ((v >> i) & 1)
  return r >>> 0
}

/** Broadcom's WICED CRC32: poly `0x04C11DB7`, bit-reversed in and out. */
export function crc32Wiced(data: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of data) {
    crc = (crc ^ (bitrev(byte, 8) << 24)) >>> 0
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x80000000 ? (((crc << 1) ^ 0x04c11db7) >>> 0) : ((crc << 1) >>> 0)
    }
  }
  return (bitrev(crc, 32) ^ 0xffffffff) >>> 0
}

/**
 * The widest image this protocol can announce. Sixteen bits because the WICED field is sixteen bits,
 * so it is a fact about the wire and not a limit to raise.
 */
export const OTA_MAX_IMAGE = 0xffff

/**
 * `01 <length little-endian>` — tell the chip how much is coming.
 *
 * **IT THROWS RATHER THAN WRAPPING, and that is the only safe answer.** `setUint16` truncates in
 * silence, so an image over 64 KB would announce its own low sixteen bits: the chip would be told to
 * expect a short image and then handed a long one, which is a failure discovered part-way through a
 * write rather than before one. Today's radio image is about 27 kB, so this cannot fire — it is the
 * guard on a field that has no room to grow.
 */
export function otaPrepare(length: number): Uint8Array {
  if (!Number.isInteger(length) || length < 0 || length > OTA_MAX_IMAGE)
    throw new Error(
      `this radio image is ${length} bytes. The update protocol announces a length in 16 bits, so ` +
        `it cannot describe anything larger than ${OTA_MAX_IMAGE} bytes — nothing has been written.`,
    )
  const b = new Uint8Array(3)
  b[0] = 1
  new DataView(b.buffer).setUint16(1, length, true)
  return b
}
/** `02` — begin. It also ZEROES the staging cells, so it destroys the evidence of a failure. */
export const OTA_START = new Uint8Array([2])
/** `03 <crc little-endian>` — verify and apply. */
export function otaVerify(crc: number): Uint8Array {
  const b = new Uint8Array(5)
  b[0] = 3
  new DataView(b.buffer).setUint32(1, crc, true)
  return b
}

/** Twenty bytes per write, which is what one ATT value holds on this stack. */
export const OTA_CHUNK = 20

/**
 * The chip's own status codes. **The glosses do not diagnose anything**, and one of them used to:
 * the app can only ever answer 3 for a refused verify `[binary]`, so 3 is what EVERY refusal says
 * whatever went wrong. What separates arrival from loss is the three staging cells, which `02`
 * clears — so they must be read BEFORE a retry.
 */
export const WS_STATUS: Record<number, string> = {
  0: 'OK',
  1: 'Unsupported command',
  2: 'Illegal state',
  3: 'Verification failed — the cause is NOT implied by this code',
  4: 'Invalid image',
  5: 'Invalid image size',
  6: 'More data needed',
  7: 'Invalid app id',
  8: 'Invalid version',
}

/**
 * THE LINK USUALLY DIES AT THE VERIFY STEP, AND THAT IS THE SUCCESS PATH.
 *
 * The chip verifies, applies and reboots, which drops the connection before any status can come
 * back — so a flash that WORKED ends in a disconnect. Measured: six OTAs in one session, not one of
 * them returning a status.
 *
 * **A disconnect is therefore not proof of success either.** It is consistent with the image having
 * taken and with a silent non-take; one of those six came back up on the previous image. Only a byte
 * compare separates them, and the honest verdict here is "unknown, go and check the version".
 */
export const VERIFY_DROP_MEANS =
  'The thermostat’s radio rebooted, which is how a successful flash ends — and also how a silent ' +
  'failure ends. Reconnect and check the version before believing either.'

/* ---- where the images are fetched from ---------------------------------------------------------- */

/**
 * **ANCHORED TO THE DEPLOY ROOT, WHICH IS NOT THE HOST ROOT** `[manually verified]`.
 *
 * Two different things can go wrong here and the fix has to survive both.
 *
 * **A RELATIVE PATH RESOLVES AGAINST THE ROUTE.** The app's URL is `/thermostat/<id>/install`, so a
 * relative `firmware/…` asks for `/thermostat/<id>/firmware/…`. The dev server's SPA fallback
 * answers that with `index.html` and status 200 — so `response.ok` is TRUE and nothing looks wrong
 * until the JSON fails to parse. It is a 200 that means "not found", which is the shape a fetch
 * cannot catch for you.
 *
 * **AND A ROOT-ABSOLUTE PATH IS WRONG ON A PROJECT PAGE**, which is what this is deployed as. A
 * leading `/firmware/` asks `dbuezas.github.io/firmware/…` — the USER page's root, a different site
 * — and that 404s. Measured: the published app reported that it carried no firmware at all while
 * seven releases sat one directory along, because the one place it looked was somebody else's.
 *
 * So: `import.meta.env.BASE_URL`, which Vite fills with whatever `base` the build used — `/` under
 * `vite dev` and `/eq3-custom-fw/` in a Pages build. One value, set in one place
 * (`vite.config.ts`'s `PAGES_BASE`), and neither hazard can come back.
 *
 * They are functions in this module rather than strings in the component so this is one decision
 * with a test on it, instead of a path that has to be got right at each call.
 */
// `?? '/'` BECAUSE BASE_URL IS A VITE THING AND NOT EVERY RUNTIME SETS IT -- under `bun test` it is
// undefined, and without the fallback every URL here became the string "undefinedfirmware/…". The
// test below is what caught that, which is the argument for it driving this value rather than
// asserting a constant.
const firmwareBase = () => `${import.meta.env?.BASE_URL ?? '/'}firmware/`
export const catalogueUrl = () => `${firmwareBase()}catalogue.json`
export const imageUrl = (file: string) => `${firmwareBase()}${file}`

/* ---- and what came back must be what the catalogue promised ----------------------------------- */

/**
 * SHA-256 of some bytes, lower-case hex — the spelling `tools/stage_firmware.py` writes.
 *
 * `crypto.subtle` needs a secure context, which this page already is: Web Bluetooth refuses to run
 * anywhere else, so a browser that can reach a thermostat can always hash.
 */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  const d = await crypto.subtle.digest('SHA-256', data as unknown as BufferSource)
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

/**
 * Hold a downloaded image to the catalogue entry that offered it. Throws rather than returning a
 * verdict, because every caller's answer to a mismatch is the same: stop before anything is written.
 *
 * ================================================================================================
 * THE CASE THIS IS REALLY FOR IS A 200 THAT MEANS "NOT FOUND"
 * ================================================================================================
 * The note above `FIRMWARE_BASE` records it for the catalogue: a dev server answers a MISSING path
 * with `index.html` and status 200, so `response.ok` is true and the bytes are an HTML page. **The
 * image URLs have the same shape and nothing caught it there.** An absent `radio-<version>.bin` came
 * back as the app's own markup and went to `flashRadio`, which checks no length and no hash — and
 * the CRC it sends is computed over whatever it was handed, so the CRC always agrees with itself.
 * The thermostat half survived it only by accident, because `parseChunks` finds no chunks in HTML.
 *
 * **A MISSING HASH IS A FAILURE, NOT A PASS.** `stage_firmware.py` writes one for every image it
 * stages, so an entry without one is a hand-made catalogue — and a check that quietly examines
 * nothing is indistinguishable from one that passed.
 *
 * The length is deliberately NOT compared: the catalogue's `bytes` is what reaches the DEVICE, which
 * for the thermostat is half the file, because its payload ships as hex text. The hash is over the
 * file, which is what was downloaded, and it subsumes the length anyway.
 */
export async function checkImage(
  got: Uint8Array,
  want: { file: string; sha256: string },
): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(want.sha256))
    throw new Error(
      `the firmware list offers ${want.file} with no usable checksum, so what was downloaded ` +
        'cannot be checked. Nothing has been written.',
    )
  const actual = await sha256Hex(got)
  if (actual !== want.sha256)
    throw new Error(
      `${want.file} did not arrive intact — the firmware list expects ${want.sha256.slice(0, 12)}… ` +
        `and ${got.length} bytes arrived as ${actual.slice(0, 12)}…. Nothing has been written. ` +
        'Reload the page and try again; if it keeps happening the staged image is wrong.',
    )
}

/* ---- what order the two chips go in ------------------------------------------------------------ */

export type Chip = 'stm8' | 'radio'

/**
 * **THE THERMOSTAT IS FLASHED FIRST, THEN THE RADIO — always, in both directions** `[owner]`, and it
 * is written into the installer as two steps rather than computed, because it is not a decision any
 * more.
 *
 * **The radio does not need a quiet thermostat**, which is why the order does not depend on the
 * direction: what made a pushing one dangerous was our own sealed reply overrunning its ACL block,
 * which is fixed, and 12 of 12 radio updates have since been taken with the thermostat pushing
 * throughout `[manually verified]` (`CLAUDE.md`, "Flash the BLE-chip mod").
 *
 * Two things make this the order that serves. The radio is the thermostat's flash path — it relays
 * the OTA frames — so going thermostat-first sends that transfer through a radio image already there
 * and known to work. And the radio's own step ends by dropping the link, which is how it reports
 * success, so it must be the step with nothing after it.
 *
 * Stopping between them stays a safe state: both mixes are known to stay flashable, walked end to end
 * over the radio in both directions.
 */
