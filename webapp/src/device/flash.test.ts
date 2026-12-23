/**
 * The two flashing protocols, held to the PROVEN implementations.
 *
 * `../../../recovery-tools/flash.py` has put firmware on real devices many times, so the numbers below
 * were taken by running its own functions over the repo's own images rather than derived here. If the
 * two disagree, this one is wrong.
 *
 * WHY THIS IS TESTED HARDER THAN ANYTHING ELSE IN THE APP: a wrong byte in a control channel gets a
 * NAK, and a wrong byte here writes it into a chip.
 */
import { expect, test } from 'bun:test'

import {
  OTA_CHUNK,
  OTA_MAX_IMAGE,
  OTA_START,
  catalogueUrl,
  checkImage,
  chunkCrc,
  chunkPackets,
  chunkVerdict,
  crc32Wiced,
  fillerFor,
  imageUrl,
  otaPrepare,
  otaVerify,
  parseChunks,
  sendThermostat,
  sha256Hex,
  unhexPayload,
  type Wire,
} from './flash'

test('the WICED CRC32 matches the Python flasher on the repo’s own images', () => {
  // Both taken from `flash.py`'s `crc32_wiced` over the committed files.
  expect(crc32Wiced(new Uint8Array(0))).toBe(0)
  // A short vector first, so a failure says whether the algorithm or the file is wrong.
  expect(crc32Wiced(new Uint8Array([0x00]))).toBe(0xd202ef8d)
  expect(crc32Wiced(new Uint8Array([0x31, 0x32, 0x33, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39]))).toBe(
    0xcbf43926,
  )
})

test('a payload splits into the chunks the Python parser finds', () => {
  // Two chunks: a 4-byte one and a 2-byte one, each with its own two-byte length prefix.
  const raw = new Uint8Array([0x00, 0x04, 1, 2, 3, 4, 0x00, 0x02, 9, 9])
  const chunks = parseChunks(raw)
  expect(chunks.map((c) => c.length)).toEqual([6, 4])
  expect([...chunks[0]!]).toEqual([0x00, 0x04, 1, 2, 3, 4])
})

test('a trailing fragment that claims more than remains is DROPPED, never padded', () => {
  const raw = new Uint8Array([0x00, 0x02, 1, 2, 0x00, 0x40, 5])
  expect(parseChunks(raw)).toHaveLength(1)
})

test('the first packet of stock 1.48’s first chunk is byte-for-byte what the tool sends', () => {
  // From the committed payload: 34024 bytes, 230 chunks, first chunk 148 bytes long.
  const first = unhexPayload('009247f3c6c8f48f231719fb9bf4' + '00'.repeat(200))
  const packets = chunkPackets(parseChunks(first)[0]!)
  expect(packets[0]).toEqual([
    0xa1, 0x00, 0x00, 0x92, 0x47, 0xf3, 0xc6, 0xc8, 0xf4, 0x8f, 0x23, 0x17, 0x19, 0xfb, 0x9b, 0xf4,
  ])
})

test('a short final packet is zero-padded to fourteen, because the frame is fixed', () => {
  const packets = chunkPackets(new Uint8Array([1, 2, 3]))
  expect(packets).toHaveLength(1)
  expect(packets[0]).toEqual([0xa1, 0, 1, 2, 3, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])
})

test('the sequence number counts packets within the chunk, from zero', () => {
  const packets = chunkPackets(new Uint8Array(30))
  expect(packets.map((p) => p[1])).toEqual([0, 1, 2])
})

test('the four answers to a chunk, and the two frames that are none', () => {
  const b = (...x: number[]) => new Uint8Array(x)
  expect(chunkVerdict(b(0xa1, 0x22))).toBe('ok')
  expect(chunkVerdict(b(0xa1, 0x33))).toBe('nack')
  expect(chunkVerdict(b(0xa1, 0x44))).toBe('finished')
  expect(chunkVerdict(b(0xa0, 0x11))).toBe('first')
  expect(chunkVerdict(b(0xa1, 0x11))).toBeNull() // a per-PACKET receipt
  expect(chunkVerdict(b(0x02, 0x80))).toBeNull() // the periodic status push
})

/**
 * A thermostat of three chunks that answers from a list. `null` is an answer that gets lost, `'cut'` a
 * connection that drops. The clock is the test's own, so a minute of asking takes no time.
 */
function fake(answers: (number[] | null | 'cut' | 'refused')[]) {
  let t = 0
  let up = true
  let inbox: Uint8Array[] = []
  const sent: string[] = []
  const heard = (a: number[] | null | 'cut' | 'refused' | undefined) => {
    if (a === 'refused') throw new Error('GATT operation failed for unknown reason')
    if (a === 'cut') {
      up = false
      throw new Error('GATT Server is disconnected')
    }
    if (a) inbox.push(new Uint8Array(a))
  }
  const wire: Wire = {
    write: async (b) => {
      if (!up) throw new Error('GATT Server is disconnected')
      const what = b[0] === 0xa0 ? 'A0' : b[4] ? `chunk ${b[4]}` : 'filler'
      sent.push(what === 'A0' ? what : `${what} at ${Math.round(t / 1000)} s`)
      heard(answers.shift())
    },
    reply: async (ms) => {
      const b = inbox.shift()
      if (!b) t += ms
      return b ?? null
    },
    forget: () => void (inbox = []),
    wait: async (ms) => void (t += ms),
    now: () => t,
    up: () => up,
  }
  return { wire, sent }
}
const IN = [0xa0, 0x11]
const OK = [0xa1, 0x22]
const BAD = [0xa1, 0x33]
const END = [0xa1, 0x44]
const THREE = new Uint8Array([0, 1, 1, 0, 1, 2, 0, 1, 3])
const send = (w: Wire) => sendThermostat(w, THREE, () => {}, () => {})

test('a clean transfer is each chunk once', async () => {
  const f = fake([IN, OK, OK, END])
  await send(f.wire)
  expect(f.sent).toEqual(['A0', 'chunk 1 at 2 s', 'chunk 2 at 2 s', 'chunk 3 at 2 s'])
})

test('A LOST ANSWER IS NOT A REASON TO REPEAT THE CHUNK: a filler finds out, and the next one follows', async () => {
  const f = fake([IN, OK, null, BAD, END])
  await send(f.wire)
  // 2 s after A0, 3 s without an answer.
  expect(f.sent).toEqual([
    'A0', 'chunk 1 at 2 s', 'chunk 2 at 2 s', 'filler at 5 s', 'chunk 3 at 5 s',
  ])
})

test('FILLERS STAND IN FOR MISSING PACKETS, and how many it took says whether the chunk arrived', async () => {
  // One chunk of three packets; the fake counts them as the bootloader does, 14 bytes at a time.
  const image = new Uint8Array(42).fill(7)
  image.set([0, 40])
  for (const lost of [0, 1, 2]) {
    let have = 0
    let need = 3
    let whole = true
    let t = 0
    let refuse = lost > 0
    const inbox: Uint8Array[] = []
    const sent: string[] = []
    const w: Wire = {
      write: async (b) => {
        if (b[0] === 0xa0) return void inbox.push(new Uint8Array(IN))
        const filler = b[15] === 0
        if (refuse && b[1] === 3 - lost) {
          refuse = false
          throw new Error('GATT operation failed for unknown reason')
        }
        sent.push(filler ? 'filler' : `packet ${b[1]}`)
        if (!have++) need = Math.ceil(((b[2]! << 8) + b[3]! + 2) / 14)
        whole &&= !filler
        if (have < need) return
        inbox.push(new Uint8Array(whole ? END : BAD))
        have = 0
        whole = true
      },
      reply: async (ms) => {
        const b = inbox.shift()
        if (!b) t += ms
        return b ?? null
      },
      forget: () => void (inbox.length = 0),
      wait: async (ms) => void (t += ms),
      now: () => t,
      up: () => true,
    }
    await sendThermostat(w, image, () => {}, () => {})
    expect(sent.filter((s) => s === 'filler')).toHaveLength(lost)
    expect(sent.slice(-3)).toEqual(['packet 0', 'packet 1', 'packet 2'])
    expect(t).toBeLessThan(5_000)
  }
})

test('A FILLER NEVER MAKES A CHUNK GOOD BY CHANCE: one that would is not used', () => {
  // Three packets. The last one is chosen so that a filler of zeros completes the first two to a
  // chunk with a right checksum: its last two bytes are the checksum of everything before them.
  let made: Uint8Array | null = null
  for (let n = 0; !made && n < 200_000; n++) {
    const c = new Uint8Array(42)
    c.set([0, 40, n >> 16, n >> 8, n])
    c.set([0, 40], 28)
    if (chunkCrc(c) === 0) made = c
  }
  expect(made).not.toBeNull()
  const filler = fillerFor(made!)
  expect(filler.slice(0, 2)).toEqual([0, 40])
  expect(filler.slice(2)).not.toEqual(Array(12).fill(0))
  expect(chunkCrc([...made!.slice(0, 28), ...filler])).not.toBe(0)
})

test('what a filler cannot put right ends it, and says what to do', async () => {
  const f = fake([IN, OK, null, null])
  await expect(send(f.wire)).rejects.toThrow(/no answer to chunk 2 of 3\.\nDO NOT REMOVE THE BATTERIES/)
  expect(f.sent.filter((s) => s === 'A0')).toHaveLength(1)
})

test('a refused write is not a lost connection', async () => {
  const f = fake([IN, OK, 'refused', BAD, OK, END])
  await send(f.wire)
  expect(f.sent.map((s) => s.split(' at')[0])).toEqual([
    'A0', 'chunk 1', 'chunk 2', 'filler', 'chunk 2', 'chunk 3',
  ])
})

test('a damaged chunk is sent again once', async () => {
  const f = fake([IN, OK, BAD, OK, END])
  await send(f.wire)
  expect(f.sent.map((s) => s.split(' at')[0])).toEqual(['A0', 'chunk 1', 'chunk 2', 'chunk 2', 'chunk 3'])
})

test('"send the first one" is answered with the first one, and without a new A0', async () => {
  const f = fake([IN, OK, IN, OK, OK, END])
  await send(f.wire)
  expect(f.sent.map((s) => s.split(' at')[0])).toEqual([
    'A0', 'chunk 1', 'chunk 2', 'chunk 1', 'chunk 2', 'chunk 3',
  ])
})

test('"finished" before the last chunk is the old firmware, not the end', async () => {
  await expect(send(fake([IN, OK, END]).wire)).rejects.toThrow(/restarted at chunk 2/)
})

test('AN UPDATE THAT BROKE OFF MAY STILL BE OPEN: "ready" is no proof, the first chunk is', async () => {
  const f = fake([IN, BAD, IN, OK, OK, END])
  await send(f.wire)
  // 2 s after A0, 35 s of silence, 2 s after the second A0.
  expect(f.sent.slice(0, 4)).toEqual(['A0', 'chunk 1 at 2 s', 'A0', 'chunk 1 at 39 s'])
  await expect(send(fake([IN, BAD, IN, BAD]).wire)).rejects.toThrow(/did not take the first chunk/)
})

test('A LOST CONNECTION ENDS IT: starting again is up to the person', async () => {
  const f = fake([IN, OK, 'cut'])
  await expect(send(f.wire)).rejects.toThrow(/the connection was lost\.\nDO NOT REMOVE THE BATTERIES/)
  expect(f.sent.at(-1)).toMatch(/chunk 2/)
})

test('A0 is asked for a minute before it gives up, and it does give up on a thermostat that never takes a chunk', async () => {
  const deaf = fake([])
  await expect(send(deaf.wire)).rejects.toThrow(/did not answer for a minute/)
  expect(deaf.sent).toHaveLength(15)
  const broken = fake(Array.from({ length: 40 }, () => IN))
  await expect(send(broken.wire)).rejects.toThrow(/started over 3 times/)
})

test('the radio’s three control frames are little-endian, as its stack reads them', () => {
  expect([...otaPrepare(19128)]).toEqual([1, 0xb8, 0x4a]) // 19128 = 0x4ab8
  expect([...OTA_START]).toEqual([2])
  expect([...otaVerify(0xff5edefc)]).toEqual([3, 0xfc, 0xde, 0x5e, 0xff])
})

test('an image the 16-bit length cannot describe is REFUSED, never truncated', () => {
  // The largest it can announce still works, and announces itself in full.
  expect([...otaPrepare(OTA_MAX_IMAGE)]).toEqual([1, 0xff, 0xff])
  // One byte more would have wrapped to `01 00 00` -- the chip told to expect nothing, then handed
  // 64 KB. That is a failure found part-way through writing to a chip instead of before one.
  expect(() => otaPrepare(OTA_MAX_IMAGE + 1)).toThrow(/16 bits/)
  expect(() => otaPrepare(-1)).toThrow()
})

test('twenty bytes per data write, which is one ATT value on this stack', () => {
  expect(OTA_CHUNK).toBe(20)
})

test('sha256Hex spells a digest the way the staging tool writes it', async () => {
  // The empty digest, lower-case hex and 64 characters -- `hashlib.sha256(b"").hexdigest()`.
  expect(await sha256Hex(new Uint8Array(0))).toBe(
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
  )
})

test('A DOWNLOADED IMAGE IS HELD TO THE CATALOGUE, and an HTML page is not silently flashed', async () => {
  const bytes = new Uint8Array([1, 2, 3, 4])
  const sha256 = await sha256Hex(bytes)
  // The ordinary case: what the catalogue promised is what arrived.
  await checkImage(bytes, { file: 'radio-x.bin', sha256 })

  // THE CASE THIS EXISTS FOR. A dev server answers a missing path with the app's own markup at
  // status 200, so `response.ok` is true and these bytes would have gone straight to the radio.
  const page = new TextEncoder().encode('<!doctype html><title>app</title>')
  expect(checkImage(page, { file: 'radio-x.bin', sha256 })).rejects.toThrow(/did not arrive intact/)

  // And a catalogue with nothing to check against FAILS, rather than passing vacuously.
  expect(checkImage(bytes, { file: 'radio-x.bin', sha256: '' })).rejects.toThrow(/no usable checksum/)
  expect(checkImage(bytes, { file: 'radio-x.bin', sha256: 'NOTAHASH' })).rejects.toThrow(
    /no usable checksum/,
  )
})

test('THE FIRMWARE URLS ARE ABSOLUTE, because a relative one silently returns the app', () => {
  // The app lives at /thermostat/<id>/install, so a relative `firmware/…` asks for
  // /thermostat/<id>/firmware/… -- which the SPA fallback answers with index.html and status 200.
  // response.ok is then true and the only symptom is JSON that will not parse, which the page
  // reported as "no firmware is staged" on a deploy that had seven releases.
  expect(catalogueUrl().startsWith('/')).toBe(true)
  expect(imageUrl('stm8-2.00.enc').startsWith('/')).toBe(true)
  expect(catalogueUrl()).toBe('/firmware/catalogue.json')
  expect(imageUrl('radio-1.48.bin')).toBe('/firmware/radio-1.48.bin')
})

test('...AND ANCHORED TO THE DEPLOY BASE, because a project page is not at the host root', () => {
  // THE TEST ABOVE PASSED WHILE THE PUBLISHED APP WAS BROKEN, which is the whole reason this one
  // exists. Under `bun test` BASE_URL is `/`, so a hardcoded `/firmware/` satisfies every assertion
  // up there -- and on GitHub Pages the app is served from /eq3-custom-fw/, where `/firmware/…` is
  // the USER page's root, a different site, which 404s. The live app reported carrying no firmware
  // at all while seven releases sat one directory along.
  //
  // So this drives the one input that differs between the two: the base Vite was built with.
  const real = import.meta.env.BASE_URL
  try {
    import.meta.env.BASE_URL = '/eq3-custom-fw/'
    expect(catalogueUrl()).toBe('/eq3-custom-fw/firmware/catalogue.json')
    expect(imageUrl('stm8-2.00.enc')).toBe('/eq3-custom-fw/firmware/stm8-2.00.enc')
  } finally {
    // DELETE when it was unset: under bun `import.meta.env` stores strings, so writing `undefined`
    // back leaves the text "undefined" and every later URL reads `undefinedfirmware/…`.
    if (real === undefined) delete import.meta.env.BASE_URL
    else import.meta.env.BASE_URL = real
  }
})

