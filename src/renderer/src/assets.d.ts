/** Stylesheets are imported for their side effect; Vite bundles them. */
declare module '*.css'

/** Images resolve to the URL Vite serves or bundles them at. */
declare module '*.png' {
  const src: string
  export default src
}
