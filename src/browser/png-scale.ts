/**
 * Downsample a PNG, so a capture never has to name a region to get a smaller one.
 *
 * @module dsh-sidebrowser/browser/png-scale
 *
 * ## Why this exists
 *
 * CDP can only downscale a capture through `clip.scale`, and a clip is a set of
 * PAGE coordinates. A viewport capture therefore has to measure the scroll offset
 * first and then name the region it measured - two round trips, with the page free
 * to scroll between them. When it does, the clip names a region that is now higher
 * than what the compositor holds, and the top of the picture is a strip with nothing
 * in it: the shipped defect this file was added to close (a stale rect measured
 * 24.0% of the frame blank where a live one measured 5.4%).
 *
 * Chrome will hand back the compositor's own viewport with no clip at all, which
 * has no rect to go stale. That capture is full size, so the downscaling happens
 * here instead, after the picture is in hand and cannot change.
 *
 * ## Scope, deliberately narrow
 *
 * Decoded: 8-bit non-interlaced grey/RGB/RGBA, which is what `Page.captureScreenshot`
 * produces. Anything else raises rather than guessing, and the caller keeps the
 * full-size picture: a screenshot that is merely large is a far better outcome than
 * one that is wrong.
 */

import { deflateSync, inflateSync } from 'node:zlib'

/** PNG signature, used to refuse anything that is not a PNG before parsing it. */
const SIGNATURE = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])

/** Bytes per pixel for each colour type this decoder accepts. */
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 4: 2, 6: 4 }

/** CRC-32 table for PNG chunk checksums, built once. */
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = (c & 1) === 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

/**
 * The CRC-32 of a byte range.
 * @param buffer - the buffer to read.
 * @param start - first byte.
 * @param end - one past the last byte.
 * @returns the checksum PNG chunks carry.
 */
function crc32(buffer: Buffer, start: number, end: number): number {
  let c = 0xFFFFFFFF
  for (let i = start; i < end; i += 1) {
    c = (CRC_TABLE[(c ^ (buffer[i] ?? 0)) & 0xFF] ?? 0) ^ (c >>> 8)
  }
  return (c ^ 0xFFFFFFFF) >>> 0
}

/**
 * Write one PNG chunk: length, type, payload, CRC over type+payload.
 * @param type - the four-letter chunk name.
 * @param payload - the chunk body.
 * @returns the encoded chunk.
 */
function chunk(type: string, payload: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(payload.length, 0)
  head.write(type, 4, 'ascii')
  const body = Buffer.concat([head.subarray(4), payload])
  const tail = Buffer.alloc(4)
  tail.writeUInt32BE(crc32(body, 0, body.length), 0)
  return Buffer.concat([head, payload, tail])
}

/** One decoded picture: straight RGBA bytes, row-major. */
interface Decoded {
  width: number
  height: number
  pixels: Buffer
}

/**
 * Undo one scanline's PNG filter.
 * @param filter - the filter type byte that opened the row.
 * @param line - the row's bytes, mutated in place.
 * @param prior - the row above it, or zeros for the first row.
 * @param bpp - bytes per pixel; the filter's left-hand neighbour distance.
 */
function unfilter(filter: number, line: Buffer, prior: Buffer, bpp: number): void {
  const n = line.length
  if (filter === 0) return
  if (filter === 1) {
    for (let i = bpp; i < n; i += 1) line[i] = ((line[i] ?? 0) + (line[i - bpp] ?? 0)) & 0xFF
    return
  }
  if (filter === 2) {
    for (let i = 0; i < n; i += 1) line[i] = ((line[i] ?? 0) + (prior[i] ?? 0)) & 0xFF
    return
  }
  if (filter === 3) {
    for (let i = 0; i < n; i += 1) {
      const left = i >= bpp ? (line[i - bpp] ?? 0) : 0
      line[i] = ((line[i] ?? 0) + ((left + (prior[i] ?? 0)) >> 1)) & 0xFF
    }
    return
  }
  if (filter === 4) {
    for (let i = 0; i < n; i += 1) {
      const a = i >= bpp ? (line[i - bpp] ?? 0) : 0
      const b = prior[i] ?? 0
      const c = i >= bpp ? (prior[i - bpp] ?? 0) : 0
      const p = a + b - c
      const pa = Math.abs(p - a)
      const pb = Math.abs(p - b)
      const pc = Math.abs(p - c)
      const pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c
      line[i] = ((line[i] ?? 0) + pred) & 0xFF
    }
    return
  }
  throw new Error('this PNG uses filter type ' + filter + ', which is not in the format')
}

/**
 * Decode the PNG subset Chrome produces.
 * @param png - the encoded picture.
 * @returns its pixels as RGBA.
 * @throws {Error} for any PNG this decoder does not claim to handle.
 */
function decode(png: Buffer): Decoded {
  if (png.length < 8 || !png.subarray(0, 8).equals(SIGNATURE)) throw new Error('not a PNG')
  let at = 8
  let width = 0
  let height = 0
  let colourType = -1
  const parts: Buffer[] = []
  while (at + 8 <= png.length) {
    const length = png.readUInt32BE(at)
    const type = png.toString('ascii', at + 4, at + 8)
    const data = png.subarray(at + 8, at + 8 + length)
    at += 12 + length
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      const depth = data[8] ?? 0
      colourType = data[9] ?? -1
      const interlace = data[12] ?? 0
      if (depth !== 8) throw new Error('this PNG has bit depth ' + depth + ', which this decoder does not handle')
      if (interlace !== 0) throw new Error('this PNG is interlaced, which this decoder does not handle')
      if (CHANNELS[colourType] === undefined) throw new Error('this PNG has colour type ' + colourType + ', which this decoder does not handle')
    } else if (type === 'IDAT') {
      parts.push(data)
    } else if (type === 'IEND') {
      break
    }
  }
  if (width <= 0 || height <= 0) throw new Error('this PNG has no size')
  const channels = CHANNELS[colourType]
  if (channels === undefined) throw new Error('this PNG names no colour type')
  const stride = width * channels
  const raw = inflateSync(Buffer.concat(parts))
  const pixels = Buffer.alloc(width * height * 4)
  const prior = Buffer.alloc(stride)
  for (let y = 0; y < height; y += 1) {
    const start = y * (stride + 1)
    const filter = raw[start] ?? 0
    const line = Buffer.from(raw.subarray(start + 1, start + 1 + stride))
    unfilter(filter, line, prior, channels)
    line.copy(prior)
    for (let x = 0; x < width; x += 1) {
      const src = x * channels
      const dst = (y * width + x) * 4
      if (channels >= 3) {
        pixels[dst] = line[src] ?? 0
        pixels[dst + 1] = line[src + 1] ?? 0
        pixels[dst + 2] = line[src + 2] ?? 0
        pixels[dst + 3] = channels === 4 ? (line[src + 3] ?? 0xFF) : 0xFF
      } else {
        const grey = line[src] ?? 0
        pixels[dst] = grey
        pixels[dst + 1] = grey
        pixels[dst + 2] = grey
        pixels[dst + 3] = channels === 2 ? (line[src + 1] ?? 0xFF) : 0xFF
      }
    }
  }
  return { width, height, pixels }
}

/**
 * Box-average a decoded picture down to a smaller one.
 *
 * Averaging rather than point sampling, because a screenshot is meant to be read:
 * dropping pixels makes small text ragged at exactly the scales a panel uses, and
 * the cost of averaging is a few milliseconds on a picture this size.
 * @param source - the decoded picture.
 * @param width - target width in pixels.
 * @param height - target height in pixels.
 * @returns the smaller picture.
 */
function resize(source: Decoded, width: number, height: number): Decoded {
  const pixels = Buffer.alloc(width * height * 4)
  for (let y = 0; y < height; y += 1) {
    const y0 = Math.floor((y * source.height) / height)
    const y1 = Math.max(y0 + 1, Math.floor(((y + 1) * source.height) / height))
    for (let x = 0; x < width; x += 1) {
      const x0 = Math.floor((x * source.width) / width)
      const x1 = Math.max(x0 + 1, Math.floor(((x + 1) * source.width) / width))
      let r = 0
      let g = 0
      let b = 0
      let a = 0
      let count = 0
      for (let sy = y0; sy < y1; sy += 1) {
        for (let sx = x0; sx < x1; sx += 1) {
          const at = (sy * source.width + sx) * 4
          r += source.pixels[at] ?? 0
          g += source.pixels[at + 1] ?? 0
          b += source.pixels[at + 2] ?? 0
          a += source.pixels[at + 3] ?? 0
          count += 1
        }
      }
      const sum = count === 0 ? 1 : count
      const dst = (y * width + x) * 4
      pixels[dst] = Math.round(r / sum)
      pixels[dst + 1] = Math.round(g / sum)
      pixels[dst + 2] = Math.round(b / sum)
      pixels[dst + 3] = Math.round(a / sum)
    }
  }
  return { width, height, pixels }
}

/**
 * Encode RGBA pixels as a PNG.
 * @param picture - the picture to encode.
 * @returns PNG bytes.
 */
function encode(picture: Decoded): Buffer {
  const stride = picture.width * 4
  const raw = Buffer.alloc((stride + 1) * picture.height)
  for (let y = 0; y < picture.height; y += 1) {
    raw[y * (stride + 1)] = 0
    picture.pixels.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride)
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(picture.width, 0)
  header.writeUInt32BE(picture.height, 4)
  header[8] = 8
  header[9] = 6
  header[10] = 0
  header[11] = 0
  header[12] = 0
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(raw, { level: 6 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

/**
 * Shrink a base64 PNG.
 *
 * The scale is the same number CDP's `clip.scale` took, so a caller can swap one
 * for the other and get the same picture size. A scale of 1, or a target that
 * rounds to the size it already is, returns the input untouched: re-encoding
 * identical pixels only spends time and bytes.
 * @param data - base64 PNG, no `data:` prefix.
 * @param scale - downsample factor, 0 < scale <= 1.
 * @returns base64 PNG at the scaled size, or the input when it is already that size.
 * @throws {Error} when the picture cannot be decoded; callers keep the full-size one.
 */
export function scalePng(data: string, scale: number): string {
  if (!(scale > 0) || scale >= 1) return data
  const picture = decode(Buffer.from(data, 'base64'))
  const width = Math.max(1, Math.round(picture.width * scale))
  const height = Math.max(1, Math.round(picture.height * scale))
  if (width === picture.width && height === picture.height) return data
  return encode(resize(picture, width, height)).toString('base64')
}
