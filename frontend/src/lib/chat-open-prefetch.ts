import { chatsApi } from '@/api/chats'
import { stageChatNavigationSnapshot } from '@/lib/chatNavigationSnapshot'

/**
 * Speculative chat reads for intent-driven navigation.
 *
 * Opening a chat is a cold network read on every switch, so returning to a
 * conversation always costs a full round trip. Hovering or focusing a chat in
 * the library is a strong signal that a click is coming, which lets us start
 * the read while the pointer is still travelling.
 *
 * The window is deliberately short and the entry is consumed exactly once: a
 * snapshot that outlives a 15s TTL could show messages the server has since
 * changed. Failed reads are dropped so they can never replace a real load.
 */
const TTL_MS = 15_000
const MAX_ENTRIES = 6

export type OpenedChatPayload = Awaited<ReturnType<typeof chatsApi.open>>

interface PendingChatOpen {
  limit: number
  startedAt: number
  promise: Promise<OpenedChatPayload>
  /** Settled payload, so navigation can stage it synchronously before routing. */
  resolved: OpenedChatPayload | null
}

const pending = new Map<string, PendingChatOpen>()

function prune(now: number): void {
  for (const [chatId, entry] of pending) {
    if (now - entry.startedAt > TTL_MS) pending.delete(chatId)
  }
  while (pending.size > MAX_ENTRIES) {
    const oldest = pending.keys().next().value
    if (oldest === undefined) break
    pending.delete(oldest)
  }
}

export function prefetchChatOpen(chatId: string | null | undefined, limit: number): void {
  if (!chatId) return
  const now = Date.now()
  const existing = pending.get(chatId)
  if (existing && existing.limit === limit && now - existing.startedAt <= TTL_MS) return

  // Speculative work is best-effort: if the read cannot even be started, the
  // navigation that follows performs its own load.
  const start = chatsApi?.open
  if (typeof start !== 'function') return
  let promise: Promise<OpenedChatPayload>
  try {
    promise = start(chatId, limit)
  } catch {
    return
  }
  const entry: PendingChatOpen = { limit, startedAt: now, promise, resolved: null }
  pending.set(chatId, entry)
  promise.then((payload) => { entry.resolved = payload }, () => {})
  // A speculative read must never surface as a failed navigation later.
  entry.promise.catch(() => {
    if (pending.get(chatId) === entry) pending.delete(chatId)
  })
  prune(now)
}

/** Hands a fresh speculative read to the opener, at most once. */
export function takePrefetchedChatOpen(
  chatId: string,
  limit: number,
): Promise<OpenedChatPayload> | null {
  const entry = pending.get(chatId)
  if (!entry) return null
  pending.delete(chatId)
  if (entry.limit !== limit || Date.now() - entry.startedAt > TTL_MS) return null
  return entry.promise
}

/**
 * Hands an already-settled read to the navigation snapshot store so the route
 * change can hydrate the target chat atomically. ChatView's layout effect
 * consumes it in the same store write that resets the previous chat, which is
 * what removes the empty message list between two conversations.
 *
 * Returns false when nothing usable is ready; the caller navigates normally.
 */
export function stagePrefetchedChatOpen(chatId: string, limit: number): boolean {
  const entry = pending.get(chatId)
  if (!entry || entry.limit !== limit || !entry.resolved) return false
  if (Date.now() - entry.startedAt > TTL_MS) return false
  const { chat, messages } = entry.resolved
  stageChatNavigationSnapshot({ chat, messagePage: messages })
  return true
}

/**
 * Hover does not exist on touch, and a tap's synthetic click follows its
 * touchstart within a few milliseconds — far too little time for the read to
 * settle. Mobile therefore warms the chats it is most likely to open while the
 * list is idle instead, subject to the same Save-Data and slow-network
 * conditions the drawer preloader uses.
 */
export const DEFAULT_WARM_COUNT = 2
export const MAX_WARM_COUNT = 10

type NetworkInformation = { saveData?: boolean; effectiveType?: string }
type NetworkConnection = Navigator & { connection?: NetworkInformation }

function connectionInfo(): NetworkInformation | undefined {
  if (typeof window === 'undefined') return undefined
  // Test shims and some embedded webviews expose a window without navigator.
  const fromWindow = window.navigator as Navigator | undefined
  const nav = fromWindow ?? (globalThis as unknown as { navigator?: Navigator }).navigator
  if (!nav) return undefined
  return (nav as NetworkConnection).connection
}

export function canWarmChatOpen(): boolean {
  if (typeof window === 'undefined') return false
  if (typeof document !== 'undefined' && document.hidden) return false
  const connection = connectionInfo()
  if (!connection) return true
  if (connection.saveData) return false
  return !['slow-2g', '2g'].includes(connection.effectiveType ?? '')
}

/** Optional warm-up for the chats at the top of the visible list. */
export function warmChatOpenPrefetch(
  chatIds: ReadonlyArray<string | null | undefined>,
  limit: number,
  count: number = DEFAULT_WARM_COUNT,
): void {
  if (!canWarmChatOpen()) return
  const warmCount = Math.min(Math.floor(count), MAX_WARM_COUNT)
  if (!Number.isFinite(warmCount) || warmCount <= 0) return
  const targets = chatIds.filter((id): id is string => typeof id === 'string' && id.length > 0).slice(0, warmCount)
  if (targets.length === 0) return
  const run = () => {
    if (!canWarmChatOpen()) return
    for (const chatId of targets) prefetchChatOpen(chatId, limit)
  }
  if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(run, { timeout: 3000 })
  else window.setTimeout(run, 1000)
}

export function clearChatOpenPrefetch(): void {
  pending.clear()
}
