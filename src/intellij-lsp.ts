import { spawn, type ChildProcess } from 'node:child_process'
import { createHash } from 'node:crypto'
import { closeSync, openSync, writeSync } from 'node:fs'
import { mkdir, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'
import { Socket } from 'node:net'
import { pathToFileURL } from 'node:url'
import { resolveProjectJdk } from './jdk.ts'
import { errorMessage, normalizeLocations, type NavigationKind, type Position, type Target } from './types.ts'

export type LspOptions = { root: string; serverPath: string; acceptEula: boolean; projectJavaHome?: string; eulaHashRequired?: boolean; indexDir?: string; runtime?: Runtime; log?: (message: string) => void }
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }
type Runtime = { directory: string; portFile: string; pidFile: string; lockFile: string; logFile: string }

export function cacheBase(): string {
  return process.platform === 'darwin' ? path.join(homedir(), 'Library', 'Caches', 'OrcaIntelliJNavigation') : path.join(process.env.XDG_CACHE_HOME || path.join(homedir(), '.cache'), 'orca-intellij-navigation')
}

export function runtimeFor(root: string): Runtime {
  const id = createHash('sha256').update(root).digest('hex').slice(0, 24)
  const base = cacheBase()
  const directory = path.join(base, 'servers', id)
  return { directory, portFile: path.join(directory, 'port'), pidFile: path.join(directory, 'pid'), lockFile: path.join(directory, 'start.lock'), logFile: path.join(directory, 'server.log') }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export class IntelliJLsp {
  private child?: ChildProcess
  private socket?: Socket
  private buffer = Buffer.alloc(0)
  private nextId = 1
  private pending = new Map<number, Pending>()
  private documents = new Map<string, { text: string; version: number }>()
  private starting?: Promise<void>
  private stopped = false
  private stderr = ''
  private semanticLegend: string[] = []
  private semanticModifierLegend: string[] = []

  constructor(private options: LspOptions) {}

  start(): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('IntelliJ LSP has stopped; reconnect the editor'))
    return this.starting ??= this.launch().catch((error) => {
      this.starting = undefined
      throw error
    })
  }

  private connect(port: number, timeoutMs = 2000): Promise<Socket> {
    return new Promise((resolve, reject) => {
      const socket = new Socket()
      const timer = setTimeout(() => { socket.destroy(); reject(new Error('Connection timed out')) }, timeoutMs)
      timer.unref()
      socket.once('connect', () => { clearTimeout(timer); resolve(socket) })
      socket.once('error', (error) => { clearTimeout(timer); socket.destroy(); reject(error) })
      socket.connect(port, '127.0.0.1')
    })
  }

  private async launch(): Promise<void> {
    if (this.options.eulaHashRequired !== false && !this.options.acceptEula) throw new Error('Read the EULA.txt in your IntelliJ LSP distribution, then enable “Accept the JetBrains EULA” in the plugin settings')
    if (!path.isAbsolute(this.options.serverPath)) throw new Error('Set an absolute IntelliJ LSP executable path in the plugin settings')
    const runtime = this.options.runtime ?? runtimeFor(this.options.root)
    await mkdir(runtime.directory, { recursive: true })
    let socket: Socket | undefined
    const oldPort = await readFile(runtime.portFile, 'utf8').then((text) => Number(text.split(/\r?\n/)[0]), () => 0)
    if (oldPort > 0) socket = await this.connect(oldPort).catch(() => undefined)
    if (socket) this.options.log?.(`IntelliJ LSP: reusing warm server on 127.0.0.1:${oldPort}`)
    else {
      let lockFd: number | undefined
      const lockDeadline = Date.now() + 120_000
      while (lockFd === undefined && !socket) {
        try {
          lockFd = openSync(runtime.lockFile, 'wx')
          writeSync(lockFd, String(process.pid))
        } catch {
          const port = await readFile(runtime.portFile, 'utf8').then((text) => Number(text.split(/\r?\n/)[0]), () => 0)
          if (port > 0) socket = await this.connect(port).catch(() => undefined)
          if (!socket && Date.now() >= lockDeadline) throw new Error('Timed out waiting for another IntelliJ LSP startup')
          if (!socket) await delay(250)
        }
      }
      if (!socket) try {
      await rm(runtime.portFile, { force: true })
      await rm(runtime.pidFile, { force: true })
      const serverDir = path.dirname(path.dirname(this.options.serverPath))
      const eula = this.options.eulaHashRequired === false ? undefined : createHash('sha256').update(await readFile(path.join(serverDir, 'EULA.txt'))).digest('hex').slice(0, 16)
      const jbr = path.join(serverDir, 'jbr', ...(process.platform === 'darwin' ? ['Contents', 'Home'] : []))
      const logFd = openSync(runtime.logFile, 'a')
      this.child = spawn(this.options.serverPath, [
        '--socket=127.0.0.1:0', '--multi-client', `--system-path=${path.join(runtime.directory, 'system')}`,
        `--port-file=${runtime.portFile}`, '--idle-timeout=8h', ...(eula ? [`--eula=${eula}`] : [])
      ], {
        cwd: this.options.root,
        detached: true,
        env: { ...process.env, JAVA_HOME: process.env.JAVA_HOME || jbr, INTELLIJ_DATA_SHARING: 'none' },
        stdio: ['ignore', logFd, logFd]
      })
      closeSync(logFd)
      this.child.unref()
      await writeFile(runtime.pidFile, String(this.child.pid))
      this.child.once('exit', (code) => this.options.log?.(`IntelliJ LSP process exited (${code ?? 'signal'}); details: ${runtime.logFile}`))
      this.options.log?.(`IntelliJ LSP: starting persistent server, indexes in ${runtime.directory}`)
      this.options.log?.(`Log file: ${runtime.logFile}`)
      const deadline = Date.now() + 120_000
      while (!socket && Date.now() < deadline) {
        const port = await readFile(runtime.portFile, 'utf8').then((text) => Number(text.split(/\r?\n/)[0]), () => 0)
        if (port > 0) socket = await this.connect(port).catch(() => undefined)
        if (!socket) await delay(250)
      }
      if (!socket) throw new Error(`IntelliJ LSP did not publish a port within 120s; details: ${runtime.logFile}`)
      } finally {
        if (lockFd !== undefined) closeSync(lockFd)
        await unlink(runtime.lockFile).catch(() => {})
      }
    }
    this.socket = socket
    socket.on('data', (chunk: Buffer) => this.receive(chunk))
    socket.on('error', (error) => { this.stderr = error.message; this.options.log?.(`IntelliJ LSP socket: ${error.message}`) })
    socket.on('close', () => this.fail(new Error('IntelliJ LSP connection closed')))
    await this.initialize()
  }

  private async initialize(): Promise<void> {
    const jdk = await resolveProjectJdk(this.options.root, this.options.projectJavaHome)
    for (const diagnostic of jdk.diagnostics) this.options.log?.(`JDK: ${diagnostic}`)
    this.options.log?.(jdk.home ? `JDK: selected ${jdk.home} from ${jdk.source}${jdk.reference ? ` (${jdk.reference})` : ''}` : 'JDK: no project JDK resolved; IntelliJ LSP will use its own project import defaults')
    const rootUri = pathToFileURL(this.options.root).href
    const initialized = await this.request<{ capabilities?: { semanticTokensProvider?: { legend?: { tokenTypes?: string[]; tokenModifiers?: string[] } } } }>('initialize', {
      processId: process.pid,
      clientInfo: { name: 'Orca IntelliJ Navigation', version: '0.1.0' },
      rootUri,
      workspaceFolders: [{ uri: rootUri, name: path.basename(this.options.root) }],
      capabilities: {
        workspace: { configuration: true, workspaceFolders: true },
        textDocument: {
          synchronization: { didSave: true }, definition: { linkSupport: true }, implementation: { linkSupport: true }, references: {},
          semanticTokens: { requests: { full: true }, tokenTypes: ['namespace', 'type', 'class', 'enum', 'interface', 'struct', 'typeParameter', 'parameter', 'variable', 'property', 'enumMember', 'event', 'function', 'method', 'macro', 'keyword', 'modifier', 'comment', 'string', 'number', 'regexp', 'operator', 'decorator'], tokenModifiers: ['declaration', 'definition', 'readonly', 'static', 'deprecated', 'abstract', 'async', 'modification', 'documentation', 'defaultLibrary', 'const', 'constant'], formats: ['relative'] }
        },
        window: { workDoneProgress: true },
        general: { positionEncodings: ['utf-16'] }
      },
      initializationOptions: { dataSharing: 'none', ...(jdk.home ? { defaultSdk: jdk.home } : {}), ...(this.options.indexDir ? { indexDir: this.options.indexDir } : {}) }
    }, 300_000)
    this.semanticLegend = initialized.capabilities?.semanticTokensProvider?.legend?.tokenTypes ?? []
    this.semanticModifierLegend = initialized.capabilities?.semanticTokensProvider?.legend?.tokenModifiers ?? []
    await this.notify('initialized', {})
  }

  private receive(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk])
    while (true) {
      const end = this.buffer.indexOf('\r\n\r\n')
      if (end < 0) return
      const header = this.buffer.subarray(0, end).toString('ascii')
      const length = Number(/Content-Length:\s*(\d+)/i.exec(header)?.[1])
      if (!Number.isInteger(length) || length < 0 || length > 16 * 1024 * 1024) return this.fail(new Error('Invalid LSP message header'))
      if (this.buffer.length < end + 4 + length) return
      const body = this.buffer.subarray(end + 4, end + 4 + length).toString('utf8')
      this.buffer = this.buffer.subarray(end + 4 + length)
      try { this.message(JSON.parse(body)) } catch (error) { this.options.log?.(`Invalid LSP message: ${String(error)}`) }
    }
  }

  private message(message: any): void {
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      clearTimeout(pending.timer)
      if (message.error) pending.reject(new Error(message.error.message ?? 'LSP request failed'))
      else pending.resolve(message.result)
      return
    }
    if (message.id !== undefined && message.method) {
      const result = message.method === 'workspace/configuration' ? (message.params?.items ?? []).map(() => null) : null
      void this.send({ jsonrpc: '2.0', id: message.id, result }).catch((error) => this.options.log?.(`Failed to answer ${message.method}: ${errorMessage(error)}`))
      return
    }
    if (message.method === 'window/logMessage' || message.method === 'window/showMessage') this.options.log?.(message.params?.message ?? '')
    if (message.method === 'intellij/workspaceImportStatus') this.options.log?.(`Import: ${JSON.stringify(message.params)}`)
  }

  private send(message: Record<string, unknown>): Promise<void> {
    if (!this.socket?.writable) return Promise.reject(new Error('IntelliJ LSP is not connected'))
    const body = Buffer.from(JSON.stringify(message), 'utf8')
    const packet = Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body])
    return new Promise((resolve, reject) => this.socket!.write(packet, (error) => error ? reject(error) : resolve()))
  }

  private async request<T = any>(method: string, params: unknown, timeoutMs = 60_000): Promise<T> {
    const id = this.nextId++
    const answer = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${method} timed out after ${timeoutMs / 1000}s${this.stderr ? `: ${this.stderr.slice(-500)}` : ''}`))
      }, timeoutMs)
      timer.unref()
      this.pending.set(id, { resolve, reject, timer })
    })
    try { await this.send({ jsonrpc: '2.0', id, method, params }) } catch (error) {
      clearTimeout(this.pending.get(id)?.timer)
      this.pending.delete(id)
      throw error
    }
    return answer
  }

  private notify(method: string, params: unknown): Promise<void> {
    return this.send({ jsonrpc: '2.0', method, params })
  }

  async sync(uri: string, text: string): Promise<void> {
    await this.start()
    const old = this.documents.get(uri)
    if (old?.text === text) return
    const version = (old?.version ?? 0) + 1
    if (!old) await this.notify('textDocument/didOpen', { textDocument: { uri, languageId: uri.endsWith('.java') ? 'java' : 'kotlin', version, text } })
    else await this.notify('textDocument/didChange', { textDocument: { uri, version }, contentChanges: [{ text }] })
    this.documents.set(uri, { text, version })
  }

  async semanticTokens(uri: string, text: string): Promise<{ from: number; length: number; type: string; modifiers: string[] }[]> {
    await this.sync(uri, text)
    if (!this.semanticLegend.length) return []
    const result = await this.request<{ data?: number[] } | null>('textDocument/semanticTokens/full', { textDocument: { uri } }, 60_000)
    const data = result?.data ?? []
    const lines = text.split('\n')
    const offsets: number[] = []
    let total = 0
    for (const line of lines) { offsets.push(total); total += line.length + 1 }
    const spans: { from: number; length: number; type: string; modifiers: string[] }[] = []
    let line = 0
    let character = 0
    for (let index = 0; index + 4 < data.length; index += 5) {
      line += data[index]
      character = data[index] === 0 ? character + data[index + 1] : data[index + 1]
      const from = (offsets[line] ?? text.length) + character
      const bits = data[index + 4]
      const modifiers = this.semanticModifierLegend.filter((_, modifier) => (bits & (1 << modifier)) !== 0)
      spans.push({ from, length: data[index + 2], type: this.semanticLegend[data[index + 3]] ?? 'unknown', modifiers })
    }
    return spans
  }

  async navigate(uri: string, text: string, position: Position, kind: NavigationKind): Promise<Target[]> {
    await this.sync(uri, text)
    const result = await this.request(`textDocument/${kind}`, {
      textDocument: { uri }, position,
      ...(kind === 'references' ? { context: { includeDeclaration: true } } : {})
    }, 120_000)
    return normalizeLocations(result)
  }

  private fail(error: Error): void {
    this.stopped = true
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  async dispose(): Promise<void> {
    this.socket?.end()
    this.socket = undefined
    this.stopped = true
  }

  async stopServer(): Promise<void> {
    if (this.stopped) return
    const runtime = this.options.runtime ?? runtimeFor(this.options.root)
    try {
      await this.request('shutdown', undefined, 3000)
      await this.notify('exit', undefined)
    } catch { /* Multi-client shutdown is not guaranteed to terminate the JVM. */ }
    const pid = await readFile(runtime.pidFile, 'utf8').then((text) => Number(text.trim()), () => 0)
    if (pid > 0) {
      await delay(200)
      const alive = () => { try { process.kill(pid, 0); return true } catch { return false } }
      try { process.kill(pid, 'SIGTERM') } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
      const deadline = Date.now() + 3000
      while (alive() && Date.now() < deadline) await delay(100)
      if (alive()) process.kill(pid, 'SIGKILL')
    }
    await this.dispose()
    await rm(runtime.portFile, { force: true })
    await rm(runtime.pidFile, { force: true })
  }
}
