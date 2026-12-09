import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createMemoryState } from '@chat-adapter/state-memory'
import { createGooglechatbot, type Googlechatbot, type ProactivityRuntime } from './index'
import { loadConfig } from './config'
import { STOP_CARD_FUNCTION } from './renderer'
import { acceptWork, type GoogleChatWorkObligation } from './state'
import { installSessionMock, threadKeyFor, waitFor, type SessionMock } from './test-session-mock'

const ENV = {
  CHAT_EVENTS_PATH: '/api/chat/events',
  GOOGLECHATBOT_DEFAULT_HARNESS: 'nanocode',
  GOOGLECHATBOT_REQUIRE_SIGNED_REQUESTS: 'false',
  GOOGLECHATBOT_RECOVERY_SWEEP_INTERVAL_MS: '3600000'
}
const SENTINEL = 'RERUN_IN_SANDBOX: needs a browser'
const FAILED = 'the sandbox run could not complete it'
const DM_THREAD = threadKeyFor('DM', 'T1')
const BOT = 'users/123456789'
const runtimes: Googlechatbot[] = []

type Message = Record<string, unknown>
type Body = { harness_type?: string; idempotency_key?: string; metadata?: Message; input_lines?: unknown }

function post(body: unknown) {
  return { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
}

function dmEvent(id: string, text: string) {
  return post({
    type: 'MESSAGE',
    eventTime: new Date().toISOString(),
    space: { name: 'spaces/DM', spaceType: 'DIRECT_MESSAGE', singleUserBotDm: true },
    message: {
      name: `spaces/DM/messages/${id}`,
      text,
      thread: { name: 'spaces/DM/threads/T1' },
      threadReply: true,
      sender: { name: 'users/U1', displayName: 'Alice', type: 'HUMAN' }
    },
    user: { name: 'users/U1', displayName: 'Alice', type: 'HUMAN' }
  })
}

function roomMessage(id: string, text: string, mention: boolean) {
  return post({
    type: 'MESSAGE',
    eventTime: new Date().toISOString(),
    space: { name: 'spaces/ROOM', spaceType: 'SPACE' },
    message: {
      name: `spaces/ROOM/messages/${id}`,
      text,
      thread: { name: 'spaces/ROOM/threads/T1' },
      threadReply: true,
      sender: { name: 'users/U1', displayName: 'Alice', type: 'HUMAN' },
      ...(mention
        ? { annotations: [{ type: 'USER_MENTION', userMention: { user: { name: BOT, type: 'BOT' }, type: 'MENTION' } }] }
        : {})
    },
    user: { name: 'users/U1', displayName: 'Alice', type: 'HUMAN' }
  })
}

function stopClick(ackMessageName: string) {
  return post({
    type: 'CARD_CLICKED',
    eventTime: new Date().toISOString(),
    space: { name: 'spaces/DM', spaceType: 'DIRECT_MESSAGE' },
    message: { name: ackMessageName, thread: { name: 'spaces/DM/threads/T1' } },
    user: { name: 'users/U1', displayName: 'Alice', type: 'HUMAN' },
    common: { invokedFunction: STOP_CARD_FUNCTION }
  })
}

describe('a nanocode answer that asks for the sandbox reruns the same message there', () => {
  let mock: SessionMock
  beforeEach(() => {
    mock = installSessionMock()
    mock.echoHarness = true
  })
  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map(runtime => runtime.shutdown(10_000)))
    mock.restore()
  })

  const bot = (env: Record<string, string> = {}, proactivity?: ProactivityRuntime) => {
    const state = createMemoryState()
    const runtime = createGooglechatbot(loadConfig({ ...ENV, ...env }), { state, ...(proactivity ? { proactivity } : {}) })
    runtimes.push(runtime)
    return { app: runtime.app, state }
  }
  const bodies = (suffix: string) => mock.calls
    .filter(call => call.method === 'POST' && new URL(call.url).pathname.endsWith(suffix))
    .map(call => call.body as Body)
  const sessionCreates = () => mock.calls
    .filter(call => call.method === 'POST' && /\/api\/session\/[^/]+$/.test(new URL(call.url).pathname))
    .map(call => call.body as Body)
  const chatTexts = () => mock.calls
    .filter(call => new URL(call.url).hostname === 'chat.googleapis.com')
    .map(call => String((call.body as Message | undefined)?.text ?? ''))
  const posted = (space: string) => [...mock.messages.entries()].filter(([name]) => name.startsWith(`${space}/messages/`))
  /** Lets background work settle, for assertions that nothing more happens. */
  const settle = () => new Promise(resolve => setTimeout(resolve, 150))

  test('the sentinel is never shown; the second run answers in the same message', async () => {
    const { app } = bot()
    await app.request('/api/chat/events', dmEvent('M1', 'open the dashboard and read the chart'))
    await waitFor(() => mock.streams.has('exec-1'))
    mock.finish('exec-1', SENTINEL)
    await waitFor(() => mock.streams.has('exec-2'))

    const [ackName, ack] = posted('spaces/DM')[0]!
    expect(String(ack.text)).toContain('continuing in the sandbox')
    expect(JSON.stringify(mock.messages.get(ackName)!.cardsV2)).toContain(STOP_CARD_FUNCTION)

    // Exactly what `--claude` on the message does: the sandbox harness, the
    // same thread, the same text, the same requester.
    expect(sessionCreates().map(body => body.harness_type)).toEqual(['nanocode', 'claudecode'])
    expect(mock.executions.map(execution => execution.threadKey)).toEqual([DM_THREAD, DM_THREAD])
    const [first, second] = bodies('/execute')
    expect(second!.input_lines).toEqual(first!.input_lines)
    expect(JSON.stringify(first!.input_lines)).toContain('open the dashboard and read the chart')
    expect(second!.metadata).toEqual({ ...first!.metadata, harness_type: 'claudecode' })
    expect(second!.metadata!.user_id).toBe('users/U1')
    // api-rs returns the first execution for a repeated key.
    expect(second!.idempotency_key).not.toBe(first!.idempotency_key)

    mock.finish('exec-2', 'The chart shows 42 signups.')
    await waitFor(() => String(mock.messages.get(ackName)?.text).includes('42 signups'))
    await settle()
    expect(posted('spaces/DM')).toHaveLength(1)
    expect(chatTexts().some(text => text.includes('RERUN_IN_SANDBOX'))).toBe(false)
    expect(mock.executions).toHaveLength(2)
  }, 20_000)

  test('a second sentinel ends in one plain failure line, never a third run', async () => {
    const { app } = bot()
    await app.request('/api/chat/events', dmEvent('M1', 'open the dashboard'))
    await waitFor(() => mock.streams.has('exec-1'))
    mock.finish('exec-1', SENTINEL)
    await waitFor(() => mock.streams.has('exec-2'))
    mock.finish('exec-2', 'RERUN_IN_SANDBOX: still no browser')

    await waitFor(() => posted('spaces/DM').some(([, message]) => String(message.text).includes(FAILED)))
    await settle()
    expect(mock.executions).toHaveLength(2)
    expect(posted('spaces/DM')).toHaveLength(1)
    expect(chatTexts().some(text => text.includes('RERUN_IN_SANDBOX'))).toBe(false)
  }, 20_000)

  test('nothing reruns off nanocode, with a harness chosen on the message, or with the sandbox disabled', async () => {
    const cases: Array<[Record<string, string>, string]> = [
      [{ GOOGLECHATBOT_DEFAULT_HARNESS: 'codex' }, 'open the dashboard'],
      [{}, 'open the dashboard --nanocode'],
      [{ GOOGLECHATBOT_ENABLED_HARNESSES: 'nanocode,codex' }, 'open the dashboard']
    ]
    for (const [index, [env, text]] of cases.entries()) {
      const { app } = bot(env)
      await app.request('/api/chat/events', dmEvent(`M${index}`, text))
      await waitFor(() => mock.executions.length === index + 1)
      const executionId = mock.executions[index]!.executionId
      await waitFor(() => mock.streams.has(executionId))
      mock.finish(executionId, SENTINEL)
      await waitFor(() => posted('spaces/DM').some(([, message]) => message.text === SENTINEL))
      await settle()
      expect(mock.executions).toHaveLength(index + 1)
      for (const [name] of posted('spaces/DM')) mock.messages.delete(name)
    }
  }, 30_000)

  test('an answer that only mentions the sentinel is delivered as written', async () => {
    const { app } = bot()
    const answer = `I could not open it.\n${SENTINEL}`
    await app.request('/api/chat/events', dmEvent('M1', 'open the dashboard'))
    await waitFor(() => mock.streams.has('exec-1'))
    mock.finish('exec-1', answer)
    await waitFor(() => posted('spaces/DM').some(([, message]) => String(message.text).includes('I could not open it.')))
    await settle()
    expect(mock.executions).toHaveLength(1)
  }, 20_000)

  test('an unmentioned turn never reruns: it has no person asking', async () => {
    const proactivity: ProactivityRuntime = {
      spaces: ['spaces/ROOM'],
      timeoutMs: 100,
      classifier: async () => ({ respond: true, probability: 0.9 })
    }
    const { app } = bot({}, proactivity)
    await app.request('/api/chat/events', roomMessage('M1', 'why is the deploy red?', true))
    await waitFor(() => mock.streams.has('exec-1'))
    mock.finish('exec-1', 'The migration timed out.')
    await waitFor(() => posted('spaces/ROOM').some(([, message]) => String(message.text).includes('timed out')))

    await app.request('/api/chat/events', roomMessage('M2', 'can someone check the dashboard?', false))
    await waitFor(() => mock.streams.has('exec-2'))
    mock.finish('exec-2', SENTINEL)
    await waitFor(() => posted('spaces/ROOM').some(([, message]) => message.text === SENTINEL))
    await settle()
    expect(mock.executions).toHaveLength(2)
  }, 20_000)

  test('a stop still works: text during the second run, the Stop button between the runs', async () => {
    const { app } = bot()
    await app.request('/api/chat/events', dmEvent('M1', 'open the dashboard'))
    await waitFor(() => mock.streams.has('exec-1'))
    mock.finish('exec-1', SENTINEL)
    await waitFor(() => mock.streams.has('exec-2'))
    await app.request('/api/chat/events', dmEvent('STOP', 'stop'))
    await waitFor(() => mock.interrupts.length === 1)
    expect(mock.interrupts[0]).toMatchObject({ executionId: 'exec-2', whileOpen: true })
    const [ackName] = posted('spaces/DM')[0]!
    await waitFor(() => String(mock.messages.get(ackName)?.text).includes('interrupted'))
    expect(mock.executions).toHaveLength(2)

    // The button on the acknowledgement stays bound while the sandbox session
    // is being created: a click then keeps the second run from starting.
    const { app: second } = bot()
    let release = () => {}
    await second.request('/api/chat/events', dmEvent('N1', 'open the other dashboard'))
    await waitFor(() => mock.streams.has('exec-3'))
    mock.beforeSessionCreate = () => new Promise<void>(resolve => {
      release = resolve
    })
    mock.finish('exec-3', SENTINEL)
    const ack = () => posted('spaces/DM').find(([, message]) => String(message.text).includes('continuing in the sandbox'))
    await waitFor(() => ack() !== undefined)
    await second.request('/api/chat/events', stopClick(ack()![0]))
    await settle()
    mock.beforeSessionCreate = undefined
    release()
    await waitFor(() => posted('spaces/DM').some(([, message]) => String(message.text).includes('Stopped before the run started')))
    expect(mock.executions).toHaveLength(3)
  }, 30_000)

  test('a crash while the first run rendered still reruns on recovery, once', async () => {
    const state = createMemoryState()
    await state.connect()
    const work: GoogleChatWorkObligation = {
      acceptedAt: new Date().toISOString(),
      ackMessageName: 'spaces/DM/messages/client-centaur-ack-crashed',
      dedupeKey: 'message:crashed',
      event: {
        thread_key: DM_THREAD, message_id: 'spaces/DM/messages/M1', space_name: 'spaces/DM',
        space_type: 'DIRECT_MESSAGE', user_id: 'users/U1', user_name: 'Alice', is_mention: true,
        parts: [{ type: 'text', text: 'open the dashboard' }],
        chat: { thread_name: 'spaces/DM/threads/T1', message_name: 'spaces/DM/messages/M1' }
      },
      executionId: 'exec-crashed',
      failures: 0,
      identityVerified: false,
      lastEventId: 0,
      sandboxRerun: 'eligible',
      stage: 'rendering',
      workId: crypto.randomUUID()
    }
    await acceptWork(state, work)
    const runtime = createGooglechatbot(
      loadConfig({ ...ENV, GOOGLECHATBOT_RECOVERY_SWEEP_INTERVAL_MS: '100' }),
      { state }
    )
    runtimes.push(runtime)

    await waitFor(() => mock.streams.has('exec-crashed'))
    mock.finish('exec-crashed', SENTINEL)
    await waitFor(() => mock.streams.has('exec-1'))
    expect(sessionCreates().at(-1)!.harness_type).toBe('claudecode')
    mock.finish('exec-1', 'The chart shows 42 signups.')
    await waitFor(() => String(mock.messages.get(work.ackMessageName!)?.text).includes('42 signups'))
    await settle()
    expect(mock.executions).toHaveLength(1)
    expect(chatTexts().some(text => text.includes('RERUN_IN_SANDBOX'))).toBe(false)
  }, 20_000)
})
