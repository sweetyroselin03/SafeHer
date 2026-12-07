import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { GeolocationService } from '../services/geolocationService'
import { StorageService } from '../services/storageService'

describe('GeolocationService', () => {
  beforeEach(() => {
    localStorage.clear()
    vi.resetAllMocks()
    vi.useRealTimers()
    Object.defineProperty(window, 'isSecureContext', {
      value: true,
      configurable: true,
    })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('formats location age correctly', () => {
    const now = Date.now()
    expect(GeolocationService.formatLocationAge(now - 15000)).toBe('15 seconds ago')
    expect(GeolocationService.formatLocationAge(now - 180000)).toBe('3 mins ago')
    expect(GeolocationService.formatLocationAge(now - 7200000)).toBe('2 hours ago')
    expect(GeolocationService.formatLocationAge(now - 86400000)).toBe('1 day ago')
  })

  it('generates standard Google Maps coordinate links', () => {
    const url = GeolocationService.getGoogleMapsUrl(28.6139, 77.2090)
    expect(url).toBe('https://www.google.com/maps?q=28.613900,77.209000')
  })

  it('persists and retrieves cached location records', () => {
    StorageService.saveLastLocation({
      latitude: 19.0760,
      longitude: 72.8777,
      accuracy: 20,
      timestamp: Date.now() - 60000,
      source: 'fresh',
    })

    const cached = GeolocationService.getCachedLocation()
    expect(cached).toBeDefined()
    expect(cached?.latitude).toBe(19.0760)
    expect(cached?.source).toBe('cached')
  })

  it('refines from coarse cell fix to exact GPS fix using maximumAge 0', async () => {
    const watchMock = navigator.geolocation.watchPosition as ReturnType<typeof vi.fn>
    const clearWatchMock = navigator.geolocation.clearWatch as ReturnType<typeof vi.fn>

    watchMock.mockImplementation((success: PositionCallback, _err?: PositionErrorCallback, options?: PositionOptions) => {
      expect(options?.enableHighAccuracy).toBe(true)
      expect(options?.maximumAge).toBe(0)

      setTimeout(() => {
        success({
          coords: {
            latitude: 12.97,
            longitude: 77.59,
            accuracy: 450,
            altitude: null,
            altitudeAccuracy: null,
            heading: null,
            speed: null,
            toJSON: () => ({}),
          },
          timestamp: Date.now(),
          toJSON: () => ({}),
        } as GeolocationPosition)
      }, 5)

      setTimeout(() => {
        success({
          coords: {
            latitude: 12.971612,
            longitude: 77.594563,
            accuracy: 8,
            altitude: null,
            altitudeAccuracy: null,
            heading: null,
            speed: null,
            toJSON: () => ({}),
          },
          timestamp: Date.now(),
          toJSON: () => ({}),
        } as GeolocationPosition)
      }, 15)

      return 42
    })

    const result = await GeolocationService.getCurrentLocation(2000)
    expect(result.isCached).toBe(false)
    expect(result.location?.latitude).toBeCloseTo(12.971612, 6)
    expect(result.location?.longitude).toBeCloseTo(77.594563, 6)
    expect(result.location?.accuracy).toBe(8)
    expect(clearWatchMock).toHaveBeenCalledWith(42)
  })

  it('falls back to low-accuracy positioning when high-accuracy sensors fail indoors', async () => {
    const watchMock = navigator.geolocation.watchPosition as ReturnType<typeof vi.fn>
    const getCurrMock = navigator.geolocation.getCurrentPosition as ReturnType<typeof vi.fn>

    watchMock.mockImplementation((_success: PositionCallback, error?: PositionErrorCallback) => {
      setTimeout(() => {
        error?.({
          code: 2,
          message: 'Position unavailable',
          PERMISSION_DENIED: 1,
          POSITION_UNAVAILABLE: 2,
          TIMEOUT: 3,
        } as GeolocationPositionError)
      }, 5)
      return 7
    })

    getCurrMock.mockImplementation((success: PositionCallback) => {
      success({
        coords: {
          latitude: 19.07609,
          longitude: 72.877426,
          accuracy: 85,
          altitude: null,
          altitudeAccuracy: null,
          heading: null,
          speed: null,
          toJSON: () => ({}),
        },
        timestamp: Date.now(),
        toJSON: () => ({}),
      } as GeolocationPosition)
    })

    const result = await GeolocationService.getCurrentLocation(2000)
    expect(result.isCached).toBe(false)
    expect(result.location?.latitude).toBeCloseTo(19.07609, 5)
    expect(result.location?.accuracy).toBe(85)
  })

  it('returns cached location with permission guidance when permission is denied', async () => {
    StorageService.saveLastLocation({
      latitude: 28.6139,
      longitude: 77.209,
      accuracy: 15,
      timestamp: Date.now() - 120000,
      source: 'fresh',
    })

    const watchMock = navigator.geolocation.watchPosition as ReturnType<typeof vi.fn>
    const getCurrMock = navigator.geolocation.getCurrentPosition as ReturnType<typeof vi.fn>
    const deniedErr = {
      code: 1,
      message: 'User denied Geolocation',
      PERMISSION_DENIED: 1,
      POSITION_UNAVAILABLE: 2,
      TIMEOUT: 3,
    } as GeolocationPositionError

    watchMock.mockImplementation((_success: PositionCallback, error?: PositionErrorCallback) => {
      setTimeout(() => {
        error?.(deniedErr)
      }, 5)
      return 9
    })
    getCurrMock.mockImplementation((_success: PositionCallback, error?: PositionErrorCallback) => {
      error?.(deniedErr)
    })

    const result = await GeolocationService.getCurrentLocation(2000)
    expect(result.isCached).toBe(true)
    expect(result.location?.latitude).toBe(28.6139)
    expect(result.error).toContain('Location permission was denied')
  })

  it('watches live location and prevents coarse bounce from overwriting exact GPS lock', () => {
    const watchMock = navigator.geolocation.watchPosition as ReturnType<typeof vi.fn>
    const clearWatchMock = navigator.geolocation.clearWatch as ReturnType<typeof vi.fn>
    let successCb: PositionCallback | null = null

    watchMock.mockImplementation((success: PositionCallback) => {
      successCb = success
      return 101
    })

    const updates: number[] = []
    const stop = GeolocationService.watchLocation((res) => {
      if (res.location) updates.push(res.location.accuracy)
    })

    const now = Date.now()
    successCb!({
      coords: { latitude: 12.97, longitude: 77.59, accuracy: 200 },
      timestamp: now,
    } as GeolocationPosition)
    successCb!({
      coords: { latitude: 12.9716, longitude: 77.5946, accuracy: 9 },
      timestamp: now + 1000,
    } as GeolocationPosition)
    // Coarse bounce should be ignored
    successCb!({
      coords: { latitude: 12.98, longitude: 77.6, accuracy: 600 },
      timestamp: now + 2000,
    } as GeolocationPosition)

    expect(updates).toEqual([200, 9])

    stop()
    expect(clearWatchMock).toHaveBeenCalledWith(101)
  })

  it('acquires present indoor location immediately via parallel Wi-Fi/cell fallback when GPS watch stalls', async () => {
    const watchMock = navigator.geolocation.watchPosition as ReturnType<typeof vi.fn>
    const getCurrMock = navigator.geolocation.getCurrentPosition as ReturnType<typeof vi.fn>

    // Simulate GPS watch never firing (indoors)
    watchMock.mockImplementation(() => 55)

    // Parallel network fix fires quickly
    getCurrMock.mockImplementation((success: PositionCallback) => {
      success({
        coords: {
          latitude: 13.08268,
          longitude: 80.270718,
          accuracy: 45,
          altitude: null,
          altitudeAccuracy: null,
          heading: null,
          speed: null,
          toJSON: () => ({}),
        },
        timestamp: Date.now(),
        toJSON: () => ({}),
      } as GeolocationPosition)
    })

    const result = await GeolocationService.getCurrentLocation(300)
    expect(result.isCached).toBe(false)
    expect(result.location?.latitude).toBeCloseTo(13.08268, 5)
    expect(result.location?.accuracy).toBe(45)
  })

  it('identifies multi-day-old cached locations as stale', () => {
    const sixteenDaysAgo = Date.now() - 16 * 24 * 60 * 60 * 1000
    expect(
      GeolocationService.isCacheStale({
        latitude: 13.026128,
        longitude: 80.01679,
        accuracy: 20,
        timestamp: sixteenDaysAgo,
        source: 'cached',
      })
    ).toBe(true)

    expect(
      GeolocationService.isCacheStale({
        latitude: 13.08268,
        longitude: 80.270718,
        accuracy: 20,
        timestamp: Date.now() - 5 * 60 * 1000,
        source: 'cached',
      })
    ).toBe(false)
  })
})
