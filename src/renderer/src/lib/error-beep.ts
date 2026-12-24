let audio: AudioContext | null = null

/**
 * Two short low tones for a scan that did not go in. The cashier is looking at
 * the medicine, not at the screen, so a toast alone is missed.
 *
 * Sound is extra: with no audio device, or Web Audio refused, the toast still
 * says what happened, so every failure here is swallowed.
 */
export function playErrorBeep(): void {
  try {
    audio ??= new AudioContext()
    if (audio.state === 'suspended') void audio.resume().catch(() => {})
    const now = audio.currentTime
    for (const start of [now, now + 0.16]) {
      const tone = audio.createOscillator()
      const volume = audio.createGain()
      tone.type = 'square'
      tone.frequency.value = 330
      volume.gain.setValueAtTime(0.15, start)
      volume.gain.exponentialRampToValueAtTime(0.001, start + 0.12)
      tone.connect(volume).connect(audio.destination)
      tone.start(start)
      tone.stop(start + 0.12)
    }
  } catch {
    // No sound; see above.
  }
}
