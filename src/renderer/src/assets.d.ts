/// <reference types="vite/client" />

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

declare module '*?no-inline&url' {
  const url: string
  export default url
}
