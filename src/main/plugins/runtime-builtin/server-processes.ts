import { spawnSync } from 'node:child_process'
import { readlinkSync } from 'node:fs'

// macOS ps can report argv[0]. Use libproc to get the executable's actual path.
const macExecutablePaths = `
  path = Fiddle::Function.new(Fiddle::Handle::DEFAULT['proc_pidpath'],
    [Fiddle::TYPE_INT, Fiddle::TYPE_VOIDP, Fiddle::TYPE_INT], Fiddle::TYPE_INT)
  paths = {}
  ARGV.each do |pid|
    buffer = "\\0" * 4096
    size = path.call(Integer(pid), buffer, buffer.bytesize)
    paths[pid] = buffer.byteslice(0, size) if size > 0
  end
  puts JSON.generate(paths)
`

export interface ServerProcess {
  pid: number
  binary: string
  orphaned: boolean
}

export interface ServerProcesses {
  list(): ServerProcess[]
  kill(pid: number): void
}

function unixServers(): ServerProcess[] {
  const table = spawnSync('/bin/ps', ['-axww', '-o', 'pid=,ppid=,uid=,ruid=,ucomm='], { encoding: 'utf8', timeout: 5_000 })
  if (table.status !== 0) return []
  const uid = String(process.getuid?.())
  const candidates = table.stdout.split('\n').flatMap(line => {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+llama-server\s*$/.exec(line)
    if (!row || row[3] !== uid || row[4] !== uid) return []
    const pid = Number(row[1])
    if (pid <= 1 || row[2] !== '1') return []
    return [pid]
  })
  if (candidates.length === 0) return []
  if (process.platform === 'darwin') {
    const result = spawnSync('/usr/bin/ruby', ['-rfiddle', '-rjson', '-e', macExecutablePaths, ...candidates.map(String)], { encoding: 'utf8', timeout: 5_000 })
    if (result.status !== 0) return []
    try {
      const paths = JSON.parse(result.stdout) as Record<string, string>
      return candidates.flatMap(pid => paths[pid] ? [{ pid, binary: paths[pid], orphaned: true }] : [])
    } catch { return [] }
  }
  return candidates.flatMap(pid => {
    try { return [{ pid, binary: readlinkSync(`/proc/${pid}/exe`), orphaned: true }] } catch { return [] }
  })
}

function windowsServers(): ServerProcess[] {
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `
    [Console]::OutputEncoding = [Text.UTF8Encoding]::new()
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $processes = Get-CimInstance Win32_Process -ErrorAction Stop
    $parents = @{}
    foreach ($p in $processes) { $parents[$p.ProcessId] = $p }
    $servers = @(foreach ($p in $processes) {
      if ($p.Name -ne 'llama-server.exe' -or !$p.ExecutablePath) { continue }
      $owner = Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid -ErrorAction SilentlyContinue
      if ($owner.ReturnValue -ne 0 -or $owner.Sid -ne $sid) { continue }
      $parent = $parents[$p.ParentProcessId]
      @{ pid = $p.ProcessId; binary = $p.ExecutablePath; orphaned = (!$parent -or $parent.CreationDate -gt $p.CreationDate) }
    })
    ConvertTo-Json -Compress -InputObject $servers
  `], { encoding: 'utf8', timeout: 5_000, windowsHide: true })
  if (result.status !== 0) return []
  try { return JSON.parse(result.stdout) as ServerProcess[] } catch { return [] }
}

export const serverProcesses: ServerProcesses = {
  list: () => process.platform === 'win32' ? windowsServers() : unixServers(),
  kill(pid) {
    try { process.kill(pid, 'SIGKILL') } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  },
}
