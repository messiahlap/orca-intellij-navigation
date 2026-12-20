import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { errorMessage, normalizeLocations, type NavigationKind, type Position, type SemanticSpan, type Target } from './types.ts'

export type StdioLspOptions = {
  name: string
  root: string
  command: string
  args: string[]
  env?: NodeJS.ProcessEnv
  pidFile?: string
  initializationOptions?: Record<string, unknown>
  configuration?: (section: string | undefined) => unknown
  log?: (message: string) => void
}
type Pending = { resolve: (value: any) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }

export class StdioLsp {
  private child?: ChildProcess
  private buffer = Buffer.alloc(0)
  private nextId = 1
  private pending = new Map<number, Pending>()
  private documents = new Map<string, { text: string; version: number }>()
  private starting?: Promise<void>
  private stopped = false
  private stderr = ''
  private semanticLegend: string[] = []
  private semanticModifierLegend: string[] = []

  constructor(private options: StdioLspOptions) {}

  start(): Promise<void> {
    if (this.stopped) return Promise.reject(new Error(`${this.options.name} has stopped; reconnect the editor`))
    return this.starting ??= this.launch().catch((error) => {
      this.starting = undefined
      throw error
    })
  }

  private async launch(): Promise<void> {
    if (this.options.pidFile) {
      const previous = await readFile(this.options.pidFile, 'utf8').then((text) => Number(text.trim()), () => 0)
      if (previous > 0 && previous !== process.pid) {
        const alive = () => { try { process.kill(previous, 0); return true } catch { return false } }
        if (alive()) {
          this.options.log?.(`${this.options.name}: stopping the previous server process (${previous})`)
          try { process.kill(previous, 'SIGTERM') } catch { /* Already gone. */ }
          const deadline = Date.now() + 5000
          while (alive() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100))
          if (alive()) try { process.kill(previous, 'SIGKILL') } catch { /* Already gone. */ }
        }
      }
      await mkdir(path.dirname(this.options.pidFile), { recursive: true })
    }
    const child = spawn(this.options.command, this.options.args, {
      cwd: this.options.root,
      env: { ...process.env, ...this.options.env },
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.child = child
    if (this.options.pidFile && child.pid) await writeFile(this.options.pidFile, String(child.pid)).catch(() => {})
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-4000)
    })
    child.once('error', (error) => this.fail(new Error(`${this.options.name}: ${error.message}`)))
    child.once('exit', (code) => {
      this.options.log?.(`${this.options.name} process exited (${code ?? 'signal'})${this.stderr ? `: ${this.stderr.slice(-500)}` : ''}`)
      this.fail(new Error(`${this.options.name} process exited (${code ?? 'signal'})`))
    })
    child.stdout.on('data', (chunk: Buffer) => this.receive(chunk))
    await this.initialize()
  }

  private async initialize(): Promise<void> {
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
      ...(this.options.initializationOptions ? { initializationOptions: this.options.initializationOptions } : {})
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
      let result: unknown = null
      if (message.method === 'workspace/configuration') result = (message.params?.items ?? []).map((item: { section?: string }) => this.options.configuration?.(item.section) ?? null)
      else if (message.method === 'client/registerCapability') result = null
      void this.send({ jsonrpc: '2.0', id: message.id, result }).catch((error) => this.options.log?.(`Failed to answer ${message.method}: ${errorMessage(error)}`))
      return
    }
    if (message.method === 'window/logMessage' || message.method === 'window/showMessage') this.options.log?.(`${this.options.name}: ${message.params?.message ?? ''}`)
  }

  private send(message: Record<string, unknown>): Promise<void> {
    const stdin = this.child?.stdin
    if (!stdin?.writable) return Promise.reject(new Error(`${this.options.name} is not connected`))
    const body = Buffer.from(JSON.stringify(message), 'utf8')
    const packet = Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii'), body])
    return new Promise((resolve, reject) => stdin.write(packet, (error) => error ? reject(error) : resolve()))
  }

  private async request<T = any>(method: string, params: unknown, timeoutMs = 60_000): Promise<T> {
    const id = this.nextId++
    const answer = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`${this.options.name}: ${method} timed out after ${timeoutMs / 1000}s${this.stderr ? `: ${this.stderr.slice(-500)}` : ''}`))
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

  async semanticTokens(uri: string, text: string): Promise<SemanticSpan[]> {
    await this.sync(uri, text)
    if (!this.semanticLegend.length) return []
    const result = await this.request<{ data?: number[] } | null>('textDocument/semanticTokens/full', { textDocument: { uri } }, 60_000)
    const data = result?.data ?? []
    const lines = text.split('\n')
    const offsets: number[] = []
    let total = 0
    for (const line of lines) { offsets.push(total); total += line.length + 1 }
    const spans: SemanticSpan[] = []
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
    this.stopped = true
    this.child?.kill()
    this.child = undefined
    if (this.options.pidFile) await rm(this.options.pidFile, { force: true }).catch(() => {})
  }

  async stopServer(): Promise<void> {
    if (this.stopped) return
    try {
      await this.request('shutdown', undefined, 3000)
      await this.notify('exit', undefined)
    } catch { /* Some servers exit before replying to shutdown. */ }
    const child = this.child
    await this.dispose()
    if (child?.pid && child.exitCode === null) {
      try { process.kill(child.pid, 'SIGKILL') } catch { /* Already gone. */ }
    }
  }
}
