import { beforeEach, describe, expect, mock, test } from 'bun:test'

/**
 * The prefetch only earns its keep if a settled read can be handed to the
 * route change before it happens. These tests pin that contract: stage once,
 * keep the entry for the authoritative ChatView load, and never stage a stale
 * or mismatched read.
 */

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}
function defer<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const openCalls: { chatId: string; limit: number }[] = []
let nextOpen: Deferred<unknown> | null = null

mock.module('@/api/chats', () => ({
  chatsApi: {
    open: (chatId: string, limit: number) => {
      openCalls.push({ chatId, limit })
      if (!nextOpen) throw new Error('open called without a deferred response')
      return nextOpen.promise
    },
  },
  messagesApi: { list: async () => ({ data: [], total: 0, limit: 0, offset: 0 }) },
}))

const { prefetchChatOpen, stagePrefetchedChatOpen, takePrefetchedChatOpen, warmChatOpenPrefetch, clearChatOpenPrefetch } =
  await import('@/lib/chat-open-prefetch')
const { takeChatNavigationSnapshot, clearChatNavigationSnapshots } = await import('@/lib/chatNavigationSnapshot')

function payload(chatId: string) {
  return {
    chat: { id: chatId, name: `Chat ${chatId}`, character_id: 'char-1', metadata: {} },
    messages: { data: [{ id: 'm1' }], total: 1, limit: 50, offset: 0 },
    characters: [],
  }
}

describe('chat open prefetch', () => {
  beforeEach(() => {
    clearChatOpenPrefetch()
    clearChatNavigationSnapshots()
    openCalls.length = 0
    nextOpen = defer()
  })

  test('stages a settled read for the route change and keeps it for the real load', async () => {
    prefetchChatOpen('chat-a', 50)
    expect(openCalls).toEqual([{ chatId: 'chat-a', limit: 50 }])

    // Nothing is staged until the read settles.
    expect(stagePrefetchedChatOpen('chat-a', 50)).toBe(false)
    expect(takeChatNavigationSnapshot('chat-a')).toBeNull()

    nextOpen!.resolve(payload('chat-a'))
    await Bun.sleep(0)

    expect(stagePrefetchedChatOpen('chat-a', 50)).toBe(true)
    const staged = takeChatNavigationSnapshot('chat-a')
    expect(staged?.chat.id).toBe('chat-a')
    expect(staged?.messagePage.data).toHaveLength(1)

    // ChatView still consumes the same read, so a switch costs one request.
    const pending = takePrefetchedChatOpen('chat-a', 50)
    expect(pending).not.toBeNull()
    expect((await pending!).chat.id).toBe('chat-a')
    expect(openCalls).toHaveLength(1)
  })

  test('does not stage a read for a different page size', async () => {
    prefetchChatOpen('chat-b', 50)
    nextOpen!.resolve(payload('chat-b'))
    await Bun.sleep(0)

    expect(stagePrefetchedChatOpen('chat-b', 100)).toBe(false)
    expect(takeChatNavigationSnapshot('chat-b')).toBeNull()
  })

  test('deduplicates an in-flight read for the same chat and page size', () => {
    prefetchChatOpen('chat-c', 50)
    prefetchChatOpen('chat-c', 50)
    expect(openCalls).toHaveLength(1)
  })

  test('drops a failed read so navigation falls back to its own load', async () => {
    prefetchChatOpen('chat-d', 50)
    nextOpen!.reject(new Error('nope'))
    await Bun.sleep(0)

    expect(stagePrefetchedChatOpen('chat-d', 50)).toBe(false)
    expect(takePrefetchedChatOpen('chat-d', 50)).toBeNull()
  })
})

describe('mobile warm-up', () => {
  const browser = window as unknown as {
    navigator?: { connection?: unknown }
    requestIdleCallback?: unknown
    setTimeout?: unknown
  }
  let originalConnection: unknown
  let originalIdle: unknown

  beforeEach(() => {
    clearChatOpenPrefetch()
    clearChatNavigationSnapshots()
    openCalls.length = 0
    nextOpen = defer()
    originalConnection = browser.navigator?.connection
    originalIdle = browser.requestIdleCallback
    browser.requestIdleCallback = (run: () => void) => { run(); return 0 }
  })

  const restore = () => {
    if (browser.navigator) browser.navigator.connection = originalConnection as never
    browser.requestIdleCallback = originalIdle
  }

  test('warms at most two of the visible chats and skips empty ids', () => {
    try {
      if (browser.navigator) browser.navigator.connection = undefined
      warmChatOpenPrefetch(['a', null, 'b', 'c', undefined], 50)
      expect(openCalls.map((call) => call.chatId)).toEqual(['a', 'b'])
    } finally {
      restore()
    }
  })

  test('preloads nothing when the setting is off', () => {
    try {
      if (browser.navigator) browser.navigator.connection = undefined
      warmChatOpenPrefetch(['a', 'b', 'c'], 50, 0)
      expect(openCalls).toHaveLength(0)
    } finally {
      restore()
    }
  })

  test('clamps the requested count to the supported maximum', () => {
    try {
      if (browser.navigator) browser.navigator.connection = undefined
      warmChatOpenPrefetch(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'], 50, 99)
      expect(openCalls).toHaveLength(10)
    } finally {
      restore()
    }
  })

  test('skips warm-up entirely when the connection asks for Save-Data', () => {
    try {
      if (!browser.navigator) return
      browser.navigator.connection = { saveData: true }
      warmChatOpenPrefetch(['a', 'b'], 50)
      expect(openCalls).toHaveLength(0)
    } finally {
      restore()
    }
  })

  test('skips warm-up on a 2g connection', () => {
    try {
      if (!browser.navigator) return
      browser.navigator.connection = { saveData: false, effectiveType: '2g' }
      warmChatOpenPrefetch(['a', 'b'], 50)
      expect(openCalls).toHaveLength(0)
    } finally {
      restore()
    }
  })
})
