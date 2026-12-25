// Shared by the browser worker and Node. Never extract archive paths to disk.
import { Inflate } from 'fflate'

export const MAX_STL_BYTES = 32 * 1024 * 1024
export const MAX_PLATE_BYTES = 64 * 1024 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true })
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let i = 0; i < 8; ++i) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0)
  return value
})

function crc32(bytes) {
  let value = 0xffffffff
  for (let i = 0; i < bytes.length; ++i) value = (value >>> 8) ^ crcTable[(value ^ bytes[i]) & 255]
  return ~value >>> 0
}

function verify(ok) {
  if (!ok) throw new Error('Invalid or unsupported 3MF archive. Export a fresh single-plate G-code file.')
}

function expand(data, size) {
  // Limit actual output as well as advertised sizes. A single push should never
  // have to inflate the entire archive before checking the size.
  const output = new Uint8Array(size)
  let offset = 0
  let idleBytes = 0
  const inflater = new Inflate(chunk => {
    verify(offset + chunk.length <= size)
    output.set(chunk, offset)
    offset += chunk.length
    if (chunk.length) idleBytes = 0
  })
  try {
    for (let i = 0; i < data.length; i += 8192) {
      // Protect the streaming decoder against long runs of unused input.
      idleBytes += 8192
      verify(idleBytes <= 256 * 1024)
      inflater.push(data.subarray(i, i + 8192), i + 8192 >= data.length)
    }
  } catch {
    throw new Error('Unable to decompress 3MF plate. Export it again from Bambu Studio or OrcaSlicer.')
  }
  verify(offset === size)
  return output
}

// Read the ZIP central directory first. Skip meshes, previews and XML entirely.
// Only ordinary, single-disk ZIP archives are supported (no ZIP64 or encryption).
function plateBytes(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const u16 = at => view.getUint16(at, true)
  const u32 = at => view.getUint32(at, true)
  let end = bytes.length - 22
  const lower = Math.max(0, end - 65535)
  while (end >= lower && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== bytes.length)) end--
  verify(end >= lower && u32(end + 4) === 0)
  const count = u16(end + 10)
  let pos = u32(end + 16)
  const directory = pos
  verify(count <= 4096 && u16(end + 8) === count && pos + u32(end + 12) === end)

  let target
  for (let i = 0; i < count; ++i) {
    verify(pos + 46 <= end && u32(pos) === 0x02014b50)
    const nameLength = u16(pos + 28)
    const next = pos + 46 + nameLength + u16(pos + 30) + u16(pos + 32)
    verify(next <= end && nameLength <= 1024 && u16(pos + 34) === 0)
    const name = bytes.subarray(pos + 46, pos + 46 + nameLength)
    if (name.length >= 6 && String.fromCharCode(...name.subarray(-6)).toLowerCase() === '.gcode') {
      if (target) throw new Error('Multiple G-code files found. Export just one sliced plate.')
      verify(String.fromCharCode(...name).split(/[\\/]/).every(part => part && part !== '..' && !/[\0:]/.test(part)))
      target = { pos, name }
    }
    pos = next
  }
  verify(pos === end)
  if (!target) throw new Error('No G-code in this 3MF. Slice the plate and export the sliced file from Bambu Studio or OrcaSlicer.')

  const p = target.pos
  const flags = u16(p + 8)
  const method = u16(p + 10)
  const packed = u32(p + 20)
  const size = u32(p + 24)
  const local = u32(p + 42)
  if (size > MAX_PLATE_BYTES) throw new Error('Uncompressed G-code exceeds 64 MiB.')
  verify(size && packed && (flags & ~0x080e) === 0 && (method === 0 || method === 8))
  verify(local + 30 <= directory && u32(local) === 0x04034b50)
  verify(u16(local + 6) === flags && u16(local + 8) === method && u16(local + 26) === target.name.length)
  const start = local + 30 + target.name.length + u16(local + 28)
  verify(start + packed <= directory && target.name.every((b, i) => bytes[local + 30 + i] === b))
  const data = bytes.subarray(start, start + packed)
  const result = method === 0 ? data : expand(data, size)
  verify(result.length === size && crc32(result) === u32(p + 16))
  return result
}

export function getGcode(bytes, filename) {
  if (!(bytes instanceof Uint8Array) || !bytes.length) throw new Error('Choose a non-empty G-code or sliced 3MF file.')
  if (bytes.length > MAX_PLATE_BYTES) throw new Error('Plate file exceeds 64 MiB.')
  if (/\.3mf$/i.test(filename)) bytes = plateBytes(bytes)
  else if (!/\.gcode$/i.test(filename)) throw new Error('Choose a .gcode file or a sliced .3mf file.')
  let text
  try {
    text = utf8.decode(bytes)
  } catch {
    throw new Error('G-code must be UTF-8 text. Export plain G-code from Bambu Studio or OrcaSlicer.')
  }
  if (text.includes('\0') || !/\S/.test(text)) throw new Error('G-code must be non-empty text.')
  return text
}
