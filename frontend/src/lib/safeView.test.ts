import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { JSDOM } from 'jsdom'

const dom = new JSDOM('<!doctype html><html><head><title>Sunday chat</title></head><body></body></html>', {
  url: 'http://localhost/',
})
const domWindow = dom.window

Object.assign(globalThis, {
  window: domWindow,
  document: domWindow.document,
  localStorage: domWindow.localStorage,
  MutationObserver: domWindow.MutationObserver,
  HTMLElement: domWindow.HTMLElement,
  KeyboardEvent: domWindow.KeyboardEvent,
})

const {
  SAFE_VIEW_STRENGTH_DEFAULT,
  SAFE_VIEW_STRENGTH_MAX,
  SAFE_VIEW_STRENGTH_MIN,
  getSafeViewStrength,
  parseSafeViewQuery,
  isSafeViewEnabled,
  setSafeViewEnabled,
  setSafeViewStrength,
  subscribeSafeView,
  toggleSafeView,
} = await import('./safeView')

beforeEach(() => {
  domWindow.localStorage.clear()
  document.documentElement.removeAttribute('data-safe-view')
  document.title = 'Sunday chat'
  setSafeViewEnabled(false)
})

afterEach(() => {
  setSafeViewEnabled(false)
})

describe('parseSafeViewQuery', () => {
  test('treats every conventional truthy value as on', () => {
    for (const value of ['yes', 'true', '1', 'on', 'YES']) {
      expect(parseSafeViewQuery(`?safe=${value}`)).toBe(true)
    }
  })

  test('treats explicit negatives as off', () => {
    for (const value of ['no', 'false', '0', 'off']) {
      expect(parseSafeViewQuery(`?safe=${value}`)).toBe(false)
    }
  })

  test('returns null when the parameter is absent, so the stored preference wins', () => {
    expect(parseSafeViewQuery('')).toBeNull()
    expect(parseSafeViewQuery('?theme=dark')).toBeNull()
  })
})

describe('safe view state', () => {
  test('applies the root attribute and persists the choice', () => {
    setSafeViewEnabled(true)
    expect(isSafeViewEnabled()).toBe(true)
    expect(document.documentElement.hasAttribute('data-safe-view')).toBe(true)
    expect(domWindow.localStorage.getItem('lumiverse.safe-view')).toBe('1')

    setSafeViewEnabled(false)
    expect(document.documentElement.hasAttribute('data-safe-view')).toBe(false)
    expect(domWindow.localStorage.getItem('lumiverse.safe-view')).toBe('0')
  })

  test('toggling flips the mode', () => {
    toggleSafeView()
    expect(isSafeViewEnabled()).toBe(true)
    toggleSafeView()
    expect(isSafeViewEnabled()).toBe(false)
  })

  test('notifies subscribers on every real change and stays quiet otherwise', () => {
    let calls = 0
    const unsubscribe = subscribeSafeView(() => {
      calls += 1
    })
    setSafeViewEnabled(true)
    setSafeViewEnabled(true)
    setSafeViewEnabled(false)
    expect(calls).toBe(2)
    unsubscribe()
    setSafeViewEnabled(true)
    expect(calls).toBe(2)
  })

  test('clamps the text strength to the supported range and persists it', () => {
    expect(getSafeViewStrength()).toBe(SAFE_VIEW_STRENGTH_DEFAULT)

    setSafeViewStrength(18)
    expect(getSafeViewStrength()).toBe(18)
    expect(localStorage.getItem('lumiverse.safe-view-strength')).toBe('18')
    expect(document.documentElement.style.getPropertyValue('--safe-view-text-strength')).toBe('18%')

    setSafeViewStrength(999)
    expect(getSafeViewStrength()).toBe(SAFE_VIEW_STRENGTH_MAX)

    setSafeViewStrength(-5)
    expect(getSafeViewStrength()).toBe(SAFE_VIEW_STRENGTH_MIN)

    setSafeViewStrength(Number.NaN)
    expect(getSafeViewStrength()).toBe(SAFE_VIEW_STRENGTH_DEFAULT)
  })

  test('keeps the strength when the mode is toggled off and on', () => {
    setSafeViewStrength(20)
    setSafeViewEnabled(true)
    setSafeViewEnabled(false)
    setSafeViewEnabled(true)
    expect(getSafeViewStrength()).toBe(20)
    expect(document.documentElement.style.getPropertyValue('--safe-view-text-strength')).toBe('20%')
    setSafeViewStrength(SAFE_VIEW_STRENGTH_DEFAULT)
  })

  test('neutralises the tab title while the mode is on', async () => {
    setSafeViewEnabled(true)
    expect(document.title).toBe('Lumiverse')

    document.title = 'Ivy — Chapter 12'
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(document.title).toBe('Lumiverse')

    setSafeViewEnabled(false)
    expect(document.title).toBe('Sunday chat')
  })
})
