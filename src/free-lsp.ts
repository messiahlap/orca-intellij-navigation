import path from 'node:path'
import { stat } from 'node:fs/promises'
import { IntelliJLsp, runtimeFor } from './intellij-lsp.ts'
import { findLauncherJar } from './install-free.ts'
import { resolveProjectJdk } from './jdk.ts'
import { StdioLsp } from './stdio-lsp.ts'
import { crossLanguageTargets } from './cross-language.ts'
import type { NavigationKind, NavigationServer, Position, SemanticSpan, Target } from './types.ts'

export type FreeLanguages = 'both' | 'kotlin' | 'java'
export type FreeLspOptions = {
  root: string
  kotlinPath: string
  jdtPath: string
  languages?: FreeLanguages
  projectJavaHome?: string
  log?: (message: string) => void
}

export class FreeLsp implements NavigationServer {
  private kotlin?: IntelliJLsp
  private java?: StdioLsp

  constructor(private options: FreeLspOptions) {}

  private get languages(): FreeLanguages {
    return this.options.languages ?? 'both'
  }

  private async clientFor(uri: string): Promise<NavigationServer> {
    if (this.languages === 'kotlin') return this.kotlin ??= this.createKotlin()
    if (this.languages === 'java') return this.java ??= await this.createJava()
    if (uri.endsWith('.java')) return this.java ??= await this.createJava()
    return this.kotlin ??= this.createKotlin()
  }

  private async otherClient(client: NavigationServer): Promise<NavigationServer> {
    if (this.languages !== 'both') return client
    return client === this.kotlin ? this.java ??= await this.createJava() : this.kotlin ??= this.createKotlin()
  }

  private createKotlin(): IntelliJLsp {
    if (!this.options.kotlinPath) throw new Error('Free engine is not configured: install Kotlin LSP or set its executable path')
    const base = runtimeFor(this.options.root)
    const directory = path.join(base.directory, 'free', 'kotlin')
    return new IntelliJLsp({
      root: this.options.root,
      serverPath: this.options.kotlinPath,
      acceptEula: true,
      eulaHashRequired: false,
      projectJavaHome: this.options.projectJavaHome,
      indexDir: path.join(base.directory, 'free', 'kotlin-index'),
      runtime: { directory, portFile: path.join(directory, 'port'), pidFile: path.join(directory, 'pid'), lockFile: path.join(directory, 'start.lock'), logFile: path.join(directory, 'server.log') },
      log: this.options.log
    })
  }

  private async createJava(): Promise<StdioLsp> {
    if (!this.options.jdtPath) throw new Error('Free engine is not configured: install JDT.LS or set its distribution directory')
    const jdk = await resolveProjectJdk(this.options.root, this.options.projectJavaHome)
    for (const diagnostic of jdk.diagnostics) this.options.log?.(`JDK: ${diagnostic}`)
    const launcher = await findLauncherJar(this.options.jdtPath)
    const configName = process.platform === 'darwin' ? 'config_mac' : process.platform === 'win32' ? 'config_win' : 'config_linux'
    const javaCommand = jdk.home ? path.join(jdk.home, 'bin', process.platform === 'win32' ? 'java.exe' : 'java') : 'java'
    if (!jdk.home) this.options.log?.('JDK: no project JDK resolved; JDT.LS will run on java from PATH')
    const settings = {
      java: {
        ...(jdk.home ? { configuration: { runtimes: [{ name: 'JavaSE-17', path: jdk.home, default: true }] } } : {})
      }
    }
    return new StdioLsp({
      name: 'JDT.LS',
      root: this.options.root,
      command: javaCommand,
      args: [
        '-Declipse.application=org.eclipse.jdt.ls.core.id1',
        '-Dosgi.bundles.defaultStartLevel=4',
        '-Declipse.product=org.eclipse.jdt.ls.core.product',
        '-Xmx1G',
        '--add-modules=ALL-SYSTEM',
        '--add-opens', 'java.base/java.util=ALL-UNNAMED',
        '--add-opens', 'java.base/java.lang=ALL-UNNAMED',
        '-jar', launcher,
        '-configuration', path.join(this.options.jdtPath, configName),
        '-data', path.join(runtimeFor(this.options.root).directory, 'free', 'jdt-workspace')
      ],
      pidFile: path.join(runtimeFor(this.options.root).directory, 'free', 'jdt.pid'),
      env: jdk.home ? { JAVA_HOME: jdk.home } : {},
      initializationOptions: { settings, extendedClientCapabilities: { classFileContentsSupport: true } },
      configuration: (section) => section === 'java' ? settings.java : section ? null : settings,
      log: (message) => this.options.log?.(message)
    })
  }

  async start(): Promise<void> {
    if (this.languages !== 'java') {
      if (!await stat(this.options.kotlinPath).then(() => true, () => false)) {
        throw new Error(`Kotlin LSP executable not found: ${this.options.kotlinPath}; run the free engine setup again`)
      }
      await this.clientFor(path.join(this.options.root, 'root.kt')).then((client) => client.start())
    }
  }

  async sync(uri: string, text: string): Promise<void> {
    await (await this.clientFor(uri)).sync(uri, text)
  }

  async semanticTokens(uri: string, text: string): Promise<SemanticSpan[]> {
    return (await this.clientFor(uri)).semanticTokens(uri, text)
  }

  async navigate(uri: string, text: string, position: Position, kind: NavigationKind): Promise<Target[]> {
    const client = await this.clientFor(uri)
    const targets = await client.navigate(uri, text, position, kind).catch(() => [] as Target[])
    if (targets.length || this.languages !== 'both') return targets
    const fallback = await (await this.otherClient(client)).navigate(uri, text, position, kind).catch(() => [] as Target[])
    if (fallback.length || !uri.endsWith('.java')) return fallback
    this.options.log?.(`Cross-language ${kind}: searching Kotlin sources for ${uri.split('/').pop()}`)
    return crossLanguageTargets(kind, this.options.root, this.kotlin ??= this.createKotlin(), uri, text, position).catch(() => fallback)
  }

  async dispose(): Promise<void> {
    await Promise.all([this.kotlin?.dispose(), this.java?.dispose()])
    this.kotlin = undefined
    this.java = undefined
  }

  async stopServer(): Promise<void> {
    await Promise.all([this.kotlin?.stopServer(), this.java?.stopServer()])
    this.kotlin = undefined
    this.java = undefined
  }
}
