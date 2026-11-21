/** Test-only transport: record the isolated HTTPS push and deliver it, and what the host fetches, to a local bare repo. */
import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { vi } from 'vitest'

export function scratchPush(dir: string, origin: string, { loseTurnReply = false } = {}): string {
  const binary = execFileSync('/usr/bin/which', ['git'], { encoding: 'utf8' }).trim()
  const bin = join(dir, 'transport')
  mkdirSync(bin)
  // The sandbox may place this fixture beneath the app's ESM package.
  writeFileSync(join(bin, 'package.json'), JSON.stringify({ type: 'commonjs' }))
  const log = join(dir, 'push.json')
  const wrapper = join(bin, 'git.cjs')
  // Temporary folders can inherit either module type from their parent package.
  writeFileSync(wrapper, `#!${process.execPath}
Promise.all([import('node:child_process'), import('node:fs')]).then(([{execFileSync}, fs]) => {
let args=process.argv.slice(2);
const reaches=args.some(a=>a.startsWith('https://github.com/'));
if(args.includes('push') && reaches) fs.writeFileSync(${JSON.stringify(log)},JSON.stringify({args,cwd:process.cwd()}));
// What the host brings goes the same way: it reads no setting of the repository, so no rewrite there reaches it.
if((args.includes('push') || args.includes('fetch') || args.includes('ls-remote')) && reaches) args=args.map(a=>a.startsWith('https://github.com/')?${JSON.stringify(origin)}:a);
function transport() {
  const output = execFileSync(${JSON.stringify(binary)},args,{stdio:['ignore','pipe','pipe']});
  if (${loseTurnReply} && reaches && args.includes('push') && args.some(a=>!a.startsWith(':') && a.includes(':refs/tags/perkos-merge-turn/'))) process.exit(1);
  return output;
}
try { process.stdout.write(transport()); }
catch(e) { if(e.stdout) process.stdout.write(e.stdout); process.stderr.write(e.stderr||e.message); process.exit(1); }
});
`)
  chmodSync(wrapper, 0o755)
  const shellQuote = (path: string) => "'" + path.replaceAll("'", "'\\''") + "'"
  writeFileSync(join(bin, 'git'), `#!/bin/sh\ncase "$*" in *https://github.com/*) exec ${shellQuote(wrapper)} "$@";; *) exec ${shellQuote(binary)} "$@";; esac\n`, { mode: 0o755 })
  vi.stubEnv('PATH', `${bin}:${process.env.PATH}`)
  return log
}
