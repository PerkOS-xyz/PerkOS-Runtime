import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { chmod, mkdir, mkdtemp, open, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Arch, build, Platform } from 'electron-builder'
import { readReleaseBuild } from '../src/main/build-version.ts'
import { agentLaunch } from '../src/main/agent-launch.ts'
import config from '../electron-builder.config.cjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const targets = {
  darwin: { platform: Platform.MAC, os: 'mac', extensions: ['dmg', 'zip'] },
  linux: { platform: Platform.LINUX, os: 'linux', extensions: ['AppImage', 'deb'] },
  win32: { platform: Platform.WINDOWS, os: 'win', extensions: ['exe'] },
}

export function releaseTarget(targetName, platform, arch) {
  const target = targets[platform]
  const supportedArch = arch === 'x64' || (arch === 'arm64' && platform !== 'win32')
  if (!target || targetName !== target.os || !supportedArch) {
    throw new Error('Run package:mac on macOS, package:linux on Linux, or package:win with x64 Node on Windows.')
  }
  return target
}

export async function checkWindowsX64(path) {
  const file = await open(path, 'r')
  try {
    const dos = Buffer.alloc(64)
    const pe = Buffer.alloc(6)
    if ((await file.read(dos, 0, dos.length, 0)).bytesRead === dos.length && dos.toString('ascii', 0, 2) === 'MZ'
      && (await file.read(pe, 0, pe.length, dos.readUInt32LE(0x3c))).bytesRead === pe.length
      && pe.readUInt32LE(0) === 0x4550 && pe.readUInt16LE(4) === 0x8664) return
    throw new Error(`Expected a Windows x64 executable: ${path}`)
  } finally { await file.close() }
}

export async function checkPackagedApp({ appOutDir, packager, electronPlatformName }, buildInfo, tmp) {
  const { productFilename } = packager.appInfo
  const mac = electronPlatformName === 'darwin'
  const windows = electronPlatformName === 'win32'
  const bundle = join(appOutDir, `${productFilename}.app`)
  const executable = mac ? join(bundle, 'Contents', 'MacOS', productFilename)
    : join(appOutDir, windows ? `${productFilename}.exe` : config.linux.executableName)
  const archive = join(mac ? join(bundle, 'Contents', 'Resources') : join(appOutDir, 'resources'), 'app.asar')

  if (mac) {
    execFileSync('codesign', ['--verify', '--deep', '--strict', bundle])
    for (const key of ['CFBundleShortVersionString', 'CFBundleVersion']) {
      const version = execFileSync('plutil', ['-extract', key, 'raw', '-o', '-', join(bundle, 'Contents', 'Info.plist')], { encoding: 'utf8' }).trim()
      if (version !== buildInfo.version) throw new Error(`${key} does not match the release version.`)
    }
  }
  if (windows) await checkWindowsX64(executable)

  const dataDir = await mkdtemp(join(tmp, 'smoke-data-'))
  const env = {
    ...process.env,
    HOME: dataDir, PERKOS_DATA_DIR: join(dataDir, 'runtime'), XDG_CONFIG_HOME: join(dataDir, 'config'),
    XDG_DATA_HOME: join(dataDir, 'data'), XDG_CACHE_HOME: join(dataDir, 'cache'),
    ...(windows ? { USERPROFILE: dataDir } : {}),
    ELECTRON_RUN_AS_NODE: '1', NODE_PATH: undefined, NODE_OPTIONS: undefined,
    APPIMAGE: undefined, APPDIR: undefined,
  }
  const options = { cwd: dataDir, env, encoding: 'utf8', timeout: 15_000, windowsHide: true }
  if (windows) {
    const rg = join(archive + '.unpacked', 'node_modules', '@vscode', 'ripgrep-win32-x64', 'bin', 'rg.exe')
    execFileSync(rg, ['--version'], options)
  }
  execFileSync(executable, ['-e', `
    const assert = require('node:assert/strict');
    const { readdirSync } = require('node:fs');
    const { join } = require('node:path');
    const { createRequire } = require('node:module');
    const { pathToFileURL } = require('node:url');
    const { DatabaseSync } = require('node:sqlite');
    const { Worker } = require('node:worker_threads');
    const fromApp = createRequire(join(process.argv[1], 'package.json'));
    const expected = JSON.parse(process.argv[2]);
    const manifest = fromApp('./package.json');
    assert.equal(manifest.productName, 'PerkOS');
    assert.equal(manifest.version, expected.version);
    assert.deepEqual(manifest.perkosBuild, expected);
    const db = new DatabaseSync(':memory:');
    db.exec('create table smoke (value); insert into smoke values (1)');
    assert.equal(db.prepare('select value from smoke').get().value, 1);
    db.close();
    assert.equal(typeof fromApp('sherpa-onnx-node').Vad, 'function');
    assert.equal(typeof fromApp('koffi').load, 'function');
    const windows = process.platform === 'win32';
    const pty = fromApp('node-pty');
    const tty = windows
      ? pty.spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/c', 'echo perkos-pty-smoke'], { cwd: process.cwd() })
      : pty.spawn('/bin/sh', ['-c', 'printf perkos-pty-smoke'], { cwd: process.cwd() });
    const timer = setTimeout(() => { tty.kill(); throw Error('PTY smoke timed out'); }, 5000);
    let output = '';
    tty.onData(data => { output += data; });
    tty.onExit(({ exitCode }) => {
      clearTimeout(timer);
      assert.equal(exitCode, 0);
      if (windows) assert.match(output, /perkos-pty-smoke/);
      else assert.equal(output, 'perkos-pty-smoke');
    });
    const chunks = join(process.argv[1], 'out', 'main', 'chunks');
    const workerFile = readdirSync(chunks).find(name => name.startsWith('stats-worker-'));
    assert.ok(workerFile, 'Missing packaged statistics worker');
    const worker = new Worker(join(chunks, workerFile), { workerData: { dataDir: process.cwd(), databaseFile: ':memory:' } });
    const workerTimer = setTimeout(() => { throw Error('Worker smoke timed out'); }, 5000);
    const engineTimer = setTimeout(() => { throw Error('Packaged agent engine smoke timed out'); }, 5000);
    Promise.all([
      '@deepseek-ai/dsh-agent',
      '@deepseek-ai/dsh-llm-pi-ai',
      '@deepseek-ai/dsh-session-persistence-jsonl',
      '@deepseek-ai/dsh-bash-sandbox',
    ].map(id => import(pathToFileURL(fromApp.resolve(id)).href))).then(() => clearTimeout(engineTimer), error => {
      console.error('Packaged agent engine failed to load:', error);
      process.exit(1);
    });
    worker.once('message', reply => {
      clearTimeout(workerTimer);
      assert.equal(reply.id, 1);
      worker.terminate();
    });
    worker.postMessage({ id: 1, request: null });
  `, archive, JSON.stringify(buildInfo)], options)

  const { command, script, port } = agentLaunch(executable, archive, 4812, '')
  const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }
  const response = execFileSync(command, [script, String(port), 'smoke'], { ...options, input: JSON.stringify(initialize) + '\n' })
  const reply = JSON.parse(response.trim())
  if (reply.id !== initialize.id || reply.result?.serverInfo?.name !== 'perkos-coordinator'
    || reply.result.protocolVersion !== initialize.params.protocolVersion) {
    throw new Error('Packaged coordinator did not answer initialize.')
  }
}

async function artifactInfo(path, name) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path)) hash.update(chunk)
  const info = await stat(path)
  if (!info.isFile() || info.size === 0) throw new Error(`Missing release artifact ${name}.`)
  return { name, bytes: info.size, sha256: hash.digest('hex') }
}

async function packageRelease(targetName) {
  const { platform, arch } = process
  const target = releaseTarget(targetName, platform, arch)
  const npm = platform === 'win32' ? process.env.npm_execpath : undefined
  if (platform === 'win32' && !npm) throw new Error('Start Windows packaging with npm run package:win.')
  const buildInfo = readReleaseBuild(root)
  const expected = JSON.stringify(buildInfo)
  const artifactBase = `perkos-runtime-${buildInfo.version}-${target.os}-${arch}`
  const releases = join(root, 'release', buildInfo.version)
  const destination = join(releases, `${platform}-${arch}`)
  await mkdir(releases, { recursive: true, mode: 0o700 })
  const staging = await mkdtemp(join(releases, '.staging-'))
  const output = join(staging, 'build')
  try {
    execFileSync(npm ? process.execPath : 'npm', [...(npm ? [npm] : []), 'run', 'build'], {
      cwd: root, stdio: 'inherit', env: { ...process.env, PERKOS_RELEASE_BUILD: expected },
    })
    readReleaseBuild(root, expected)

    // Private staging uses macOS ad-hoc integrity only, even on a release Mac.
    for (const key of ['CSC_LINK', 'CSC_KEY_PASSWORD', 'CSC_NAME', 'CSC_KEYCHAIN']) delete process.env[key]
    let packagedApp
    const artifacts = await build({
      projectDir: root,
      targets: target.platform.createTarget(undefined, Arch[arch]),
      publish: 'never',
      config: {
        ...config,
        artifactName: artifactBase + '.${ext}',
        directories: { output },
        buildVersion: buildInfo.version,
        extraMetadata: { version: buildInfo.version, perkosBuild: buildInfo },
        afterPack(context) {
          config.afterPack(context)
          packagedApp = context
        },
      },
    })
    if (!packagedApp) throw new Error('The packager did not stage an application.')
    await checkPackagedApp(packagedApp, buildInfo, output)
    readReleaseBuild(root, expected)

    const files = []
    for (const extension of target.extensions) {
      const name = `${artifactBase}.${extension}`
      const artifact = join(output, name)
      if (!artifacts.includes(artifact)) throw new Error(`The packager did not produce ${name}.`)
      files.push(await artifactInfo(artifact, name))
      await chmod(artifact, extension === 'AppImage' ? 0o700 : 0o600)
      await rename(artifact, join(staging, name))
    }
    await rm(output, { recursive: true })
    await writeFile(join(staging, 'manifest.json'), JSON.stringify({ ...buildInfo, platform, arch, files }, null, 2) + '\n', { mode: 0o600 })
    // A directory containing a previous release cannot be replaced by rename.
    await rename(staging, destination)
  } catch (error) {
    await rm(staging, { recursive: true, force: true })
    throw error
  }
  console.log(`Private staging artifacts: ${destination}`)
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await packageRelease(process.argv[2])
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  }
}
