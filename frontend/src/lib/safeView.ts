import { useSyncExternalStore } from 'react'

/**
 * Safe view: a device-local display mode for using Lumiverse around other
 * people. Content text is painted in a colour almost indistinguishable from
 * the page background, and media is replaced by the surface colour, so a
 * glance at the screen reads as an empty document. Controls, the composer,
 * and navigation stay legible, because the person using the app still has to
 * be able to drive it.
 *
 * This is a shoulder-surfing guard, not a security boundary: the content is
 * still in the DOM and the data still loads. It is deliberately device-local
 * so turning it on for a phone does not change the desktop.
 */

const STORAGE_KEY = 'lumiverse.safe-view'
const STRENGTH_KEY = 'lumiverse.safe-view-strength'
const ATTRIBUTE = 'data-safe-view'
const QUERY_KEY = 'safe'
const DISABLED_QUERY_VALUES = new Set(['0', 'false', 'no', 'off'])
const NEUTRAL_TITLE = 'Lumiverse'

export const SAFE_VIEW_STRENGTH_DEFAULT = 12
export const SAFE_VIEW_STRENGTH_MIN = 3
export const SAFE_VIEW_STRENGTH_MAX = 30

let enabled = false
let strength = SAFE_VIEW_STRENGTH_DEFAULT
let initialised = false
let observer: MutationObserver | null = null
let titleBeforeSafeView = NEUTRAL_TITLE
let faviconBeforeSafeView: string | null = null
let faviconElement: HTMLLinkElement | null = null

const subscribers = new Set<() => void>()

function notify(): void {
  for (const listener of subscribers) listener()
}

function readStored(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

function clampStrength(value: number): number {
  if (!Number.isFinite(value)) return SAFE_VIEW_STRENGTH_DEFAULT
  return Math.min(SAFE_VIEW_STRENGTH_MAX, Math.max(SAFE_VIEW_STRENGTH_MIN, Math.round(value)))
}

function readStoredStrength(): number {
  try {
    const raw = localStorage.getItem(STRENGTH_KEY)
    return raw === null ? SAFE_VIEW_STRENGTH_DEFAULT : clampStrength(Number(raw))
  } catch {
    return SAFE_VIEW_STRENGTH_DEFAULT
  }
}

/**
 * How much of the text colour is mixed back into the background, as a
 * percentage. Higher reads more clearly, lower looks blanker from a distance.
 */
function applyStrength(): void {
  if (typeof document === 'undefined') return
  document.documentElement.style.setProperty('--safe-view-text-strength', `${strength}%`)
}

function persist(next: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, next ? '1' : '0')
  } catch {
    // The mode still works for this page when storage is unavailable.
  }
}

/** Values that turn safe view on from `?safe=…`; anything else turns it off. */
export function parseSafeViewQuery(search: string): boolean | null {
  const value = new URLSearchParams(search).get(QUERY_KEY)
  if (value === null) return null
  return !DISABLED_QUERY_VALUES.has(value.trim().toLowerCase())
}

function swapFavicon(): void {
  if (typeof document === 'undefined') return
  if (!faviconElement) {
    faviconElement = document.querySelector<HTMLLinkElement>('link[rel~="icon"]')
  }
  if (!faviconElement) return
  if (faviconBeforeSafeView === null) faviconBeforeSafeView = faviconElement.href
  faviconElement.href =
    'data:image/svg+xml,' +
    encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="#8e8e93"/></svg>',
    )
}

function restoreFavicon(): void {
  if (faviconElement && faviconBeforeSafeView !== null) {
    faviconElement.href = faviconBeforeSafeView
  }
}

function keepTitleNeutral(): void {
  if (typeof document === 'undefined' || !enabled) return
  if (document.title !== NEUTRAL_TITLE) document.title = NEUTRAL_TITLE
}

function apply(next: boolean): void {
  enabled = next
  if (typeof document === 'undefined') return
  const root = document.documentElement
  if (next) {
    root.setAttribute(ATTRIBUTE, '')
    titleBeforeSafeView = document.title || NEUTRAL_TITLE
    keepTitleNeutral()
    swapFavicon()
    observer?.disconnect()
    observer = new MutationObserver(keepTitleNeutral)
    observer.observe(document.head, { childList: true, subtree: true, characterData: true })
  } else {
    root.removeAttribute(ATTRIBUTE)
    observer?.disconnect()
    observer = null
    if (document.title === NEUTRAL_TITLE) document.title = titleBeforeSafeView
    restoreFavicon()
  }
  notify()
}

export function isSafeViewEnabled(): boolean {
  return enabled
}

export function setSafeViewEnabled(next: boolean): void {
  if (enabled === next) return
  persist(next)
  apply(next)
}

export function toggleSafeView(): void {
  setSafeViewEnabled(!enabled)
}

export function getSafeViewStrength(): number {
  return strength
}

export function setSafeViewStrength(next: number): void {
  const clamped = clampStrength(next)
  if (clamped === strength) return
  strength = clamped
  try {
    localStorage.setItem(STRENGTH_KEY, String(clamped))
  } catch {
    // The mode still works for this page when storage is unavailable.
  }
  applyStrength()
  notify()
}

export function useSafeViewStrength(): number {
  return useSyncExternalStore(subscribeSafeView, getSafeViewStrength, getSafeViewStrength)
}

export function subscribeSafeView(listener: () => void): () => void {
  subscribers.add(listener)
  return () => {
    subscribers.delete(listener)
  }
}

export function useSafeView(): boolean {
  return useSyncExternalStore(subscribeSafeView, isSafeViewEnabled, isSafeViewEnabled)
}

function isToggleHotkey(event: KeyboardEvent): boolean {
  return (
    event.shiftKey &&
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    (event.key === '>' || event.key === '.' || event.code === 'Period')
  )
}

/**
 * Read `?safe=`, then apply the stored preference, set the root attribute, and
 * install the panic hotkey. Runs once before React mounts so the first paint
 * is already in the stored mode.
 */
export function installSafeView(): void {
  if (initialised || typeof window === 'undefined') return
  initialised = true

  strength = readStoredStrength()
  applyStrength()

  const fromQuery = parseSafeViewQuery(window.location.search)
  if (fromQuery !== null) {
    persist(fromQuery)
    apply(fromQuery)
    try {
      const url = new URL(window.location.href)
      url.searchParams.delete(QUERY_KEY)
      const next = url.pathname + (url.search ? url.search : '') + url.hash
      window.history.replaceState(window.history.state, '', next)
    } catch {
      // A malformed location still leaves safe view applied.
    }
  } else {
    apply(readStored())
  }

  window.addEventListener('keydown', (event) => {
    if (!isToggleHotkey(event)) return
    event.preventDefault()
    toggleSafeView()
  })

  window.addEventListener('storage', (event) => {
    if (event.key === STRENGTH_KEY) {
      const next = event.newValue === null ? SAFE_VIEW_STRENGTH_DEFAULT : clampStrength(Number(event.newValue))
      if (next !== strength) {
        strength = next
        applyStrength()
        notify()
      }
      return
    }
    if (event.key !== STORAGE_KEY) return
    const next = event.newValue === '1'
    if (next !== enabled) apply(next)
  })
}
