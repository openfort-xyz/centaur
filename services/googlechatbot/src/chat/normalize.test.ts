import { test, expect, describe } from 'bun:test'
import {
  collectThreadHistory,
  isThreadReply,
  mentionedChatAppUserName,
  normalizeChatEnvelope,
  normalizeChatText,
  type ChatAttachmentDownloader,
  type ChatHistoryFetcher
} from './normalize'
import type { ChatListMessage, GoogleChatEnvelope } from './types'
import { spaceIdFromThreadId } from '../space-defaults'

const BOT_USER = 'users/bot-account'
const BOT_MENTION = [{
  type: 'USER_MENTION',
  userMention: { user: { name: BOT_USER, type: 'BOT' as const }, type: 'MENTION' }
}]

function messageEnvelope(overrides: Partial<GoogleChatEnvelope> = {}): GoogleChatEnvelope {
  return {
    type: 'MESSAGE',
    eventTime: '2026-01-01T00:00:00Z',
    space: { name: 'spaces/AAAA', type: 'SPACE' },
    message: {
      name: 'spaces/AAAA/messages/M1',
      text: '<users/bot-account> hello',
      sender: { name: 'users/U1', displayName: 'Alice' },
      annotations: BOT_MENTION
    },
    ...overrides
  }
}

describe('normalizeChatEnvelope', () => {
  test('produces a NormalizedChatEvent for a MESSAGE in a space', async () => {
    const normalized = await normalizeChatEnvelope(messageEnvelope())
    expect(normalized).not.toBeNull()
    expect(normalized!.thread_key).toBe('chat:spaces:AAAA:spaces:AAAA:messages:M1')
    expect(normalized!.message_id).toBe('spaces/AAAA/messages/M1')
    expect(normalized!.user_id).toBe('users/U1')
    expect(normalized!.user_name).toBe('Alice')
    expect(normalized!.user_email).toBeUndefined()
    expect(normalized!.is_mention).toBe(true)
    expect(normalized!.space_type).toBe('SPACE')
    expect(normalized!.parts).toHaveLength(1)
    expect(normalized!.parts[0]).toMatchObject({ type: 'text' })
  })

  test('a named bot namespaces its thread keys and they still resolve to the space', async () => {
    const message = await normalizeChatEnvelope(messageEnvelope(), undefined, { botSlug: 'condor-test' })
    const added = await normalizeChatEnvelope(
      messageEnvelope({ type: 'ADDED_TO_SPACE' }), undefined, { botSlug: 'condor-test' }
    )
    expect(message!.thread_key).toBe('chat:bot:condor-test:spaces:AAAA:spaces:AAAA:messages:M1')
    expect(added!.thread_key).toBe('chat:bot:condor-test:spaces:AAAA:spaces:AAAA')
    expect(spaceIdFromThreadId(message!.thread_key)).toBe('AAAA')
    expect(spaceIdFromThreadId(added!.thread_key)).toBe('AAAA')
  })

  test('an instance without a bot slug keeps the plain chat thread keys', async () => {
    const added = await normalizeChatEnvelope(messageEnvelope({ type: 'ADDED_TO_SPACE' }))
    expect(added!.thread_key).toBe('chat:spaces:AAAA:spaces:AAAA')
  })

  test('treats any message in a 1:1 bot DM as a mention', async () => {
    const dm = await normalizeChatEnvelope(
      messageEnvelope({
        space: { name: 'spaces/AAAA', type: 'DIRECT_MESSAGE', singleUserBotDm: true },
        message: {
          name: 'spaces/AAAA/messages/M1',
          text: 'deploy the thing',
          sender: { name: 'users/U1', displayName: 'Alice' }
        }
      })
    )
    expect(dm!.is_mention).toBe(true)
    expect(dm!.space_type).toBe('DIRECT_MESSAGE')

    // Same message in a shared room, where an @ IS required.
    const room = await normalizeChatEnvelope(
      messageEnvelope({
        space: { name: 'spaces/AAAA', type: 'SPACE' },
        message: {
          name: 'spaces/AAAA/messages/M1',
          text: 'deploy the thing',
          sender: { name: 'users/U1', displayName: 'Alice' }
        }
      })
    )
    expect(room!.is_mention).toBe(false)
  })

  test('treats a slash command as a mention and uses argumentText as the prompt', async () => {
    const normalized = await normalizeChatEnvelope(
      messageEnvelope({
        message: {
          name: 'spaces/AAAA/messages/M1',
          text: '/centaur ship the feature',
          argumentText: 'ship the feature',
          sender: { name: 'users/U1', displayName: 'Alice' },
          annotations: [{ type: 'SLASH_COMMAND' }]
        }
      })
    )
    expect(normalized!.is_mention).toBe(true)
    expect(normalized!.parts[0]).toMatchObject({ type: 'text', text: 'ship the feature' })
  })

  test('accepts official spaceType and message.slashCommand fields', async () => {
    const normalized = await normalizeChatEnvelope(
      messageEnvelope({
        space: { name: 'spaces/AAAA', spaceType: 'GROUP_CHAT' },
        message: {
          name: 'spaces/AAAA/messages/M1',
          text: '/centaur ship',
          argumentText: 'ship',
          slashCommand: { commandId: '1' },
          sender: { name: 'users/U1', displayName: 'Alice' }
        }
      })
    )
    expect(normalized?.space_type).toBe('GROUP_CHAT')
    expect(normalized?.is_mention).toBe(true)
    expect(normalized?.parts[0]).toMatchObject({ type: 'text', text: 'ship' })
  })

  test('does not duplicate text when formattedText is also present', async () => {
    const normalized = await normalizeChatEnvelope(
      messageEnvelope({
        message: {
          name: 'spaces/AAAA/messages/M1',
          text: '<users/bot-account> hello',
          formattedText: '<users/bot-account> hello',
          sender: { name: 'users/U1', displayName: 'Alice' },
          annotations: BOT_MENTION
        }
      })
    )
    expect(normalized?.parts).toEqual([{ type: 'text', text: 'hello' }])
  })

  test('isThreadReply uses the official threadReply discriminator only', async () => {
    const root = await normalizeChatEnvelope(
      messageEnvelope({
        thread: { name: 'spaces/AAAA/threads/M1' },
        message: {
          name: 'spaces/AAAA/messages/M1',
          text: 'hi',
          thread: { name: 'spaces/AAAA/threads/M1' },
          threadReply: false,
          sender: { name: 'users/U1', displayName: 'Alice' }
        }
      })
    )
    const reply = await normalizeChatEnvelope(
      messageEnvelope({
        thread: { name: 'spaces/AAAA/threads/M1' },
        message: {
          name: 'spaces/AAAA/messages/M1.R2',
          text: 'follow up',
          thread: { name: 'spaces/AAAA/threads/M1' },
          threadReply: true,
          sender: { name: 'users/U1', displayName: 'Alice' }
        }
      })
    )
    expect(isThreadReply(root!)).toBe(false)
    expect(isThreadReply(reply!)).toBe(true)
  })

  test('drops APP_COMMAND and CARD_CLICKED events instead of forwarding garbage', async () => {
    const appCmd = await normalizeChatEnvelope(
      {
        type: 'APP_COMMAND',
        space: { name: 'spaces/AAAA', type: 'SPACE' }
      }
    )
    expect(appCmd).toBeNull()

    const cardClick = await normalizeChatEnvelope(
      { type: 'CARD_CLICKED', space: { name: 'spaces/AAAA', type: 'SPACE' } }
    )
    expect(cardClick).toBeNull()
  })

  test('emits a synthetic event for ADDED_TO_SPACE', async () => {
    const added = await normalizeChatEnvelope(
      { type: 'ADDED_TO_SPACE', space: { name: 'spaces/BBBB', type: 'SPACE' } }
    )
    expect(added).not.toBeNull()
    expect(added!.message_id).toBe('chat:spaces/BBBB:added_to_space')
    expect(added!.is_mention).toBe(true)
  })

  test('returns null for REMOVED_FROM_SPACE', async () => {
    const removed = await normalizeChatEnvelope(
      { type: 'REMOVED_FROM_SPACE', space: { name: 'spaces/BBBB', type: 'SPACE' } }
    )
    expect(removed).toBeNull()
  })

  test('skips the bot’s own messages', async () => {
    const own = await normalizeChatEnvelope(
      messageEnvelope({
        message: {
          name: 'spaces/AAAA/messages/M2',
          text: 'echo',
          sender: { name: BOT_USER, displayName: 'Bot' },
          annotations: BOT_MENTION
        }
      })
    )
    expect(own).toBeNull()
  })

  test('skips every BOT sender, including another bot', async () => {
    const otherBot = await normalizeChatEnvelope(
      messageEnvelope({
        message: {
          name: 'spaces/AAAA/messages/M3',
          text: '<users/bot-account> loop me',
          sender: { name: 'users/999999', displayName: 'Other bot', type: 'BOT' }
        }
      })
    )
    expect(otherBot).toBeNull()
  })

  test('only the mention of one Chat app addresses the bot', async () => {
    const mention = (name: string, type: 'HUMAN' | 'BOT') => ({
      type: 'USER_MENTION',
      userMention: { user: { name, type }, type: 'MENTION' }
    })
    const mentioned = async (annotations: ReturnType<typeof mention>[]) => (await normalizeChatEnvelope(
      messageEnvelope({
        message: {
          name: 'spaces/AAAA/messages/M4',
          text: 'please help',
          sender: { name: 'users/U1', type: 'HUMAN' },
          annotations
        }
      })
    ))?.is_mention

    expect(await mentioned([])).toBe(false)
    expect(await mentioned([mention('users/U2', 'HUMAN')])).toBe(false)
    expect(await mentioned([mention('users/123456789', 'BOT')])).toBe(true)
    expect(await mentioned([
      mention('users/123456789', 'BOT'), mention('users/999999', 'BOT')
    ])).toBe(false)
  })

  test('takes the app user from its mention and strips it from the text', async () => {
    const envelope = messageEnvelope({
      message: {
        name: 'spaces/AAAA/messages/M7',
        text: '<users/123456789> are you there?',
        sender: { name: 'users/U1', type: 'HUMAN' },
        annotations: [{
          type: 'USER_MENTION',
          userMention: { user: { name: 'users/123456789', type: 'BOT' }, type: 'MENTION' }
        }]
      }
    })

    expect(mentionedChatAppUserName(envelope)).toBe('users/123456789')
    const normalized = await normalizeChatEnvelope(envelope)
    expect(normalized?.is_mention).toBe(true)
    expect(normalized?.parts).toEqual([{ type: 'text', text: 'are you there?' }])
  })
})

describe('normalizeChatEnvelope (attachments)', () => {
  type StubDownloader = ChatAttachmentDownloader & { calls: string[] }
  function downloader(result: Uint8Array | Error): StubDownloader {
    const calls: string[] = []
    return {
      calls,
      async downloadAttachment(resourceName) {
        calls.push(resourceName)
        if (result instanceof Error) throw result
        return result.buffer as ArrayBuffer
      }
    }
  }

  function attachmentEnvelope(
    attachment: NonNullable<NonNullable<GoogleChatEnvelope['message']>['attachment']>
  ): GoogleChatEnvelope {
    return messageEnvelope({
      message: {
        name: 'spaces/AAAA/messages/M1',
        text: '<users/bot-account> look at this',
        sender: { name: 'users/U1', displayName: 'Alice' },
        annotations: BOT_MENTION,
        attachment
      }
    })
  }

  const uploadedImage = {
    name: 'spaces/AAAA/messages/M1/attachments/1',
    contentName: 'diagram.png',
    contentType: 'image/png',
    source: 'UPLOADED_CONTENT' as const,
    attachmentDataRef: { resourceName: 'media-resource-1' }
  }

  test('uploaded image → image part with inlined base64 data', async () => {
    const client = downloader(new TextEncoder().encode('png-bytes'))
    const normalized = await normalizeChatEnvelope(
      attachmentEnvelope([uploadedImage]),
      client
    )
    expect(client.calls).toEqual(['media-resource-1'])
    expect(normalized!.parts).toHaveLength(2)
    expect(normalized!.parts[1]).toEqual({
      type: 'image',
      name: 'diagram.png',
      mime_type: 'image/png',
      size: 9,
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: Buffer.from('png-bytes').toString('base64')
      }
    })
  })

  test('non-image upload → file part with inlined base64 data', async () => {
    const normalized = await normalizeChatEnvelope(
      attachmentEnvelope([
        {
          ...uploadedImage,
          contentName: 'report.pdf',
          contentType: 'application/pdf'
        }
      ]),
      downloader(new TextEncoder().encode('%PDF-'))
    )
    expect(normalized!.parts[1]).toMatchObject({
      type: 'file',
      name: 'report.pdf',
      mime_type: 'application/pdf',
      size: 5
    })
    expect((normalized!.parts[1] as { source?: unknown }).source).toBeDefined()
  })

  test('drive file without a file ID → file part without data and no download attempt', async () => {
    const client = downloader(new TextEncoder().encode('never'))
    const normalized = await normalizeChatEnvelope(
      attachmentEnvelope([
        {
          name: 'spaces/AAAA/messages/M1/attachments/2',
          contentName: 'roadmap.png',
          contentType: 'image/png',
          source: 'DRIVE_FILE'
        }
      ]),
      client
    )
    expect(client.calls).toEqual([])
    expect(normalized!.parts[1]).toEqual({
      type: 'file',
      name: 'roadmap.png',
      mime_type: 'image/png',
      size: 0,
      unavailable_reason: 'invalid_resource'
    })
  })

  test('uses the exported Drive filename and MIME type for Google-native content', async () => {
    const client: ChatAttachmentDownloader = {
      async downloadAttachment() {
        throw new Error('must not use Chat media download for Drive files')
      },
      async downloadDriveAttachment() {
        return {
          data: new TextEncoder().encode('# Roadmap').buffer,
          mimeType: 'text/markdown',
          name: 'Roadmap.md',
          size: 9
        }
      }
    }
    const normalized = await normalizeChatEnvelope(
      attachmentEnvelope([{
        name: 'spaces/AAAA/messages/M1/attachments/2',
        contentName: 'Roadmap',
        contentType: 'application/vnd.google-apps.document',
        source: 'DRIVE_FILE',
        driveDataRef: { driveFileId: 'doc-1' }
      }]),
      client
    )

    expect(normalized?.parts[1]).toMatchObject({
      type: 'file',
      name: 'Roadmap.md',
      mime_type: 'text/markdown',
      size: 9,
      source: { type: 'base64', media_type: 'text/markdown' }
    })
  })

  test('download failure → part survives without data', async () => {
    const normalized = await normalizeChatEnvelope(
      attachmentEnvelope([uploadedImage]),
      downloader(new Error('Chat API media download failed: 500 boom'))
    )
    expect(normalized!.parts[1]).toEqual({
      type: 'image',
      name: 'diagram.png',
      mime_type: 'image/png',
      size: 0,
      unavailable_reason: 'download_failed'
    })
  })

  test('downloaded bytes over the inline cap remain available for session chunk staging', async () => {
    const normalized = await normalizeChatEnvelope(
      attachmentEnvelope([uploadedImage]),
      downloader(new Uint8Array(25 * 1024 * 1024 + 1))
    )
    const part = normalized!.parts[1] as { size: number; source?: unknown }
    expect(part.size).toBe(25 * 1024 * 1024 + 1)
    expect(part.source).toBeDefined()
  })

  test('non-mention message → attachment download skipped (gated before the run)', async () => {
    const client = downloader(new TextEncoder().encode('never'))
    const normalized = await normalizeChatEnvelope(
      messageEnvelope({
        message: {
          name: 'spaces/AAAA/messages/M1',
          text: 'just a file, no mention',
          sender: { name: 'users/U1', displayName: 'Alice' },
          attachment: [uploadedImage]
        }
      }),
      client
    )
    expect(normalized!.is_mention).toBe(false)
    expect(client.calls).toEqual([])
    expect(normalized!.parts.every(p => p.type === 'text')).toBe(true)
  })

  test('accepted unmentioned follow-up hydrates its attachments', async () => {
    const client = downloader(new TextEncoder().encode('follow-up-file'))
    const normalized = await normalizeChatEnvelope(
      messageEnvelope({
        thread: { name: 'spaces/AAAA/threads/T1' },
        message: {
          name: 'spaces/AAAA/messages/T1.R2',
          text: 'more detail',
          thread: { name: 'spaces/AAAA/threads/T1' },
          threadReply: true,
          sender: { name: 'users/U1', displayName: 'Alice' },
          attachment: [uploadedImage]
        }
      }),
      client,
      { acceptFollowUpAttachments: true }
    )
    expect(normalized?.is_mention).toBe(false)
    expect(client.calls).toEqual(['media-resource-1'])
    expect(normalized?.parts[1]).toMatchObject({ source: {} })
  })

  test('caps the number of attachments downloaded per message', async () => {
    const client = downloader(new TextEncoder().encode('x'))
    const many = Array.from({ length: 15 }, (_v, i) => ({
      ...uploadedImage,
      attachmentDataRef: { resourceName: `media-${i}` }
    }))
    await normalizeChatEnvelope(attachmentEnvelope(many), client)
    expect(client.calls).toHaveLength(10)
  })

  test('missing attachmentDataRef or absent client → stub part, never throws', async () => {
    const noRef = await normalizeChatEnvelope(
      attachmentEnvelope([{ ...uploadedImage, attachmentDataRef: {} }]),
      downloader(new TextEncoder().encode('never'))
    )
    expect(noRef!.parts[1]).toMatchObject({ type: 'image', name: 'diagram.png', size: 0 })

    const noClient = await normalizeChatEnvelope(attachmentEnvelope([uploadedImage]))
    expect(noClient!.parts[1]).toMatchObject({ type: 'image', name: 'diagram.png', size: 0 })
    expect((noClient!.parts[1] as { source?: unknown }).source).toBeUndefined()
  })
})

describe('collectThreadHistory', () => {
  type CapturedCall = { spaceName: string; filter?: string; orderBy?: string; pageToken?: string }
  function fetcher(
    pages: Array<{ messages: ChatListMessage[]; nextPageToken?: string }>,
    captured?: CapturedCall[]
  ): ChatHistoryFetcher {
    let i = 0
    return {
      async listMessages(spaceName, opts) {
        captured?.push({
          spaceName,
          filter: opts.filter,
          orderBy: opts.orderBy,
          pageToken: opts.pageToken
        })
        const page = pages[i] ?? { messages: [] }
        i++
        return page
      }
    }
  }

  const baseOpts = {
    spaceName: 'spaces/AAAA',
    threadName: 'spaces/AAAA/threads/T1',
    currentMessageName: 'spaces/AAAA/messages/T1.M3',
    threadReply: true,
    botUserName: BOT_USER,
    historyLimit: 50
  }

  test('fetches prior thread messages, infers roles, drops the current one and chronologizes', async () => {
    const captured: CapturedCall[] = []
    const history: ChatListMessage[] = [
      // Newest first — Google returns desc by createTime as we asked.
      {
        name: 'spaces/AAAA/messages/T1.M3',
        text: 'what about it?',
        sender: { name: 'users/U1', displayName: 'Alice', type: 'HUMAN' },
        createTime: '2026-01-01T00:00:03Z'
      },
      {
        name: 'spaces/AAAA/messages/T1.M2',
        argumentText: 'sure, what do you want to know?',
        sender: { name: BOT_USER, displayName: 'Bot', type: 'BOT' },
        createTime: '2026-01-01T00:00:02Z'
      },
      {
        name: 'spaces/AAAA/messages/T1.M1',
        text: 'hey can we chat about openfort',
        sender: { name: 'users/U1', displayName: 'Alice', type: 'HUMAN' },
        createTime: '2026-01-01T00:00:01Z'
      }
    ]
    const out = await collectThreadHistory(
      fetcher([{ messages: history }], captured),
      baseOpts
    )

    expect(out).toHaveLength(2)
    const [first, second] = out
    expect(first).toMatchObject({ role: 'user', message_id: 'spaces/AAAA/messages/T1.M1' })
    expect(first?.parts[0]).toMatchObject({ type: 'text', text: 'hey can we chat about openfort' })
    expect(second).toMatchObject({ role: 'assistant', message_id: 'spaces/AAAA/messages/T1.M2' })
    expect(second?.parts[0]).toMatchObject({ type: 'text', text: 'sure, what do you want to know?' })

    expect(captured).toHaveLength(1)
    expect(captured[0]?.spaceName).toBe('spaces/AAAA')
    expect(captured[0]?.filter).toBe('thread.name = spaces/AAAA/threads/T1')
    expect(captured[0]?.orderBy).toBe('createTime DESC')
  })

  test('returns [] without an API call when threadReply is false', async () => {
    const captured: CapturedCall[] = []
    const out = await collectThreadHistory(fetcher([], captured), {
      ...baseOpts,
      threadReply: false,
      // Real Google shape: thread.name uses /threads/<T>, message.name uses /messages/<T>
      threadName: 'spaces/AAAA/threads/r23TZL4dpqk',
      currentMessageName: 'spaces/AAAA/messages/r23TZL4dpqk'
    })
    expect(out).toEqual([])
    expect(captured).toHaveLength(0)
  })

  test('rejects malformed threadName without calling the API (injection defense)', async () => {
    const captured: CapturedCall[] = []
    const hostile = 'spaces/AAAA/threads/T1" OR thread.name = "spaces/OTHER/threads/Z'
    const out = await collectThreadHistory(fetcher([], captured), {
      ...baseOpts,
      threadName: hostile
    })
    expect(out).toEqual([])
    expect(captured).toHaveLength(0)
  })

  test('paginates and caps at the history limit, keeping the newest', async () => {
    const desc: ChatListMessage[] = Array.from({ length: 60 }, (_, i) => {
      const idx = 60 - i // 60, 59, ..., 1
      return {
        name: `spaces/AAAA/messages/T1.M${String(idx).padStart(3, '0')}`,
        text: `msg ${idx}`,
        sender: { name: 'users/U1', type: 'HUMAN' as const },
        createTime: `2026-01-01T00:${String(idx).padStart(2, '0')}:00Z`
      }
    })
    const captured: CapturedCall[] = []
    const out = await collectThreadHistory(
      fetcher(
        [
          { messages: desc.slice(0, 30), nextPageToken: 'pg2' },
          { messages: desc.slice(30, 60) }
        ],
        captured
      ),
      { ...baseOpts, currentMessageName: 'spaces/AAAA/messages/never-matches' }
    )
    expect(out).toHaveLength(50)
    // Chronologically ordered: the OLDEST in the returned slice should be msg 11
    // (i.e. the 50 newest of 60 are msgs 11..60, ascending).
    expect(out[0]?.message_id).toBe('spaces/AAAA/messages/T1.M011')
    expect(out[out.length - 1]?.message_id).toBe('spaces/AAAA/messages/T1.M060')
    expect(captured).toHaveLength(2)
  })

  test("another app's post is a named participant; without the app's user, any app is the assistant", async () => {
    const thread = (): ChatListMessage[] => [
      { name: 'spaces/AAAA/messages/T1.M2', text: 'Rotated the logs.', sender: { name: BOT_USER, type: 'BOT' } },
      { name: 'spaces/AAAA/messages/T1.M1', text: 'FIRING: disk full', sender: { name: 'users/ALERTBOT', displayName: 'Grafana', type: 'BOT' } }
    ]
    const known = await collectThreadHistory(fetcher([{ messages: thread() }]), baseOpts)
    expect(known.map(message => [message.role, message.metadata?.user_name])).toEqual([
      ['user', 'Grafana'],
      ['assistant', undefined]
    ])
    const unknown = await collectThreadHistory(fetcher([{ messages: thread() }]), { ...baseOpts, botUserName: undefined })
    expect(unknown.map(message => message.role)).toEqual(['assistant', 'assistant'])
  })

  test('drops the bot’s own "_Centaur is thinking…_" ack messages from history', async () => {
    const out = await collectThreadHistory(
      fetcher([
        {
          messages: [
            {
              name: 'spaces/AAAA/messages/T1.M2',
              text: '_Centaur is thinking…_',
              sender: { name: 'users/bot', type: 'BOT' }
            },
            {
              name: 'spaces/AAAA/messages/T1.M1',
              text: 'real user content',
              sender: { name: 'users/U1', type: 'HUMAN' }
            }
          ]
        }
      ]),
      baseOpts
    )
    expect(out).toHaveLength(1)
    expect(out[0]?.message_id).toBe('spaces/AAAA/messages/T1.M1')
  })

  test('preserves card-only prior messages and drops truly empty ones', async () => {
    const out = await collectThreadHistory(
      fetcher([
        {
          messages: [
            {
              name: 'spaces/AAAA/messages/T1.M2',
              text: '',
              sender: { name: 'users/U1' },
              cardsV2: [{ card: { sections: [{ widgets: [{ textParagraph: { text: 'card result' } }] }] } }]
            },
            { name: 'spaces/AAAA/messages/T1.EMPTY', text: '', sender: { name: 'users/U1' } },
            {
              name: 'spaces/AAAA/messages/T1.M1',
              text: 'hello',
              sender: { name: 'users/U1' }
            }
          ]
        }
      ]),
      baseOpts
    )
    expect(out).toHaveLength(2)
    expect(out[0]?.message_id).toBe('spaces/AAAA/messages/T1.M1')
    expect(out[1]?.parts[0]).toEqual({ type: 'text', text: 'card result' })
  })

  test('uses the configured history cap', async () => {
    const captured: CapturedCall[] = []
    const out = await collectThreadHistory(fetcher([{
      messages: Array.from({ length: 10 }, (_, index) => ({
        name: `spaces/AAAA/messages/T1.M${index}`,
        text: String(index),
        sender: { name: 'users/U1' }
      }))
    }], captured), { ...baseOpts, historyLimit: 3 })
    expect(out).toHaveLength(3)
    expect(captured).toHaveLength(1)
  })

  test('returns [] on Chat API 503', async () => {
    const breaking: ChatHistoryFetcher = {
      async listMessages() {
        throw new Error('Chat API GET spaces/X/messages failed: 503 backend unavailable')
      }
    }
    const out = await collectThreadHistory(breaking, baseOpts)
    expect(out).toEqual([])
  })

  test('strips bot mention from user-authored history, not the user’s own resource name', async () => {
    const out = await collectThreadHistory(
      fetcher([
        {
          messages: [
            {
              name: 'spaces/AAAA/messages/T1.M1',
              text: 'hey <users/bot-account> can you help',
              sender: { name: 'users/U1', type: 'HUMAN' }
            }
          ]
        }
      ]),
      baseOpts
    )
    // Mention is stripped; surrounding double-space is left as-is (cosmetic only).
    expect(out[0]?.parts[0]).toMatchObject({ type: 'text', text: 'hey  can you help' })
  })
})

describe('normalizeChatText', () => {
  test('strips the bot mention and HTML-decodes content', () => {
    const out = normalizeChatText('<users/bot-account> hello &amp; world', 'bot-account')
    expect(out).toBe('hello & world')
  })

  test('rewrites user mentions to a friendly @handle form', () => {
    const out = normalizeChatText('hello <users/u-1>', undefined)
    expect(out).toBe('hello @u-1')
  })

  test('handles long invalid mention prefixes without pathological matching', () => {
    const input = '<users/='.repeat(10_000)
    expect(normalizeChatText(input)).toBe(input)
  })

  test('decodes an escaped entity only once', () => {
    expect(normalizeChatText('write &amp;lt; for &lt;')).toBe('write &lt; for <')
  })

  test('preserves links and decodes HTML entities', () => {
    const out = normalizeChatText('see <https://example.com|the docs> &lt;here&gt;', undefined)
    expect(out).toBe('see the docs (https://example.com) <here>')
  })
})
