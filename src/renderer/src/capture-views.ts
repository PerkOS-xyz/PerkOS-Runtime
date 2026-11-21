import type { ComponentType } from 'react'

interface CaptureView {
  name: string
  component: string
  componentFile?: string
  withChat?: string
}

const views = Object.values(import.meta.glob<CaptureView[]>('./capture-views/*.shot.mjs', {
  eager: true, import: 'default',
})).flat()
const components = import.meta.glob<Record<string, ComponentType>>('./Shot*.tsx', { eager: true })

export function captureComponent(params: URLSearchParams): ComponentType | undefined {
  const view = views.find(view => view.name === params.get('shot'))
  if (!view) return
  const name = params.get('chat') === 'open' ? view.withChat ?? view.component : view.component
  const component = components[`./${view.componentFile ?? name}.tsx`]?.[name]
  if (!component) throw new Error(`Missing component ${name} for capture view ${view.name}`)
  return component
}
