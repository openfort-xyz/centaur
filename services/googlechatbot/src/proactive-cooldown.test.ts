import { describe, expect, test } from 'bun:test'
import { createMemoryState } from '@chat-adapter/state-memory'
import { claimRuleCooldown, normalizeAlertTitle, repeatNotice } from './proactive-cooldown'

describe('normalizeAlertTitle', () => {
  test('drops what varies between firings and keeps the status word', () => {
    expect(normalizeAlertTitle('[FIRING:1] API - Errors in logs (77 errors)\nproject pro_3f9a1c22-7d1e-4b8e-9a51-0c2d4e6f8a10'))
      .toBe('firing api errors in logs errors')
    expect(normalizeAlertTitle('[FIRING:3] API - Errors in logs (12 errors)')).toBe('firing api errors in logs errors')
    expect(normalizeAlertTitle('[RESOLVED] API - Errors in logs')).toBe('resolved api errors in logs')
    expect(normalizeAlertTitle('Incident #0.nx4b8s2k9ab started 2026-12-06T21:15:03Z on cloudsql-db-7 (deadbeefcafe0042)'))
      .toBe('incident started on cloudsql db')
    expect(normalizeAlertTitle('\n  Rindexer p95 request duration > 2.5s')).toBe('rindexer request duration')
    expect(normalizeAlertTitle('12345 0x1f')).toBe('')
  })
})

describe('claimRuleCooldown', () => {
  const claim = (messageName: string, text = 'FIRING: disk full on node-1') => ({
    cooldownMs: 60_000,
    messageName,
    rule: 'alert',
    spaceName: 'spaces/ROOM',
    text,
    threadName: `spaces/ROOM/threads/${messageName}`
  })

  test('the first alert opens the window; repeats point to it and are counted once each', async () => {
    const state = createMemoryState()
    await state.connect()
    expect(await claimRuleCooldown(state, claim('A1'))).toBeUndefined()
    // A retried first alert is still the investigation, not its own repeat.
    expect(await claimRuleCooldown(state, claim('A1'))).toBeUndefined()
    expect(await claimRuleCooldown(state, claim('A2', 'FIRING: disk full on node-7')))
      .toEqual({ repeats: 1, threadName: 'spaces/ROOM/threads/A1' })
    expect(await claimRuleCooldown(state, claim('A2'))).toEqual({ repeats: 1, threadName: 'spaces/ROOM/threads/A1' })
    expect(await claimRuleCooldown(state, claim('A3'))).toEqual({ repeats: 2, threadName: 'spaces/ROOM/threads/A1' })
    expect(await claimRuleCooldown(state, { ...claim('A4'), rule: 'other' })).toBeUndefined()
    expect(await claimRuleCooldown(state, { ...claim('A5'), spaceName: 'spaces/OTHER' })).toBeUndefined()
    expect(await claimRuleCooldown(state, claim('A6', '1234'))).toBeUndefined()
    expect(await claimRuleCooldown(state, claim('A7', '1234'))).toBeUndefined()
  })

  test('the notice links the investigated thread', () => {
    expect(repeatNotice({ repeats: 3, threadName: 'spaces/ROOM/threads/T1' }, 6 * 3_600_000)).toBe(
      'Repeat of an alert I investigated in <https://chat.google.com/room/ROOM/T1|this thread>; '
      + 'it has fired 3 times since, within 6 hours. Not investigating again; mention me here if you want me to.'
    )
    expect(repeatNotice({ repeats: 1, threadName: 'spaces/ROOM/threads/T1' }, 90_000)).toContain('fired once since, within 2 minutes')
  })
})
