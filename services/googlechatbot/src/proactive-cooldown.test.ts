import { describe, expect, test } from 'bun:test'
import { createMemoryState } from '@chat-adapter/state-memory'
import { claimRuleCooldown, normalizeAlertTitle, repeatNotice } from './proactive-cooldown'

describe('normalizeAlertTitle', () => {
  test('drops what varies between firings and keeps the status word and identifiers', () => {
    const project = 'project pro_3f9a1c22-7d1e-4b8e-9a51-0c2d4e6f8a10'
    expect(normalizeAlertTitle(`[FIRING:1] API - Errors in logs (77 errors)\n${project}`))
      .toBe('firing api errors in logs errors project pro_3f9a1c22-7d1e-4b8e-9a51-0c2d4e6f8a10')
    expect(normalizeAlertTitle(`[FIRING:3] API - Errors in logs (12 errors)\n${project}`))
      .toBe(normalizeAlertTitle(`[FIRING:1] API - Errors in logs (77 errors)\n${project}`))
    expect(normalizeAlertTitle('[FIRING:1] API - Errors in logs (7 errors)\nproject pro_other'))
      .not.toBe(normalizeAlertTitle(`[FIRING:1] API - Errors in logs (7 errors)\n${project}`))
    expect(normalizeAlertTitle('[RESOLVED] API - Errors in logs')).toBe('resolved api errors in logs')
    expect(normalizeAlertTitle('Disk full on cloudsql-db-7 at 2026-12-06T21:15:03Z'))
      .toBe('disk full on cloudsql-db-7 at')
    expect(normalizeAlertTitle('Disk full on cloudsql-db-7')).not.toBe(normalizeAlertTitle('Disk full on cloudsql-db-8'))
    expect(normalizeAlertTitle('\n  Rindexer p95 request duration > 2.5s')).toBe('rindexer p95 request duration')
    expect(normalizeAlertTitle('(12345) 99.5%')).toBe('')
    expect(normalizeAlertTitle('RPC down\nchain 8453')).not.toBe(normalizeAlertTitle('RPC down\nchain 137'))
    for (const key of ['chain_id=', 'chainId: ', 'shard=', 'port:']) {
      expect(normalizeAlertTitle(`RPC down\n${key}8453`)).not.toBe(normalizeAlertTitle(`RPC down\n${key}137`))
    }
    expect(normalizeAlertTitle('Report: 5 invalid: 3')).toBe(normalizeAlertTitle('Report: 9 invalid: 4'))
    expect(normalizeAlertTitle('Target down instance=10.0.3.4:9090'))
      .not.toBe(normalizeAlertTitle('Target down instance=10.0.3.5:9090'))
    expect(normalizeAlertTitle('High CPU\nvalue=0.93 usage=97.5% for 5m'))
      .toBe(normalizeAlertTitle('High CPU\nvalue=12 usage=40% for 10m'))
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
    // Another node is another incident.
    expect(await claimRuleCooldown(state, claim('B1', 'FIRING: disk full on node-7'))).toBeUndefined()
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
