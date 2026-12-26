import type { GoogleChatCard, GoogleChatCardSection, GoogleChatCardWidget } from './types'
import { chatReplyLimits } from '../constants'

const MAX_TEXT_BYTES = chatReplyLimits.card.textParagraphBytes
const MAX_HEADER_CHARS = chatReplyLimits.card.headerTitleChars
const MAX_WIDGETS_PER_CARD = chatReplyLimits.card.maxWidgetsPerCard

export const CARD_FALLBACK_TEXT = 'Centaur response with rich content.'

/** Exact wire-size guard used by both card packing and final delivery. */
export function messageUtf8Bytes(message: unknown): number {
  return Buffer.byteLength(JSON.stringify(message), 'utf8')
}

export function markdownToChatMessage(markdown: string): {
  /** Full answer for the card-less (plain) path. */
  text: string
  cardsV2?: Array<{ cardId: string; card: GoogleChatCard }>
} {
  const trimmed = markdown.trim() || ' '
  // Google Chat renders no table on any surface, so re-emit Markdown tables as
  // either a column-aligned monospace fence (compact, plain tables) or a
  // responsive record list (wide/link-heavy tables). Applied to BOTH the card
  // body and the plain-text path so a table never leaks raw `| a | b |` pipes
  // or dash soup regardless of which delivery path is taken.
  const fenced = fenceMarkdownTables(trimmed)

  const cards = splitMarkdownToCards(flattenCardProseInline(normalizeCardBreaks(fenced)))
  const cardsV2 = cards.map((card, index) => ({
    cardId: `card-${index}`,
    card: { sections: card }
  }))

  return {
    text: toChatTextMarkup(fenced),
    cardsV2
  }
}

function isListItem(line: string): boolean {
  return /^\s*([-*+]|\d+\.)\s/.test(line)
}

/**
 * Normalise a card's Markdown so Google Chat renders each block on its own line.
 * Empirically (probe cards posted to a live space): in a card textParagraph a
 * single `\n` is a line break, but a blank line (`\n\n`) collapses to nothing and
 * mashes the surrounding paragraphs; a blank line AFTER a list item is safe (the
 * list block forces the break); and `<br>` immediately before a list item orphans
 * the first item, so we never use it.
 *
 * Rules (fence-aware so monospace tables are never touched):
 *  - collapse a run of blank lines to a single `\n` break between two text lines;
 *  - keep ONE blank line when the previous content line is a list item (preserves
 *    a gap there and avoids a list→text lazy continuation);
 *  - drop standalone horizontal rules (`---`/`***`/`___`) — cards can't render them.
 * Card-path only; the plain `text` field already treats a blank line as a break.
 */
export function normalizeCardBreaks(markdown: string): string {
  const isHorizontalRule = (l: string) => /^\s*([-*_])\1{2,}\s*$/.test(l)
  const lines = mapOutsideFences(markdown, line => line.replace(/<br\s*\/?>/gi, '\n'))
  const out: string[] = []
  let lastContent: string | null = null
  let sawBlank = false

  for (const { line, fenced } of markFences(lines)) {
    if (fenced) {
      out.push(line)
      lastContent = line
      sawBlank = false
      continue
    }
    if (line.trim() === '') {
      sawBlank = true
      continue
    }
    if (isHorizontalRule(line)) continue // unsupported in cards; drop it

    // Re-emit the break before this line: a blank only after a list item.
    if (lastContent !== null && sawBlank && isListItem(lastContent)) out.push('')
    out.push(line)
    lastContent = line
    sawBlank = false
  }

  return out.join('\n')
}

function isFence(line: string): boolean {
  return line.trimStart().startsWith('```')
}

/** Each line with whether it belongs to a ``` block, the fence lines included. */
function markFences(markdown: string): Array<{ line: string; fenced: boolean }> {
  let inFence = false
  return markdown.split('\n').map(line => {
    if (!isFence(line)) return { line, fenced: inFence }
    inFence = !inFence
    return { line, fenced: true }
  })
}

/** Rewrite each line outside ``` fences; fences and the code in them stay as they are. */
function mapOutsideFences(markdown: string, rewrite: (line: string) => string): string {
  return markFences(markdown)
    .map(({ line, fenced }) => fenced ? line : rewrite(line))
    .join('\n')
}

// Emphasis needs a non-space character just inside both markers, and `_` never
// opens or closes inside a word: `2 * 3 * 4` and `max_widget_count` are text.
const STAR_ITALIC = /(?<!\*)\*(?![\s*])([^*\n]*[^\s*])\*(?!\*)/g
const STAR_BOLD = /\*\*(?!\s)([^*\n]*[^\s*])\*\*/g
const UNDERSCORE_ITALIC = underscoreEmphasis('_')
const UNDERSCORE_BOLD = underscoreEmphasis('__')

function underscoreEmphasis(marker: string): RegExp {
  const word = '[\\p{L}\\p{N}]'
  const content = `((?:[^_\\n]|(?<=${word})_+(?=${word}))+)`
  return new RegExp(`(?<!${word}|_)${marker}(?![\\s_])${content}(?<!\\s)${marker}(?!${word}|_)`, 'gu')
}

/** Rewrite a line's markup with its `code` spans and URLs set aside, so they stay verbatim. */
function rewriteMarkup(line: string, rewrite: (masked: string) => string): string {
  const verbatim: string[] = []
  const masked = line.replace(
    /`[^`\n]+`|https?:\/\/[^\s<>|()[\]*`~]*[^\s<>|()[\]*`~_]/g,
    match => `\uE000${verbatim.push(match) - 1}\uE001`
  )
  return rewrite(masked)
    .replace(/\uE000(\d+)\uE001/g, (match, index) => verbatim[Number(index)] ?? match)
}

function stripEmphasis(text: string): string {
  return text
    .replace(STAR_ITALIC, '$1')
    .replace(STAR_BOLD, '$1')
    .replace(STAR_ITALIC, '$1') // the italic left over from ***both***
    .replace(UNDERSCORE_BOLD, '$1')
    .replace(UNDERSCORE_ITALIC, '$1')
}

/** Strip inline markdown that a card section `header` (plain text only) can't render. */
export function stripInlineMarkdown(text: string): string {
  return rewriteMarkup(
    stripMarkdownLinkTargets(text),
    masked => stripEmphasis(masked).replace(/~~(.+?)~~/g, '$1') // ~~strike~~ → strike
  )
    .replace(/`([^`]+)`/g, '$1') // `code` → code
    .trim()
}

function stripMarkdownLinkTargets(text: string): string {
  const out: string[] = []
  let cursor = 0
  while (cursor < text.length) {
    const labelStart = text.indexOf('[', cursor)
    if (labelStart < 0) break
    const markerStart = labelStart > cursor && text[labelStart - 1] === '!'
      ? labelStart - 1
      : labelStart
    const labelEnd = text.indexOf(']', labelStart + 1)
    if (labelEnd < 0) break
    if (text[labelEnd + 1] !== '(') {
      out.push(text.slice(cursor, labelEnd + 1))
      cursor = labelEnd + 1
      continue
    }
    const targetEnd = text.indexOf(')', labelEnd + 2)
    if (targetEnd < 0) break
    const label = text.slice(labelStart + 1, labelEnd)
    const target = text.slice(labelEnd + 2, targetEnd)
    if (label && target && ![...target].some(char => char.trim() === '')) {
      out.push(text.slice(cursor, markerStart), label)
    } else {
      out.push(text.slice(cursor, targetEnd + 1))
    }
    cursor = targetEnd + 1
  }
  out.push(text.slice(cursor))
  return out.join('')
}

function headingText(line: string): string | null {
  let index = 0
  while (index < 6 && line[index] === '#') index += 1
  if (index === 0 || line[index] === '#' || line[index]?.trim() !== '') return null
  while (line[index]?.trim() === '') index += 1
  return index < line.length ? line.slice(index) : null
}

function standaloneImage(line: string): { altText: string; imageUrl: string } | null {
  const trimmed = line.trim()
  if (!trimmed.startsWith('![') || !trimmed.endsWith(')')) return null
  const labelEnd = trimmed.indexOf('](', 2)
  if (labelEnd < 0) return null
  const imageUrl = trimmed.slice(labelEnd + 2, -1)
  if (
    !(imageUrl.startsWith('https://') || imageUrl.startsWith('http://'))
    || imageUrl.includes(')')
    || [...imageUrl].some(char => char.trim() === '')
  ) return null
  return { altText: trimmed.slice(2, labelEnd).trim(), imageUrl }
}

export function hasStandaloneImage(markdown: string): boolean {
  return markFences(markdown).some(({ line, fenced }) => !fenced && standaloneImage(line) !== null)
}

/**
 * Translate the GitHub-flavoured Markdown the agent emits into the Chat-flavoured
 * markup the plain `text` field actually renders. The `text` field does NOT
 * understand `**bold**`, `[label](url)`, or `# headings` — it renders `*bold*`,
 * `<url|label>`, and has no heading concept — so without this they leak as
 * literal asterisks, raw URLs, and `#` prefixes (observed live on a weather
 * answer). The plain surface is the primary one: card textParagraphs fragment
 * every inline span onto its own line (see RenderTarget in renderer.ts), so
 * answers are only readable here. Fence-aware: lines inside ``` blocks pass
 * through untouched (Chat renders the fence natively, and a `# comment` inside
 * code must not become a bold line).
 */
export function toChatTextMarkup(text: string): string {
  return mapOutsideFences(text, line => {
    // `# Heading` → a bold line (`*Heading*`), the closest Chat-markup analog.
    // Inner markers are stripped first so `## **X**` nests to `*X*`, not `***X***`.
    const heading = headingText(line)
    if (heading) return `*${stripInlineMarkdown(heading)}*`
    return rewriteMarkup(line, masked => masked
      // `[label](url)` → `<url|label>`; skip image embeds (`![alt](url)`).
      .replace(/(?<!!)\[([^\]]+)\]\(([^)\s]+)\)/g, '<$2|$1>')
      // GFM `*italic*` → Chat `_italic_` — in Chat markup a single `*` is
      // BOLD, so leaving it would silently promote italics. Runs before the
      // `**bold**` conversion; the lookarounds keep it off `**` runs.
      .replace(STAR_ITALIC, '_$1_')
      .replace(STAR_BOLD, '*$1*') // **bold** → *bold*
      .replace(UNDERSCORE_BOLD, '*$1*') // __bold__ → *bold*
      .replace(/~~([^~\n]+)~~/g, '~$1~')) // ~~strike~~ → ~strike~
  })
}

/**
 * Flatten inline markup in card PROSE lines so Google Chat cannot fragment it.
 * Card textParagraphs render every inline span in a top-level paragraph as its
 * own block — `Farao's **launch**, not` becomes three lines — for every markup
 * form (`**b**`, `*b*`, `<b>`, backtick code; textSyntax MARKDOWN and default
 * alike; probe cards, 2026-07-06). Exempt, markdown kept as-is:
 *  - list items — their inline spans render correctly in cards;
 *  - `#` heading lines — extracted into section headers downstream;
 *  - whole-line bold (`**Pseudo heading**`, record-list row titles) — the span
 *    already owns the line, so "fragmenting" it changes nothing and the bold
 *    is wanted;
 *  - standalone image embeds — they become image widgets downstream.
 * Fences pass through untouched. Links become `label (url)` — an `<a>`/`[]()`
 * span would fragment too. Card-path only; the plain path renders inline
 * markup fine via toChatTextMarkup.
 */
export function flattenCardProseInline(markdown: string): string {
  const isHeading = (l: string) => /^\s*#{1,6}\s/.test(l)
  const isWholeLineBold = (l: string) => /^\s*\*\*[^*]+\*\*:?\s*$/.test(l)
  return mapOutsideFences(markdown, line => {
    if (isListItem(line) || isHeading(line) || isWholeLineBold(line) || standaloneImage(line)) {
      return line
    }
    return rewriteMarkup(line, masked => stripEmphasis(
      masked.replace(/(?<!!)\[([^\]]+)\]\(([^)\s]+)\)/g, '$1 ($2)') // [label](url) → label (url)
    ).replace(/~~([^~\n]+)~~/g, '$1')) // ~~strike~~ → strike
      // `code` → code, unless the card would then read the code as emphasis.
      .replace(/`([^`\n]+)`/g, (span, code) => stripEmphasis(code) === code ? code : span)
  })
}

/**
 * Build the card sections for one message, packing widgets into cards so no card
 * exceeds Google Chat's 100-widget / 32 KB limits (which silently drop sections).
 * Headings (#..######) become section headers; everything else is a Markdown
 * text paragraph that Google Chat renders natively via textSyntax MARKDOWN.
 */
function splitMarkdownToCards(markdown: string): GoogleChatCardSection[][] {
  const cards: GoogleChatCardSection[][] = []

  let sections: GoogleChatCardSection[] = []
  let widgetCount = 0
  let currentText = ''
  let pendingHeader: string | undefined

  const startNewCard = () => {
    if (sections.length) cards.push(sections)
    sections = []
    widgetCount = 0
  }

  const pushSection = (section: GoogleChatCardSection) => {
    const widgets = section.widgets?.length ?? 0
    if (widgets === 0) throw new Error('Google Chat card sections require at least one widget')
    const candidate = [...sections, section]
    const candidateBody = {
      fallbackText: CARD_FALLBACK_TEXT,
      cardsV2: [{ cardId: 'card-0', card: { sections: candidate } }]
    }
    if (sections.length && (
      widgetCount + widgets > MAX_WIDGETS_PER_CARD
      || messageUtf8Bytes(candidateBody) > chatReplyLimits.message.maxBytes
    )) {
      startNewCard()
    }
    sections.push(section)
    widgetCount += widgets
  }

  const pushWidget = (widget: GoogleChatCardWidget) => {
    pushSection({
      ...(pendingHeader ? { header: pendingHeader } : {}),
      widgets: [widget]
    })
    pendingHeader = undefined
  }

  const flushPendingHeader = () => {
    if (!pendingHeader) return
    const header = pendingHeader
    pendingHeader = undefined
    // Section headers are useful content, but Google still requires a widget.
    // A zero-width paragraph satisfies that structural rule without echoing the
    // heading visibly a second time.
    pushSection({ header, widgets: [{ textParagraph: { text: '\u200b' } }] })
  }

  const flushText = () => {
    if (!currentText.trim()) {
      currentText = ''
      return
    }
    for (const widget of buildTextWidgets(currentText.trim())) {
      pushWidget(widget)
    }
    currentText = ''
  }

  // The fence and language of the code block being collected.
  let openFence: string | undefined
  // A block that outgrows one widget is closed there and reopened in the next.
  const appendLine = (line: string) => {
    const closing = openFence === undefined ? '' : '```\n'
    if (currentText && Buffer.byteLength(`${currentText}${line}\n${closing}`, 'utf8') > MAX_TEXT_BYTES) {
      currentText += closing
      flushText()
      if (openFence !== undefined) currentText = `${openFence}\n`
    }
    currentText += `${line}\n`
  }

  for (const { line, fenced } of markFences(markdown)) {
    if (fenced) {
      // A code line too long for one widget is cut so that each part stays fenced.
      const room = MAX_TEXT_BYTES - Buffer.byteLength(`${openFence ?? ''}\n\n\`\`\`\n`, 'utf8')
      for (const part of line ? splitUtf8Text(line, room) : ['']) appendLine(part)
      if (isFence(line)) {
        openFence = openFence === undefined ? /^```[\w+#.-]{0,30}/.exec(line.trimStart())?.[0] : undefined
      }
      continue
    }

    const heading = headingText(line)
    if (heading) {
      flushText()
      flushPendingHeader()
      pendingHeader = stripInlineMarkdown(heading).slice(0, MAX_HEADER_CHARS)
      continue
    }

    // Standalone Markdown image: Google Chat's card Markdown can't render
    // ![](), so emit a real image widget (public URL) instead of literal text.
    const image = standaloneImage(line)
    if (image) {
      flushText()
      pushWidget({
        image: {
          imageUrl: image.imageUrl,
          ...(image.altText ? { altText: image.altText } : {})
        }
      })
      continue
    }

    appendLine(line)
  }
  flushText()
  flushPendingHeader()

  if (sections.length) cards.push(sections)
  return cards
}

function buildTextWidgets(text: string): GoogleChatCardWidget[] {
  return splitUtf8Text(text, MAX_TEXT_BYTES).map((part) => ({
    textParagraph: { text: part, textSyntax: 'MARKDOWN' }
  }))
}

/** End of the longest run of code points from `start` that `fits`; `start` when none does. */
export function longestFittingEnd(
  codePoints: string[],
  start: number,
  fits: (text: string) => boolean
): number {
  let low = start + 1
  let high = codePoints.length
  let end = start
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    if (fits(codePoints.slice(start, middle).join(''))) {
      end = middle
      low = middle + 1
    } else {
      high = middle - 1
    }
  }
  return end
}

/** Split without cutting a Unicode code point; concatenating the result is lossless. */
export function splitUtf8Text(input: string, maxBytes: number): string[] {
  if (maxBytes <= 0) throw new Error('maxBytes must be positive')
  if (!input) return []
  const codePoints = Array.from(input)
  const chunks: string[] = []
  let start = 0
  while (start < codePoints.length) {
    const end = longestFittingEnd(
      codePoints, start, text => Buffer.byteLength(text, 'utf8') <= maxBytes
    )
    if (end === start) throw new Error('maxBytes is too small for one Unicode code point')
    chunks.push(codePoints.slice(start, end).join(''))
    start = end
  }
  return chunks
}

/** A monospace fence wider than this wraps (never scrolls) on a Chat card. */
const MAX_FENCED_TABLE_WIDTH = 64

/**
 * Convert GitHub-flavoured Markdown tables into something Google Chat can render
 * legibly. Chat has no table widget and renders no Markdown/HTML table on any
 * surface, and its monospace code blocks WRAP rather than scroll — so a wide
 * aligned table collapses into dash soup (as seen with prose/link-heavy tables).
 *
 * Strategy per table:
 *  - compact + plain  → column-aligned monospace fence (a real little table);
 *  - wide OR contains links/inline markdown → a responsive record list
 *    (`**row title**` + `- Column: value` bullets) that wraps naturally and
 *    keeps links clickable (a fence would show `[text](url)` raw).
 */
export function fenceMarkdownTables(markdown: string): string {
  const lines = markdown.split('\n')
  const out: string[] = []
  let inFence = false

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!

    if (line.trimStart().startsWith('```')) {
      inFence = !inFence
      out.push(line)
      continue
    }

    const next = lines[i + 1]
    const isTableStart =
      !inFence &&
      line.includes('|') &&
      next !== undefined &&
      isTableSeparator(next)

    if (!isTableStart) {
      out.push(line)
      continue
    }

    const block: string[] = [line]
    i += 1
    while (i < lines.length && lines[i]!.includes('|')) {
      block.push(lines[i]!)
      i += 1
    }
    i -= 1 // step back; outer loop re-increments
    out.push(...renderMarkdownTable(block))
  }

  return out.join('\n')
}

/** Pick the legible rendering for one GFM table block. */
function renderMarkdownTable(block: string[]): string[] {
  const rows = block.map(splitTableRow)
  const aligned = alignMarkdownTable(rows)
  const widest = Math.max(0, ...aligned.map(line => line.length))
  // Links/images can't render inside a fence, and prose cells overflow the card
  // width; either way, a record list reads far better than a wrapped grid.
  const hasInlineMarkdown = block.some(line => /\]\(|!\[/.test(line))
  if (widest <= MAX_FENCED_TABLE_WIDTH && !hasInlineMarkdown) {
    return ['```', ...aligned, '```']
  }
  return tableRowsToList(rows)
}

/**
 * Column-align a parsed table (header, separator, data rows) into fixed-width
 * monospace lines. The separator is rebuilt with dashes sized to each column;
 * GFM alignment colons are dropped (no effect in a monospace block).
 */
function alignMarkdownTable(rows: string[][]): string[] {
  const columnCount = Math.max(0, ...rows.map(row => row.length))
  const widths = Array.from({ length: columnCount }, (_, c) =>
    Math.max(3, ...rows.map((row, idx) => (idx === 1 ? 0 : (row[c]?.length ?? 0))))
  )

  return rows.map((row, idx) => {
    if (idx === 1) {
      return widths.map(width => '-'.repeat(width)).join(' | ')
    }
    return widths
      .map((width, c) => (row[c] ?? '').padEnd(width))
      .join(' | ')
      .replace(/\s+$/, '')
  })
}

/**
 * Render a table as a responsive record list: each data row becomes a bold
 * first-cell title followed by `- Header: value` bullets for the rest. This
 * wraps cleanly on narrow Chat cards and preserves clickable links/markdown.
 */
function tableRowsToList(rows: string[][]): string[] {
  const header = rows[0] ?? []
  const out: string[] = []

  for (const row of rows.slice(2)) {
    if (!row.some(cell => cell.trim())) continue
    // The whole title is bold, so emphasis inside it would only leave stray markers.
    const title = rewriteMarkup(row[0]?.trim() ?? '', stripEmphasis)
    if (title) out.push(`**${title}**`)
    for (let c = 1; c < Math.max(header.length, row.length); c += 1) {
      const value = row[c]?.trim()
      if (!value) continue
      const label = header[c]?.trim()
      out.push(label ? `- ${label}: ${value}` : `- ${value}`)
    }
    out.push('')
  }
  if (!out.length) return [header.filter(Boolean).join(' | ')]
  while (out.length && out[out.length - 1] === '') out.pop()
  return out
}

/** Split one table row into trimmed cells, dropping the leading/trailing pipes. */
function splitTableRow(line: string): string[] {
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|')) trimmed = trimmed.slice(0, -1)
  // Split on unescaped pipes so `\|` inside a cell is kept, then unescape it.
  return trimmed.split(/(?<!\\)\|/).map(cell => cell.replace(/\\\|/g, '|').trim())
}

function isTableSeparator(line: string): boolean {
  const trimmed = line.trim()
  return trimmed.includes('-') && trimmed.includes('|') && /^[\s|:-]+$/.test(trimmed)
}
