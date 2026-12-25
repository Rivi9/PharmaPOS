import fs from 'fs'
import path from 'path'

/** Push a file's contents out of the write cache, so a power cut cannot lose them. */
export function flushToDisk(filePath: string): void {
  // 'r+', because Windows only flushes a handle that may write.
  const fd = fs.openSync(filePath, 'r+')
  try {
    fs.fsyncSync(fd)
  } finally {
    fs.closeSync(fd)
  }
}

/**
 * Put `from` in the place of `to` in a single step: whatever happens, `to` is
 * either the old file or the new one, never half of each.
 */
export function replaceFile(from: string, to: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(from, to)
      break
    } catch (error) {
      // On Windows a virus scanner or the indexer can hold the file for a moment.
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(code)) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
    }
  }
  try {
    const dir = fs.openSync(path.dirname(to), 'r')
    try {
      fs.fsyncSync(dir)
    } finally {
      fs.closeSync(dir)
    }
  } catch {
    /* Windows cannot flush a folder; NTFS journals the rename itself */
  }
}

/** Write a file completely, or not at all. */
export function writeFileSafely(filePath: string, data: Buffer | string): void {
  const partial = `${filePath}.partial`
  try {
    fs.writeFileSync(partial, data)
    flushToDisk(partial)
    replaceFile(partial, filePath)
  } catch (error) {
    fs.rmSync(partial, { force: true })
    throw error
  }
}

/**
 * Keep a second copy of a file. Falls back to a second name for the same data
 * when it cannot be read, which is how a failing disk shows itself.
 */
export function copyOrLink(from: string, to: string): void {
  try {
    fs.copyFileSync(from, to)
  } catch {
    fs.rmSync(to, { force: true })
    fs.linkSync(from, to)
  }
}
