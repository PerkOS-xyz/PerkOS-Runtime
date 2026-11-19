/** Stylesheets are imported for their side effect; Vite bundles them. */
declare module '*.css'

/** Images resolve to the URL Vite serves or bundles them at. */
declare module '*.png' {
  const src: string
  export default src
}

declare module '*.webp' {
  const src: string
  export default src
}

declare module '*.mp4' {
  const src: string
  export default src
}

/** Vite's `import.meta.glob`, in the one form the window uses: eager imports of file URLs. */
interface ImportMeta {
  glob<T>(pattern: string, options: { eager: true; query: '?url'; import: 'default' }): Record<string, T>
}

declare module '*?no-inline&url' {
  const url: string
  export default url
}
