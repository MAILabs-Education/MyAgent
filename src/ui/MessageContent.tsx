import ReactMarkdown from 'react-markdown'
import type { ChatMessage, DocumentSource, Source, WebSource } from '../shared/contracts.js'

function webUrl(url: string) {
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined
  } catch {
    return undefined
  }
}

function citationPosition(text: string, end: number) {
  if (!Number.isInteger(end) || end < 1) return text.length
  const characterIndex = Math.min(end, text.length)
  const restOfLine = text.slice(characterIndex).match(/^[^\n]*/)?.[0] ?? ''
  // Don't insert a marker inside an existing Markdown link.
  const lineStart = text.lastIndexOf('\n', characterIndex - 1) + 1
  const line = text.slice(lineStart, characterIndex) + restOfLine
  for (const match of line.matchAll(/!?\[[^\]]*\]\([^\n]*?\)/g)) {
    const start = lineStart + match.index
    const end = start + match[0].length
    if (start < characterIndex && end > characterIndex) return end
  }
  return characterIndex
}

function formatCitations(text: string, sources: Source[]) {
  const links = sources.filter((source): source is WebSource => source.type === 'web' && Boolean(webUrl(source.url)))
  const edits = links.map((source, index) => ({
    at: citationPosition(text, source.end),
    marker: ` [${index + 1}](#orbit-web-${index})`,
  }))
  const withWeb = edits.sort((a, b) => b.at - a.at).reduce(
    (result, edit) => result.slice(0, edit.at) + edit.marker + result.slice(edit.at),
    text,
  )
  const documents = new Map(
    sources.filter((source): source is DocumentSource => source.type === 'document').map(source => [source.id, source]),
  )
  const markdown = withWeb.replace(/\[(D\d+)\](?!\()/g, (original, id: string) => (
    documents.has(id) ? `[файл](#orbit-document-${id})` : original
  ))
  return { markdown, links, documents }
}

export function MessageContent({
  message, showDocument,
}: {
  message: Pick<ChatMessage, 'text' | 'sources'>
  showDocument: (document: DocumentSource) => void
}) {
  const { markdown, documents, links } = formatCitations(message.text, message.sources)
  return (
    <ReactMarkdown
      skipHtml
      components={{
        a: ({ href, children }) => {
          if (href?.startsWith('#orbit-document-')) {
            const document = documents.get(href.slice('#orbit-document-'.length))
            if (!document) return <>{children}</>
            return (
              <button
                className="citation"
                type="button"
                title={`${document.name} · ${document.location}`}
                aria-label={`Источник ${document.name}, ${document.location}`}
                onClick={() => showDocument(document)}
              >{children}</button>
            )
          }
          if (href?.startsWith('#orbit-web-')) {
            const link = links[Number(href.slice('#orbit-web-'.length))]
            const target = link && webUrl(link.url)
            return target
              ? <a className="citation" href={target} title={link.title} aria-label={`Источник ${link.title}`} target="_blank" rel="noreferrer">{children}</a>
              : <>{children}</>
          }
          return href && webUrl(href)
            ? <a href={href} target="_blank" rel="noreferrer">{children}</a>
            : <>{children}</>
        },
        img: ({ alt }) => <>{alt ?? ''}</>,
      }}
    >{markdown}</ReactMarkdown>
  )
}
