import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { createMemoryState } from '@chat-adapter/state-memory'
import { createGooglechatbot, type Googlechatbot } from './index'
import { loadConfig } from './config'
import { generateRsaKeyPair, signJwt } from './chat/test-jwt'
import { installSessionMock, waitFor, type SessionMock } from './test-session-mock'

const PROJECT = 'buttons-project'
const ENDPOINT = 'https://chat.example.test/api/chat/events'
const CLIENT_ID = 'fixture-client.apps.googleusercontent.com'
const SIGNER = 'addon@example.iam.gserviceaccount.com'
const BUTTONS = [
  { label: 'Approve', event_type: 'refund.review', correlation_id: 'refund-42:approve' },
  { label: 'Reject', event_type: 'refund.review', correlation_id: 'refund-42:reject' }
]
const ALICE = { name: 'users/111', displayName: 'Alice', type: 'HUMAN' }
const BOB = { name: 'users/222', displayName: 'Bob', type: 'HUMAN' }
const DIRECTORY: Record<string, string> = { 'users/111': 'alice@example.com', 'users/222': 'bob@example.com' }
const runtimes: Googlechatbot[] = []

type Action = { function: string; parameters: Array<{ key: string; value: string }> }
type Message = Record<string, unknown>

describe('buttons a workflow waits on', () => {
  let mock: SessionMock
  let restoreKeys = () => {}
  beforeEach(() => {
    mock = installSessionMock()
  })
  afterEach(async () => {
    await Promise.all(runtimes.splice(0).map(runtime => runtime.shutdown(10_000)))
    restoreKeys()
    mock.restore()
  })

  /** A bot whose ingress checks Google's signature, with the keys to sign. */
  async function signedBot(env: Record<string, string> = {}) {
    const pair = await generateRsaKeyPair()
    const kid = 'workflow-buttons-test'
    const jwk = { ...await crypto.subtle.exportKey('jwk', pair.publicKey), kid }
    const inner = globalThis.fetch
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      const url = String(input)
      if (url.includes('/service_accounts/v1/jwk/') || url.includes('/oauth2/v3/certs')) {
        return Response.json({ keys: [jwk] }, { headers: { 'cache-control': 'max-age=3600' } })
      }
      return inner(input as string, init)
    }) as typeof fetch
    restoreKeys = () => {
      globalThis.fetch = inner
    }
    const now = Math.floor(Date.now() / 1000)
    const sign = (claims: Record<string, unknown>) =>
      signJwt({ privateKey: pair.privateKey, kid, claims: { iat: now, exp: now + 300, ...claims } })
    const runtime = createGooglechatbot(loadConfig({
      CHAT_EVENTS_PATH: '/api/chat/events',
      GOOGLECHATBOT_INTERNAL_API_KEY: 'secret',
      GOOGLECHATBOT_RECOVERY_SWEEP_INTERVAL_MS: '3600000',
      GOOGLECHATBOT_PROJECT_NUMBER: PROJECT,
      ...env
    }), { state: createMemoryState() })
    runtimes.push(runtime)
    runtime.client.lookupSenderEmail = async name => DIRECTORY[name] ?? null
    return { runtime, sign, token: await sign({ iss: 'chat@system.gserviceaccount.com', aud: PROJECT }) }
  }

  const send = (runtime: Googlechatbot, body: unknown, space = 'ROOM') =>
    runtime.app.request(`/api/chat/spaces/${space}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
      body: JSON.stringify(body)
    })
  const deliver = (runtime: Googlechatbot, body: unknown, token: string | null) =>
    runtime.app.request('/api/chat/events', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body)
    })
  const actionsOn = (message: Message | undefined): Array<{ text: string; action: Action }> => {
    const cards = (message?.cardsV2 ?? []) as Array<{ card: { sections: Array<{ widgets: Array<{
      buttonList?: { buttons: Array<{ text: string; onClick: { action: Action } }> }
    }> }> } }>
    return cards.flatMap(card => card.card.sections.flatMap(section => section.widgets.flatMap(widget =>
      (widget.buttonList?.buttons ?? []).map(button => ({ text: button.text, action: button.onClick.action })))))
  }
  const click = (
    messageName: string,
    action: Action,
    opts: { user?: typeof ALICE; space?: string; eventTime?: string } = {}
  ) => ({
    type: 'CARD_CLICKED',
    eventTime: opts.eventTime ?? new Date().toISOString(),
    space: { name: opts.space ?? 'spaces/ROOM', spaceType: 'SPACE' },
    message: {
      name: messageName,
      thread: { name: 'spaces/ROOM/threads/T1' },
      sender: { name: 'users/123456789', type: 'BOT' }
    },
    user: opts.user ?? ALICE,
    common: {
      invokedFunction: action.function,
      parameters: Object.fromEntries(action.parameters.map(parameter => [parameter.key, parameter.value]))
    }
  })
  const emitted = () => mock.calls
    .filter(call => call.url.includes('/api/workflows/events'))
    .map(call => call.body as Record<string, unknown>)
  const settle = () => new Promise(resolve => setTimeout(resolve, 150))
  async function posted(runtime: Googlechatbot): Promise<{ name: string; actions: ReturnType<typeof actionsOn> }> {
    const response = await send(runtime, { text: 'Refund 42?', thread_name: 'spaces/ROOM/threads/T1', buttons: BUTTONS })
    expect(response.status).toBe(200)
    const { name } = await response.json() as { name: string }
    return { name, actions: actionsOn(mock.messages.get(name)) }
  }

  test('the send route shows the buttons as one card under the text, in the given thread', async () => {
    const { runtime } = await signedBot()
    const { name, actions } = await posted(runtime)
    const message = mock.messages.get(name)!
    expect(message.text).toBe('Refund 42?')
    expect(message.thread).toEqual({ name: 'spaces/ROOM/threads/T1' })
    expect(message.cardsV2).toHaveLength(1)
    expect(actions.map(button => button.text)).toEqual(['Approve', 'Reject'])
    // The card carries no caller value a click could tamper with.
    expect(JSON.stringify(message.cardsV2)).not.toContain('refund')
  })

  test('a click emits the event a Python workflow waits on, with the verified clicker and the label', async () => {
    const { runtime, token } = await signedBot()
    const { name, actions } = await posted(runtime)
    expect((await deliver(runtime, click(name, actions[0]!.action), token)).status).toBe(200)
    await waitFor(() => emitted().length === 1)
    expect(emitted()[0]).toEqual({
      event_type: 'refund.review',
      correlation_id: 'refund-42:approve',
      payload: {
        event_type: 'refund.review',
        correlation_id: 'refund-42:approve',
        label: 'Approve',
        user_email: 'alice@example.com',
        user_id: 'users/111',
        user_name: 'Alice',
        space_name: 'spaces/ROOM',
        message_name: name,
        thread_name: 'spaces/ROOM/threads/T1'
      }
    })

    // The card now names the choice and the person, and offers nothing to click.
    await waitFor(() => actionsOn(mock.messages.get(name)).length === 0)
    const after = mock.messages.get(name)!
    expect(after.text).toBe('Refund 42?')
    expect(JSON.stringify(after.cardsV2)).toContain('Approve')
    expect(JSON.stringify(after.cardsV2)).toContain('Alice')
    expect(JSON.stringify(after.cardsV2)).not.toContain('Reject')
  })

  test('only the first click counts: a redelivery, a second press, and another person emit nothing more', async () => {
    const { runtime, token } = await signedBot()
    const { name, actions } = await posted(runtime)
    const first = click(name, actions[1]!.action)
    await deliver(runtime, first, token)
    await waitFor(() => emitted().length === 1)
    await deliver(runtime, first, token)
    await deliver(runtime, click(name, actions[1]!.action, { eventTime: new Date(Date.now() + 1_000).toISOString() }), token)
    await deliver(runtime, click(name, actions[0]!.action, { user: BOB }), token)
    await settle()
    expect(emitted()).toHaveLength(1)
    expect(emitted()[0]).toMatchObject({ correlation_id: 'refund-42:reject', payload: { label: 'Reject', user_email: 'alice@example.com' } })
    expect(JSON.stringify(mock.messages.get(name)!.cardsV2)).not.toContain('Bob')
  })

  test('a click is refused without a signed request or without a verified email for the clicker', async () => {
    const { runtime, token } = await signedBot()
    const { name, actions } = await posted(runtime)
    expect((await deliver(runtime, click(name, actions[0]!.action), null)).status).toBe(401)
    const stranger = { name: 'users/999', displayName: 'Stranger', type: 'HUMAN' }
    expect((await deliver(runtime, click(name, actions[0]!.action, { user: stranger }), token)).status).toBe(200)

    // A deployment that does not check signatures accepts the delivery and
    // still never emits: nothing in it was authenticated.
    const unsigned = createGooglechatbot(loadConfig({
      CHAT_EVENTS_PATH: '/api/chat/events',
      GOOGLECHATBOT_INTERNAL_API_KEY: 'secret',
      GOOGLECHATBOT_RECOVERY_SWEEP_INTERVAL_MS: '3600000',
      GOOGLECHATBOT_REQUIRE_SIGNED_REQUESTS: 'false'
    }), { state: createMemoryState() })
    runtimes.push(unsigned)
    unsigned.client.lookupSenderEmail = async name => DIRECTORY[name] ?? null
    const other = await posted(unsigned)
    expect((await deliver(unsigned, click(other.name, other.actions[0]!.action), null)).status).toBe(200)

    await settle()
    expect(emitted()).toHaveLength(0)
    expect(actionsOn(mock.messages.get(name))).toHaveLength(2)
    expect(actionsOn(mock.messages.get(other.name))).toHaveLength(2)

    // The buttons still work for a verified person afterwards.
    await deliver(runtime, click(name, actions[0]!.action), token)
    await waitFor(() => emitted().length === 1)
  })

  test('a click that names no posted button, or comes from another space, emits nothing', async () => {
    const { runtime, token } = await signedBot()
    const { name, actions } = await posted(runtime)
    const action = actions[0]!.action
    const withParameters = (parameters: Record<string, string>): Action => ({
      function: action.function,
      parameters: Object.entries(parameters).map(([key, value]) => ({ key, value }))
    })
    const realToken = action.parameters.find(parameter => parameter.key === 'token')!.value
    await deliver(runtime, click(name, withParameters({ token: crypto.randomUUID(), index: '0' })), token)
    await deliver(runtime, click(name, withParameters({ token: realToken, index: '7' })), token)
    await deliver(runtime, click(name, withParameters({ event_type: 'refund.review', correlation_id: 'refund-42:approve' })), token)
    await deliver(runtime, click(name, action, { space: 'spaces/OTHER' }), token)
    await deliver(runtime, click('spaces/OTHER/messages/M1', action), token)
    await settle()
    expect(emitted()).toHaveLength(0)
    expect(actionsOn(mock.messages.get(name))).toHaveLength(2)
  })

  test('a failed dispatch leaves the buttons live for the next click', async () => {
    const { runtime, token } = await signedBot()
    const { name, actions } = await posted(runtime)
    const working = globalThis.fetch
    let failures = 0
    globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
      if (String(input).includes('/api/workflows/events')) {
        failures += 1
        return new Response('{"error":"down"}', { status: 503 })
      }
      return working(input as string, init)
    }) as typeof fetch
    await deliver(runtime, click(name, actions[0]!.action), token)
    await waitFor(() => failures > 0)
    await settle()
    globalThis.fetch = working
    expect(actionsOn(mock.messages.get(name))).toHaveLength(2)

    await deliver(runtime, click(name, actions[0]!.action, { user: BOB, eventTime: new Date(Date.now() + 1_000).toISOString() }), token)
    await waitFor(() => emitted().length === 1)
    expect(emitted()[0]).toMatchObject({ payload: { label: 'Approve', user_email: 'bob@example.com' } })
  })

  test('malformed buttons are rejected before anything is sent; plain sends are unchanged', async () => {
    const { runtime } = await signedBot()
    const invalid: unknown[] = [
      [],
      'Approve',
      [{ label: 'Approve', event_type: 'refund.review' }],
      [{ label: ' ', event_type: 'refund.review', correlation_id: 'c' }],
      [{ label: 'Approve', event_type: '', correlation_id: 'c' }],
      [{ label: 'x'.repeat(41), event_type: 'refund.review', correlation_id: 'c' }],
      Array.from({ length: 7 }, (_, index) => ({ label: `B${index}`, event_type: 't', correlation_id: `c${index}` }))
    ]
    for (const buttons of invalid) {
      expect((await send(runtime, { text: 'Refund 42?', buttons })).status).toBe(400)
    }
    expect(mock.messages.size).toBe(0)

    const plain = await send(runtime, { text: 'no buttons' })
    expect(plain.status).toBe(200)
    const { name } = await plain.json() as { name: string }
    expect(mock.messages.get(name)).toEqual({ name, text: 'no buttons' })
  })

  test('a Workspace Add-on button calls back to the endpoint and its click carries the token email', async () => {
    mock.requireAddonCallback = ENDPOINT
    const { runtime, sign } = await signedBot({
      GOOGLECHATBOT_INGRESS_MODE: 'workspace_addon',
      GOOGLECHATBOT_WEBHOOK_AUDIENCE: ENDPOINT,
      GOOGLECHATBOT_ADDON_SERVICE_ACCOUNT_EMAIL: SIGNER,
      GOOGLECHATBOT_ADDON_OAUTH_CLIENT_ID: CLIENT_ID
    })
    const system = await sign({ iss: 'https://accounts.google.com', aud: ENDPOINT, email: SIGNER, email_verified: true })
    const userIdToken = await sign({
      iss: 'https://accounts.google.com', aud: CLIENT_ID, sub: '111', email: 'alice@addon.example', email_verified: true
    })
    const { name, actions } = await posted(runtime)
    const action = actions[0]!.action
    expect(action.function).toBe(ENDPOINT)

    await deliver(runtime, {
      authorizationEventObject: { userIdToken },
      commonEventObject: {
        hostApp: 'CHAT', platform: 'WEB', invokedFunction: action.function,
        parameters: Object.fromEntries(action.parameters.map(parameter => [parameter.key, parameter.value]))
      },
      chat: {
        eventTime: new Date().toISOString(),
        user: ALICE,
        buttonClickedPayload: {
          space: { name: 'spaces/ROOM', spaceType: 'SPACE' },
          message: { name, thread: { name: 'spaces/ROOM/threads/T1' }, sender: { name: 'users/123456789', type: 'BOT' } }
        }
      }
    }, system)
    await waitFor(() => emitted().length === 1)
    expect(emitted()[0]).toMatchObject({
      event_type: 'refund.review',
      correlation_id: 'refund-42:approve',
      payload: { label: 'Approve', user_email: 'alice@addon.example' }
    })
  })
})
