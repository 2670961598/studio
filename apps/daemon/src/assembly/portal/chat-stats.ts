/**
 * portal/chat-stats —— 聊天统计（best-effort）缓存（task-210 P2 自 server.ts 拆出并改 SWR）。
 *
 * createChatApp 的 transport.listRooms → 房间数＋headRoomSeq 合计（=累计消息数，chatd
 * §headRoomSeq 语义）。TTL 15s＋1500ms 超时；transport 未配或 socket 死→available:false。
 *
 * SWR（原为请求路径同步等刷新——chatd 迟滞时触发请求最长挂 1.5s，属「间歇慢请求」源之一）：
 * 过期先返回旧值（硬上限 CHAT_MAX_STALE_MS）、后台刷新单飞；装载体自吞错误（死 socket 短暂
 * 缓存 unavailable，不逐页重探——原语义不变）。
 */
import type { ChatAppOptions } from '@studio-next/panel/chat'
import type { ChatStatsView } from './data.ts'
import { createSwrCache, type SwrLoadInfo } from './swr-cache.ts'

const CHAT_TTL_MS = 15_000
const CHAT_TIMEOUT_MS = 1_500
const CHAT_MAX_STALE_MS = 60_000

export function createChatStats(
  chat: ChatAppOptions,
  opts: { readonly now?: () => number; readonly onLoad?: (info: SwrLoadInfo) => void } = {},
): () => Promise<ChatStatsView> {
  const unavailable: ChatStatsView = { available: false, rooms: 0, messages: 0 }
  const cache = createSwrCache<ChatStatsView>({
    label: 'chat',
    ttlMs: CHAT_TTL_MS,
    maxStaleMs: CHAT_MAX_STALE_MS,
    segment: 'chat',
    ...(opts.now !== undefined ? { now: opts.now } : {}),
    ...(opts.onLoad !== undefined ? { onLoad: opts.onLoad } : {}),
    load: async () => {
      if (chat.transport === null || chat.transport === undefined) return unavailable
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const auth = chat.token !== undefined ? { token: chat.token } : {}
        const rooms = await Promise.race([
          chat.transport.listRooms(auth),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('chatd 统计超时')), CHAT_TIMEOUT_MS)
          }),
        ])
        return { available: true, rooms: rooms.length, messages: rooms.reduce((s, r) => s + r.headRoomSeq, 0) }
      } catch {
        return unavailable // 失败也短暂缓存：死 socket 不逐页重探
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    },
  })
  return async () => (await cache.get()).value
}
