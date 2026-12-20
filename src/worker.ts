import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, readFile, readdir, realpath, rename, writeFile, appendFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { methodDeclarations, sourcePreview, supertypePositions } from './candidates.ts'
import { NavigationHistory } from './history.ts'
import { IntelliJLsp, runtimeFor } from './intellij-lsp.ts'
import { installServer, serverExecutable } from './install.ts'
import { ensureKotlinLsp, findKotlinExecutable, installJdtLs, installedJdtDirectory, jdtDirectory, kotlinExecutable, kotlinServerDirectory } from './install-free.ts'
import { cacheBase } from './intellij-lsp.ts'
import { FreeLsp } from './free-lsp.ts'
import { findDocument, inside, localPath, projectRoot, type Workspace } from './project.ts'
import { externalLibrary } from './external.ts'
import { errorMessage, type AttachResult, type LocationSnapshot, type NavigationKind, type NavigationServer, type Position, type Range, type Target } from './types.ts'

type Session = { workspace: Workspace; serverRoot: string; path: string; uri: string; text: string }
const servers = new Map<string, NavigationServer>()
const startingServers = new Map<string, Promise<NavigationServer>>()
const histories = new Map<string, NavigationHistory>()
const sessions = new Map<string, Session>()
const pending = new Map<string, LocationSnapshot>()
let orcaApi: OrcaWorkerApi | undefined
let crashLoggingInstalled = false
let licenseLogin: { child: ChildProcess; url: string; exited: Promise<void> } | undefined

function object(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Invalid request')
  return input as Record<string, unknown>
}
function textOf(input: unknown): string {
  const text = object(input).text
  if (typeof text !== 'string' || text.length > 2 * 1024 * 1024) throw new Error('Invalid or too large document')
  return text
}
function sessionFor(caller: PanelRequestContext): Session {
  const session = sessions.get(caller.panel.id)
  if (!session) throw new Error('Editor session was lost; reconnect the language service')
  return session
}
function positionOf(value: unknown): Position {
  if (!value || typeof value !== 'object') throw new Error('Invalid position')
  const point = value as Position
  if (!Number.isInteger(point.line) || !Number.isInteger(point.character) || point.line < 0 || point.character < 0) throw new Error('Invalid position')
  return point
}
function targetOf(value: unknown): Target {
  const target = value as Target
  if (!target || typeof target.uri !== 'string') throw new Error('Invalid target')
  return { uri: target.uri, range: { start: positionOf(target.range?.start), end: positionOf(target.range?.end) } }
}
async function activeWorkspace(orca: OrcaWorkerApi): Promise<Workspace> {
  const active = await orca.host.call('workspace.readContext', {})
  if (!active?.workspaceId) throw new Error('No active Orca workspace')
  const listed = await orca.host.call('workspace.list', {})
  const workspace = listed.workspaces.find((item) => item.id === active.workspaceId)
  if (!workspace || workspace.hostId && workspace.hostId !== 'local') throw new Error('IntelliJ LSP currently supports local Orca workspaces only')
  return { id: workspace.id, root: await realpath(workspace.path) }
}
async function serverFor(orca: OrcaWorkerApi, session: Session): Promise<NavigationServer> {
  const existing = servers.get(session.serverRoot)
  if (existing) return existing
  const pending = startingServers.get(session.serverRoot)
  if (pending) return pending
  const starting = createServer(orca, session)
  startingServers.set(session.serverRoot, starting)
  try {
    const server = await starting
    servers.set(session.serverRoot, server)
    return server
  } finally {
    startingServers.delete(session.serverRoot)
  }
}

async function createServer(orca: OrcaWorkerApi, session: Session): Promise<NavigationServer> {
  const settings = await orca.settings.get() as Record<string, unknown>
  const log = (message: string) => orca.log(message)
  const projectJavaHome = settings.projectJavaHome ? String(settings.projectJavaHome) : undefined
  let server: NavigationServer
  if (settings.engine === 'free') {
    const languages = (await projectConfig(session)).freeLanguages ?? 'both'
    const kotlinPath = languages === 'java' ? '' : settings.kotlinLspPath ? await kotlinExecutable(String(settings.kotlinLspPath)) : await ensureKotlinLsp(log)
    const jdtPath = languages === 'kotlin' ? '' : settings.jdtLsPath ? await jdtDirectory(String(settings.jdtLsPath)) : await installJdtLs(log)
    server = new FreeLsp({ root: session.serverRoot, kotlinPath, jdtPath, languages, projectJavaHome, log })
  } else {
    server = new IntelliJLsp({
      root: session.serverRoot,
      serverPath: String(settings.serverPath ?? ''),
      acceptEula: settings.acceptJetBrainsEula === true,
      projectJavaHome,
      log
    })
  }
  await server.start()
  return server
}
type ProjectConfig = { freeLanguages?: 'both' | 'kotlin' | 'java' }
function projectConfigPath(session: Session): string {
  return path.join(session.workspace.root, '.orca', 'intellij-navigation.json')
}
async function projectConfig(session: Session): Promise<ProjectConfig> {
  return readFile(projectConfigPath(session), 'utf8').then((text) => JSON.parse(text) as ProjectConfig, () => ({} as ProjectConfig))
}
async function engineConfigured(settings: Record<string, unknown>, engine: 'free' | 'intellij'): Promise<boolean> {
  if (engine === 'intellij') return Boolean(settings.serverPath)
  if (settings.kotlinLspPath && settings.jdtLsPath) return true
  return Boolean(await findKotlinExecutable(kotlinServerDirectory())) && Boolean(await installedJdtDirectory())
}
function origin(session: Session, range: Range, scrollTop?: number): LocationSnapshot {
  return { uri: session.uri, range, ...(typeof scrollTop === 'number' ? { scrollTop } : {}) }
}
function historyState(orca: OrcaWorkerApi, root: string): void {
  const state = histories.get(root)?.state ?? { back: false, forward: false }
  for (const [panel, session] of sessions) if (session.workspace.root === root) orca.panels.post('history', state, { panel })
}
async function openTarget(orca: OrcaWorkerApi, session: Session, target: LocationSnapshot): Promise<void> {
  const external = externalLibrary(session.workspace.root, target.uri)
  if (external) throw new Error(`${external} is an external library; sources are not available`)
  const file = await realpath(localPath(target.uri))
  if (!inside(session.workspace.root, file)) throw new Error('Navigation target is outside the current workspace')
  pending.set(target.uri, target)
  await orca.host.call('editor.open', { workspaceId: session.workspace.id, path: path.relative(session.workspace.root, file).split(path.sep).join('/') })
  for (const [panel, other] of sessions) if (other.uri === target.uri) orca.panels.post('reveal', target, { panel })
}
function identifierAt(text: string, position: Position): string {
  const line = text.split('\n')[position.line] ?? ''
  let from = position.character
  let to = position.character
  while (from > 0 && /[\w$]/.test(line[from - 1])) from--
  while (to < line.length && /[\w$]/.test(line[to])) to++
  return line.slice(from, to)
}

function containingClass(text: string, position: Position): Position | undefined {
  const lines = text.split('\n')
  for (let line = position.line - 1; line >= 0; line--) {
    const match = /\b(?:class|interface|object)\s+[A-Za-z_$][\w$]*/.exec(lines[line])
    if (match) return { line, character: match.index + match[0].length - 1 }
  }
  return undefined
}

function targetLabel(session: Session, target: Target): string {
  const external = externalLibrary(session.workspace.root, target.uri)
  if (external) return `${external}:${target.range.start.line + 1}`
  try { return `${path.relative(session.workspace.root, localPath(target.uri))}:${target.range.start.line + 1}` } catch { return target.uri }
}
function targetFlags(session: Session, targets: Target[]): boolean[] {
  return targets.map((target) => externalLibrary(session.workspace.root, target.uri) !== undefined)
}

export default function activate(orca: OrcaWorkerApi): void {
  orcaApi = orca
  if (!crashLoggingInstalled) {
    crashLoggingInstalled = true
    const report = (kind: string, error: unknown): void => {
      const line = `${new Date().toISOString()} ${kind}: ${error instanceof Error ? error.stack ?? error.message : String(error)}\n`
      orca.log(line.trimEnd())
      void appendFile(path.join(cacheBase(), 'worker-errors.log'), line).catch(() => {})
    }
    process.on('unhandledRejection', (error) => report('unhandledRejection', error))
    process.on('uncaughtException', (error) => report('uncaughtException', error))
  }
  const handle = (name: string, handler: (input: unknown, caller: PanelRequestContext) => unknown): void => {
    orca.panels.handle(name as never, (async (input: unknown, caller: PanelRequestContext) => {
      try { return await handler(input, caller) } catch (error) { orca.log(`${name}: ${errorMessage(error)}`); throw error }
    }) as never)
  }

  handle('attach', async (input, caller) => {
    const text = textOf(input)
    const workspace = await activeWorkspace(orca)
    const suppliedPath = object(input).path
    const candidates = typeof suppliedPath === 'string' ? [path.resolve(workspace.root, suppliedPath)] : await findDocument(workspace.root, text)
    if (candidates.length !== 1) return { candidates: candidates.map((file) => path.relative(workspace.root, file)) }
    const file = await realpath(candidates[0])
    if (!inside(workspace.root, file)) throw new Error('File is outside the current workspace')
    const session: Session = { workspace, serverRoot: await projectRoot(file, workspace.root), path: file, uri: pathToFileURL(file).href, text }
    sessions.set(caller.panel.id, session)
    const destination = pending.get(session.uri)
    const settings = await orca.settings.get() as Record<string, unknown>
    const result: AttachResult = { uri: session.uri, path: file, root: workspace.root, selection: destination?.range ?? null, ...(destination?.scrollTop !== undefined ? { scrollTop: destination.scrollTop } : {}), engine: settings.engine === 'free' ? 'free' : 'intellij' }
    void serverFor(orca, session).then((server) => server.sync(session.uri, text)).then(() => {
      if (sessions.get(caller.panel.id) === session) orca.panels.post('status', { message: 'Language server connected', ready: true }, { panel: caller.panel.id })
    }).catch((error) => orca.panels.post('status', { message: errorMessage(error), ready: false }, { panel: caller.panel.id }))
    historyState(orca, workspace.root)
    return result
  })

  handle('sync', async (input, caller) => {
    const session = sessionFor(caller)
    session.text = textOf(input)
    const server = await serverFor(orca, session)
    await server.sync(session.uri, session.text)
    return { ok: true }
  })

  handle('semantic', async (input, caller) => {
    const session = sessionFor(caller)
    session.text = textOf(input)
    const server = await serverFor(orca, session)
    return { spans: await server.semanticTokens(session.uri, session.text) }
  })

  handle('probe', async (input, caller) => {
    const session = sessionFor(caller)
    session.text = textOf(input)
    const server = await serverFor(orca, session)
    const targets = await server.navigate(session.uri, session.text, positionOf(object(input).position), 'definition')
    return { ok: targets.length > 0 }
  })

  handle('hierarchy', async (input, caller) => {
    const data = object(input)
    const session = sessionFor(caller)
    session.text = textOf(input)
    const positions = Array.isArray(data.positions) ? data.positions.slice(0, 300).map(positionOf) : []
    const server = await serverFor(orca, session)
    await server.sync(session.uri, session.text)
    const inheritors: Position[] = []
    for (const position of positions) {
      const targets = await server.navigate(session.uri, session.text, position, 'implementation').catch(() => [])
      if (targets.length) inheritors.push(position)
    }
    return { positions: inheritors }
  })

  handle('navigate', async (input, caller) => {
    const data = object(input)
    const session = sessionFor(caller)
    const kind = String(data.kind) as NavigationKind
    if (!['definition', 'implementation', 'references'].includes(kind)) throw new Error('Unsupported navigation kind')
    session.text = textOf(input)
    const server = await serverFor(orca, session)
    const targets = await server.navigate(session.uri, session.text, positionOf(data.position), kind)
    const externals = targetFlags(session, targets)
    const currentRange = data.range as Range
    if (targets.length && !externals.every(Boolean) && (kind !== 'definition' || targets.length === 1)) {
      if (!histories.has(session.workspace.root)) histories.set(session.workspace.root, new NavigationHistory())
      histories.get(session.workspace.root)!.record(origin(session, currentRange, typeof data.scrollTop === 'number' ? data.scrollTop : undefined))
      historyState(orca, session.workspace.root)
    }
    if (kind === 'definition' && targets.length === 1 && !externals[0]) {
      await openTarget(orca, session, targets[0])
      return { targets: [], opened: true }
    }
    return { targets, labels: targets.map((target) => targetLabel(session, target)), externals, opened: false }
  })

  handle('ancestors', async (input, caller) => {
    const data = object(input)
    const session = sessionFor(caller)
    session.text = textOf(input)
    const position = positionOf(data.position)
    const server = await serverFor(orca, session)
    await server.sync(session.uri, session.text)
    const targets: Target[] = []
    const seen = new Set<string>()
    const add = (found: Target[]): void => {
      for (const target of found) {
        const key = `${target.uri}:${target.range.start.line}:${target.range.start.character}`
        if (!seen.has(key)) { seen.add(key); targets.push(target) }
      }
    }
    const supertypes = supertypePositions(session.text, position)
    if (supertypes.length) {
      for (const point of supertypes) add(await server.navigate(session.uri, session.text, point, 'definition').catch(() => [] as Target[]))
    } else {
      const name = identifierAt(session.text, position)
      const base = containingClass(session.text, position)
      const bases = name && base ? supertypePositions(session.text, base) : []
      for (const point of bases) {
        const definitions = await server.navigate(session.uri, session.text, point, 'definition').catch(() => [] as Target[])
        for (const definition of definitions) {
          if (externalLibrary(session.workspace.root, definition.uri)) continue
          const open = [...sessions.values()].find((other) => other.uri === definition.uri)
          const text = open?.text ?? await readFile(localPath(definition.uri), 'utf8').catch(() => '')
          if (!text) continue
          add(methodDeclarations(text, name).map((range) => ({ uri: definition.uri, range })))
        }
      }
    }
    if (targets.some((target) => !externalLibrary(session.workspace.root, target.uri))) {
      if (!histories.has(session.workspace.root)) histories.set(session.workspace.root, new NavigationHistory())
      histories.get(session.workspace.root)!.record(origin(session, data.range as Range, typeof data.scrollTop === 'number' ? data.scrollTop : undefined))
      historyState(orca, session.workspace.root)
    }
    if (targets.length === 1 && !externalLibrary(session.workspace.root, targets[0].uri)) {
      await openTarget(orca, session, targets[0])
      return { targets: [], opened: true }
    }
    return { targets, labels: targets.map((target) => targetLabel(session, target)), externals: targetFlags(session, targets), opened: false }
  })

  handle('preview', async (input, caller) => {
    const session = sessionFor(caller)
    const target = targetOf(object(input).target)
    const external = externalLibrary(session.workspace.root, target.uri)
    if (external) throw new Error(`External dependency: ${external}; sources are not available`)
    const open = [...sessions.values()].find((other) => other.uri === target.uri)
    const text = open?.text ?? await readFile(localPath(target.uri), 'utf8')
    return sourcePreview(text, target.range, targetLabel(session, target))
  })

  handle('open-target', async (input, caller) => {
    const session = sessionFor(caller)
    await openTarget(orca, session, targetOf(object(input).target))
    return { ok: true }
  })

  handle('history', async (input, caller) => {
    const session = sessionFor(caller)
    const direction = object(input).direction === 'forward' ? 'forward' : 'back'
    const history = histories.get(session.workspace.root)
    const currentRange = object(input).range as Range
    const target = history?.move(direction, origin(session, currentRange, typeof object(input).scrollTop === 'number' ? object(input).scrollTop as number : undefined))
    if (target) await openTarget(orca, session, target)
    historyState(orca, session.workspace.root)
    return { opened: Boolean(target) }
  })

  handle('configure', async (input) => {
    const data = object(input)
    if (typeof data.serverPath !== 'string' || !path.isAbsolute(data.serverPath)) throw new Error('Invalid server path')
    if (data.acceptJetBrainsEula !== true) throw new Error('EULA acceptance must be explicit')
    if (typeof data.projectJavaHome !== 'string' || !path.isAbsolute(data.projectJavaHome)) throw new Error('Invalid project JDK path')
    await orca.settings.set('serverPath', data.serverPath)
    await orca.settings.set('acceptJetBrainsEula', true)
    await orca.settings.set('projectJavaHome', data.projectJavaHome)
    return { ok: true }
  })

  const reconnectSession = async (caller: PanelRequestContext): Promise<{ ok: true }> => {
    const session = sessionFor(caller)
    await servers.get(session.serverRoot)?.dispose()
    servers.delete(session.serverRoot)
    const server = await serverFor(orca, session)
    await server.sync(session.uri, session.text)
    orca.panels.post('status', { message: 'Language server connected', ready: true }, { panel: caller.panel.id })
    return { ok: true }
  }

  handle('accept-eula', async (_input, caller) => {
    sessionFor(caller)
    await orca.settings.set('acceptJetBrainsEula', true)
    return reconnectSession(caller)
  })

  handle('set-server-path', async (input, caller) => {
    sessionFor(caller)
    const executable = await serverExecutable(String(object(input).serverPath ?? ''))
    await orca.settings.set('serverPath', executable)
    await orca.settings.set('engine', 'intellij')
    return reconnectSession(caller)
  })

  handle('install-server', async (_input, caller) => {
    sessionFor(caller)
    const executable = await installServer((message) => {
      orca.log(message)
      orca.panels.post('setup-progress', { message }, { panel: caller.panel.id })
    })
    await orca.settings.set('serverPath', executable)
    await orca.settings.set('engine', 'intellij')
    return reconnectSession(caller)
  })

  handle('get-setup', async () => {
    const settings = await orca.settings.get() as Record<string, unknown>
    return {
      engine: settings.engine === 'free' ? 'free' : 'intellij',
      serverPath: String(settings.serverPath ?? ''),
      kotlinLspPath: String(settings.kotlinLspPath ?? '') || await findKotlinExecutable(kotlinServerDirectory()) || '',
      jdtLsPath: String(settings.jdtLsPath ?? '') || await installedJdtDirectory() || '',
      configured: {
        intellij: Boolean(settings.serverPath),
        free: await engineConfigured(settings, 'free')
      },
      install: {
        intellijDir: path.join(cacheBase(), 'server'),
        kotlinDir: kotlinServerDirectory(),
        jdtDir: path.join(cacheBase(), 'jdtls')
      }
    }
  })

  handle('pick-path', async (input) => {
    const kind = object(input).kind === 'directory' ? 'directory' : 'file'
    const displayEnv = process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY
      ? await (async () => {
        const env: NodeJS.ProcessEnv = {}
        const runtimeDir = process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid?.() ?? 1000}`
        const runtimeEntries = await readdir(runtimeDir).catch(() => [] as string[])
        const wayland = runtimeEntries.find((entry) => /^wayland-\d+$/.test(entry))
        if (wayland) { env.XDG_RUNTIME_DIR = runtimeDir; env.WAYLAND_DISPLAY = wayland }
        const x11Entries = await readdir('/tmp/.X11-unix').catch(() => [] as string[])
        const display = x11Entries.map((entry) => /^X(\d+)$/.exec(entry)?.[1]).find(Boolean)
        if (display) env.DISPLAY = `:${display}`
        return env
      })()
      : {}
    const candidates: [string, string[]][] = process.platform === 'darwin'
      ? [['osascript', ['-e', `POSIX path of (choose ${kind === 'directory' ? 'folder' : 'file'})`]]]
      : process.platform === 'win32'
        ? [['powershell', ['-NoProfile', '-Command', kind === 'directory'
          ? 'Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; if ($d.ShowDialog() -eq "OK") { $d.SelectedPath }'
          : 'Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.OpenFileDialog; if ($d.ShowDialog() -eq "OK") { $d.FileName }']]]
        : kind === 'directory'
          ? [['zenity', ['--file-selection', '--directory']], ['kdialog', ['--getexistingdirectory', homedir()]]]
          : [['zenity', ['--file-selection']], ['kdialog', ['--getopenfilename', homedir()]]]
    let sawDialog = false
    for (const [command, args] of candidates) {
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve, reject) => {
        const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...displayEnv } })
        let stdout = ''
        let stderr = ''
        child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8') })
        child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
        child.once('error', reject)
        child.once('exit', (code) => resolve({ code, stdout, stderr }))
      }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return undefined
        throw error
      })
      if (!result) continue
      sawDialog = true
      if (result.code === 0) {
        const picked = result.stdout.trim().split(/\r?\n/)[0]
        return { path: picked || null }
      }
      if (result.stderr.includes('Failed to open display') || result.stderr.includes('cannot open display')) {
        throw new Error(`${command} failed: ${result.stderr.trim().slice(-300)}`)
      }
      if (result.code === 1) return { path: null }
      if (result.stderr.trim() && result.code !== 0) throw new Error(`${command} failed: ${result.stderr.trim().slice(-300)}`)
    }
    if (!sawDialog) throw new Error('No native file dialog available: install zenity or kdialog, or enter the path manually')
    return { path: null }
  })

  handle('get-project-config', async (_input, caller) => {
    const session = sessionFor(caller)
    return { freeLanguages: (await projectConfig(session)).freeLanguages ?? 'both' }
  })

  handle('set-project-config', async (input, caller) => {
    const session = sessionFor(caller)
    const value = object(input).freeLanguages
    const freeLanguages = value === 'kotlin' || value === 'java' ? value : 'both'
    await mkdir(path.dirname(projectConfigPath(session)), { recursive: true })
    await writeFile(projectConfigPath(session), JSON.stringify({ freeLanguages }, null, 2) + '\n')
    await servers.get(session.serverRoot)?.dispose()
    servers.delete(session.serverRoot)
    return reconnectSession(caller)
  })

  handle('set-engine', async (input, caller) => {
    sessionFor(caller)
    const engine = object(input).engine === 'free' ? 'free' : 'intellij'
    const settings = await orca.settings.get() as Record<string, unknown>
    if (!await engineConfigured(settings, engine)) {
      throw new Error(engine === 'free' ? 'Free engine is not configured yet: use Download and install or point to existing installations first' : 'IntelliJ LSP is not configured yet: use Download and install or point to an existing installation first')
    }
    await orca.settings.set('engine', engine)
    await Promise.all([...servers.values()].map((server) => server.dispose()))
    servers.clear()
    return reconnectSession(caller)
  })

  handle('install-free', async (_input, caller) => {
    sessionFor(caller)
    const progress = (message: string) => {
      orca.log(message)
      orca.panels.post('setup-progress', { message }, { panel: caller.panel.id })
    }
    await ensureKotlinLsp(progress)
    await installJdtLs(progress)
    await orca.settings.set('engine', 'free')
    return reconnectSession(caller)
  })

  handle('set-free-paths', async (input, caller) => {
    sessionFor(caller)
    const data = object(input)
    const kotlinPath = await kotlinExecutable(String(data.kotlinLspPath ?? ''))
    const jdtPath = await jdtDirectory(String(data.jdtLsPath ?? ''))
    const managedKotlin = await findKotlinExecutable(kotlinServerDirectory())
    const managedJdt = await installedJdtDirectory()
    await orca.settings.set('kotlinLspPath', kotlinPath === managedKotlin ? '' : kotlinPath)
    await orca.settings.set('jdtLsPath', jdtPath === managedJdt ? '' : jdtPath)
    await orca.settings.set('engine', 'free')
    return reconnectSession(caller)
  })

  handle('license-login', async (_input, caller) => {
    sessionFor(caller)
    if (licenseLogin) return { url: licenseLogin.url }
    const settings = await orca.settings.get() as Record<string, unknown>
    const serverPath = await serverExecutable(String(settings.serverPath ?? ''))
    const child = spawn(serverPath, ['license', 'login', '--code', '--timeout=10m'], { stdio: ['pipe', 'pipe', 'pipe'] })
    let output = ''
    child.stderr.on('data', (chunk: Buffer) => { output += chunk.toString('utf8') })
    const url = await new Promise<string>((resolve, reject) => {
      child.stdout.on('data', (chunk: Buffer) => {
        output += chunk.toString('utf8')
        const match = /https:\/\/\S+/.exec(output)
        if (match) resolve(match[0])
      })
      child.once('error', reject)
      child.once('exit', (code) => reject(new Error(`license login exited (${code ?? 'signal'}): ${output.slice(-500)}`)))
    })
    const exited = new Promise<void>((resolve, reject) => {
      child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`Sign-in failed (${code ?? 'signal'}): ${output.slice(-500)}`)))
    })
    exited.catch(() => {}).finally(() => { licenseLogin = undefined })
    licenseLogin = { child, url, exited }
    return { url }
  })

  handle('license-code', async (input, caller) => {
    sessionFor(caller)
    const code = String(object(input).code ?? '').trim()
    if (!code) throw new Error('Paste the sign-in code from the JetBrains page')
    const login = licenseLogin
    if (!login) throw new Error('No sign-in is in progress; start it again')
    login.child.stdin!.write(`${code}\n`)
    login.child.stdin!.end()
    await login.exited
    licenseLogin = undefined
    return reconnectSession(caller)
  })

  handle('license-cancel', async () => {
    licenseLogin?.child.kill()
    licenseLogin = undefined
    return { ok: true }
  })

  handle('license-trial', async (_input, caller) => {
    sessionFor(caller)
    const settings = await orca.settings.get() as Record<string, unknown>
    const serverPath = await serverExecutable(String(settings.serverPath ?? ''))
    await new Promise<void>((resolve, reject) => {
      const child = spawn(serverPath, ['license', 'trial'], { stdio: ['ignore', 'ignore', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
      child.once('error', reject)
      child.once('exit', (code) => code === 0 ? resolve() : reject(new Error(`Trial activation failed (${code ?? 'signal'}): ${stderr.slice(-500)}`)))
    })
    return reconnectSession(caller)
  })

  handle('reindex', async (_input, caller) => {
    const session = sessionFor(caller)
    const progress = (message: string, ready: boolean) => orca.panels.post('status', { message, ready }, { panel: caller.panel.id })
    progress('Stopping the language server and backing up project cache…', false)
    const running = servers.get(session.serverRoot)
    if (running) await running.stopServer()
    servers.delete(session.serverRoot)
    const runtime = runtimeFor(session.serverRoot)
    const pidFiles = [runtime.pidFile, path.join(runtime.directory, 'free', 'kotlin', 'pid'), path.join(runtime.directory, 'free', 'jdt.pid')]
    for (const pidFile of pidFiles) {
      const pid = await readFile(pidFile, 'utf8').then((text) => Number(text.trim()), () => 0)
      if (pid <= 0) continue
      const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
      if (!alive()) continue
      try { process.kill(pid, 'SIGTERM') } catch { continue }
      const deadline = Date.now() + 5000
      while (alive() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
      if (alive()) try { process.kill(pid, 'SIGKILL') } catch { /* Already gone. */ }
    }
    await rename(runtime.directory, `${runtime.directory}.backup-${Date.now()}`).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
    progress('Cache backed up. Starting the language server with empty indexes…', false)
    const server = await serverFor(orca, session)
    await server.sync(session.uri, session.text)
    progress('Full project import started; the language server is rebuilding its indexes', true)
    return { ok: true, message: 'Full project import started; the language server is rebuilding its indexes' }
  })

  handle('reconnect', async (_input, caller) => {
    const session = sessionFor(caller)
    await servers.get(session.serverRoot)?.dispose()
    servers.delete(session.serverRoot)
    const server = await serverFor(orca, session)
    await server.sync(session.uri, session.text)
    return { ok: true }
  })
}

export async function deactivate(): Promise<void> {
  await Promise.all([...servers.values()].map((server) => server.dispose()))
  servers.clear()
  sessions.clear()
  orcaApi = undefined
}
