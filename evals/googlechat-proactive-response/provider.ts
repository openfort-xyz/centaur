// Runs the production Google Chat proactive-response classifier on a case's
// thread. Each `thread` entry is a one-key map from author to text, oldest
// first; the last entry is the newest message and the author `centaur` is the
// bot. History is built as googlechatbot builds it: the latest earlier
// messages, bot replies included, oldest first. An optional `rules` var (a list
// of {name, when}) runs a rule-match decision with those operator rules.
//
// The cases are shared with evals/proactive-response. Google Chat has no
// debounce, so the `burst` var is ignored and only the last message is judged.
import type { ApiProvider, CallApiContextParams, ProviderOptions, ProviderResponse } from 'promptfoo'
import {
  createOpenAiProactiveClassifier,
  decideWithTimeout,
  type ProactiveThreadMessage as ThreadMessage
} from '../../services/googlechatbot/src/proactive-classifier'
import type { ProactivityRule } from '../../services/googlechatbot/src/proactivity-rules'

const BOT_NAME = 'centaur'
// googlechatbot's PROACTIVE_HISTORY_MESSAGES.
const MAX_HISTORY_MESSAGES = 20

type Config = {
  model: string
  timeoutMs: number
}

export default class ProactiveResponseProvider implements ApiProvider {
  readonly config: Config
  private readonly providerId: string

  constructor(options: ProviderOptions) {
    this.config = options.config as Config
    this.providerId = options.id ?? `proactive-response:${this.config.model}`
  }

  id(): string {
    return this.providerId
  }

  async callApi(_prompt: string, context?: CallApiContextParams): Promise<ProviderResponse> {
    const apiKey = process.env.OPENAI_API_KEY
    if (!apiKey) return { error: 'OPENAI_API_KEY is not set' }

    const tokenUsage = { completion: 0, prompt: 0, total: 0 }
    try {
      const messages = threadMessages(context?.vars.thread)
      const classify = createOpenAiProactiveClassifier({
        apiKey,
        baseUrl: process.env.OPENAI_BASE_URL,
        fetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
          const response = await fetch(input, init)
          const usage = response.ok ? (await response.clone().json()).usage : undefined
          tokenUsage.prompt += usage?.input_tokens ?? 0
          tokenUsage.completion += usage?.output_tokens ?? 0
          tokenUsage.total += usage?.total_tokens ?? 0
          return response
        }) as typeof fetch,
        model: this.config.model
      })
      const decision = await decideWithTimeout(
        classify,
        {
          botName: BOT_NAME,
          history: messages.slice(0, -1).slice(-MAX_HISTORY_MESSAGES),
          message: messages.at(-1)!,
          rules: context?.vars.rules as ProactivityRule[] | undefined
        },
        this.config.timeoutMs
      )
      return { output: decision, tokenUsage }
    } catch (error) {
      return { error: (error as Error).message }
    }
  }
}

function threadMessages(thread: unknown): ThreadMessage[] {
  if (!Array.isArray(thread) || thread.length === 0) {
    throw new Error('thread must be a non-empty list of {author: text} entries')
  }
  return thread.map(entry => {
    const pairs = entry && typeof entry === 'object' ? Object.entries(entry) : []
    const [author, text] = pairs[0] ?? []
    if (pairs.length !== 1 || typeof text !== 'string') {
      throw new Error(`thread entry must be a single {author: text} pair: ${JSON.stringify(entry)}`)
    }
    return { author, fromBot: author === BOT_NAME, text }
  })
}
