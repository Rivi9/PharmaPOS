import fs from 'fs'
import zlib from 'zlib'
import archiver from 'archiver'

/** Longest an archive may take to write before it counts as stuck. */
const WRITE_TIMEOUT_MS = 5 * 60_000

const END_OF_DIRECTORY = 0x06054b50
const DIRECTORY_ENTRY = 0x02014b50
const LOCAL_ENTRY = 0x04034b50
const METHOD_STORED = 0
const METHOD_DEFLATED = 8

/**
 * Zip files from disk into `zipPath`.
 *
 * Every entry must be a real file. archiver 4 records a CRC and a size of zero
 * for anything added with `archive.append()`, string or Buffer alike, and that
 * one bad entry is what made every backup impossible to restore.
 */
export async function writeArchive(
  zipPath: string,
  entries: Array<{ path: string; name: string }>,
  timeoutMs = WRITE_TIMEOUT_MS
): Promise<void> {
  const output = fs.createWriteStream(zipPath)
  const archive = archiver('zip', { zlib: { level: 9 } })
  let timer: NodeJS.Timeout | undefined

  try {
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error('Writing the backup took too long and was stopped')),
        timeoutMs
      )
      output.on('close', () => resolve())
      // Without this, ENOSPC escalates to an uncaught exception and the promise
      // never settles, leaving the UI stuck on "Creating…".
      output.on('error', reject)
      archive.on('error', reject)
      // A file that vanished is only a "warning" to archiver, which then writes
      // an archive without it.
      archive.on('warning', reject)

      archive.pipe(output)
      for (const entry of entries) archive.file(entry.path, { name: entry.name })
      archive.finalize().catch(reject)
    })
  } catch (error) {
    archive.abort()
    output.destroy()
    throw error
  } finally {
    clearTimeout(timer)
  }
}

export interface ArchiveEntry {
  data: Buffer
  /** Whether the size and checksum recorded in the archive match the data. */
  intact: boolean
}

/**
 * Read one entry out of a zip, looking it up in the central directory.
 *
 * Backups already in the field hold a sound database next to a `metadata.json`
 * whose recorded CRC and size are zero. extract-zip unpacks everything and never
 * settles when it reaches that entry, so only the entry asked for is touched
 * here, and it is all synchronous: there is nothing that can hang.
 *
 * Returns null when no entry has one of `names`.
 */
export function readArchiveEntry(zip: Buffer, names: string[]): ArchiveEntry | null {
  try {
    return findEntry(zip, names)
  } catch (error) {
    if (error instanceof RangeError) throw new Error('The backup file is incomplete or damaged')
    throw error
  }
}

function findEntry(zip: Buffer, names: string[]): ArchiveEntry | null {
  const end = findEndOfDirectory(zip)
  const count = zip.readUInt16LE(end + 10)
  let at = zip.readUInt32LE(end + 16)

  for (let i = 0; i < count; i++) {
    if (zip.readUInt32LE(at) !== DIRECTORY_ENTRY) {
      throw new Error('The backup file is incomplete or damaged')
    }
    const nameLength = zip.readUInt16LE(at + 28)
    const name = zip.toString('utf8', at + 46, at + 46 + nameLength)
    if (names.includes(name)) return readEntryAt(zip, at)
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)
  }
  return null
}

function readEntryAt(zip: Buffer, at: number): ArchiveEntry {
  const method = zip.readUInt16LE(at + 10)
  const checksum = zip.readUInt32LE(at + 16)
  const packedSize = zip.readUInt32LE(at + 20)
  const size = zip.readUInt32LE(at + 24)
  const local = zip.readUInt32LE(at + 42)

  if (zip.readUInt32LE(local) !== LOCAL_ENTRY) {
    throw new Error('The backup file is incomplete or damaged')
  }
  const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
  const packed = zip.subarray(start, start + packedSize)

  let data: Buffer
  if (method === METHOD_STORED) {
    data = packed
  } else if (method === METHOD_DEFLATED) {
    try {
      data = zlib.inflateRawSync(packed)
    } catch {
      throw new Error('The backup file is incomplete or damaged')
    }
  } else {
    throw new Error('The backup file uses a compression this version cannot read')
  }
  return { data, intact: data.length === size && zlib.crc32(data) === checksum }
}

/** The end record is last, but may be followed by a comment of up to 64 KB. */
function findEndOfDirectory(zip: Buffer): number {
  const lowest = Math.max(0, zip.length - 22 - 0xffff)
  for (let at = zip.length - 22; at >= lowest; at--) {
    if (zip.readUInt32LE(at) === END_OF_DIRECTORY) return at
  }
  throw new Error('The backup file is incomplete or damaged')
}
