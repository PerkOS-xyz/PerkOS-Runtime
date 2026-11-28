const { accessSync, chmodSync, constants, existsSync } = require('node:fs')
const { join } = require('node:path')
const { Arch } = require('electron-builder')

module.exports = {
  appId: 'com.perkos.runtime',
  files: ['out/main/**', 'out/preload/**', 'out/renderer/**', 'out/coordinator/**'],
  asar: true,
  asarUnpack: [
    'out/coordinator/**',
    'out/main/**/*worker*.js',
    '**/*.node',
    'node_modules/node-pty/{build,prebuilds}/**/spawn-helper',
    'node_modules/sherpa-onnx-*/**',
    'node_modules/@vscode/ripgrep-*/bin/**',
  ],
  // The native dependencies ship Node-API builds. The packaged executable tests their ABI.
  npmRebuild: false,
  allowMissingDependencies: false,
  publish: null,
  mac: {
    target: ['dmg', 'zip'],
    icon: 'resources/icon.png',
    category: 'public.app-category.productivity',
    identity: '-',
    hardenedRuntime: false,
    notarize: false,
    extendInfo: {
      NSMicrophoneUsageDescription: 'PerkOS uses the microphone for local dictation. Audio stays on this computer.',
    },
  },
  dmg: { sign: false, writeUpdateInfo: false },
  linux: {
    target: ['AppImage', 'deb'],
    icon: 'resources/icon.png',
    executableName: 'perkos-runtime',
    category: 'Utility',
    maintainer: 'PerkOS',
  },
  win: {
    target: [{ target: 'nsis', arch: ['x64'] }],
    icon: 'resources/icon.png',
    signExecutable: false,
    asarUnpack: ['node_modules/node-pty/**'],
  },
  nsis: { oneClick: true, perMachine: false, deleteAppDataOnUninstall: false, differentialPackage: false },
  beforePack({ electronPlatformName, arch }) {
    if (electronPlatformName === 'win32' && (process.platform !== 'win32' || process.arch !== 'x64' || arch !== Arch.x64)) {
      throw new Error('The Windows beta installer must be built with x64 Node on Windows.')
    }
  },
  afterPack({ appOutDir, packager, electronPlatformName, arch }) {
    const resources = electronPlatformName === 'darwin'
      ? join(appOutDir, `${packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
      : join(appOutDir, 'resources')
    const modules = join(resources, 'app.asar.unpacked', 'node_modules')
    const platformArch = `${electronPlatformName}-${Arch[arch]}`
    const windows = electronPlatformName === 'win32'
    const rg = join(modules, '@vscode', `ripgrep-${platformArch}`, 'bin', windows ? 'rg.exe' : 'rg')
    if (windows) accessSync(rg, constants.R_OK)
    else chmodSync(rg, 0o755)
    if (electronPlatformName === 'darwin') {
      const pty = join(modules, 'node-pty')
      const helpers = [join(pty, 'build', 'Release'), join(pty, 'build', 'Debug'), join(pty, 'prebuilds', platformArch)]
        .map(dir => join(dir, 'spawn-helper')).filter(path => existsSync(path))
      if (!helpers.length) throw new Error('Missing packaged node-pty spawn-helper.')
      for (const helper of helpers) chmodSync(helper, 0o755)
    }
    accessSync(join(resources, 'app.asar.unpacked', 'out', 'coordinator', 'index.cjs'), constants.R_OK)
  },
}
