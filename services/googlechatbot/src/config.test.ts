import { describe, expect, test } from 'bun:test'
import { loadConfig } from './config'

describe('googlechatbot config', () => {
  test('requires signed requests by default with a five-minute token age limit', () => {
    const config = loadConfig({})
    expect(config.GOOGLECHATBOT_REQUIRE_SIGNED_REQUESTS).toBe(true)
    expect(config.GOOGLECHATBOT_SIGNED_REQUEST_MAX_AGE_SECONDS).toBe(300)
    expect(config.GOOGLECHATBOT_INGRESS_MODE).toBe('chat_api_project')
  })

  test('accepts first-class Workspace Add-on authentication settings', () => {
    const config = loadConfig({
      GOOGLECHATBOT_INGRESS_MODE: 'workspace_addon',
      GOOGLECHATBOT_WEBHOOK_AUDIENCE: 'https://chat.example.test/api/chat/events',
      GOOGLECHATBOT_ADDON_SERVICE_ACCOUNT_EMAIL: 'addon@example.iam.gserviceaccount.com',
      GOOGLECHATBOT_ADDON_OAUTH_CLIENT_ID: '123.apps.googleusercontent.com'
    })
    expect(config.GOOGLECHATBOT_INGRESS_MODE).toBe('workspace_addon')
    expect(config.GOOGLECHATBOT_ADDON_SERVICE_ACCOUNT_EMAIL).toContain('addon@')
    expect(config.GOOGLECHATBOT_ADDON_OAUTH_CLIENT_ID).toBe('123.apps.googleusercontent.com')
  })

  test('a named bot runs only nanocode and leaves an unslugged instance on its configured harness', () => {
    const bot = loadConfig({ GOOGLECHATBOT_BOT_SLUG: 'condor-test', GOOGLECHATBOT_DEFAULT_HARNESS: 'codex' })
    expect(bot.GOOGLECHATBOT_DEFAULT_HARNESS).toBe('nanocode')
    expect(bot.GOOGLECHATBOT_ENABLED_HARNESSES).toEqual(['nanocode'])
    const plain = loadConfig({ GOOGLECHATBOT_DEFAULT_HARNESS: 'codex' })
    expect(plain.GOOGLECHATBOT_BOT_SLUG).toBeUndefined()
    expect(plain.GOOGLECHATBOT_DEFAULT_HARNESS).toBe('codex')
    expect(plain.GOOGLECHATBOT_ENABLED_HARNESSES).toBeUndefined()
  })

  test('a named bot refuses proactivity and malformed slugs', () => {
    expect(() => loadConfig({
      GOOGLECHATBOT_BOT_SLUG: 'condor-test',
      GOOGLECHATBOT_PROACTIVITY_ENABLED: 'true',
      GOOGLECHATBOT_PROACTIVITY_SPACES: 'spaces/AAAA',
      OPENAI_API_KEY: 'sk-test'
    })).toThrow('GOOGLECHATBOT_PROACTIVITY_ENABLED')
    for (const slug of ['Condor', 'condor:test', '-condor', '']) {
      expect(() => loadConfig({ GOOGLECHATBOT_BOT_SLUG: slug })).toThrow()
    }
  })

  test('allows an explicit local-development signature opt-out', () => {
    expect(loadConfig({ GOOGLECHATBOT_REQUIRE_SIGNED_REQUESTS: 'false' })
      .GOOGLECHATBOT_REQUIRE_SIGNED_REQUESTS).toBe(false)
  })

  test('a Workspace Add-on deployment addresses its Stop card to the validated endpoint', () => {
    const { stopCardAction } = require('./config') as typeof import('./config')
    const addon = loadConfig({
      GOOGLECHATBOT_INGRESS_MODE: 'workspace_addon',
      GOOGLECHATBOT_WEBHOOK_AUDIENCE: 'https://chat.example.test/api/chat/events'
    })
    expect(stopCardAction(addon)).toEqual({
      function: 'https://chat.example.test/api/chat/events',
      parameters: [{ key: 'actionName', value: 'centaur_stop' }]
    })
    expect(stopCardAction(loadConfig({ GOOGLECHATBOT_PROJECT_NUMBER: '123' }))).toEqual({ function: 'centaur_stop' })
    expect(stopCardAction(loadConfig({
      GOOGLECHATBOT_INGRESS_MODE: 'chat_api_url',
      GOOGLECHATBOT_WEBHOOK_AUDIENCE: 'https://chat.example.test/api/chat/events'
    }))).toEqual({ function: 'centaur_stop' })
    // No callback can be generated without a real https endpoint, so the
    // deployment refuses to start rather than ship a dead button.
    for (const audience of [undefined, '', 'chat.example.test/api', 'http://chat.example.test/api/chat/events']) {
      expect(() => loadConfig({
        GOOGLECHATBOT_INGRESS_MODE: 'workspace_addon',
        ...(audience === undefined ? {} : { GOOGLECHATBOT_WEBHOOK_AUDIENCE: audience })
      })).toThrow('GOOGLECHATBOT_WEBHOOK_AUDIENCE')
    }
  })

  test('rejects a typo instead of silently disabling request signatures', () => {
    expect(() => loadConfig({ GOOGLECHATBOT_REQUIRE_SIGNED_REQUESTS: 'tru' })).toThrow()
  })

  test('defaults the Chat API timeout to 30s so handoff calls stay bounded', () => {
    const config = loadConfig({})
    expect(config.GOOGLECHATBOT_CHAT_API_TIMEOUT_MS).toBe(30_000)
  })

  test('honours an explicit Chat API timeout override', () => {
    const config = loadConfig({ GOOGLECHATBOT_CHAT_API_TIMEOUT_MS: '5000' })
    expect(config.GOOGLECHATBOT_CHAT_API_TIMEOUT_MS).toBe(5_000)
  })

  test('uses 30s control and 10s stream-connect session deadlines', () => {
    const config = loadConfig({})
    expect(config.GOOGLECHATBOT_SESSION_API_TIMEOUT_MS).toBe(30_000)
    expect(config.GOOGLECHATBOT_SESSION_STREAM_CONNECT_TIMEOUT_MS).toBe(10_000)
  })

  test('bounds thread history and aggregate inbound attachments', () => {
    const defaults = loadConfig({})
    expect(defaults.GOOGLECHATBOT_THREAD_HISTORY_LIMIT).toBe(50)
    expect(defaults.GOOGLECHATBOT_ATTACHMENT_AGGREGATE_MAX_BYTES).toBe(100 * 1024 * 1024)
  })

  test('defaults response metadata to the first response without service tier', () => {
    const config = loadConfig({})
    expect(config.GOOGLECHATBOT_RESPONSE_METADATA_MODE).toBe('first')
    expect(config.GOOGLECHATBOT_RESPONSE_SERVICE_TIER_ENABLED).toBe(false)
  })

  test('accepts response metadata controls', () => {
    const config = loadConfig({
      GOOGLECHATBOT_RESPONSE_METADATA_MODE: 'always',
      GOOGLECHATBOT_RESPONSE_SERVICE_TIER_ENABLED: 'true'
    })
    expect(config.GOOGLECHATBOT_RESPONSE_METADATA_MODE).toBe('always')
    expect(config.GOOGLECHATBOT_RESPONSE_SERVICE_TIER_ENABLED).toBe(true)
  })

  test('keeps delegated subjects separate and empty by default', () => {
    const defaults = loadConfig({})
    expect(defaults.GOOGLECHATBOT_UPLOAD_USER).toBe('')
    expect(defaults.GOOGLECHATBOT_REACTION_READ_USER).toBe('')
    expect(defaults.GOOGLECHATBOT_DRIVE_DOWNLOAD_USER).toBe('')
    const configured = loadConfig({
      GOOGLECHATBOT_UPLOAD_USER: 'upload@example.com',
      GOOGLECHATBOT_REACTION_READ_USER: 'reactions@example.com',
      GOOGLECHATBOT_DRIVE_DOWNLOAD_USER: 'drive@example.com'
    })
    expect(configured.GOOGLECHATBOT_REACTION_READ_USER).toBe('reactions@example.com')
    expect(configured.GOOGLECHATBOT_DRIVE_DOWNLOAD_USER).toBe('drive@example.com')
  })
})
