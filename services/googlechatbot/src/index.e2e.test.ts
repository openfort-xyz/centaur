import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createGooglechatbot, type Googlechatbot } from './index'
import { loadConfig } from './config'
import { ChatApiError } from './chat/client'
import type { NormalizedChatEvent } from './chat/types'
import { renderMetrics, resetMetrics } from './metrics'
import { createMemoryState } from '@chat-adapter/state-memory'
import {
  WORK_INDEX_KEY,
  acceptWork,
  threadStateKey,
  workKey,
  type GoogleChatThreadState,
  type GoogleChatWorkObligation
} from './state'
import { waitFor } from './test-session-mock'

const CHATBOT_ENV = {
  CHAT_EVENTS_PATH: '/api/chat/events',
  GOOGLECHATBOT_REQUIRE_SIGNED_REQUESTS: 'false'
}
const NOW_ISO = new Date().toISOString()

type MockCall = { url: string; method: string; body: unknown }

/** Dispatches the real webhook route's outbound fetch traffic (Chat API +
 * session-api) so a full inbound event can be driven through the actual Hono
 * app end-to-end, exactly as production traffic would. */
function installMockFetch(): {
  calls: MockCall[]
  /** Queued answers, keyed by thread: the next one for THAT thread completes
   * its SSE stream. Background work from an earlier test keeps running against
   * the live global fetch, so an unkeyed queue would hand them this answer.
   * Empty (the default) keeps the historical no-body, no-answer stream. */
  answers: Array<{ threadKey: string; answer: string }>
  /** Messages returned by spaces.messages.list (named-space thread history). */
  listed: unknown[]
  /** Thread keys whose session create reports a run already in flight. */
  activeThreads: string[]
  /** Extra fields merged into every session create response. */
  sessionFields: Record<string, unknown>
  restore: () => void
} {
  const realFetch = globalThis.fetch
  const calls: MockCall[] = []
  const answers: Array<{ threadKey: string; answer: string }> = []
  const listed: unknown[] = []
  const activeThreads: string[] = []
  const sessionFields: Record<string, unknown> = {}
  let messageSeq = 0

  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof URL ? input.toString() : input)
    const method = init?.method ?? 'GET'
    const rawBody = init?.body
    let body: unknown = undefined
    if (typeof rawBody === 'string') {
      try {
        body = JSON.parse(rawBody)
      } catch {
        body = rawBody
      }
    }
    calls.push({ url, method, body })

    if (new URL(url).hostname === 'chat.googleapis.com') {
      if (url.endsWith('/members/app')) {
        return new Response(JSON.stringify({ member: { name: 'users/123456789', type: 'BOT' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      if (method === 'GET' && url.includes('/messages?')) {
        return new Response(JSON.stringify({ messages: listed }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
      }
      // Google never reuses a message name. A create echoes the caller's
      // client-assigned id (as the 409 fallback path assumes); anything else
      // gets a fresh server id.
      const clientId = new URL(url).searchParams.get('messageId')
      messageSeq += 1
      const name = clientId
        ? `spaces/AAAA/messages/${clientId}`
        : `spaces/AAAA/messages/ACK${messageSeq}`
      return new Response(JSON.stringify({ name }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    if (url.endsWith('/execute')) {
      return new Response(
        JSON.stringify({
          ok: true,
          execution_id: 'exec-1',
          thread_key: 'chat:spaces:AAAA:spaces:AAAA:threads:BBBB',
          status: 'queued'
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    }
    if (url.includes('/events?')) {
      const queued = answers.findIndex(item => decodeURIComponent(url).includes(item.threadKey))
      // No body → openSessionEventStream treats this as an already-closed stream.
      if (queued < 0) return new Response(null, { status: 200 })
      const [answer] = answers.splice(queued, 1)
      return new Response(
        'event: session.execution_completed\nid: 1\n'
          + `data: ${JSON.stringify({ result: answer!.answer })}\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } }
      )
    }
    if (method === 'POST' && /\/api\/session\/[^/]+$/.test(url)) {
      const active = activeThreads.some(key => decodeURIComponent(url).includes(key))
      return new Response(JSON.stringify({
        status: active ? 'executing' : 'idle',
        persona_id: null,
        ...sessionFields
      }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    }
    // The remaining api-rs calls answer with nothing the bot needs.
    return new Response('{}', {
      status: 200,
      headers: { 'content-type': 'application/json' }
    })
  }) as unknown as typeof fetch

  return {
    calls,
    answers,
    listed,
    sessionFields,
    activeThreads,
    restore: () => {
      globalThis.fetch = realFetch
    }
  }
}

/** Deliver one Chat event to the webhook. */
function postEvent(app: Googlechatbot['app'], envelope: unknown) {
  return app.request('/api/chat/events', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(envelope)
  })
}

/** Accepted work for one message; `event` overrides merge into the default event. */
function obligation(
  overrides: Partial<Omit<GoogleChatWorkObligation, 'event'>> & {
    event?: Partial<NormalizedChatEvent>
  } = {}
): GoogleChatWorkObligation {
  const { event, ...rest } = overrides
  return {
    acceptedAt: new Date().toISOString(),
    dedupeKey: 'message:recover',
    failures: 0,
    identityVerified: false,
    stage: 'accepted',
    workId: crypto.randomUUID(),
    ...rest,
    event: {
      thread_key: 'thread-recover',
      message_id: 'message-recover',
      space_name: 'spaces/AAAA',
      space_type: 'DIRECT_MESSAGE',
      user_id: 'users/U1',
      user_name: 'Alice',
      is_mention: true,
      parts: [{ type: 'text', text: 'recover me' }],
      chat: {},
      ...event
    }
  }
}

let mock: ReturnType<typeof installMockFetch>

beforeEach(() => {
  resetMetrics()
  mock = installMockFetch()
})

afterEach(() => {
  mock.restore()
})

describe('googlechatbot webhook e2e', () => {
  const app = (env: Record<string, string> = {}) =>
    createGooglechatbot(loadConfig({ ...CHATBOT_ENV, ...env }), {
      state: createMemoryState()
    }).app

  test('ADDED_TO_SPACE posts the welcome message', async () => {
    const res = await postEvent(app(), {
      type: 'ADDED_TO_SPACE',
      eventTime: NOW_ISO,
      space: { name: 'spaces/AAAA', type: 'SPACE' }
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({})

    await waitFor(() => mock.calls.some(c => c.url.includes('spaces/AAAA/messages')))
    const welcome = mock.calls.find(c => c.url.includes('spaces/AAAA/messages'))
    expect((welcome?.body as { text?: string })?.text).toContain('Centaur at your service')
  })

  test('a mention drives a session: creates the session and posts the thinking ack', async () => {
    // A DM message is always treated as addressed to the bot (singleUserBotDm),
    // so this exercises the is_mention path without needing a real service
    // account configured for bot-name text matching.
    const res = await postEvent(app(), {
      type: 'MESSAGE',
      eventTime: NOW_ISO,
      space: { name: 'spaces/AAAA', type: 'DIRECT_MESSAGE', singleUserBotDm: true },
      message: {
        name: 'spaces/AAAA/messages/M1',
        text: 'deploy the thing',
        sender: { name: 'users/U1', displayName: 'Alice', email: 'alice@openfort.xyz' }
      },
      user: { name: 'users/U1', displayName: 'Alice', email: 'alice@openfort.xyz' }
    })

    expect(res.status).toBe(200)

    await waitFor(() =>
      mock.calls.some(c => c.method === 'POST' && /\/api\/session\/[^/]+$/.test(c.url))
    )
    await waitFor(() => mock.calls.some(c => c.url.includes('spaces/AAAA/messages')))

    const ackCall = mock.calls.find(c =>
      c.method === 'POST'
      && new URL(c.url).hostname === 'chat.googleapis.com'
      && (c.body as { text?: string })?.text?.includes('thinking')
    )
    expect(new URL(ackCall!.url).searchParams.get('messageId'))
      .toMatch(/^client-centaur-ack-[a-f0-9]{32}$/)
  })

  test('recovers a crash after deterministic thinking creation without duplicating it', async () => {
    const state = createMemoryState()
    await state.connect()
    const work = obligation()
    await acceptWork(state, work)
    await state.disconnect()

    const runtime = createGooglechatbot(loadConfig(CHATBOT_ENV), { state })
    const messageId = `client-centaur-ack-${work.workId.replace(/-/g, '')}`
    let ackCreates = 0
    let finalUpdateName = ''
    runtime.client.createMessage = async (_space, _body, opts) => {
      ackCreates += 1
      expect(opts?.messageId).toBe(messageId)
      throw new ChatApiError('POST', 'spaces/AAAA/messages', 409, 'ALREADY_EXISTS')
    }
    runtime.client.updateMessage = async name => {
      finalUpdateName = name
      return {}
    }
    await runtime.stateConnected
    await waitFor(async () => (await state.get(workKey(work.workId))) === null)

    expect(ackCreates).toBe(1)
    expect(finalUpdateName).toBe(`spaces/AAAA/messages/${messageId}`)
  })

  test('durably ACKs before hanging media work', async () => {
    const state = createMemoryState()
    const runtime = createGooglechatbot(loadConfig(CHATBOT_ENV), { state })
    runtime.client.downloadAttachment = () => new Promise<ArrayBuffer>(() => undefined)
    const response = await Promise.race([
      postEvent(runtime.app, {
        type: 'MESSAGE',
        eventTime: NOW_ISO,
        authorizationEventObject: { userIdToken: 'must-not-be-persisted' },
        space: { name: 'spaces/AAAA', spaceType: 'DIRECT_MESSAGE', singleUserBotDm: true },
        message: {
          name: 'spaces/AAAA/messages/HANG',
          text: 'persist me',
          sender: { name: 'users/U1', type: 'HUMAN' },
          attachment: [{
            source: 'UPLOADED_CONTENT',
            attachmentDataRef: { resourceName: 'opaque-media-ref' }
          }]
        }
      }),
      Bun.sleep(500).then(() => { throw new Error('webhook waited for upstream work') })
    ])
    expect(response.status).toBe(200)
    const [id] = await state.getList<string>(WORK_INDEX_KEY)
    const work = id ? await state.get<GoogleChatWorkObligation>(workKey(id)) : null
    expect(work?.envelope?.message?.name).toContain('/HANG')
    expect(work?.envelope?.authorizationEventObject).toBeUndefined()
    expect(work?.event).toBeUndefined()
  })

  test('an unsigned Add-on event never resolves its sender from the directory', async () => {
    const state = createMemoryState()
    await state.connect()
    const runtime = createGooglechatbot(
      loadConfig({ ...CHATBOT_ENV, GOOGLECHATBOT_DIRECTORY_LOOKUP_USER: 'reader@example.com' }),
      { state }
    )
    await runtime.stateConnected
    const response = await postEvent(runtime.app, {
      authorizationEventObject: { systemIdToken: 'system-token-never-persisted' },
      commonEventObject: { hostApp: 'CHAT', platform: 'WEB' },
      chat: {
        eventTime: NOW_ISO,
        user: { name: 'users/U9', displayName: 'Ninth', type: 'HUMAN' },
        messagePayload: {
          space: { name: 'spaces/AAAA', spaceType: 'DIRECT_MESSAGE', singleUserBotDm: true },
          message: {
            name: 'spaces/AAAA/messages/ID1',
            text: 'who am I',
            sender: { name: 'users/U9', displayName: 'Ninth', type: 'HUMAN' }
          }
        }
      }
    })
    expect(response.status).toBe(200)
    await waitFor(() => mock.calls.some(c => c.url.endsWith('/execute')))
    expect(mock.calls.some(c => new URL(c.url).hostname === 'people.googleapis.com')).toBe(false)
    const execute = mock.calls.find(c => c.url.endsWith('/execute'))?.body as {
      metadata?: Record<string, unknown>
    }
    expect(execute.metadata?.googlechat_requester_email).toBeUndefined()
    expect(execute.metadata?.user_email).toBeUndefined()
  })

  test('only an exact bot annotation or slash command starts a named-space run', async () => {
    const runtime = createGooglechatbot(loadConfig(CHATBOT_ENV), { state: createMemoryState() })
    let identityLookups = 0
    runtime.client.getBotUserName = async () => {
      identityLookups += 1
      throw new Error('members/app requires user authentication')
    }
    const bot = runtime.app
    const send = (message: Record<string, unknown>) =>
      postEvent(bot, {
        type: 'MESSAGE',
        eventTime: NOW_ISO,
        space: { name: 'spaces/AAAA', type: 'SPACE' },
        message,
        user: { name: 'users/U1', displayName: 'Alice' }
      })
    const sessionCalls = () =>
      mock.calls.filter(c => c.method === 'POST' && /\/api\/session\/[^/]+$/.test(c.url)).length

    await send({
      name: 'spaces/AAAA/messages/plain',
      text: 'please ask @alice',
      sender: { name: 'users/U1', type: 'HUMAN' }
    })
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(sessionCalls()).toBe(0)

    await send({
      name: 'spaces/AAAA/messages/exact',
      text: 'please help',
      sender: { name: 'users/U1', type: 'HUMAN' },
      annotations: [{
        type: 'USER_MENTION',
        userMention: { user: { name: 'users/123456789', type: 'BOT' }, type: 'MENTION' }
      }]
    })
    await waitFor(() => sessionCalls() === 1)

    await send({
      name: 'spaces/AAAA/messages/slash',
      text: '/centaur ship it',
      argumentText: 'ship it',
      sender: { name: 'users/U1', type: 'HUMAN' },
      annotations: [{ type: 'SLASH_COMMAND' }]
    })
    await waitFor(() => sessionCalls() === 2)
    expect(identityLookups).toBe(0)
  })

  // Explicit development opt-out: the event still runs, but cannot source an
  // identity anyone's credentials could be attached to.
  test('an unverified event is processed but creates the session without identity keys', async () => {
    const res = await postEvent(app({ GOOGLECHATBOT_ALLOWED_DOMAIN: '' }), {
      type: 'MESSAGE',
      eventTime: NOW_ISO,
      space: { name: 'spaces/AAAA', type: 'DIRECT_MESSAGE', singleUserBotDm: true },
      message: {
        name: 'spaces/AAAA/messages/M9',
        text: 'deploy the thing',
        sender: { name: 'users/U1', displayName: 'Alice' }
      },
      user: { name: 'users/U1', displayName: 'Alice' }
    })
    expect(res.status).toBe(200)

    await waitFor(() =>
      mock.calls.some(c => c.method === 'POST' && /\/api\/session\/[^/]+$/.test(c.url))
    )
    const create = mock.calls.find(
      c => c.method === 'POST' && /\/api\/session\/[^/]+$/.test(c.url)
    )
    const metadata = ((create?.body as { metadata?: Record<string, unknown> })?.metadata
      ?? {}) as Record<string, unknown>
    expect(metadata.user_id).toBe('users/U1')
    expect('user_email' in metadata).toBe(false)
    // api-rs's own gate inputs still ship, reporting the request honestly: the
    // room is observable, and the skipped check reads as false, not as absent.
    expect(metadata.googlechat_space_type).toBe('DIRECT_MESSAGE')
    expect(metadata.googlechat_request_verified).toBe(false)
    expect(renderMetrics()).toContain(
      'googlechatbot_session_identity_total{outcome="suppressed",reason="unverified"} 1'
    )
  })

  test('a legacy Chat event cannot satisfy an email-domain allowlist', async () => {
    const res = await postEvent(app({ GOOGLECHATBOT_ALLOWED_DOMAIN: 'openfort.xyz' }), {
      type: 'MESSAGE',
      eventTime: NOW_ISO,
      space: { name: 'spaces/AAAA', type: 'DIRECT_MESSAGE', singleUserBotDm: true },
      message: {
        name: 'spaces/AAAA/messages/M10',
        text: 'deploy the thing',
        sender: { name: 'users/U2', displayName: 'Mallory' }
      }
    })
    expect(res.status).toBe(403)
    expect(mock.calls.some(c => /\/api\/session\//.test(c.url))).toBe(false)
  })

  test('CARD_CLICKED dispatches a workflow event with the invoked function and space', async () => {
    const res = await postEvent(app(), {
      type: 'CARD_CLICKED',
      eventTime: NOW_ISO,
      space: { name: 'spaces/AAAA', type: 'SPACE' },
      message: {
        name: 'spaces/AAAA/messages/M2',
        thread: { name: 'spaces/AAAA/threads/T1' }
      },
      thread: { name: 'spaces/AAAA/threads/T1' },
      user: { name: 'users/U1', displayName: 'Alice' },
      common: { invokedFunction: 'approve', parameters: { request_id: 'r1' } }
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({})

    await waitFor(() => mock.calls.some(c => c.url.includes('/api/workflows/events')))
    const dispatch = mock.calls.find(c => c.url.includes('/api/workflows/events'))
    expect(dispatch?.body).toEqual({
      event_name: 'google_chat.card_click.approve',
      payload: {
        event_type: 'card_click',
        invoked_function: 'approve',
        message_name: 'spaces/AAAA/messages/M2',
        parameters: { request_id: 'r1' },
        space_name: 'spaces/AAAA',
        thread_name: 'spaces/AAAA/threads/T1',
        user_id: 'users/U1',
        user_name: 'Alice'
      }
    })
    await waitFor(() =>
      renderMetrics().includes('googlechatbot_card_clicks_total{outcome="dispatched"} 1'))
  })

  test('persists an action before 200 and recovers it after background dispatch failure', async () => {
    const state = createMemoryState()
    const successFetch = globalThis.fetch
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input).includes('/api/workflows/events')) {
        return new Response('{"error":"down"}', { status: 503 })
      }
      return successFetch(input as RequestInfo, init)
    }) as typeof fetch
    const first = createGooglechatbot(loadConfig(CHATBOT_ENV), { state })
    const response = await postEvent(first.app, {
      type: 'CARD_CLICKED',
      eventTime: NOW_ISO,
      space: { name: 'spaces/AAAA', type: 'SPACE' },
      message: { name: 'spaces/AAAA/messages/durable-action' },
      user: { name: 'users/U1' },
      common: { invokedFunction: 'approve' }
    })
    expect(response.status).toBe(200)

    let stored!: GoogleChatWorkObligation
    await waitFor(async () => {
      const [id] = await state.getList<string>(WORK_INDEX_KEY)
      const value = id ? await state.get<GoogleChatWorkObligation>(workKey(id)) : null
      if (!value?.action || value.failures < 1) return false
      stored = value
      return true
    })
    // The durable obligation, not a platform retry, owns recovery after ACK.
    expect(await state.get<string>(`googlechatbot:dedupe:${stored.dedupeKey}`)).toBe('completed')

    globalThis.fetch = successFetch
    createGooglechatbot(loadConfig(CHATBOT_ENV), { state })
    await waitFor(async () => (await state.get(workKey(stored.workId))) === null)
    expect(await state.get<string>(`googlechatbot:dedupe:${stored.dedupeKey}`)).toBe('completed')
  })

  test('recovery updates the thinking message, or creates one stable replacement', async () => {
    for (const updateWorks of [true, false]) {
      const state = createMemoryState()
      await state.connect()
      const work = obligation({
        ackMessageName: 'spaces/AAAA/messages/ACK1',
        canonicalFinal: { answer: 'durable final answer' },
        event: { space_type: 'SPACE', chat: { thread_name: 'spaces/AAAA/threads/T1' } },
        executionId: 'exec-recovery',
        stage: 'rendering'
      })
      await acceptWork(state, work)
      await state.disconnect()

      const runtime = createGooglechatbot(loadConfig(CHATBOT_ENV), { state })
      let updates = 0
      const creates: Array<{ messageId?: string }> = []
      runtime.client.updateMessage = async () => {
        updates += 1
        if (!updateWorks) {
          throw new ChatApiError('PATCH', 'spaces/AAAA/messages/ACK1', 404, 'NOT_FOUND')
        }
        return {}
      }
      runtime.client.createMessage = async (_space, _body, opts) => {
        creates.push(opts ?? {})
        return { name: `spaces/AAAA/messages/${opts?.messageId}` }
      }
      await runtime.stateConnected
      await waitFor(async () => (await state.get(workKey(work.workId))) === null)

      expect(updates).toBe(1)
      expect(creates).toHaveLength(updateWorks ? 0 : 1)
      if (!updateWorks) {
        expect(creates[0]?.messageId).toBe(`client-centaur-${work.workId.replace(/-/g, '')}`)
      }
    }
  })

  test('recovers crash points before ack, after ack, during SSE, and after final PATCH', async () => {
    for (const stage of ['accepted', 'thinking', 'rendering', 'final'] as const) {
      const state = createMemoryState()
      await state.connect()
      const work = obligation({
        ...(stage === 'accepted' ? {} : { ackMessageName: `spaces/AAAA/messages/${stage}` }),
        ...(stage === 'rendering' ? { executionId: 'exec-crash' } : {}),
        event: { thread_key: `thread-crash-${stage}` },
        stage
      })
      await acceptWork(state, work)
      await state.disconnect()
      const runtime = createGooglechatbot(loadConfig(CHATBOT_ENV), { state })
      let deliveries = 0
      runtime.client.createMessage = async () => {
        deliveries += 1
        return { name: `spaces/AAAA/messages/recovered-${stage}` }
      }
      runtime.client.updateMessage = async () => {
        deliveries += 1
        return {}
      }
      await runtime.stateConnected
      await waitFor(async () => (await state.get(workKey(work.workId))) === null)
      expect(deliveries).toBe(stage === 'accepted' ? 2 : stage === 'final' ? 0 : 1)
    }
  })

  test('a refused stream is re-opened, now or by recovery, and its answer still arrives', async () => {
    for (const refusals of [1, 3]) {
      const thread = `REOPEN${refusals}`
      const threadKey = `chat:spaces:AAAA:spaces:AAAA:threads:${thread}`
      const inner = globalThis.fetch
      let opens = 0
      globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
        if (String(input).includes('/events?') && ++opens <= refusals) {
          return new Response('{}', { status: 502 })
        }
        return inner(input as string, init)
      }) as typeof fetch
      mock.answers.push({ threadKey, answer: `answer after ${refusals}` })
      const bot = createGooglechatbot(loadConfig({
        ...CHATBOT_ENV, GOOGLECHATBOT_RECOVERY_SWEEP_INTERVAL_MS: '200'
      }), { state: createMemoryState() })

      await postEvent(bot.app, {
        type: 'MESSAGE',
        eventTime: NOW_ISO,
        space: { name: 'spaces/AAAA', spaceType: 'DIRECT_MESSAGE', singleUserBotDm: true },
        message: {
          name: `spaces/AAAA/messages/${thread}`,
          text: 'long job',
          thread: { name: `spaces/AAAA/threads/${thread}` },
          sender: { name: 'users/U1', type: 'HUMAN' }
        },
        user: { name: 'users/U1' }
      })

      const patches = () => mock.calls
        .filter(c => c.method === 'PATCH')
        .map(c => (c.body as { text?: string }).text)
      await waitFor(() => patches().includes(`answer after ${refusals}`))
      expect(patches().some(text => text?.includes('could not start'))).toBe(false)
      expect(opens).toBe(refusals + 1)
      await bot.shutdown(5_000)
      globalThis.fetch = inner
    }
  }, 30_000)

  test('a recovered answer keeps the plain-text choice and the response footer', async () => {
    const state = createMemoryState()
    const inner = globalThis.fetch
    let restarted = false
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      // The first process never sees its stream end, as when it is killed mid-run.
      if (String(input).includes('/events?') && !restarted) return new Promise<Response>(() => undefined)
      return inner(input as string, init)
    }) as typeof fetch
    const first = createGooglechatbot(loadConfig(CHATBOT_ENV), { state })
    await postEvent(first.app, {
      type: 'MESSAGE',
      eventTime: NOW_ISO,
      space: { name: 'spaces/AAAA', spaceType: 'DIRECT_MESSAGE', singleUserBotDm: true },
      message: {
        name: 'spaces/AAAA/messages/FOOTER',
        text: 'draw it, plain text only',
        thread: { name: 'spaces/AAAA/threads/FOOTER' },
        sender: { name: 'users/U1', type: 'HUMAN' }
      },
      user: { name: 'users/U1' }
    })
    await waitFor(() => mock.calls.some(c => c.url.endsWith('/execute')))
    const [id] = await state.getList<string>(WORK_INDEX_KEY)
    await waitFor(async () =>
      Boolean((await state.get<GoogleChatWorkObligation>(workKey(id!)))?.consoleSessionWidget))
    // Its lease dies with it.
    await state.forceReleaseLock(`googlechatbot:work:lease:${id}`)

    restarted = true
    mock.answers.push({
      threadKey: 'chat:spaces:AAAA:spaces:AAAA:threads:FOOTER',
      answer: 'Here:\n![diagram](https://example.com/x.png)'
    })
    createGooglechatbot(loadConfig(CHATBOT_ENV), { state })
    await waitFor(async () => (await state.get(workKey(id!))) === null)
    const final = mock.calls.findLast(c => c.method === 'PATCH')?.body as {
      text: string
      cardsV2: Array<{ cardId: string }>
    }
    expect(final.text).toContain('https://example.com/x.png')
    expect(final.cardsV2.map(card => card.cardId)).toEqual(['actions'])
  })

  test('a sweep does not replay work that finished after it was listed', async () => {
    const state = createMemoryState()
    await state.connect()
    const work = obligation({ ackMessageName: 'spaces/AAAA/messages/ANSWER', stage: 'thinking' })
    await acceptWork(state, work)
    const get = state.get.bind(state)
    let reads = 0
    state.get = async <T>(key: string) => {
      const value = await get<T>(key)
      if (key === workKey(work.workId) && ++reads === 1) await state.delete(key)
      return value
    }

    createGooglechatbot(loadConfig(CHATBOT_ENV), { state })
    await waitFor(() => reads === 2)
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(mock.calls).toEqual([])
  })

  test('abandoned work replaces its thinking message and frees the thread', async () => {
    const state = createMemoryState()
    await state.connect()
    const work = obligation({
      ackMessageName: 'spaces/AAAA/messages/ACK1',
      executionId: 'exec-abandoned',
      failures: 5,
      stage: 'rendering'
    })
    await acceptWork(state, work)
    const key = threadStateKey(work.event!.thread_key)
    await state.set(key, {
      activeExecution: true, activeExecutionId: 'exec-abandoned'
    } satisfies GoogleChatThreadState)

    createGooglechatbot(loadConfig(CHATBOT_ENV), { state })
    await waitFor(async () => (await state.get(workKey(work.workId))) === null)

    const updates = mock.calls.filter(c => c.method === 'PATCH' && c.url.includes('/ACK1'))
    expect(updates.map(c => c.body)).toEqual([
      { text: expect.stringContaining('could not finish this run'), cardsV2: [] }
    ])
    expect((await state.get<GoogleChatThreadState>(key))?.activeExecution).toBe(false)
  })

  test('abandoning a long answer keeps the part already shown', async () => {
    const state = createMemoryState()
    await state.connect()
    const work = obligation({
      ackMessageName: 'spaces/AAAA/messages/ACK1',
      canonicalFinal: { answer: 'x'.repeat(40_000) },
      executionId: 'exec-long',
      failures: 4,
      stage: 'rendering'
    })
    await acceptWork(state, work)

    const runtime = createGooglechatbot(loadConfig({
      ...CHATBOT_ENV, GOOGLECHATBOT_RECOVERY_SWEEP_INTERVAL_MS: '100'
    }), { state })
    const shown: Array<string | undefined> = []
    runtime.client.updateMessage = async (_name, body) => {
      shown.push(body.text)
      return {}
    }
    runtime.client.createMessage = async () => {
      throw new ChatApiError('POST', 'spaces/AAAA/messages', 500, 'INTERNAL')
    }
    await waitFor(async () => (await state.get(workKey(work.workId))) === null)
    await runtime.shutdown(1_000)

    expect(shown).toHaveLength(1)
    expect(shown[0]).toStartWith('xxx')
  })

  test('two recovery instances lease one action and clean stale/failure-budget work', async () => {
    const state = createMemoryState()
    await state.connect()
    const actionable: GoogleChatWorkObligation = {
      acceptedAt: new Date().toISOString(),
      action: {
        event_name: 'google_chat.card_click.approve',
        payload: {
          event_type: 'card_click', invoked_function: 'approve', space_name: 'spaces/AAAA'
        }
      },
      dedupeKey: 'action:leased',
      event: {
        thread_key: 'thread-action', message_id: 'action-message', space_name: 'spaces/AAAA',
        space_type: 'SPACE', user_id: 'users/U1', user_name: 'Alice', is_mention: true,
        parts: [], chat: {}
      },
      failures: 0,
      identityVerified: true,
      stage: 'accepted',
      workId: crypto.randomUUID()
    }
    const stale = { ...actionable, action: undefined, acceptedAt: '2000-01-01T00:00:00Z',
      dedupeKey: 'stale', workId: crypto.randomUUID() }
    const exhausted = { ...actionable, action: undefined, failures: 5,
      dedupeKey: 'exhausted', workId: crypto.randomUUID() }
    await acceptWork(state, actionable)
    await acceptWork(state, stale)
    await acceptWork(state, exhausted)
    await state.disconnect()

    let dispatches = 0
    const originalFetch = globalThis.fetch
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input).includes('/api/workflows/events')) {
        dispatches += 1
        await new Promise(resolve => setTimeout(resolve, 20))
        return new Response('{}', { status: 200 })
      }
      return originalFetch(input as RequestInfo, init)
    }) as typeof fetch
    const first = createGooglechatbot(loadConfig(CHATBOT_ENV), { state })
    const second = createGooglechatbot(loadConfig(CHATBOT_ENV), { state })
    await Promise.all([first.stateConnected, second.stateConnected])
    await waitFor(async () => (await state.get(workKey(actionable.workId))) === null)
    await waitFor(async () =>
      (await state.get(workKey(stale.workId))) === null
      && (await state.get(workKey(exhausted.workId))) === null
    )
    expect(dispatches).toBe(1)
    globalThis.fetch = originalFetch
  })

  test('dedupes exact action redelivery but dispatches distinct user/function/parameters', async () => {
    const envelope = {
      type: 'CARD_CLICKED',
      eventTime: NOW_ISO,
      space: { name: 'spaces/AAAA', type: 'SPACE' },
      message: { name: 'spaces/AAAA/messages/M3' },
      user: { name: 'users/U1' },
      common: { invokedFunction: 'reject' }
    }
    const bot = app()
    const post = () =>
      postEvent(bot, envelope)

    const first = await post()
    const second = await post()
    await postEvent(bot, { ...envelope, user: { name: 'users/U2' } })
    await postEvent(bot, { ...envelope, common: { invokedFunction: 'approve' } })
    await postEvent(bot, {
      ...envelope,
      common: { invokedFunction: 'reject', parameters: { reason: 'changed' } }
    })

    expect(first.status).toBe(200)
    expect(second.status).toBe(200)

    await waitFor(() => mock.calls.filter(c => c.url.includes('/api/workflows/events')).length === 4)
    // Give any (incorrect) exact-redelivery dispatch a moment to land before asserting.
    await new Promise(resolve => setTimeout(resolve, 30))
    const dispatches = mock.calls.filter(c => c.url.includes('/api/workflows/events'))
    expect(dispatches).toHaveLength(4)
  })

  test('Add-ons commands/forms dispatch typed events and malformed actions do not dispatch', async () => {
    const bot = app()
    const post = (body: unknown) => postEvent(bot, body)

    await post({
      chat: {
        eventTime: NOW_ISO,
        user: { name: 'users/U1' },
        appCommandPayload: {
          space: { name: 'spaces/AAAA', type: 'SPACE' },
          message: { name: 'spaces/AAAA/messages/M4' },
          appCommandMetadata: { appCommandId: '42', appCommandType: 'QUICK_COMMAND' }
        }
      }
    })
    await post({
      commonEventObject: {
        parameters: { actionName: 'save' },
        formInputs: { title: { stringInputs: { value: ['hello'] } } }
      },
      chat: {
        eventTime: NOW_ISO,
        user: { name: 'users/U1' },
        buttonClickedPayload: {
          space: { name: 'spaces/AAAA', type: 'SPACE' },
          message: { name: 'spaces/AAAA/messages/M4' },
          dialogEventType: 'SUBMIT_DIALOG'
        }
      }
    })
    await post({
      chat: {
        eventTime: NOW_ISO,
        user: { name: 'users/U1' },
        buttonClickedPayload: {
          space: { name: 'spaces/AAAA', type: 'SPACE' },
          message: { name: 'spaces/AAAA/messages/M5' }
        }
      }
    })

    await waitFor(() => mock.calls.filter(c => c.url.includes('/api/workflows/events')).length === 2)
    await new Promise(resolve => setTimeout(resolve, 30))
    const dispatches = mock.calls
      .filter(c => c.url.includes('/api/workflows/events'))
      .map(c => c.body as { event_name?: string; payload?: { event_type?: string } })
    expect(dispatches.map(d => d.event_name)).toEqual([
      'google_chat.app_command.42',
      'google_chat.submit_form.save'
    ])
    expect(dispatches.map(d => d.payload?.event_type)).toEqual(['app_command', 'submit_form'])
  })
})

describe('googlechatbot harness resolution precedence (message-overrides-strategy + space-defaults)', () => {
  const dmEnvelope = (text: string) => ({
    type: 'MESSAGE',
    eventTime: NOW_ISO,
    space: { name: 'spaces/AAAA', type: 'DIRECT_MESSAGE', singleUserBotDm: true },
    message: {
      name: 'spaces/AAAA/messages/M1',
      text,
      sender: { name: 'users/U1', displayName: 'Alice', email: 'alice@openfort.xyz' }
    },
    user: { name: 'users/U1', displayName: 'Alice', email: 'alice@openfort.xyz' }
  })

  const post = async (
    env: Record<string, string>,
    text: string,
    state = createMemoryState()
  ): Promise<{ harness_type?: string; persona_id?: string }> => {
    const app = createGooglechatbot(loadConfig({ ...CHATBOT_ENV, ...env }), {
      state
    }).app
    await postEvent(app, dmEnvelope(text))
    await waitFor(() =>
      mock.calls.some(c => c.method === 'POST' && /\/api\/session\/[^/]+$/.test(c.url))
    )
    const createSessionCall = mock.calls.find(
      c => c.method === 'POST' && /\/api\/session\/[^/]+$/.test(c.url)
    )
    return (createSessionCall?.body ?? {}) as { harness_type?: string; persona_id?: string }
  }

  test('with neither an inline override nor a space default, the deployment default wins', async () => {
    const body = await post({}, 'deploy the thing')
    expect(body.harness_type).toBe('codex')
  })

  test('a space default is applied when no inline override is present', async () => {
    const body = await post(
      { GOOGLECHATBOT_SPACE_DEFAULTS: JSON.stringify({ AAAA: { harness: 'claude' } }) },
      'deploy the thing'
    )
    expect(body.harness_type).toBe('claudecode')
  })

  test('space persona reaches session creation and an inline persona overrides it', async () => {
    const env = { GOOGLECHATBOT_SPACE_DEFAULTS: JSON.stringify({ AAAA: { persona: 'eng', harness: 'pi' } }) }
    const body = await post(env, 'deploy the thing')
    expect(body.persona_id).toBe('eng')
    expect(body.harness_type).toBe('pi')
    mock.calls.length = 0
    const override = await post(env, '--persona ops deploy the thing')
    expect(override.persona_id).toBe('ops')
  })

  test('a pinned persona, including no persona, survives new flags and space defaults', async () => {
    for (const personaId of ['pinned', null]) {
      mock.calls.length = 0
      const state = createMemoryState()
      await state.connect()
      await state.set(threadStateKey('chat:spaces:AAAA:spaces:AAAA:messages:M1'), { personaId })
      const body = await post(
        { GOOGLECHATBOT_SPACE_DEFAULTS: JSON.stringify({ AAAA: { persona: 'eng' } }) },
        '--persona ops deploy the thing', state
      )
      expect(body.persona_id).toBe(personaId ?? undefined)
    }
  })

  test.each([
    ['--amp --model deep run this', {}],
    ['run this', { GOOGLECHATBOT_SPACE_DEFAULTS: JSON.stringify({ AAAA: { harness: 'amp', model: 'deep' } }) }]
  ])('disabled selections fall back before session creation (%s)', async (text, env) => {
    const body = await post({ ...env, GOOGLECHATBOT_ENABLED_HARNESSES: 'codex' }, text)
    expect(body.harness_type).toBe('codex')
  })

  test('disabled sticky harness cannot bypass the deployment gate', async () => {
    const state = createMemoryState()
    await state.connect()
    await state.set(threadStateKey('chat:spaces:AAAA:spaces:AAAA:messages:M1'), {
      harnessType: 'amp', model: 'deep', provider: 'openrouter'
    })
    const body = await post({ GOOGLECHATBOT_ENABLED_HARNESSES: 'codex' }, 'run this', state)
    expect(body.harness_type).toBe('codex')
    await waitFor(() => mock.calls.some(call => call.url.endsWith('/execute')))
    const execution = mock.calls.find(call => call.url.endsWith('/execute'))?.body
    expect(JSON.stringify(execution)).not.toContain('deep')
    expect(JSON.stringify(execution)).not.toContain('openrouter')
  })

  test('a persona-pinned model drops the sticky model and provider', async () => {
    const state = createMemoryState()
    await state.connect()
    await state.set(threadStateKey('chat:spaces:AAAA:spaces:AAAA:messages:M1'), {
      model: 'deep', provider: 'openrouter'
    })
    mock.sessionFields.persona_model = 'gpt-6.1-sol'
    await post({}, 'run this', state)
    await waitFor(() => mock.calls.some(call => call.url.endsWith('/execute')))
    const execution = JSON.stringify(mock.calls.find(call => call.url.endsWith('/execute'))?.body)
    expect(execution).not.toContain('deep')
    expect(execution).not.toContain('openrouter')
  })

  test('the OMP selector reaches the durable session API', async () => {
    const body = await post({}, '--omp run this')
    expect(body.harness_type).toBe('omp')
  })

  test('an inline override takes precedence over the space default', async () => {
    const body = await post(
      { GOOGLECHATBOT_SPACE_DEFAULTS: JSON.stringify({ AAAA: { harness: 'claude' } }) },
      '--codex deploy the thing'
    )
    expect(body.harness_type).toBe('codex')
  })
})

describe('googlechatbot DM thread transcript', () => {
  const DM_THREAD_KEY = 'chat:spaces:AAAA:spaces:AAAA:threads:T1'
  const SPACE_THREAD_KEY = 'chat:spaces:BBBB:spaces:BBBB:threads:T2'

  const dmEvent = (messageId: string, text: string) => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      type: 'MESSAGE',
      eventTime: NOW_ISO,
      space: { name: 'spaces/AAAA', spaceType: 'DIRECT_MESSAGE', singleUserBotDm: true },
      message: {
        name: `spaces/AAAA/messages/${messageId}`,
        text,
        thread: { name: 'spaces/AAAA/threads/T1' },
        sender: { name: 'users/U1', displayName: 'Alice', type: 'HUMAN' }
      },
      user: { name: 'users/U1', displayName: 'Alice' }
    })
  })

  const transcriptOf = async (state: ReturnType<typeof createMemoryState>) =>
    (await state.get<GoogleChatThreadState>(threadStateKey(DM_THREAD_KEY)))?.transcript ?? []

  // Scoped to one thread: background work from earlier tests keeps calling the
  // live global fetch and lands in the same `calls` array.
  const sessionCalls = (threadKey: string, action: string) => mock.calls.filter(
    c => c.method === 'POST'
      && decodeURIComponent(c.url).includes(`/api/session/${threadKey}/${action}`)
  )

  const appended = (threadKey = DM_THREAD_KEY) => sessionCalls(threadKey, 'messages')
    .flatMap(c =>
      ((c.body as { messages?: Array<{ client_message_id?: string }> })?.messages ?? []))

  const executes = (threadKey = DM_THREAD_KEY) => sessionCalls(threadKey, 'execute')
    .map(c => c.body as { input_lines: string[] })

  const threadContext = (execute: { input_lines: string[] }): string => {
    const line = JSON.parse(execute.input_lines[0] ?? '{}') as {
      message?: { content?: Array<{ text?: string }> }
    }
    return (line.message?.content ?? [])
      .map(part => part.text ?? '')
      .find(text => text.includes('Google Chat Thread Context')) ?? ''
  }

  const listCalls = (space: string) =>
    mock.calls.filter(c => c.method === 'GET' && c.url.includes(`${space}/messages?`))

  test('a second DM turn carries the first turn from the transcript, no Google read', async () => {
    const state = createMemoryState()
    const bot = createGooglechatbot(loadConfig(CHATBOT_ENV), { state }).app

    mock.answers.push({ threadKey: DM_THREAD_KEY, answer: 'the deploy finished' })
    await bot.request('/api/chat/events', dmEvent('M1', 'did the deploy finish?'))
    await waitFor(async () => (await transcriptOf(state)).length === 2)

    mock.answers.push({ threadKey: DM_THREAD_KEY, answer: 'yes, twice' })
    await bot.request('/api/chat/events', dmEvent('M2', 'and the second one?'))
    await waitFor(async () => (await transcriptOf(state)).length === 4)

    for (const call of sessionCalls(DM_THREAD_KEY, 'messages')) {
      expect((call.body as { forward_to_active_execution?: boolean }).forward_to_active_execution)
        .toBe(false)
    }
    const context = threadContext(executes()[1]!)
    expect(context).toContain('did the deploy finish?')
    expect(context).toContain('the deploy finished')

    // Every accepted message and every delivered answer, once, under its
    // Google message name (the answer replaces the ack, so it keeps that name).
    const ids = appended().map(message => message.client_message_id)
    const ackName = /^spaces\/AAAA\/messages\/client-centaur-ack-[a-f0-9]{32}$/
    expect(ids).toHaveLength(4)
    expect(ids[0]).toBe('spaces/AAAA/messages/M1')
    expect(ids[1]).toMatch(ackName)
    expect(ids[2]).toBe('spaces/AAAA/messages/M2')
    expect(ids[3]).toMatch(ackName)
    expect(ids[1]).not.toBe(ids[3])
    expect((await transcriptOf(state)).map(entry => [entry.role, entry.text])).toEqual([
      ['user', 'did the deploy finish?'],
      ['assistant', 'the deploy finished'],
      ['user', 'and the second one?'],
      ['assistant', 'yes, twice']
    ])
    expect(listCalls('spaces/AAAA')).toHaveLength(0)
  // Two turns of ack + final writes, one per-space quota window apart, do not fit bun's 5s default.
  }, 30_000)

  test('redelivering a DM webhook grows neither the transcript nor session_messages', async () => {
    const state = createMemoryState()
    const bot = createGooglechatbot(loadConfig(CHATBOT_ENV), { state }).app

    mock.answers.push({ threadKey: DM_THREAD_KEY, answer: 'once is enough' })
    await bot.request('/api/chat/events', dmEvent('M1', 'run it'))
    await waitFor(async () => (await transcriptOf(state)).length === 2)
    const appendsBefore = appended().length

    await bot.request('/api/chat/events', dmEvent('M1', 'run it'))
    await new Promise(resolve => setTimeout(resolve, 50))

    expect(await transcriptOf(state)).toHaveLength(2)
    expect(appended()).toHaveLength(appendsBefore)
  }, 30_000)

  test('a folded DM turn enters the transcript and only it is appended', async () => {
    const state = createMemoryState()
    await state.connect()
    await state.set(threadStateKey(DM_THREAD_KEY), {
      forwardedMessageIds: ['spaces/AAAA/messages/M0'],
      transcript: [{
        id: 'spaces/AAAA/messages/M0',
        role: 'user',
        text: 'earlier',
        userId: 'users/U1',
        userName: 'Alice',
        attachments: []
      }]
    } satisfies GoogleChatThreadState)
    await state.disconnect()
    mock.activeThreads.push(DM_THREAD_KEY)
    const bot = createGooglechatbot(loadConfig(CHATBOT_ENV), { state }).app

    await bot.request('/api/chat/events', dmEvent('M1', 'and this'))
    await waitFor(async () => (await transcriptOf(state)).length === 2)

    expect(executes()).toHaveLength(0)
    for (const call of sessionCalls(DM_THREAD_KEY, 'messages')) {
      expect((call.body as { forward_to_active_execution?: boolean }).forward_to_active_execution)
        .not.toBe(false)
    }
    // The stored transcript is not re-steered into the live run.
    expect(appended().map(message => message.client_message_id))
      .toEqual(['spaces/AAAA/messages/M1'])
    expect((await transcriptOf(state)).map(entry => entry.text)).toEqual(['earlier', 'and this'])

    // slackbotv2 #1519 parity: the folded message is acknowledged with a
    // steering notice (the edited ack) instead of a silently deleted bubble.
    await waitFor(async () =>
      ((await state.get<GoogleChatThreadState>(threadStateKey(DM_THREAD_KEY)))
        ?.steeringAckMessageNames?.length ?? 0) > 0
    )
    const steering = mock.calls.find(c =>
      c.method === 'PATCH' && (c.body as { text?: string })?.text?.includes('running turn')
    )
    expect(steering).toBeTruthy()
    expect(mock.calls.some(c => c.method === 'DELETE')).toBe(false)
    expect((await state.get<GoogleChatThreadState>(threadStateKey(DM_THREAD_KEY)))
      ?.steeringAckMessageNames).toEqual([new URL(steering!.url).pathname.replace(/^\/v1\//, '')])
  })

  test('a shared-space follow-up from another sender is not folded into the running turn', async () => {
    // The run's proxy carries the starter's own grants (their desktop), so a
    // message from anyone else must not steer it. This event carries no
    // verified email at all, which is the same refusal.
    const state = createMemoryState()
    await state.connect()
    await state.set(threadStateKey(SPACE_THREAD_KEY), {
      activeExecution: true,
      activeRequesterEmail: 'ada@openfort.xyz'
    } satisfies GoogleChatThreadState)
    await state.disconnect()
    mock.activeThreads.push(SPACE_THREAD_KEY)
    const bot = createGooglechatbot(loadConfig(CHATBOT_ENV), { state }).app

    await postEvent(bot, {
      type: 'MESSAGE',
      eventTime: NOW_ISO,
      space: { name: 'spaces/BBBB', spaceType: 'SPACE' },
      message: {
        name: 'spaces/BBBB/messages/OTHER1',
        text: 'take a screenshot for me too',
        thread: { name: 'spaces/BBBB/threads/T2' },
        threadReply: true,
        sender: { name: 'users/U2', displayName: 'Joan', type: 'HUMAN' },
        annotations: [{
          type: 'USER_MENTION',
          userMention: { user: { name: 'users/123456789', type: 'BOT' }, type: 'MENTION' }
        }]
      },
      user: { name: 'users/U2', displayName: 'Joan' }
    })

    await waitFor(() => mock.calls.some(c =>
      c.method === 'PATCH' && (c.body as { text?: string })?.text?.includes('still running')
    ))
    expect(executes(SPACE_THREAD_KEY)).toHaveLength(0)
    expect(appended(SPACE_THREAD_KEY)).toHaveLength(0)
    expect(mock.calls.some(c =>
      c.method === 'PATCH' && (c.body as { text?: string })?.text?.includes('running turn')
    )).toBe(false)
    const stored = await state.get<GoogleChatThreadState>(threadStateKey(SPACE_THREAD_KEY))
    expect(stored?.activeRequesterEmail).toBe('ada@openfort.xyz')
    expect(stored?.forwardedMessageIds ?? []).not.toContain('spaces/BBBB/messages/OTHER1')
  })

  test('finalizing a run deletes the steering notices it collected', async () => {
    const state = createMemoryState()
    await state.connect()
    const threadKey = 'thread-steering-finish'
    await state.set(threadStateKey(threadKey), {
      activeExecution: true,
      steeringAckMessageNames: ['spaces/AAAA/messages/S1', 'spaces/AAAA/messages/S2']
    } satisfies GoogleChatThreadState)
    const work = obligation({
      ackMessageName: 'spaces/AAAA/messages/ACK1',
      canonicalFinal: { answer: 'durable final answer' },
      event: { thread_key: threadKey },
      executionId: 'exec-steering-finish',
      stage: 'rendering'
    })
    await acceptWork(state, work)
    await state.disconnect()

    const runtime = createGooglechatbot(loadConfig(CHATBOT_ENV), { state })
    runtime.client.updateMessage = async () => ({})
    await runtime.stateConnected
    await waitFor(async () => (await state.get(workKey(work.workId))) === null)

    const deleted = mock.calls
      .filter(c => c.method === 'DELETE')
      .map(c => new URL(c.url).pathname.replace(/^\/v1\//, ''))
    expect(deleted.sort()).toEqual(['spaces/AAAA/messages/S1', 'spaces/AAAA/messages/S2'])
    const stored = await state.get<GoogleChatThreadState>(threadStateKey(threadKey))
    expect(stored?.activeExecution).toBe(false)
    expect(stored?.steeringAckMessageNames).toEqual([])
  })

  test('a recovered DM final is recorded under the name it was delivered under', async () => {
    for (const updateWorks of [true, false]) {
      const state = createMemoryState()
      await state.connect()
      const work = obligation({
        ackMessageName: 'spaces/AAAA/messages/ACK1',
        canonicalFinal: { answer: 'durable final answer' },
        executionId: 'exec-dm-recovery',
        stage: 'rendering'
      })
      await acceptWork(state, work)
      await state.disconnect()

      const runtime = createGooglechatbot(loadConfig(CHATBOT_ENV), { state })
      runtime.client.updateMessage = async () => {
        if (!updateWorks) {
          throw new ChatApiError('PATCH', 'spaces/AAAA/messages/ACK1', 404, 'NOT_FOUND')
        }
        return {}
      }
      runtime.client.createMessage = async (_space, _body, opts) =>
        ({ name: `spaces/AAAA/messages/${opts?.messageId}` })
      await runtime.stateConnected
      await waitFor(async () => (await state.get(workKey(work.workId))) === null)

      const stored = await state.get<GoogleChatThreadState>(
        threadStateKey(work.event!.thread_key)
      )
      expect(stored?.transcript).toEqual([{
        id: updateWorks
          ? 'spaces/AAAA/messages/ACK1'
          : `spaces/AAAA/messages/client-centaur-${work.workId.replace(/-/g, '')}`,
        role: 'assistant',
        text: 'durable final answer',
        userId: '',
        userName: 'Centaur',
        attachments: []
      }])
    }
  })

  test('a named-space thread reply still lists Google history and appends it', async () => {
    mock.listed.push({
      name: 'spaces/BBBB/messages/OLD',
      text: 'the earlier turn',
      createTime: NOW_ISO,
      sender: { name: 'users/U1', displayName: 'Alice', type: 'HUMAN' }
    })
    const bot = createGooglechatbot(loadConfig(CHATBOT_ENV), { state: createMemoryState() }).app

    await postEvent(bot, {
      type: 'MESSAGE',
      eventTime: NOW_ISO,
      space: { name: 'spaces/BBBB', spaceType: 'SPACE' },
      message: {
        name: 'spaces/BBBB/messages/SP1',
        text: 'and now?',
        thread: { name: 'spaces/BBBB/threads/T2' },
        threadReply: true,
        sender: { name: 'users/U1', displayName: 'Alice', type: 'HUMAN' },
        annotations: [{
          type: 'USER_MENTION',
          userMention: { user: { name: 'users/123456789', type: 'BOT' }, type: 'MENTION' }
        }]
      },
      user: { name: 'users/U1', displayName: 'Alice' }
    })

    await waitFor(() => executes(SPACE_THREAD_KEY).length === 1)
    expect(listCalls('spaces/BBBB').length).toBeGreaterThan(0)
    expect(appended(SPACE_THREAD_KEY).map(message => message.client_message_id)).toEqual([
      'spaces/BBBB/messages/OLD',
      'spaces/BBBB/messages/SP1'
    ])
    expect(threadContext(executes(SPACE_THREAD_KEY)[0]!)).toContain('the earlier turn')
  })
})
