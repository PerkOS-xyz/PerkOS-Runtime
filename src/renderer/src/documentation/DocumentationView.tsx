import { useState } from 'react'
import handbook from '../../../../docs/USER-GUIDE.md?raw'
import { AnswerText } from '../chat/Conversation'
import { SupportGuide } from '../support/SupportView'
import './documentation.css'

const topics = handbook.split(/^## /m).slice(1).map(section => {
  const split = section.indexOf('\n')
  const title = section.slice(0, split).trim()
  const body = section.slice(split + 1).trim()
  return { id: title.toLowerCase().replace(/[^a-z0-9]+/g, '-'), title, body, searchText: `${title} ${body}`.toLowerCase() }
})

function GuideBody({ text }: { text: string }) {
  // The bundled manual uses second-level topic headings, then paragraphs, subheadings and lists.
  return text.split(/\n\s*\n/).map((block, index) => {
    if (block.startsWith('### ')) return <h3 key={index}>{block.slice(4)}</h3>
    const lines = block.split('\n')
    if (lines.every(line => line.startsWith('- '))) return <ul key={index}>
      {lines.map(line => <li key={line}><AnswerText text={line.slice(2)} /></li>)}
    </ul>
    if (lines.every(line => /^\d+\. /.test(line))) return <ol key={index}>
      {lines.map(line => <li key={line}><AnswerText text={line.replace(/^\d+\. /, '')} /></li>)}
    </ol>
    return <p key={index}><AnswerText text={lines.join(' ')} /></p>
  })
}

export function DocumentationView({ onOpenSupport, initialTopic }: { onOpenSupport: () => void; initialTopic?: string }) {
  const [activeId, setActiveId] = useState(initialTopic ?? topics[0]?.id)
  const [query, setQuery] = useState('')
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const matching = topics.filter(topic => terms.every(term => topic.searchText.includes(term)))
  const active = matching.find(topic => topic.id === activeId) ?? matching[0]

  return <div className="documentation-page">
    <h1>Documentation</h1>
    <div className="documentation-layout">
      <aside className="documentation-index">
        <label htmlFor="documentation-search">Search documentation</label>
        <input id="documentation-search" type="search" value={query} onChange={event => setQuery(event.target.value)} />
        <nav aria-label="Documentation topics">
          {matching.map(topic => <button key={topic.id} type="button" className="settings-tab"
            aria-current={active?.id === topic.id ? 'page' : undefined} onClick={() => setActiveId(topic.id)}>{topic.title}</button>)}
        </nav>
      </aside>
      {active === undefined
        ? <p role="status">No documentation topics match your search.</p>
        : <article className="documentation-article" aria-labelledby="documentation-topic">
          <h2 id="documentation-topic">{active.title}</h2>
          <GuideBody text={active.body} />
          {active.id === 'support' && <>
            <details className="support-guide-example">
              <summary>Report fields and MCP example</summary>
              <SupportGuide />
            </details>
            <button type="button" className="primary" onClick={onOpenSupport}>Open Support</button>
          </>}
        </article>}
    </div>
  </div>
}
