/**
 * Tells a barcode scanner from a person typing, by timing alone.
 *
 * A USB scanner is a keyboard: it sends the code and then Enter, 1-20 ms apart.
 * A person is slower than about 45 ms a key, but two keys rolled together can
 * land 20 ms apart, so one short gap proves nothing. A run of keys counts as a
 * scan on its length and its average gap.
 *
 * The first keys of a scan look like typing and are let through ('start',
 * 'pass'); from the fourth key on they are 'capture'. The caller notes the state
 * of the field at 'start' and puts it back at 'capture' or 'scan'.
 *
 * A pause can fall inside the first keys, from a wireless scanner or a busy till.
 * Those keys then look like typing and the rest like a shorter scan. Nothing in the
 * timing tells that from a person who typed "12" and then scanned, so the verdict
 * carries the keys just before the scan as `previous` and the caller decides: if
 * the two together are a product's code, it was one scan.
 *
 * Times come from the caller (`event.timeStamp`), never from a clock here: the
 * operating system stamps the key press, so a busy renderer that handles the
 * keys late still sees the real gaps.
 */
export type ScanVerdict =
  /**
   * First key after a pause: typing, or the start of a scan. Let it through.
   * `joined`: so soon after the last keys that they may belong together.
   */
  | { kind: 'start'; joined: boolean }
  /** Not (yet) a scan. Let it through. */
  | { kind: 'pass' }
  /** Part of a scan in progress. Swallow it. */
  | { kind: 'capture' }
  /**
   * The Enter that ends a scan. Swallow it and use `code`. `previous` is what was
   * typed just before, or '': the start of the code, if a pause split it.
   */
  | { kind: 'scan'; code: string; previous: string }

/** A longer gap than this starts a new run of keys. */
const MAX_GAP_MS = 50
/** Between a scanner (up to 20 ms, jittery) and a fast typist (45 ms and up). */
const MAX_AVERAGE_GAP_MS = 35
/** Without Enter: this many keys at scanner speed is certainly a scan. */
const CERTAIN_LENGTH = 4
/** With Enter as the closing key at the same speed, three characters are enough. */
const MIN_CODE_LENGTH = 3
/**
 * Once certain, one hiccup must not cut a code in half: half a code can match a
 * different product. Also how long the closing Enter may take.
 */
export const SCAN_IDLE_MS = 150

/** Keys this soon after the last ones may be the rest of a scan that paused. */
const JOIN_GAP_MS = 250

/** Held or toggled by the scanner itself to send a capital letter. */
const MODIFIERS = new Set(['Shift', 'CapsLock', 'Control', 'Alt', 'AltGraph', 'Meta', 'NumLock'])

export class ScanDetector {
  private startedAt = 0
  private lastAt = 0
  private certain = false
  /** The characters of the current run. */
  text = ''
  /** The runs just before it, no more than `JOIN_GAP_MS` apart. */
  private previous = ''

  /**
   * Judge one keydown. `key` is `KeyboardEvent.key`; pass 'Unidentified' for
   * anything that is not plain typing (key repeat, Ctrl+something).
   */
  key(key: string, at: number): ScanVerdict {
    if (MODIFIERS.has(key)) return { kind: 'pass' }

    const continues =
      this.text !== '' && at - this.lastAt <= (this.certain ? SCAN_IDLE_MS : MAX_GAP_MS)

    if (key === 'Enter') {
      const { text: code, previous } = this
      const scanned =
        continues && (this.certain || (code.length >= MIN_CODE_LENGTH && this.isFast(at)))
      this.reset()
      return scanned ? { kind: 'scan', code, previous } : { kind: 'pass' }
    }

    if (key.length !== 1) {
      // A 2D code can carry control characters, which arrive as function keys or
      // Ctrl combinations. In mid-scan they must not reach the F8 shortcut.
      if (continues && this.certain) {
        this.lastAt = at
        return { kind: 'capture' }
      }
      this.reset()
      return { kind: 'pass' }
    }

    if (!continues) {
      const joined = this.text !== '' && !this.certain && at - this.lastAt <= JOIN_GAP_MS
      const previous = joined ? this.previous + this.text : ''
      this.reset()
      this.previous = previous
      this.text = key
      this.startedAt = this.lastAt = at
      return { kind: 'start', joined }
    }

    this.certain ||= this.text.length + 1 >= CERTAIN_LENGTH && this.isFast(at)
    this.text += key
    this.lastAt = at
    return { kind: this.certain ? 'capture' : 'pass' }
  }

  reset(): void {
    this.text = ''
    this.previous = ''
    this.certain = false
  }

  /** Average gap over the run, counting the key arriving at `at`. */
  private isFast(at: number): boolean {
    return (at - this.startedAt) / this.text.length <= MAX_AVERAGE_GAP_MS
  }
}
