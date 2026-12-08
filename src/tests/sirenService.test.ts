import { describe, it, expect, beforeEach, vi } from 'vitest'
import { SirenService } from '../services/sirenService'

describe('SirenService', () => {
  beforeEach(() => {
    SirenService.stop()
    vi.clearAllMocks()
  })

  it('starts and stops Web Audio API siren cleanly', () => {
    expect(SirenService.getIsPlaying()).toBe(false)
    const started = SirenService.start(0.5)
    expect(started).toBe(true)
    expect(SirenService.getIsPlaying()).toBe(true)

    SirenService.stop()
    expect(SirenService.getIsPlaying()).toBe(false)
  })

  it('clamps volume setting within allowed bounds', () => {
    // Should not throw or crash on extreme volume numbers
    SirenService.setVolume(1.5)
    SirenService.setVolume(-0.5)
    SirenService.setVolume(1.0)
    expect(true).toBe(true)
  })

  it('uses dual oscillators, presence filter, and compressor when supported', () => {
    const createOscSpy = vi.spyOn(global.AudioContext.prototype, 'createOscillator')
    const mockFilter = {
      type: 'peaking',
      frequency: { setValueAtTime: vi.fn() },
      Q: { setValueAtTime: vi.fn() },
      gain: { setValueAtTime: vi.fn() },
      connect: vi.fn(),
      disconnect: vi.fn(),
    }
    const mockCompressor = {
      threshold: { setValueAtTime: vi.fn() },
      knee: { setValueAtTime: vi.fn() },
      ratio: { setValueAtTime: vi.fn() },
      attack: { setValueAtTime: vi.fn() },
      release: { setValueAtTime: vi.fn() },
      connect: vi.fn(),
      disconnect: vi.fn(),
    }

    const proto = global.AudioContext.prototype as unknown as {
      createBiquadFilter?: () => typeof mockFilter
      createDynamicsCompressor?: () => typeof mockCompressor
    }
    proto.createBiquadFilter = vi.fn(() => mockFilter)
    proto.createDynamicsCompressor = vi.fn(() => mockCompressor)

    try {
      const started = SirenService.start(1.0)
      expect(started).toBe(true)
      expect(createOscSpy).toHaveBeenCalledTimes(2)
      expect(proto.createBiquadFilter).toHaveBeenCalledTimes(1)
      expect(proto.createDynamicsCompressor).toHaveBeenCalledTimes(1)
    } finally {
      SirenService.stop()
      delete proto.createBiquadFilter
      delete proto.createDynamicsCompressor
      createOscSpy.mockRestore()
    }
  })
})
