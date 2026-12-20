import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { get } from 'node:https'
import path from 'node:path'
import { cacheBase } from './intellij-lsp.ts'

const BUILD = '271.3588.0'
const VERSION = '1.0.162'

export function installedServerPath(): string {
  return path.join(cacheBase(), 'server', 'bin', process.platform === 'win32' ? 'intellij-server.bat' : 'intellij-server')
}

export async function serverExecutable(candidate: string): Promise<string> {
  if (!path.isAbsolute(candidate)) throw new Error('Enter an absolute path to bin/intellij-server')
  const info = await stat(candidate).catch(() => { throw new Error(`File not found: ${candidate}`) })
  if (!info.isFile()) throw new Error(`Not a file: ${candidate}`)
  await stat(path.join(path.dirname(path.dirname(candidate)), 'EULA.txt')).catch(() => {
    throw new Error('EULA.txt not found: point to bin/intellij-server inside an IntelliJ LSP server distribution')
  })
  return candidate
}

export function download(url: string, file: string, log: (message: string) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    get(url, (response) => {
      if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume()
        resolve(download(new URL(response.headers.location, url).href, file, log))
        return
      }
      if (response.statusCode !== 200) { response.resume(); reject(new Error(`Download failed: HTTP ${response.statusCode}`)); return }
      const total = Number(response.headers['content-length'] ?? 0)
      let received = 0
      let last = 0
      response.on('data', (chunk: Buffer) => {
        received += chunk.length
        if (total && received - last >= total / 20) { last = received; log(`Downloading ${path.basename(file)}… ${Math.round(received / total * 100)}%`) }
      })
      const out = createWriteStream(file)
      response.pipe(out)
      out.on('finish', () => out.close(() => resolve()))
      out.on('error', reject)
      response.on('error', reject)
    }).on('error', reject)
  })
}

export function run(command: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'ignore', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
    child.once('error', reject)
    child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`${command} exited with ${code}: ${stderr.slice(-500)}`)))
  })
}

export async function installServer(log: (message: string) => void): Promise<string> {
  const executable = installedServerPath()
  if (await stat(executable).then(() => true, () => false)) return executable
  const base = cacheBase()
  await mkdir(base, { recursive: true })
  const os = ({ darwin: 'mac', linux: 'linux', win32: 'win' } as Partial<Record<string, string>>)[process.platform]
  const arch = ({ arm64: 'aarch64', x64: 'amd64' } as Partial<Record<string, string>>)[process.arch]
  if (!os || !arch) throw new Error(`Unsupported platform: ${process.platform}/${process.arch}`)
  const suffix = `${os}-${arch}`
  const url = `https://download.jetbrains.com/language-server/intellij-server/${BUILD}/intellij-server-${VERSION}-${suffix}.vsix`
  const archive = path.join(base, `intellij-server-${VERSION}-${suffix}.zip`)
  const unpacked = path.join(base, 'unpacked')
  const target = path.join(base, 'server')
  try {
    log(`Downloading IntelliJ LSP ${VERSION}… 0%`)
    await download(url, archive, log)
    await rm(unpacked, { recursive: true, force: true })
    log('Unpacking IntelliJ LSP…')
    if (process.platform === 'win32') await run('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${unpacked}' -Force`])
    else await run('unzip', ['-q', archive, '-d', unpacked])
    await rm(target, { recursive: true, force: true })
    await rename(path.join(unpacked, 'extension', 'server'), target)
    await serverExecutable(executable)
  } finally {
    await rm(unpacked, { recursive: true, force: true })
    await rm(archive, { force: true })
  }
  log('IntelliJ LSP installed')
  return executable
}
