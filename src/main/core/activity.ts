import type { ToolView } from '../../shared/contract'
import { cutMiddle, THINKING } from '../../shared/activity'
import { looksSecret } from './knowledge/note'

const FILE_EDIT_TOOLS = ['apply_patch', 'patch', 'edit', 'write', 'write_file', 'edit_file', 'multiedit', 'notebookedit']

export function isFileEditTool(name: string): boolean {
  return FILE_EDIT_TOOLS.includes(name.toLowerCase())
}

/** The single boundary before tool details reach a card or another computer. */
export function describeActivity(tool: Pick<ToolView, 'name' | 'title' | 'state'>): string {
  if (tool.state !== 'running') return THINKING
  const name = tool.name.toLowerCase()
  let title = tool.title.replace(/^\$\s*/, '').replace(/[\r\n\t]+/g, ' ')
    .replace(/(?:\/Users\/|\/home\/|[A-Z]:\\Users\\)([^/\\;|&]+?)(?=[/\\]|\s*(?:&&|;|\||$))/gi, match => '~' + (match.match(/\s+$/)?.[0] ?? ''))
    .replace(/(^|[\s"'])([A-Za-z_][A-Za-z0-9_]*=)(?:"[^"]*"|'[^']*'|[^\s;]+)/g, '$1$2[hidden]')
    .replace(/(Authorization:\s*)(?:[^"'\r\n]+)/gi, '$1[hidden]')
    .replace(/(\/\/)[^\s/@]+@/g, '$1[hidden]@')
    .replace(/([?&](?:token|key|secret|password|sig)=)[^&#\s"']*/gi, '$1[hidden]')
    .replace(/(--user(?:=|\s+))(?:"[^"]*"|'[^']*'|[^\s]+)/g, '$1[hidden]')
    .replace(/(-u\s+)(?:"[^"]*"|'[^']*'|[^\s]+)/g, (match, flag: string) => /(?:^|\s)git\s+push\b/.test(tool.title) ? match : flag + '[hidden]')
    .replace(/(^|\s)-p[^\s]+/g, '$1-p[hidden]')
  if (looksSecret(title)) title = '[hidden]'
  if (new Set(['todo_write', 'todowrite']).has(name)) return 'Planning the next steps'
  const groups: Array<[string, string[]]> = [
    ['Checking:', ['check', 'typecheck']],
    ['Running', ['bash', 'shell', 'exec', 'exec_command', 'command', 'terminal', 'write_stdin']],
    ['Editing', FILE_EDIT_TOOLS],
    ['Fetching', ['webfetch', 'fetch', 'browse', 'open_url']],
    ['Searching for', ['websearch', 'search', 'grep', 'glob', 'find', 'rg', 'ls', 'list']],
    ['Reading', ['read', 'read_file', 'view', 'cat', 'view_image', 'notebookread']],
  ]
  const verb = groups.find(([, names]) => names.includes(name))?.[0] ?? ''
  if (title.toLowerCase() === name || /^(?:apply_patch|webfetch|websearch)$/.test(title)) title = ''
  if (name === 'webfetch') title = 'web page'
  if (verb === '') return THINKING
  return cutMiddle(`${verb} ${title || (/patch/.test(name) ? 'files' : /fetch/.test(name) ? 'web page' : /search/.test(name) ? 'the web' : 'files')}`, 120)
}
