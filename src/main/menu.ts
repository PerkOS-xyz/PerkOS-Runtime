/**
 * The application's own menu, in place of the one Electron gives an app that sets none. What that one had stays
 * (the app's own items, File, Edit, View, Window), with Settings where each system keeps it and a Help that leads
 * to Sparky, the help this app has.
 *
 * On macOS the title of the first menu is the name of the bundle the app runs from, whatever is written here:
 * running from source that is named by `scripts/name-dev-app.mjs`.
 */
import type { MenuItemConstructorOptions } from 'electron'

/** Where a menu can take the window. */
export type MenuPlace = 'settings' | 'help'

/** What this app calls itself in its menus. */
export const MENU_NAME = 'PerkOS'

/**
 * @param platform - the system, as `process.platform` names it.
 * @param go - show the window on a place.
 * @param openWindow - open another window on Home.
 * @returns the menu bar's template.
 */
export function applicationMenu(platform: NodeJS.Platform, go: (place: MenuPlace) => void, openWindow: () => void): MenuItemConstructorOptions[] {
  const mac = platform === 'darwin'
  const settings: MenuItemConstructorOptions = { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => go('settings') }
  const newWindow: MenuItemConstructorOptions = { label: 'New Window', accelerator: 'CmdOrCtrl+Shift+N', click: () => openWindow() }
  return [
    ...(mac
      ? [{
          label: MENU_NAME,
          submenu: [
            { role: 'about', label: `About ${MENU_NAME}` },
            { type: 'separator' },
            settings,
            { type: 'separator' },
            { role: 'services' },
            { type: 'separator' },
            { role: 'hide', label: `Hide ${MENU_NAME}` },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit', label: `Quit ${MENU_NAME}` },
          ],
        } satisfies MenuItemConstructorOptions]
      : []),
    {
      label: 'File',
      submenu: mac
        ? [newWindow, { role: 'close' }]
        : [newWindow, settings, { type: 'separator' }, { role: 'quit' }],
    },
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    { role: 'help', submenu: [{ label: 'Ask Sparky', click: () => go('help') }] },
  ]
}

/**
 * @param go - show the window on a place.
 * @returns the entries the icon in the menu bar or the system tray adds to its own.
 */
export function trayPlaces(go: (place: MenuPlace) => void): MenuItemConstructorOptions[] {
  return [
    { label: 'Settings', click: () => go('settings') },
    { label: 'Help', click: () => go('help') },
  ]
}
