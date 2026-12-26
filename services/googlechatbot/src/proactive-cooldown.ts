import type { StateAdapter } from 'chat'

/**
 * Cooldown for recurring alerts. An operator rule that matches another app's
 * post starts one investigation per space, rule, and normalized alert title
 * per window; repeats inside the window start no turn and get a one-line link
 * to the thread that was investigated. The window runs from that
 * investigation, and repeats never extend it, so the first firing after the
 * window is investigated again. Resolved and firing notices keep their status
 * word in the title, so a resolved notice has its own key and can neither
 * consume nor reset a firing alert's window.
 */

const KEY_PREFIX = 'googlechatbot:proactive:cooldown:'
const MAX_TITLE_CHARS = 200
const MAX_REPEATS_TRACKED = 1_000

type CooldownRecord = {
  /** The message whose turn opened the window. */
  messageName: string
  startedAt: number
  threadName: string
}

/** The investigation a repeat points to, and how many repeats the window has seen. */
export type RuleCooldownHit = { threadName: string; repeats: number }

/**
 * The alert's first two lines with what varies between firings of one incident
 * removed: timestamps, counts and measured values (a number after `=`, `(` or
 * `:`, a decimal, or a number with a unit). Identifiers stay, digits included:
 * node-7, pro_<uuid>, `chain 8453`, `chain_id=8453`, an IP address. So two incidents that differ
 * only in what fired do not share a window. Empty when no word is left.
 */
export function normalizeAlertTitle(text: string): string {
  const title = text.split('\n').filter(line => line.trim()).slice(0, 2).join(' ')
  const key = title
    .toLowerCase()
    .replace(/\d{4}-\d{2}-\d{2}[t ][\d:.]+(?:z|[+-]\d{2}:?\d{2})?/g, ' ')
    .replace(/\b(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\b/g, 'ip_$1_$2_$3_$4')
    .replace(/(?<!(?:^|[^a-z0-9])(?:chain|project)?(?:id|chain|shard|port)\s*)([=(:]\s*)-?\d[\d.,]*(?:[a-z]{1,2}|%)?/g, '$1 ')
    .replace(/(?<![\p{L}\p{N}_])-?\d+(?:\.\d+)+(?:[a-z]{1,2}|%)?(?![\p{L}\p{N}_])/gu, ' ')
    .replace(/(?<![\p{L}\p{N}_-])\d+(?:ms|s|m|h|d|kb|mb|gb|%)(?![\p{L}\p{N}_-])/gu, ' ')
    .split(/[^\p{L}\p{N}_-]+/u)
    .map(token => token.replace(/^[-_]+|[-_]+$/g, ''))
    .filter(token => /[\p{L}\p{N}]/u.test(token))
    .join(' ')
    .slice(0, MAX_TITLE_CHARS)
  // A key with no word in it names no alert, so it opens no window.
  return /\p{L}/u.test(key) ? key : ''
}

export type RuleCooldownClaim = {
  cooldownMs: number
  messageName: string
  rule: string
  spaceName: string
  text: string
  threadName: string
}

function ruleCooldownKey(claim: Pick<RuleCooldownClaim, 'rule' | 'spaceName'>, title: string): string {
  return `${KEY_PREFIX}${claim.spaceName}:${claim.rule}:${title}`
}

/**
 * Opens the window for this alert, or reports the open one it repeats.
 * Idempotent per message: a recovered obligation that already opened the
 * window gets its turn again, and a recovered repeat is counted once.
 */
export async function claimRuleCooldown(
  state: StateAdapter,
  claim: RuleCooldownClaim
): Promise<RuleCooldownHit | undefined> {
  const title = normalizeAlertTitle(claim.text)
  if (!title) return undefined
  const key = ruleCooldownKey(claim, title)
  const mine: CooldownRecord = {
    messageName: claim.messageName,
    startedAt: Date.now(),
    threadName: claim.threadName
  }
  if (await state.setIfNotExists(key, mine, claim.cooldownMs)) return undefined
  const first = await state.get<CooldownRecord>(key)
  if (!first) {
    // The window closed between the two reads: this alert opens the next one.
    await state.setIfNotExists(key, mine, claim.cooldownMs)
    return undefined
  }
  if (first.messageName === claim.messageName) return undefined
  const repeatsKey = `${key}:repeats:${first.startedAt}`
  await state.appendToList(repeatsKey, claim.messageName, {
    maxLength: MAX_REPEATS_TRACKED,
    ttlMs: claim.cooldownMs
  })
  const repeats = new Set(await state.getList<string>(repeatsKey)).size
  return { repeats, threadName: first.threadName }
}

/** Closes the window an alert opened when its turn never ran, so the next
 * firing is investigated. A window another message opened stays. */
export async function releaseRuleCooldown(
  state: StateAdapter,
  claim: Pick<RuleCooldownClaim, 'messageName' | 'rule' | 'spaceName' | 'text'>
): Promise<void> {
  const key = ruleCooldownKey(claim, normalizeAlertTitle(claim.text))
  const record = await state.get<CooldownRecord>(key)
  if (record?.messageName === claim.messageName) await state.delete(key)
}

/** The line posted in a repeat's thread instead of a new investigation. */
export function repeatNotice(hit: RuleCooldownHit, cooldownMs: number): string {
  const times = hit.repeats === 1 ? 'once' : `${hit.repeats} times`
  return `Repeat of an alert I investigated in <${threadUrl(hit.threadName)}|this thread>; `
    + `it has fired ${times} since, within ${formatWindow(cooldownMs)}. `
    + 'Not investigating again; mention me here if you want me to.'
}

/** Browser link to a thread from its `spaces/<space>/threads/<thread>` name. */
function threadUrl(threadName: string): string {
  const [, space, , thread] = threadName.split('/')
  return `https://chat.google.com/room/${space}/${thread}`
}

function formatWindow(ms: number): string {
  const hours = ms / 3_600_000
  if (Number.isInteger(hours)) return hours === 1 ? '1 hour' : `${hours} hours`
  const minutes = Math.max(1, Math.round(ms / 60_000))
  return minutes === 1 ? '1 minute' : `${minutes} minutes`
}
