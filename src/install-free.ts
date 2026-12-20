import { get } from 'node:https'
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { cacheBase } from './intellij-lsp.ts'
import { download, run } from './install.ts'

const RELEASES_URL = 'https://raw.githubusercontent.com/Kotlin/kotlin-lsp/main/RELEASES.md'
const JDT_MILESTONES_URL = 'https://download.eclipse.org/jdtls/milestones/'
const UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000

export function compareVersions(a: string, b: string): number {
  const left = a.split('.').map(Number)
  const right = b.split('.').map(Number)
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const diff = (left[index] || 0) - (right[index] || 0)
    if (diff) return diff
  }
  return 0
}

function platformSuffix(): string {
  const os = ({ darwin: 'mac', linux: 'linux', win32: 'win' } as Partial<Record<string, string>>)[process.platform]
  const arch = ({ arm64: 'aarch64', x64: 'amd64' } as Partial<Record<string, string>>)[process.arch]
  if (!os || !arch) throw new Error(`Unsupported platform: ${process.platform}/${process.arch}`)
  return `${os}-${arch}`
}

export function parseKotlinRelease(markdown: string, suffix: string): { version: string; url: string } {
  const start = markdown.search(/^### v/m)
  if (start < 0) throw new Error('No releases found in kotlin-lsp RELEASES.md')
  const rest = markdown.slice(start)
  const end = rest.slice(4).search(/^### v/m)
  const section = end < 0 ? rest : rest.slice(0, end + 4)
  const version = /^### v(\S+)/m.exec(section)?.[1]
  const url = new RegExp(`https://\\S*kotlin-server-\\S*-${suffix}\\.vsix`).exec(section)?.[0]
  if (!version || !url) throw new Error(`No kotlin-lsp standalone build for ${suffix} in the latest release`)
  return { version, url }
}

export function parseJdtVersions(html: string): string[] {
  return [...html.matchAll(/href=["'](?:\/jdtls\/milestones\/)?(\d+\.\d+\.\d+)\/?["']/g)].map((match) => match[1])
}

export function parseJdtArchive(html: string): string {
  const name = /jdt-language-server-[\d.]+-\d+\.tar\.gz/.exec(html)?.[0]
  if (!name) throw new Error('No JDT.LS archive found in the milestone directory')
  return name
}

function fetchText(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    get(url, { headers: { 'User-Agent': 'orca-intellij-navigation' } }, (response) => {
      if (response.statusCode && response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume()
        resolve(fetchText(new URL(response.headers.location, url).href))
        return
      }
      if (response.statusCode !== 200) { response.resume(); reject(new Error(`HTTP ${response.statusCode} for ${url}`)); return }
      let text = ''
      response.on('data', (chunk: Buffer) => {
        text += chunk.toString('utf8')
        if (text.length > 4 * 1024 * 1024) { response.destroy(); reject(new Error(`Response too large: ${url}`)) }
      })
      response.on('end', () => resolve(text))
      response.on('error', reject)
    }).on('error', reject)
  })
}

function exists(candidate: string): Promise<boolean> {
  return stat(candidate).then(() => true, () => false)
}

export function kotlinServerDirectory(): string {
  return path.join(cacheBase(), 'kotlin-server')
}

export async function findKotlinExecutable(serverDir: string): Promise<string | undefined> {
  const names = process.platform === 'win32' ? ['kotlin-lsp.bat', 'kotlin-lsp.cmd', 'intellij-server.bat'] : ['kotlin-lsp', 'kotlin-lsp.sh', 'intellij-server']
  for (const name of names) {
    const candidate = path.join(serverDir, 'bin', name)
    if (await exists(candidate)) return candidate
  }
  return undefined
}

export async function kotlinExecutable(candidate: string): Promise<string> {
  if (!path.isAbsolute(candidate)) throw new Error('Enter an absolute path to the Kotlin LSP executable')
  if (!await exists(candidate)) throw new Error(`File not found: ${candidate}`)
  return candidate
}

export async function jdtDirectory(candidate: string): Promise<string> {
  if (!path.isAbsolute(candidate)) throw new Error('Enter an absolute path to the JDT.LS directory')
  if (!await exists(path.join(candidate, 'plugins'))) throw new Error('plugins/ not found: point to an unpacked JDT.LS distribution (jdt-language-server)')
  await findLauncherJar(candidate)
  return candidate
}

export async function findLauncherJar(jdtDir: string): Promise<string> {
  const plugins = path.join(jdtDir, 'plugins')
  const entries = await readdir(plugins).catch(() => { throw new Error(`JDT.LS plugins directory not found: ${plugins}`) })
  const launcher = entries.find((entry) => /^org\.eclipse\.equinox\.launcher_.*\.jar$/.test(entry) && !entry.includes('.source'))
  if (!launcher) throw new Error(`Equinox launcher jar not found in ${plugins}`)
  return path.join(plugins, launcher)
}

export async function installedKotlinVersion(): Promise<string | undefined> {
  return readFile(path.join(kotlinServerDirectory(), 'version.txt'), 'utf8').then((text) => text.trim() || undefined, () => undefined)
}

export async function installedJdtDirectory(): Promise<string | undefined> {
  const base = path.join(cacheBase(), 'jdtls')
  const versions = await readdir(base).catch(() => [] as string[])
  const latest = versions.sort(compareVersions).pop()
  if (!latest) return undefined
  const candidate = path.join(base, latest)
  return (await exists(path.join(candidate, 'plugins'))) ? candidate : undefined
}

export async function installKotlinLsp(log: (message: string) => void): Promise<string> {
  const release = parseKotlinRelease(await fetchText(RELEASES_URL), platformSuffix())
  const target = kotlinServerDirectory()
  const existing = await installedKotlinVersion()
  const executable = await findKotlinExecutable(target)
  if (executable && existing === release.version) {
    log(`Kotlin LSP ${existing} is up to date`)
    return executable
  }
  const base = cacheBase()
  await mkdir(base, { recursive: true })
  const archive = path.join(base, `kotlin-server-${release.version}.zip`)
  const unpacked = path.join(base, 'kotlin-unpacked')
  try {
    log(`Downloading Kotlin LSP ${release.version}… 0%`)
    await download(release.url, archive, log)
    await rm(unpacked, { recursive: true, force: true })
    log('Unpacking Kotlin LSP…')
    if (process.platform === 'win32') await run('powershell', ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${archive}' -DestinationPath '${unpacked}' -Force`])
    else await run('unzip', ['-q', archive, '-d', unpacked])
    await rm(target, { recursive: true, force: true })
    await rename(path.join(unpacked, 'extension', 'server'), target)
    await writeFile(path.join(target, 'version.txt'), release.version)
  } finally {
    await rm(unpacked, { recursive: true, force: true })
    await rm(archive, { force: true })
  }
  const installed = await findKotlinExecutable(target)
  if (!installed) throw new Error('Kotlin LSP archive did not contain bin/kotlin-lsp')
  log(`Kotlin LSP ${release.version} installed`)
  return installed
}

export async function ensureKotlinLsp(log: (message: string) => void): Promise<string> {
  const stateFile = path.join(cacheBase(), 'kotlin-update.json')
  const state = await readFile(stateFile, 'utf8').then((text) => JSON.parse(text) as { checkedAt?: number }, () => ({} as { checkedAt?: number }))
  const installed = await findKotlinExecutable(kotlinServerDirectory())
  if (installed && state.checkedAt && Date.now() - state.checkedAt < UPDATE_CHECK_INTERVAL_MS) return installed
  try {
    const executable = await installKotlinLsp(log)
    await writeFile(stateFile, JSON.stringify({ checkedAt: Date.now() }))
    return executable
  } catch (error) {
    if (installed) {
      log(`Kotlin LSP update check failed (${error instanceof Error ? error.message : String(error)}); using the installed build`)
      await writeFile(stateFile, JSON.stringify({ checkedAt: Date.now() })).catch(() => {})
      return installed
    }
    throw new Error(`Kotlin LSP is not configured and could not be downloaded: ${error instanceof Error ? error.message : String(error)}`)
  }
}

export async function installJdtLs(log: (message: string) => void): Promise<string> {
  const installed = await installedJdtDirectory()
  const versions = parseJdtVersions(await fetchText(JDT_MILESTONES_URL))
  const latest = versions.sort(compareVersions).pop()
  if (!latest) throw new Error('No JDT.LS milestones found')
  if (installed && path.basename(installed) === latest) {
    log(`JDT.LS ${latest} is up to date`)
    return installed
  }
  const archiveName = parseJdtArchive(await fetchText(`${JDT_MILESTONES_URL}${latest}/`))
  const base = cacheBase()
  await mkdir(base, { recursive: true })
  const archive = path.join(base, archiveName)
  const target = path.join(base, 'jdtls', latest)
  const unpacked = `${target}.unpacked`
  try {
    log(`Downloading JDT.LS ${latest}… 0%`)
    await download(`${JDT_MILESTONES_URL}${latest}/${archiveName}`, archive, log)
    await rm(unpacked, { recursive: true, force: true })
    await mkdir(unpacked, { recursive: true })
    log('Unpacking JDT.LS…')
    await run('tar', ['-xzf', archive, '-C', unpacked])
    await rm(target, { recursive: true, force: true })
    await rename(unpacked, target)
    await findLauncherJar(target)
  } finally {
    await rm(unpacked, { recursive: true, force: true })
    await rm(archive, { force: true })
  }
  log(`JDT.LS ${latest} installed`)
  return target
}
