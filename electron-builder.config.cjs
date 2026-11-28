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
  afterPack({ appOutDir, packager, electronPlatformName, arch }) {
    const resources = electronPlatformName === 'darwin'
      ? join(appOutDir, `${packager.appInfo.productFilename}.app`, 'Contents', 'Resources')
      : join(appOutDir, 'resources')
    const modules = join(resources, 'app.asar.unpacked', 'node_modules')
    const platformArch = `${electronPlatformName}-${Arch[arch]}`
    const rg = join(modules, '@vscode', `ripgrep-${platformArch}`, 'bin', 'rg')
    chmodSync(rg, 0o755)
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
