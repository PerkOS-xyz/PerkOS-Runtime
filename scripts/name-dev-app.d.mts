/** What the system should call the app when it runs from source. */
export const DEV_APP_NAME: string
/** Write the name in a bundle's Info.plist; false when it already had it. */
export function nameDevApp(plist: string, name?: string): boolean
