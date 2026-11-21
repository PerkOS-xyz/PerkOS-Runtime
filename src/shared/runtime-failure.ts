/** Whether a failure needs the assistant to sign in again before work can resume. */
export const runtimeSignedOut = (detail: string): boolean => /sign in to |is signed out|not authenticated|not signed in/i.test(detail)

/** Whether a vendor refuses to run with the installed CLI. */
export const runtimeNeedsUpdate = (detail: string): boolean => /outdated|upgrade required|update to version|too old/i.test(detail)
