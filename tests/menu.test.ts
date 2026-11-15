import { describe, expect, it, vi } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'
import { applicationMenu, trayPlaces } from '../src/main/menu'

const items = (menu: MenuItemConstructorOptions): MenuItemConstructorOptions[] => (Array.isArray(menu.submenu) ? menu.submenu : [])
const press = (item: MenuItemConstructorOptions | undefined): void => (item?.click as (() => void) | undefined)?.()

describe('the application menu', () => {
  it('names the app PerkOS on a Mac, with Settings in the app\'s own menu', () => {
    const go = vi.fn()
    const menu = applicationMenu('darwin', go)
    const own = menu[0]!
    expect(own.label).toBe('PerkOS')
    expect(items(own).map(item => item.label ?? item.role ?? item.type)).toEqual(['About PerkOS', 'separator', 'Settings…', 'separator', 'services', 'separator', 'Hide PerkOS', 'hideOthers', 'unhide', 'separator', 'Quit PerkOS'])
    const settings = items(own).find(item => item.label === 'Settings…')
    expect(settings?.accelerator).toBe('CmdOrCtrl+,')
    press(settings)
    expect(go).toHaveBeenCalledExactlyOnceWith('settings')
  })

  it('keeps what the menu had before: File, Edit, View and Window', () => {
    const menu = applicationMenu('darwin', () => undefined)
    expect(menu.slice(1).map(item => item.label ?? item.role)).toEqual(['File', 'editMenu', 'viewMenu', 'windowMenu', 'help'])
    expect(items(menu[1]!).map(item => item.role)).toEqual(['close'])
  })

  it('leads from Help to Sparky', () => {
    const go = vi.fn()
    const help = applicationMenu('darwin', go).at(-1)!
    expect(help.role).toBe('help')
    expect(items(help).map(item => item.label)).toEqual(['Ask Sparky'])
    press(items(help)[0])
    expect(go).toHaveBeenCalledExactlyOnceWith('help')
  })

  it('puts Settings under File where the system has no menu of the app\'s own', () => {
    const go = vi.fn()
    for (const platform of ['win32', 'linux'] as const) {
      const menu = applicationMenu(platform, go)
      expect(menu.map(item => item.label ?? item.role)).toEqual(['File', 'editMenu', 'viewMenu', 'windowMenu', 'help'])
      expect(items(menu[0]!).map(item => item.label ?? item.role ?? item.type)).toEqual(['Settings…', 'separator', 'quit'])
      press(items(menu[0]!)[0])
    }
    expect(go.mock.calls).toEqual([['settings'], ['settings']])
  })
})

describe('the icon\'s menu', () => {
  it('adds Settings and Help', () => {
    const go = vi.fn()
    const places = trayPlaces(go)
    expect(places.map(item => item.label)).toEqual(['Settings', 'Help'])
    places.forEach(press)
    expect(go.mock.calls).toEqual([['settings'], ['help']])
  })
})
