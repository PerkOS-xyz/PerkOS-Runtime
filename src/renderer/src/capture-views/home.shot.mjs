async function prepare({ contents, view }) {
  const homeKnowledgeMaximized = view === 'home-knowledge-maximized'
  await contents.executeJavaScript(`(async () => {
    const waitFor = async selector => {
      let element = document.querySelector(selector)
      while (!element) {
        await new Promise(resolve => setTimeout(resolve, 50))
        element = document.querySelector(selector)
      }
      return element
    }
    document.querySelector('[aria-label="Minimize the knowledge graph and notes"]')?.click()
    const graph = await waitFor('.home-card .home-knowledge .brain canvas')
    const card = graph.closest('.home-card')
    if (${homeKnowledgeMaximized}) {
      card.querySelector('[aria-label="Maximize Knowledge graph"]').click()
      await waitFor('dialog[open] .brain canvas')
    } else {
      card.scrollIntoView({ block: 'center', behavior: 'instant' })
    }
    await document.fonts.ready
    await new Promise(resolve => setTimeout(resolve, 450))
  })()`)
}

export default [
  { name: 'home', component: 'ShotHome' },
  { name: 'home-retry-project', component: 'ShotHome', query: { shot: 'home', missingProject: '1' } },
  { name: 'home-rules', component: 'ShotHome', query: { shot: 'home-rules' }, async prepare({ contents }) {
    await contents.executeJavaScript(`(async () => {
      const rules = document.querySelector('.home-rules details')
      rules.open = true
      rules.scrollIntoView({ block: 'center', behavior: 'instant' })
      await document.fonts.ready
    })()`)
  } },
  { name: 'home-knowledge', component: 'ShotHome', query: { shot: 'home' }, prepare },
  { name: 'home-knowledge-maximized', component: 'ShotHome', query: { shot: 'home' }, prepare },
]
