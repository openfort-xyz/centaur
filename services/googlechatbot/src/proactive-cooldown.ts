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
 * The alert's first line with everything that varies between firings removed:
 * UUIDs, hex ids, timestamps, numbers, and any token containing a digit, then
 * punctuation and whitespace collapsed. Empty when nothing stable is left.
 */
export function normalizeAlertTitle(text: string): string {
  const title = text.split('\n').find(line => line.trim()) ?? ''
  return title
    .toLowerCase()
    .replace(/\b[0-9a-f]{8,}\b/g, ' ')
    .replace(/[\p{L}0-9_]*\d[\p{L}0-9_]*/gu, ' ')
    .replace(/[^\p{L}]+/gu, ' ')
    .trim()
    .slice(0, MAX_TITLE_CHARS)
}

export function ruleCooldownKey(spaceName: string, rule: string, title: string): string {
  return `${KEY_PREFIX}${spaceName}:${rule}:${title}`
}

export type RuleCooldownClaim = {
  cooldownMs: number
  messageName: string
  rule: string
  spaceName: string
  text: string
  threadName: string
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
  const key = ruleCooldownKey(claim.spaceName, claim.rule, title)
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
