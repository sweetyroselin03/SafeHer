import { LocationRecord } from '../types'
import { StorageService } from './storageService'

export interface GeolocationResult {
  location: LocationRecord | null
  error?: string
  isCached: boolean
  cachedAgeDescription?: string
}

export class GeolocationService {
  static readonly HIGH_ACCURACY_TARGET_METERS = 25
  static readonly MAX_RELIABLE_CACHE_AGE_MS = 2 * 60 * 60 * 1000 // 2 hours

  static isCacheStale(location: LocationRecord | null, maxAgeMs = this.MAX_RELIABLE_CACHE_AGE_MS): boolean {
    if (!location) return true
    return Date.now() - location.timestamp > maxAgeMs
  }

  private static toLocationRecord(pos: GeolocationPosition): LocationRecord {
    return {
      latitude: pos.coords.latitude,
      longitude: pos.coords.longitude,
      accuracy: Math.round(pos.coords.accuracy),
      timestamp: pos.timestamp || Date.now(),
      source: 'fresh',
    }
  }

  private static isBetterLocation(candidate: LocationRecord, current: LocationRecord | null): boolean {
    if (!current) return true
    if (candidate.accuracy <= current.accuracy) return true
    // Keep updating coordinates if user is moving while maintaining an exact GPS lock
    if (
      candidate.accuracy <= this.HIGH_ACCURACY_TARGET_METERS &&
      candidate.timestamp >= current.timestamp
    ) {
      return true
    }
    // Replace stale fix (>15s older) even if accuracy slightly fluctuates
    if (candidate.timestamp - current.timestamp > 15000) return true
    return false
  }

  private static parseGeoError(err: unknown): { message: string; isPermissionDenied: boolean } {
    if (err && typeof err === 'object' && 'code' in err) {
      const geoError = err as GeolocationPositionError
      if (geoError.code === 1) {
        return {
          message: 'Location permission was denied. Allow location access in browser settings and enable device GPS.',
          isPermissionDenied: true,
        }
      }
      if (geoError.code === 2) {
        return {
          message: 'Location unavailable. Please turn on your mobile GPS / Location Services and try again.',
          isPermissionDenied: false,
        }
      }
      if (geoError.code === 3) {
        return {
          message: 'GPS signal timed out. Move near a window or outdoors and tap Refresh GPS.',
          isPermissionDenied: false,
        }
      }
    }
    return {
      message: 'Unable to determine GPS location.',
      isPermissionDenied: false,
    }
  }

  private static getLowAccuracyPosition(timeoutMs = 6000): Promise<{ pos: GeolocationPosition | null; error?: unknown }> {
    if (typeof window === 'undefined' || !navigator.geolocation) {
      return Promise.resolve({ pos: null })
    }
    return new Promise((resolve) => {
      try {
        navigator.geolocation.getCurrentPosition(
          (pos) => resolve({ pos }),
          (err) => resolve({ pos: null, error: err }),
          {
            enableHighAccuracy: false,
            timeout: timeoutMs,
            maximumAge: 5000,
          }
        )
      } catch (err) {
        resolve({ pos: null, error: err })
      }
    })
  }

  private static async getEffectiveTimeout(requestedTimeoutMs: number): Promise<number> {
    if (typeof navigator !== 'undefined' && navigator.permissions?.query) {
      try {
        const status = await navigator.permissions.query({ name: 'geolocation' as PermissionName })
        if (status.state === 'prompt') {
          // Give the user enough time to tap "Allow" on the mobile permission prompt
          return Math.max(requestedTimeoutMs, 20000)
        }
      } catch {
        // Permissions API unsupported on some browsers (e.g. older iOS Safari)
      }
    }
    return requestedTimeoutMs
  }

  private static buildCachedFallback(error?: string): GeolocationResult {
    const cached = this.getCachedLocation()
    return {
      location: cached,
      isCached: true,
      cachedAgeDescription: cached ? this.formatLocationAge(cached.timestamp) : undefined,
      error,
    }
  }

  /**
   * Acquire the most accurate fresh mobile location within timeoutMs.
   * Races high-accuracy satellite GPS (`watchPosition`) in parallel with
   * fast Wi-Fi/cell positioning (`enableHighAccuracy: false`) so indoor mobile
   * devices immediately get their present location and refine to exact GPS.
   */
  static async getCurrentLocation(timeoutMs = 12000): Promise<GeolocationResult> {
    if (typeof window === 'undefined' || !navigator.geolocation) {
      return this.buildCachedFallback('Geolocation is not supported by your browser.')
    }

    if (window.isSecureContext === false) {
      return this.buildCachedFallback('Exact mobile GPS requires a secure HTTPS connection.')
    }

    const effectiveTimeout = await this.getEffectiveTimeout(timeoutMs)

    if (typeof navigator.geolocation.watchPosition === 'function') {
      let bestRecord: LocationRecord | null = null
      let settled = false
      let watchId: number | undefined
      let mainTimerId: ReturnType<typeof setTimeout> | undefined
      let refineTimerId: ReturnType<typeof setTimeout> | undefined
      let lastErrorMsg: string | undefined

      const cleanup = () => {
        if (mainTimerId !== undefined) {
          clearTimeout(mainTimerId)
          mainTimerId = undefined
        }
        if (refineTimerId !== undefined) {
          clearTimeout(refineTimerId)
          refineTimerId = undefined
        }
        if (watchId !== undefined && typeof navigator.geolocation.clearWatch === 'function') {
          navigator.geolocation.clearWatch(watchId)
          watchId = undefined
        }
      }

      const watchResult = await new Promise<GeolocationResult | 'fallback_get_current'>((resolve) => {
        const finishNow = (errorMsg?: string) => {
          if (settled) return
          settled = true
          cleanup()

          if (bestRecord) {
            StorageService.saveLastLocation(bestRecord)
            resolve({ location: bestRecord, isCached: false })
            return
          }

          resolve(this.buildCachedFallback(errorMsg || lastErrorMsg))
        }

        const recordCandidate = (pos: GeolocationPosition, isFromNetworkFallback = false) => {
          if (settled) return
          const candidate = this.toLocationRecord(pos)
          if (this.isBetterLocation(candidate, bestRecord)) {
            bestRecord = candidate
            StorageService.saveLastLocation(bestRecord)
          }

          if (bestRecord && bestRecord.accuracy <= this.HIGH_ACCURACY_TARGET_METERS) {
            finishNow()
            return
          }

          // If we got a fast network/coarse fix, wait briefly for satellite GPS refinement
          // before resolving with the fresh present location
          if (bestRecord && refineTimerId === undefined) {
            const graceMs = isFromNetworkFallback ? Math.min(3500, effectiveTimeout) : Math.min(4000, effectiveTimeout)
            refineTimerId = setTimeout(() => {
              finishNow()
            }, graceMs)
          }
        }

        mainTimerId = setTimeout(() => {
          finishNow('GPS signal timed out. Move near a window or outdoors and tap Refresh GPS.')
        }, effectiveTimeout)

        try {
          watchId = navigator.geolocation.watchPosition(
            (pos) => recordCandidate(pos, false),
            (err) => {
              if (settled) return
              const { message, isPermissionDenied } = this.parseGeoError(err)
              lastErrorMsg = message
              if (isPermissionDenied) {
                settled = true
                cleanup()
                resolve(this.buildCachedFallback(message))
                return
              }
              if (err.code === 2 && bestRecord) {
                finishNow()
              }
            },
            {
              enableHighAccuracy: true,
              timeout: effectiveTimeout,
              maximumAge: 0,
            }
          )
        } catch {
          settled = true
          cleanup()
          resolve('fallback_get_current')
          return
        }

        // Handle unconfigured/non-numeric mock environments gracefully
        if (typeof watchId !== 'number' && !settled) {
          settled = true
          cleanup()
          resolve('fallback_get_current')
          return
        }

        // Start fast Wi-Fi/cell fallback in parallel so indoor mobile users get a present fix quickly
        void this.getLowAccuracyPosition(Math.min(effectiveTimeout, 7000)).then(({ pos, error }) => {
          if (settled) return
          if (pos) {
            recordCandidate(pos, true)
          } else if (error) {
            const parsed = this.parseGeoError(error)
            if (parsed.isPermissionDenied) {
              settled = true
              cleanup()
              resolve(this.buildCachedFallback(parsed.message))
            }
          }
        })
      })

      if (watchResult !== 'fallback_get_current') {
        return watchResult
      }
    }

    // Fallback when watchPosition is unavailable (e.g. unconfigured test mock)
    try {
      const pos = await new Promise<GeolocationPosition>((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(
          resolve,
          reject,
          {
            enableHighAccuracy: true,
            timeout: effectiveTimeout,
            maximumAge: 0,
          }
        )
      })

      const locationRecord = this.toLocationRecord(pos)
      StorageService.saveLastLocation(locationRecord)

      return {
        location: locationRecord,
        isCached: false,
      }
    } catch (err: unknown) {
      const { message, isPermissionDenied } = this.parseGeoError(err)
      if (!isPermissionDenied) {
        const { pos: fallbackPos } = await this.getLowAccuracyPosition(5000)
        if (fallbackPos) {
          const fallbackRecord = this.toLocationRecord(fallbackPos)
          StorageService.saveLastLocation(fallbackRecord)
          return {
            location: fallbackRecord,
            isCached: false,
          }
        }
      }

      return this.buildCachedFallback(message)
    }
  }

  /**
   * Continuously watches mobile GPS and runs a parallel fast Wi-Fi/cell lookup
   * so present coordinates appear immediately and refine to exact GPS.
   * Returns a stop/cleanup function.
   */
  static watchLocation(
    onUpdate: (result: GeolocationResult) => void,
    options: { timeoutMs?: number } = {}
  ): () => void {
    if (typeof window === 'undefined' || !navigator.geolocation) {
      onUpdate(this.buildCachedFallback('Geolocation is not supported by your browser.'))
      return () => {}
    }

    if (window.isSecureContext === false) {
      onUpdate(this.buildCachedFallback('Exact mobile GPS requires a secure HTTPS connection.'))
      return () => {}
    }

    if (typeof navigator.geolocation.watchPosition !== 'function') {
      void this.getCurrentLocation(options.timeoutMs ?? 12000).then(onUpdate)
      return () => {}
    }

    let isStopped = false
    let bestRecord: LocationRecord | null = null
    let watchId: number | undefined
    const timeoutMs = options.timeoutMs ?? 15000

    const emitIfBetter = (pos: GeolocationPosition) => {
      if (isStopped) return
      const candidate = this.toLocationRecord(pos)
      if (this.isBetterLocation(candidate, bestRecord)) {
        bestRecord = candidate
        StorageService.saveLastLocation(bestRecord)
        onUpdate({
          location: bestRecord,
          isCached: false,
        })
      }
    }

    watchId = navigator.geolocation.watchPosition(
      emitIfBetter,
      (err) => {
        if (isStopped) return
        const { message, isPermissionDenied } = this.parseGeoError(err)

        if (isPermissionDenied) {
          isStopped = true
          if (typeof watchId === 'number' && typeof navigator.geolocation.clearWatch === 'function') {
            navigator.geolocation.clearWatch(watchId)
          }
          onUpdate(this.buildCachedFallback(message))
          return
        }

        if (!bestRecord) {
          onUpdate(this.buildCachedFallback(message))
        }
      },
      {
        enableHighAccuracy: true,
        timeout: timeoutMs,
        maximumAge: 0,
      }
    )

    // In test environments where watchPosition is an unconfigured mock, trigger getCurrentLocation
    if (typeof watchId !== 'number') {
      void this.getCurrentLocation(timeoutMs).then((res) => {
        if (!isStopped) onUpdate(res)
      })
      return () => {
        isStopped = true
      }
    }

    // Parallel fast Wi-Fi/cell lookup so indoor mobile users immediately get present coordinates
    void this.getLowAccuracyPosition(7000).then(({ pos, error }) => {
      if (isStopped) return
      if (pos) {
        emitIfBetter(pos)
      } else if (error && !bestRecord) {
        const parsed = this.parseGeoError(error)
        if (parsed.isPermissionDenied) {
          isStopped = true
          if (typeof watchId === 'number' && typeof navigator.geolocation.clearWatch === 'function') {
            navigator.geolocation.clearWatch(watchId)
          }
          onUpdate(this.buildCachedFallback(parsed.message))
        }
      }
    })

    return () => {
      isStopped = true
      if (typeof watchId === 'number' && typeof navigator.geolocation.clearWatch === 'function') {
        navigator.geolocation.clearWatch(watchId)
      }
    }
  }

  static getCachedLocation(): LocationRecord | null {
    const cached = StorageService.getLastLocation()
    if (!cached) return null
    return {
      ...cached,
      source: 'cached',
    }
  }

  static formatLocationAge(timestamp: number): string {
    const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000))
    if (diffSec < 60) return `${diffSec} seconds ago`
    const diffMin = Math.floor(diffSec / 60)
    if (diffMin < 60) return `${diffMin} min${diffMin > 1 ? 's' : ''} ago`
    const diffHours = Math.floor(diffMin / 60)
    if (diffHours < 24) return `${diffHours} hour${diffHours > 1 ? 's' : ''} ago`
    const diffDays = Math.floor(diffHours / 24)
    return `${diffDays} day${diffDays > 1 ? 's' : ''} ago`
  }

  static getGoogleMapsUrl(lat: number, lon: number): string {
    return `https://www.google.com/maps?q=${lat.toFixed(6)},${lon.toFixed(6)}`
  }
}
