import { logWarn } from '../logging'
import { INITIAL_STATUS } from '../renderer'
import { cardFallbackText } from './card-text'
import type {
  ChatListMessage,
  ChatSpaceType,
  GoogleChatEnvelope,
  NormalizedBinaryPart,
  NormalizedChatEvent,
  NormalizedPart
} from './types'

type ChatHistoryMessage = NonNullable<NormalizedChatEvent['history_messages']>[number]
type ChatAttachment = NonNullable<NonNullable<GoogleChatEnvelope['message']>['attachment']>[number]

// Minimal interface we need from ChatEdgeClient — keeps normalize.ts unit-testable
// without instantiating the real client (which needs a service-account JSON).
export interface ChatHistoryFetcher {
  listMessages(
    spaceName: string,
    opts: {
      pageSize?: number
      pageToken?: string
      filter?: string
      orderBy?: string
    }
  ): Promise<{ messages?: ChatListMessage[]; nextPageToken?: string }>
}

// Same idea as ChatHistoryFetcher, for attachment content downloads.
export interface ChatAttachmentDownloader {
  downloadAttachment(resourceName: string): Promise<ArrayBuffer>
  downloadDriveAttachment?(input: {
    driveFileId: string
    expectedMimeType: string
  }): Promise<{
    data?: ArrayBuffer
    mimeType?: string
    name?: string
    size?: number
    unavailableReason?: NormalizedBinaryPart['unavailable_reason']
  }>
}

// Cap on how many thread messages we ship to the agent. A typical 4-5 turn
// thread fits well under this; mega-threads would blow up the LLM context.
export const DEFAULT_THREAD_HISTORY_LIMIT = 50

// Bound the fan-out of media downloads triggered by a single inbound message.
const MAX_ATTACHMENTS_PER_MESSAGE = 10

/** The sole Chat app explicitly mentioned by this interaction event. */
export function mentionedChatAppUserName(envelope: GoogleChatEnvelope): string | undefined {
  const names = new Set<string>()
  for (const annotation of envelope.message?.annotations ?? []) {
    const user = annotation.userMention?.user
    if (
      annotation.type === 'USER_MENTION'
      && annotation.userMention?.type === 'MENTION'
      && user?.type === 'BOT'
      && /^users\/[^/\s]{1,320}$/.test(user.name ?? '')
    ) names.add(user.name!)
  }
  // Several mentioned apps are ambiguous: this app cannot tell which one it is.
  return names.size === 1 ? names.values().next().value : undefined
}

export async function normalizeChatEnvelope(
  envelope: GoogleChatEnvelope,
  client?: ChatAttachmentDownloader,
  opts: { acceptFollowUpAttachments?: boolean; acceptAppSender?: boolean; botSlug?: string } = {}
): Promise<NormalizedChatEvent | null> {
  if (!envelope.type) return null
  if (!envelope.space?.name) return null

  const spaceName = envelope.space.name
  const spaceType = normalizeSpaceType(envelope.space.spaceType ?? envelope.space.type)
  if (!spaceType) return null

  const eventTime = envelope.eventTime

  if (envelope.type === 'ADDED_TO_SPACE') {
    return buildAddedToSpaceEvent(spaceName, spaceType, eventTime, opts.botSlug)
  }

  // Actions are normalized into workflow events by index.ts, never LLM turns.
  if (envelope.type !== 'MESSAGE') return null

  const message = envelope.message
  if (!message || !message.sender || !message.name) return null

  // Google includes the addressed Chat app as a BOT mention in the interaction
  // payload. Use that official event identity: `members/app` requires user
  // authentication and fails when called with the app service account.
  const botUserName = mentionedChatAppUserName(envelope)

  const senderName = message.sender.name
  if (!senderName) return null

  // Never let bot-authored messages start an agent loop, except another app's
  // post an operator rule may answer. The canonical resource catches older
  // payloads that omit sender.type.
  if (botUserName && senderName === botUserName) return null
  if (message.sender.type === 'BOT' && !opts.acceptAppSender) return null

  // A slash command (`/centaur …`) is addressed to the app: Google strips the
  // command token and puts the rest in argumentText, which is the cleanest
  // prompt. Treat it like a mention so it always starts a run.
  const isSlashCommand = Boolean(message.slashCommand)
    || (message.annotations ?? []).some(a => a.type === 'SLASH_COMMAND')
  const botMentionId = botUserName?.replace(/^users\//, '')
  const text = isSlashCommand
    ? normalizeChatText(message.argumentText ?? message.text ?? '', botMentionId)
    : normalizeChatText(message.text ?? '', botMentionId)
  const formattedText = isSlashCommand ? '' : message.formattedText ?? ''

  const displayName = message.sender.displayName ?? senderName

  // In the bot's 1:1 DM every message is addressed to it, so no @ is needed.
  const isMention = isSlashCommand || Boolean(botUserName) || envelope.space.singleUserBotDm === true

  const parts: NormalizedPart[] = []
  // formattedText is another representation of the same message, not an
  // additional paragraph. Prefer plain/argument text so prompts are not doubled.
  const textPart = (text || formattedText || cardFallbackText(message)).trim()
  if (textPart) parts.push({ type: 'text', text: textPart })

  // Only download files for a message that starts a run. Google's request token
  // does not cover the body, so a forged envelope with a big `attachment` array
  // would otherwise fan out to that many authenticated media fetches. The files
  // of an unmentioned message wait until proactivity accepts it.
  const threadField = envelope.thread || message.thread
  const threadName = threadField?.name
  const acceptedFollowUp = Boolean(
    opts.acceptFollowUpAttachments
      && message.threadReply === true
      && threadName
      && THREAD_NAME_PATTERN.test(threadName)
  )
  if (isMention || acceptedFollowUp) {
    parts.push(...await attachmentParts(message, client, spaceName))
  }

  const threadKey = buildThreadKey(spaceName, threadName ?? message.name, opts.botSlug)

  return {
    thread_key: threadKey,
    message_id: message.name,
    space_name: spaceName,
    space_type: spaceType,
    user_id: senderName,
    user_name: displayName,
    is_mention: isMention,
    parts,
    chat: {
      event_time: eventTime,
      message_name: message.name,
      thread_name: threadName,
      ...(typeof message.threadReply === 'boolean'
        ? { thread_reply: message.threadReply }
        : {})
    }
  }
}

/** The files of a message that starts a run, bounded per message. */
export async function attachmentParts(
  message: NonNullable<GoogleChatEnvelope['message']>,
  client: ChatAttachmentDownloader | undefined,
  spaceName: string
): Promise<NormalizedBinaryPart[]> {
  const parts: NormalizedBinaryPart[] = []
  for (const attachment of (message.attachment ?? []).slice(0, MAX_ATTACHMENTS_PER_MESSAGE)) {
    parts.push(await toAttachmentPart(attachment, client, spaceName))
  }
  return parts
}

/**
 * Turn a Google Chat Attachment into a NormalizedBinaryPart.
 *
 * The bytes are downloaded and inlined as base64. Any failure degrades to
 * metadata with a structured reason: attachment handling must never drop the
 * inbound event.
 */
async function toAttachmentPart(
  attachment: ChatAttachment,
  client: ChatAttachmentDownloader | undefined,
  spaceName: string
): Promise<NormalizedBinaryPart> {
  const mimeType = attachment.contentType ?? 'application/octet-stream'
  const resourceName = attachment.attachmentDataRef?.resourceName
  const driveFileId = attachment.driveDataRef?.driveFileId
  const name = attachment.contentName ?? resourceName ?? attachment.name ?? 'attachment'
  const partType: NormalizedBinaryPart['type'] =
    attachment.source !== 'DRIVE_FILE' && mimeType.startsWith('image/') ? 'image' : 'file'
  const stub: NormalizedBinaryPart = {
    type: partType,
    name,
    mime_type: mimeType,
    size: 0
  }

  if (attachment.source === 'DRIVE_FILE') {
    if (!driveFileId || !client?.downloadDriveAttachment) {
      return {
        ...stub,
        unavailable_reason: driveFileId ? 'download_not_configured' : 'invalid_resource'
      }
    }
    try {
      const result = await client.downloadDriveAttachment({
        driveFileId,
        expectedMimeType: mimeType
      })
      if (!result.data || !result.mimeType) {
        return { ...stub, unavailable_reason: result.unavailableReason ?? 'download_failed' }
      }
      return binaryPart({
        ...stub,
        name: result.name ?? stub.name,
        mime_type: result.mimeType
      }, new Uint8Array(result.data), result.mimeType)
    } catch (error) {
      logAttachmentFailure(error, spaceName, attachment.name)
      return { ...stub, unavailable_reason: 'download_failed' }
    }
  }

  if (!resourceName) return { ...stub, unavailable_reason: 'invalid_resource' }
  if (!client) return { ...stub, unavailable_reason: 'download_not_configured' }

  try {
    const buffer = await client.downloadAttachment(resourceName)
    return binaryPart(stub, new Uint8Array(buffer), mimeType)
  } catch (error) {
    logAttachmentFailure(error, spaceName, attachment.name)
    return { ...stub, unavailable_reason: 'download_failed' }
  }
}

function binaryPart(
  stub: NormalizedBinaryPart,
  bytes: Uint8Array,
  mimeType: string
): NormalizedBinaryPart {
  return {
    ...stub,
    size: bytes.byteLength,
    source: {
      type: 'base64',
      media_type: mimeType,
      data: Buffer.from(bytes).toString('base64')
    }
  }
}

function logAttachmentFailure(error: unknown, space: string, attachment: string | undefined): void {
  logWarn('chat_attachment_download_failed', {
    space,
    attachment,
    error: error instanceof Error ? error.message : String(error)
  })
}

// thread.name = spaces/<S>/threads/<T> — strict shape, anything else is
// either a Google API surface change or a forged envelope. Build the filter
// only after passing this guard to keep the filter expression safe.
const THREAD_NAME_PATTERN = /^spaces\/[A-Za-z0-9_-]+\/threads\/[A-Za-z0-9_.-]+$/

/**
 * Fetch prior messages in the thread the bot was @mentioned in.
 * Caller should post the user-visible ack BEFORE awaiting this (a slow Chat
 * backend on the listMessages call could otherwise consume Google's 30-second
 * synchronous response deadline).
 *
 * Returns [] when:
 *  - The thread is a fresh root (no prior context to fetch).
 *  - The threadName fails validation (defense in depth against injection).
 *  - The API errors out (degrades silently so a Chat outage cannot drop the event).
 */
export async function collectThreadHistory(
  client: ChatHistoryFetcher,
  opts: {
    spaceName: string
    threadName: string | undefined
    currentMessageName: string
    threadReply?: boolean
    botUserName?: string
    historyLimit: number
  }
): Promise<ChatHistoryMessage[]> {
  // No thread, or this message *is* the thread root → nothing earlier exists.
  if (!opts.threadName || opts.threadReply !== true) return []

  // Reject anything that doesn't match the canonical resource-name shape.
  // Prevents quote/backslash/newline injection into the filter expression
  // and guards against unexpected envelope mutations.
  if (!THREAD_NAME_PATTERN.test(opts.threadName)) {
    logWarn('chat_thread_history_invalid_thread_name', {
      space: opts.spaceName,
      thread: opts.threadName
    })
    return []
  }

  const filter = `thread.name = ${opts.threadName}`

  const { historyLimit } = opts
  const collected: ChatListMessage[] = []
  let pageToken: string | undefined
  try {
    do {
      const page = await client.listMessages(opts.spaceName, {
        pageSize: Math.min(100, historyLimit - collected.length),
        pageToken,
        filter,
        // Newest first so the cap drops the OLDEST messages — recency carries
        // the most context for a reply. Long threads will lose their head turn;
        // acceptable for an assistant in conversational use.
        orderBy: 'createTime DESC'
      })
      for (const message of page.messages ?? []) {
        if (!message.name || message.name === opts.currentMessageName) continue
        if (isAckOrEmpty(message)) continue
        collected.push(message)
        if (collected.length >= historyLimit) break
      }
      if (collected.length >= historyLimit) break
      pageToken = page.nextPageToken
    } while (pageToken)
  } catch (error) {
    // Distinguish scope/auth errors so a missed admin grant surfaces in logs
    // rather than silently degrading every event for days.
    const message = error instanceof Error ? error.message : String(error)
    const isAuth = /\b(401|403)\b/.test(message)
    logWarn(
      isAuth ? 'chat_thread_history_scope_denied' : 'chat_thread_history_collect_failed',
      {
        space: opts.spaceName,
        thread: opts.threadName,
        error: message
      }
    )
    return []
  }

  // desc → asc: agent prompt wants chronological order.
  collected.reverse()

  return collected.map(message => toHistoryMessage(message, opts.botUserName))
}

/**
 * True when the event is a reply inside an existing thread (not a fresh root).
 * Used to gate follow-up runs that continue a thread without a re-@mention.
 */
export function isThreadReply(event: NormalizedChatEvent): boolean {
  return event.chat.thread_reply === true
}

function isAckOrEmpty(message: ChatListMessage): boolean {
  const text = messageText(message)
  if (!text) return true
  // The inline ack we post at the start of every mention — it would otherwise
  // show up as an "assistant said this" turn on every follow-up mention in the
  // same thread.
  return text === INITIAL_STATUS
}

function buildAddedToSpaceEvent(
  spaceName: string,
  spaceType: ChatSpaceType,
  eventTime?: string,
  botSlug?: string
): NormalizedChatEvent {
  return {
    thread_key: buildThreadKey(spaceName, spaceName, botSlug),
    message_id: `chat:${spaceName}:added_to_space`,
    space_name: spaceName,
    space_type: spaceType,
    user_id: 'system',
    user_name: 'System',
    is_mention: true,
    parts: [{ type: 'text', text: 'ADDED_TO_SPACE' }],
    chat: { event_time: eventTime }
  }
}

function normalizeSpaceType(type: string | undefined): ChatSpaceType | null {
  if (!type) return null
  const normalized = type.toUpperCase()
  // v1 (legacy Chat API) enum values
  if (normalized === 'DIRECT_MESSAGE') return 'DIRECT_MESSAGE'
  if (normalized === 'GROUP_CHAT') return 'GROUP_CHAT'
  if (normalized === 'SPACE') return 'SPACE'
  // v2 (Workspace Add-ons) enum values
  if (normalized === 'DM') return 'DIRECT_MESSAGE'
  if (normalized === 'ROOM') return 'SPACE'
  return null
}

export function normalizeChatText(input: string, senderResourceName?: string): string {
  let text = input

  if (senderResourceName) {
    text = text
      .replace(new RegExp(`<users/${escapeRegex(senderResourceName)}>`, 'gi'), '')
      .replace(new RegExp(`@${escapeRegex(senderResourceName)}`, 'gi'), '')
      .trim()
  }

  return text
    .replace(/<users\/([^>]{1,320})>/gi, '@$1')
    .replace(/<(https?:\/\/[^|>]+)\|([^>]+)>/gi, '$2 ($1)')
    .replace(/<(https?:\/\/[^>]+)>/gi, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&') // last, so `&amp;lt;` decodes once, to `&lt;`
    .trim()
}

export function buildThreadKey(spaceName: string, resourceName: string, botSlug?: string): string {
  const namespace = botSlug ? `chat:bot:${botSlug}` : 'chat'
  return `${namespace}:${normalizeThreadSegment(spaceName)}:${normalizeThreadSegment(resourceName)}`
}

function normalizeThreadSegment(segment: string): string {
  return segment.replace(/\//g, ':').replace(/\s+/g, '_')
}

function toHistoryMessage(
  message: ChatListMessage,
  botUserName: string | undefined
): ChatHistoryMessage {
  const senderName = message.sender?.name
  // Other Chat apps (alert bots) post here too, so only this app's own user is
  // the assistant. Without that user, any app sender is the best guess.
  const isOwnPost = botUserName ? senderName === botUserName : message.sender?.type === 'BOT'
  const role: 'user' | 'assistant' = isOwnPost ? 'assistant' : 'user'

  // Prefer argumentText (mention pre-stripped by Google) for cleaner agent
  // prompts; fall back to text. Pass the bare bot id (sans "users/" prefix) so
  // user messages mentioning the bot don't carry the raw <users/...> tag.
  const rawText = messageText(message)
  const botMentionId = botUserName?.replace(/^users\//, '')
  const cleaned = normalizeChatText(rawText, botMentionId)

  const parts: NormalizedPart[] = cleaned ? [{ type: 'text', text: cleaned }] : []

  const metadata: Record<string, unknown> = {}
  if (message.createTime) metadata.create_time = message.createTime
  if (message.sender?.displayName) metadata.user_name = message.sender.displayName

  return {
    message_id: message.name ?? '',
    role,
    parts,
    ...(senderName ? { user_id: senderName } : {}),
    ...(Object.keys(metadata).length ? { metadata } : {})
  }
}

function messageText(message: ChatListMessage): string {
  for (const candidate of [
    message.argumentText,
    message.text,
    message.formattedText,
    message.fallbackText
  ]) {
    const value = candidate?.trim()
    if (value) return value
  }
  const cardText = cardFallbackText(message).trim()
  if (cardText) return cardText
  return (message.attachedGifs ?? []).map(gif => gif.uri?.trim()).filter(Boolean).join('\n')
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
