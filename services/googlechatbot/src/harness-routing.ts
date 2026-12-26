import { STRATEGY_HARNESSES, validateStrategyOverrides, type HarnessOverrides } from './overrides'

export function parseEnabledHarnesses(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined
  const harnesses = value.split(',').map(harness => harness.trim().toLowerCase())
  if (harnesses.some(harness => !STRATEGY_HARNESSES.has(harness))) {
    throw new Error('GOOGLECHATBOT_ENABLED_HARNESSES must contain known comma-separated harness types')
  }
  return [...new Set(harnesses)]
}

// Unknown harnesses (for example one a thread pinned before it was removed)
// count as disabled so callers fall back to the deployment default.
export function isHarnessEnabled(harness: string, enabledHarnesses?: readonly string[]): boolean {
  if (!STRATEGY_HARNESSES.has(harness)) return false
  return enabledHarnesses === undefined || enabledHarnesses.includes(harness)
}

/** Apply the deployment gate after flags, sticky state, and space defaults resolve. */
export function resolveEnabledOverrides(
  overrides: HarnessOverrides,
  defaultHarness: string,
  enabledHarnesses?: readonly string[]
): HarnessOverrides {
  const selected = overrides.harnessType ?? defaultHarness
  const modelHarness = validateStrategyOverrides({ model: overrides.model }).harnessType ?? selected
  if (!isHarnessEnabled(selected, enabledHarnesses) || !isHarnessEnabled(modelHarness, enabledHarnesses)) {
    return { ...overrides, harnessType: defaultHarness, model: undefined, provider: undefined }
  }
  return overrides
}

/** The harness `--claude` selects: the sandbox, which has a browser and a desktop. */
export const SANDBOX_RERUN_HARNESS = 'claudecode'

/** Selections as a sandbox rerun applies them: as if the message had carried
 * `--claude`, without a model or provider that was picked for another harness. */
export function sandboxRerunOverrides<T extends HarnessOverrides>(overrides: T): T {
  return {
    ...overrides,
    harnessType: SANDBOX_RERUN_HARNESS,
    model: overrides.model?.startsWith('claude-') ? overrides.model : undefined,
    provider: undefined
  }
}

const SANDBOX_RERUN_PATTERN = /^RERUN_IN_SANDBOX:[^\S\r\n]*(\S[^\r\n]*)$/

/** The reason, when an answer is exactly the one-line rerun sentinel
 * `RERUN_IN_SANDBOX: <short reason>` and nothing else. */
export function sandboxRerunReason(answer: string): string | undefined {
  return SANDBOX_RERUN_PATTERN.exec(answer.trim())?.[1]
}
