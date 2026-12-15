import { FRONTEND_BUILD_QUERY } from '../../../src/shared/frontend-build'

const BUILD_ID_PATTERN = /^[\w-]+$/
const NETWORK_SUFFIX = '.html'
// The build ID lives in the <head> meta, inside the first 400 bytes of the
// document. Asking for a slice keeps the check at ~2 KB instead of the whole
// 33 KB document on every foreground, socket-open and five-minute poll.
const BUILD_CHECK_RANGE = 'bytes=0-2047'
let attemptedBuildId: string | undefined
let inFlightCheck: Promise<void> | undefined

export function readFrontendBuildId(): string | undefined {
  const id = document.querySelector<HTMLMetaElement>('meta[name="lumiverse-build-id"]')?.content
  return id && BUILD_ID_PATTERN.test(id) ? id : undefined
}

/** Strip the cache-busting parameter before the router reads the location. */
export function restoreFrontendUpdateUrl(): void {
  const url = new URL(window.location.href)
  const attempt = url.searchParams.get(FRONTEND_BUILD_QUERY)
  if (!attempt?.endsWith(NETWORK_SUFFIX)) return

  attemptedBuildId = attempt.slice(0, -NETWORK_SUFFIX.length)
  url.searchParams.delete(FRONTEND_BUILD_QUERY)
  window.history.replaceState(window.history.state, '', url)
}

export function checkFrontendBuild(currentBuildId: string, signal: AbortSignal): Promise<void> {
  // Focus, socket-open and the poll timer all fire close together on boot.
  if (!inFlightCheck) {
    inFlightCheck = performBuildCheck(currentBuildId, signal).finally(() => {
      inFlightCheck = undefined
    })
  }
  return inFlightCheck
}

async function performBuildCheck(currentBuildId: string, signal: AbortSignal): Promise<void> {
  // The network URL cannot match the precached index.html. For navigations,
  // the .html suffix also bypasses the SPA fallback in existing workers,
  // whose extension denylist matches pathname plus search.
  const response = await fetch(`/index.html?${FRONTEND_BUILD_QUERY}=check${NETWORK_SUFFIX}`, {
    cache: 'no-store',
    signal,
    headers: { Range: BUILD_CHECK_RANGE },
  })
  if (response.status >= 500) throw new Error(`Frontend build check failed (${response.status})`)
  if (!response.ok || !response.headers.get('Content-Type')?.includes('text/html')) return

  const html = await response.text()
  const buildId = html.match(/<meta\s+name=["']lumiverse-build-id["']\s+content=["']([\w-]+)["']/i)?.[1]
  if (signal.aborted || !buildId || buildId === currentBuildId || buildId === attemptedBuildId) return

  // Preserve the route and reuse the build ID as a reload guard if a proxy
  // serves the old page at the versioned URL.
  const url = new URL(window.location.href)
  url.searchParams.set(FRONTEND_BUILD_QUERY, `${buildId}${NETWORK_SUFFIX}`)
  attemptedBuildId = buildId
  window.location.replace(url)
}
