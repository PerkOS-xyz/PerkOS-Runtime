import { useCallback, useEffect, useState } from 'react'
import { ArrowDownToLine, ArrowUpFromLine, ExternalLink, GitBranch, GitCommitHorizontal, GitPullRequest, Monitor, RefreshCw } from 'lucide-react'
import type { GitPullRequest as PullRequest, GitStatus, Project } from '../../../shared/contract'
import { useOnDevice } from '../remote/device'
import { CodeView } from './CodeView'

const reason = (value: unknown): string => (value instanceof Error ? value.message : String(value))

const BADGE: Record<string, string> = { modified: 'M', added: 'A', deleted: 'D', renamed: 'R', untracked: 'U', conflict: '!' }

/** A short branch name from a sentence: "Add the menu page" → feat/add-the-menu-page. */
function suggestBranch(text: string): string {
  const slug = text.toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 40).replace(/-+$/, '')
  return slug === '' ? 'feat/' : `feat/${slug}`
}

/**
 * Git for a project's folder, one click per step: what changed (with its diff),
 * a branch for the work, a commit, a push, and a pull request on GitHub. The
 * base branch is never pushed from here; work reaches it through a pull request.
 * A paired phone or browser sees what changed and the pull request; the steps are made at a computer.
 */
export function GitPanel({ project, onChanged }: { project: Project; onChanged?: (status: GitStatus) => void }) {
  const [status, setStatus] = useState<GitStatus | undefined>()
  const [pull, setPull] = useState<PullRequest | undefined>()
  const [file, setFile] = useState<string | undefined>()
  const [excluded, setExcluded] = useState<Set<string>>(() => new Set())
  const [diff, setDiff] = useState('')
  const [branch, setBranch] = useState('')
  const [message, setMessage] = useState('')
  const [title, setTitle] = useState('')
  const [body, setBody] = useState('')
  const [busy, setBusy] = useState<string | undefined>()
  const [error, setError] = useState<string | undefined>()
  const onDevice = useOnDevice()

  const load = useCallback((): void => {
    window.perkos.projects.git.status(project.id).then(next => {
      setStatus(next)
      setExcluded(current => new Set(next.files.filter(item => current.has(item.path)).map(item => item.path)))
      onChanged?.(next)
      if (next.repo && next.github !== undefined && next.branch !== undefined && next.branch !== next.base) {
        window.perkos.projects.git.pullRequest(project.id).then(setPull, () => setPull(undefined))
      } else setPull(undefined)
    }, (failure: unknown) => setError(reason(failure)))
  }, [project.id, onChanged])
  useEffect(() => {
    load()
    window.addEventListener('focus', load)
    return () => window.removeEventListener('focus', load)
  }, [load])
  useEffect(() => {
    window.perkos.projects.git.diff(project.id, file).then(setDiff, () => setDiff(''))
  }, [project.id, file, status])

  const act = (label: string, action: () => Promise<unknown>, after?: () => void): void => {
    setBusy(label)
    setError(undefined)
    action().then(() => {
      after?.()
      load()
    }, (failure: unknown) => setError(reason(failure))).finally(() => setBusy(undefined))
  }

  if (status === undefined) return <div className="git"><p className="kn-empty">{error ?? 'Reading the repository…'}</p></div>
  if (!status.repo) {
    return (
      <div className="git">
        <div className="kn-empty">
          <b>This folder is not a git repository.</b>
          <span>Agents still work here. To keep history and sync with GitHub, clone the repository into a folder and choose that one, or run git init in the folder.</span>
        </div>
      </div>
    )
  }
  const onBase = status.branch !== undefined && status.branch === status.base
  const changed = status.files.length
  const selected = status.files.filter(item => !excluded.has(item.path)).map(item => item.path)
  const canPush = !onBase && status.branch !== undefined && (status.upstream === undefined || status.ahead > 0)

  return (
    <div className="git">
      <header className="git-head">
        <span className="git-branch"><GitBranch aria-hidden="true" />{status.branch ?? 'no branch'}</span>
        {status.base !== undefined && !onBase && <span className="git-base">from {status.base}</span>}
        <span className="git-sync">
          {status.upstream === undefined ? 'not on GitHub yet' : status.ahead === 0 && status.behind === 0 ? 'up to date' : [status.ahead > 0 ? `${status.ahead} to push` : '', status.behind > 0 ? `${status.behind} to pull` : ''].filter(Boolean).join(' · ')}
        </span>
        {status.github !== undefined && (
          <button type="button" className="git-repo" onClick={() => void window.perkos.openExternal(`https://github.com/${status.github ?? ''}`)} title="Open on GitHub">
            {status.github}<ExternalLink aria-hidden="true" />
          </button>
        )}
        <button type="button" className="ghost icon-label git-refresh" onClick={load} title="Read the repository again"><RefreshCw aria-hidden="true" />Refresh</button>
      </header>
      {error !== undefined && <p className="error-line" role="alert">{error}</p>}

      <div className="git-body">
        <section className="git-changes" aria-label="Changes">
          <h3>{changed === 0 ? 'No changes' : `${changed} ${changed === 1 ? 'change' : 'changes'}`}</h3>
          <ul>
            {changed > 1 && <li><button type="button" aria-pressed={file === undefined} onClick={() => setFile(undefined)}><span className="git-badge" data-status="all">*</span>All changes</button></li>}
            {status.files.map(item => (
              <li key={item.path} className="git-file">
                {!onDevice && <input
                  type="checkbox"
                  aria-label={`Include ${item.path} in commit`}
                  checked={!excluded.has(item.path)}
                  disabled={busy !== undefined}
                  onChange={event => {
                    const checked = event.target.checked
                    setExcluded(current => {
                      const next = new Set(current)
                      if (checked) next.delete(item.path)
                      else next.add(item.path)
                      return next
                    })
                  }}
                />}
                <button type="button" aria-pressed={file === item.path} onClick={() => setFile(current => (current === item.path ? undefined : item.path))} title={item.path}>
                  <span className="git-badge" data-status={item.status}>{BADGE[item.status] ?? 'M'}</span>
                  <span className="git-path">{item.path}</span>
                </button>
              </li>
            ))}
          </ul>
          {diff !== '' && (
            <CodeView text={diff} path="changes.diff" diff label="Diff" />
          )}
        </section>

        <aside className="git-steps">
          {onDevice && (
            <div className="git-step">
              <h4><Monitor aria-hidden="true" />Done on the computer</h4>
              <p>Branches, commits, pushes and pull requests are made in PerkOS Runtime on the computer itself. Here you see what changed.</p>
            </div>
          )}
          {!onDevice && onBase && (
            <form className="git-step" onSubmit={event => { event.preventDefault(); act('branch', async () => window.perkos.projects.git.branch(project.id, branch), () => setBranch('')) }}>
              <h4><GitBranch aria-hidden="true" />Start a branch</h4>
              <p>Work goes on a branch and reaches {status.base} through a pull request.</p>
              <input value={branch} placeholder="feat/menu-page" spellCheck={false} onFocus={() => { if (branch === '') setBranch(suggestBranch(message)) }} onChange={event => setBranch(event.target.value)} />
              <button type="submit" className="primary" disabled={busy !== undefined || branch.trim() === '' || branch.endsWith('/')}>{busy === 'branch' ? 'Starting…' : 'Start branch'}</button>
            </form>
          )}
          {!onDevice && <form className="git-step" onSubmit={event => { event.preventDefault(); act('commit', async () => window.perkos.projects.git.commit(project.id, message, selected), () => { if (title === '') setTitle(message.split('\n')[0] ?? ''); setMessage('') }) }}>
            <h4><GitCommitHorizontal aria-hidden="true" />Commit</h4>
            <textarea value={message} placeholder="What the change does, in one line" onChange={event => setMessage(event.target.value)} />
            <button type="submit" className={onBase ? 'ghost' : 'primary'} disabled={busy !== undefined || selected.length === 0 || message.trim() === ''}>{busy === 'commit' ? 'Committing…' : changed === 0 ? 'Nothing to commit' : `Commit ${selected.length} ${selected.length === 1 ? 'file' : 'files'}`}</button>
          </form>}
          {!onDevice && <div className="git-step git-sync-step">
            <button type="button" className="ghost icon-label" disabled={busy !== undefined || !canPush} onClick={() => act('push', async () => window.perkos.projects.git.push(project.id))} title={onBase ? `${status.base ?? 'The base branch'} is never pushed from here` : 'Send the commits to GitHub'}>
              <ArrowUpFromLine aria-hidden="true" />{busy === 'push' ? 'Pushing…' : 'Push'}
            </button>
            <button type="button" className="ghost icon-label" disabled={busy !== undefined || status.upstream === undefined} onClick={() => act('pull', async () => window.perkos.projects.git.pull(project.id))} title="Bring the branch up to date from GitHub">
              <ArrowDownToLine aria-hidden="true" />{busy === 'pull' ? 'Pulling…' : 'Pull'}
            </button>
          </div>}
          {status.github !== undefined && !onBase && (
            pull !== undefined && pull.state === 'OPEN'
              ? (
                <div className="git-step git-pr">
                  <h4><GitPullRequest aria-hidden="true" />Pull request #{pull.number}</h4>
                  <p>{pull.title}</p>
                  <button type="button" className="ghost icon-label" onClick={() => void window.perkos.openExternal(pull.url)}><ExternalLink aria-hidden="true" />Open on GitHub</button>
                </div>
              )
              : !onDevice && (
                <form className="git-step" onSubmit={event => { event.preventDefault(); act('pr', async () => { setPull(await window.perkos.projects.git.openPullRequest(project.id, title, body)) }) }}>
                  <h4><GitPullRequest aria-hidden="true" />Pull request to {status.base ?? 'main'}</h4>
                  <input value={title} placeholder="Title" onChange={event => setTitle(event.target.value)} />
                  <textarea value={body} placeholder="One short sentence on what it does" onChange={event => setBody(event.target.value)} />
                  <button type="submit" className="primary" disabled={busy !== undefined || title.trim() === '' || changed > 0} title={changed > 0 ? 'Commit the changes first' : 'Push if needed and open the pull request on GitHub'}>{busy === 'pr' ? 'Opening…' : 'Open pull request'}</button>
                </form>
              )
          )}
        </aside>
      </div>
    </div>
  )
}
