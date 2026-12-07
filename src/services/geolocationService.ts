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

  private static getLowAccuracyPosition(timeoutMs = 5000): Promise<GeolocationPosition | null> {
    if (typeof window === 'undefined' || !navigator.geolocation) {
      return Promise.resolve(null)
    }
    return new Promise((resolve) => {
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve(pos),
        () => resolve(null),
        {
          enableHighAccuracy: false,
          timeout: timeoutMs,
          maximumAge: 10000,
        }
      )
    })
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
   * Acquire the most accurate fresh mobile GPS coordinates within timeoutMs.
   * Uses watchPosition with maximumAge: 0 so coarse cell/Wi-Fi fixes refine to exact GPS,
   * and falls back to network positioning or cached coordinates without blocking SOS.
   */
  static async getCurrentLocation(timeoutMs = 12000): Promise<GeolocationResult> {
    if (typeof window === 'undefined' || !navigator.geolocation) {
      return this.buildCachedFallback('Geolocation is not supported by your browser.')
    }

    if (window.isSecureContext === false) {
      return this.buildCachedFallback('Exact mobile GPS requires a secure HTTPS connection.')
    }

    // Use watchPosition to let mobile GPS hardware warm up and refine beyond coarse cell fixes
    if (typeof navigator.geolocation.watchPosition === 'function') {
      let bestRecord: LocationRecord | null = null
      let settled = false
      let watchId: number | undefined
      let timerId: ReturnType<typeof setTimeout> | undefined

      const cleanup = () => {
        if (timerId !== undefined) {
          clearTimeout(timerId)
          timerId = undefined
        }
        if (watchId !== undefined && typeof navigator.geolocation.clearWatch === 'function') {
          navigator.geolocation.clearWatch(watchId)
          watchId = undefined
        }
      }

      const watchResult = await new Promise<GeolocationResult | 'fallback_get_current'>((resolve) => {
        const finishWithBestOrFallback = async (errorMsg?: string) => {
          if (settled) return
          settled = true
          cleanup()

          if (bestRecord) {
            StorageService.saveLastLocation(bestRecord)
            resolve({ location: bestRecord, isCached: false })
            return
          }

          const fallbackPos = await this.getLowAccuracyPosition(4500)
          if (fallbackPos) {
            const fallbackRecord = this.toLocationRecord(fallbackPos)
            StorageService.saveLastLocation(fallbackRecord)
            resolve({ location: fallbackRecord, isCached: false })
            return
          }

          resolve(this.buildCachedFallback(errorMsg))
        }

        timerId = setTimeout(() => {
          void finishWithBestOrFallback('GPS signal timed out. Move near a window or outdoors and tap Refresh GPS.')
        }, timeoutMs)

        try {
          watchId = navigator.geolocation.watchPosition(
            (pos) => {
              if (settled) return
              const candidate = this.toLocationRecord(pos)
              if (this.isBetterLocation(candidate, bestRecord)) {
                bestRecord = candidate
                StorageService.saveLastLocation(bestRecord)
              }
              if (bestRecord && bestRecord.accuracy <= this.HIGH_ACCURACY_TARGET_METERS) {
                settled = true
                cleanup()
                resolve({ location: bestRecord, isCached: false })
              }
            },
            (err) => {
              if (settled) return
              const { message, isPermissionDenied } = this.parseGeoError(err)
              if (isPermissionDenied) {
                settled = true
                cleanup()
                resolve(this.buildCachedFallback(message))
                return
              }
              if (err.code === 2) {
                void finishWithBestOrFallback(message)
              }
              // On TIMEOUT (code 3) while timer still has budget, let watch continue;
              // if bestRecord already exists, finishWithBestOrFallback will resolve with it on timer.
            },
            {
              enableHighAccuracy: true,
              timeout: timeoutMs,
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
        }
      })

      if (watchResult !== 'fallback_get_current') {
        return watchResult
      }
    }

    // Fallback to single high-accuracy getCurrentPosition (e.g. if watchPosition unavailable)
    try {
      const pos = await new Promise<GeolocationPosition>((resolve, reject) => {
        navigator.geolocation.getCurrentPosition(
          resolve,
          reject,
          {
            enableHighAccuracy: true,
            timeout: timeoutMs,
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
        const fallbackPos = await this.getLowAccuracyPosition(4500)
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
   * Continuously watches mobile GPS and emits increasingly accurate coordinates.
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
    let triedLowAccuracyFallback = false
    let watchId: number | undefined
    const timeoutMs = options.timeoutMs ?? 15000

    watchId = navigator.geolocation.watchPosition(
      (pos) => {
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
      },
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

        if (!bestRecord && !triedLowAccuracyFallback) {
          triedLowAccuracyFallback = true
          void this.getLowAccuracyPosition(5000).then((fallbackPos) => {
            if (isStopped || bestRecord) return
            if (fallbackPos) {
              bestRecord = this.toLocationRecord(fallbackPos)
              StorageService.saveLastLocation(bestRecord)
              onUpdate({
                location: bestRecord,
                isCached: false,
              })
            } else {
              onUpdate(this.buildCachedFallback(message))
            }
          })
        } else if (!bestRecord) {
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
