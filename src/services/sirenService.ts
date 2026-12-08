export class SirenService {
  private static audioCtx: AudioContext | null = null
  private static oscillator: OscillatorNode | null = null
  private static harmonicOscillator: OscillatorNode | null = null
  private static preGainNode: GainNode | null = null
  private static filterNode: BiquadFilterNode | null = null
  private static compressorNode: DynamicsCompressorNode | null = null
  private static gainNode: GainNode | null = null
  private static isPlaying = false
  private static sirenTimer: number | null = null
  private static currentVolume = 1.0

  /**
   * Safe AudioContext initializer with iOS playback session support
   */
  private static initAudioContext(): AudioContext {
    if (typeof navigator !== 'undefined') {
      const navWithSession = navigator as Navigator & {
        audioSession?: { type: string }
      }
      if (navWithSession.audioSession) {
        try {
          navWithSession.audioSession.type = 'playback'
        } catch {
          // Ignore unsupported audioSession assignment
        }
      }
    }

    if (!this.audioCtx || this.audioCtx.state === 'closed') {
      const AudioContextClass =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      this.audioCtx = new AudioContextClass()
    }
    if (this.audioCtx.state === 'suspended') {
      void this.audioCtx.resume()
    }
    return this.audioCtx
  }

  static getIsPlaying(): boolean {
    return this.isPlaying
  }

  static setVolume(volume: number): void {
    this.currentVolume = Math.max(0.05, Math.min(1.0, volume))
    if (this.gainNode && this.audioCtx) {
      this.gainNode.gain.setValueAtTime(this.currentVolume, this.audioCtx.currentTime)
    }
  }

  /**
   * Starts high-intensity dual-oscillator emergency siren tuned for maximum
   * perceived loudness on mobile phone speakers (900Hz–3100Hz).
   */
  static start(volume?: number): boolean {
    if (typeof window === 'undefined') return false
    if (this.isPlaying) return true

    try {
      const ctx = this.initAudioContext()
      if (volume !== undefined) {
        this.currentVolume = Math.max(0.05, Math.min(1.0, volume))
      }

      // Dual oscillators: square wave for max RMS power + high sawtooth for phone-speaker presence
      this.oscillator = ctx.createOscillator()
      this.harmonicOscillator = ctx.createOscillator()
      this.gainNode = ctx.createGain()

      this.oscillator.type = 'square'
      this.harmonicOscillator.type = 'sawtooth'

      this.oscillator.frequency.setValueAtTime(900, ctx.currentTime)
      this.harmonicOscillator.frequency.setValueAtTime(1650, ctx.currentTime)
      this.gainNode.gain.setValueAtTime(this.currentVolume, ctx.currentTime)

      // Route through drive gain + 2.2kHz presence boost + brickwall limiter when supported
      if (
        typeof ctx.createDynamicsCompressor === 'function' &&
        typeof ctx.createBiquadFilter === 'function'
      ) {
        this.preGainNode = ctx.createGain()
        this.preGainNode.gain.setValueAtTime(2.4, ctx.currentTime)

        this.filterNode = ctx.createBiquadFilter()
        this.filterNode.type = 'peaking'
        this.filterNode.frequency.setValueAtTime(2200, ctx.currentTime)
        this.filterNode.Q.setValueAtTime(1.1, ctx.currentTime)
        this.filterNode.gain.setValueAtTime(6, ctx.currentTime)

        this.compressorNode = ctx.createDynamicsCompressor()
        this.compressorNode.threshold.setValueAtTime(-20, ctx.currentTime)
        this.compressorNode.knee.setValueAtTime(4, ctx.currentTime)
        this.compressorNode.ratio.setValueAtTime(16, ctx.currentTime)
        this.compressorNode.attack.setValueAtTime(0.002, ctx.currentTime)
        this.compressorNode.release.setValueAtTime(0.08, ctx.currentTime)

        this.oscillator.connect(this.preGainNode)
        this.harmonicOscillator.connect(this.preGainNode)
        this.preGainNode.connect(this.filterNode)
        this.filterNode.connect(this.compressorNode)
        this.compressorNode.connect(this.gainNode)
        this.gainNode.connect(ctx.destination)
      } else {
        this.oscillator.connect(this.gainNode)
        this.harmonicOscillator.connect(this.gainNode)
        this.gainNode.connect(ctx.destination)
      }

      this.oscillator.start()
      this.harmonicOscillator.start()
      this.isPlaying = true

      // Urgent rapid sweep across mobile speaker peak sensitivity (900Hz–2300Hz & 1650Hz–3100Hz)
      let goingUp = true
      const cycleDurationSec = 0.42
      const cycleFrequency = () => {
        if (!this.isPlaying || !this.oscillator || !this.audioCtx) return

        const now = this.audioCtx.currentTime
        const primaryTarget = goingUp ? 2300 : 900
        const harmonicTarget = goingUp ? 3100 : 1650

        this.oscillator.frequency.cancelScheduledValues(now)
        this.oscillator.frequency.linearRampToValueAtTime(primaryTarget, now + cycleDurationSec)

        if (this.harmonicOscillator) {
          this.harmonicOscillator.frequency.cancelScheduledValues(now)
          this.harmonicOscillator.frequency.linearRampToValueAtTime(
            harmonicTarget,
            now + cycleDurationSec
          )
        }

        goingUp = !goingUp
      }

      cycleFrequency()
      this.sirenTimer = window.setInterval(cycleFrequency, 420)

      return true
    } catch (e) {
      console.error('Failed to start siren via Web Audio API', e)
      this.stop()
      return false
    }
  }

  /**
   * Stops the siren and disconnects all audio nodes
   */
  static stop(): void {
    if (this.sirenTimer !== null) {
      clearInterval(this.sirenTimer)
      this.sirenTimer = null
    }

    for (const osc of [this.oscillator, this.harmonicOscillator]) {
      if (osc) {
        try {
          osc.stop()
          osc.disconnect()
        } catch {
          // Ignore if already stopped
        }
      }
    }
    this.oscillator = null
    this.harmonicOscillator = null

    for (const node of [this.preGainNode, this.filterNode, this.compressorNode, this.gainNode]) {
      if (node) {
        try {
          node.disconnect()
        } catch {
          // Ignore
        }
      }
    }
    this.preGainNode = null
    this.filterNode = null
    this.compressorNode = null
    this.gainNode = null

    this.isPlaying = false
  }
}
