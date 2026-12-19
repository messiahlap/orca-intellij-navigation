import { execFile } from 'node:child_process'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'

export type JdkSource = '.idea' | 'gradle' | 'maven' | 'projectJavaHome' | 'none'
export type InstalledJdk = { name: string; version: string; home: string }
export type JdkResolution = { home?: string; source: JdkSource; reference?: string; diagnostics: string[] }
export type JdkResolverOptions = {
  jdkTableFiles?: string[]
  mavenToolchainsFiles?: string[]
  installedJdks?: InstalledJdk[]
}

type Candidate = { source: Exclude<JdkSource, 'projectJavaHome' | 'none'>; reference: string; kind: 'name' | 'path' | 'version' }
const execFileAsync = promisify(execFile)

function decodeXml(value: string): string {
  return value.replace(/&(?:quot|apos|lt|gt|amp|#x[\da-f]+|#\d+);/gi, (entity) => {
    const named: Record<string, string> = { '&quot;': '"', '&apos;': "'", '&lt;': '<', '&gt;': '>', '&amp;': '&' }
    if (named[entity.toLowerCase()]) return named[entity.toLowerCase()]
    const radix = entity.toLowerCase().startsWith('&#x') ? 16 : 10
    const digits = entity.slice(radix === 16 ? 3 : 2, -1)
    const code = Number.parseInt(digits, radix)
    return Number.isInteger(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : entity
  })
}

function xmlAttribute(xml: string, component: string, attribute: string): string | undefined {
  const componentMatch = xml.match(new RegExp(`<component\\b[^>]*\\bname=["']${component}["'][^>]*>([\\s\\S]*?)<\\/component>`, 'i'))
    ?? xml.match(new RegExp(`<component\\b[^>]*\\bname=["']${component}["'][^>]*\\/>`, 'i'))
  if (!componentMatch) return undefined
  const match = componentMatch[0].match(new RegExp(`\\b${attribute}=["']([^"']*)["']`, 'i'))
  return match ? decodeXml(match[1]) : undefined
}

async function readable(file: string): Promise<string | undefined> {
  try {
    const info = await stat(file)
    if (!info.isFile() || info.size > 1024 * 1024) return undefined
    return await readFile(file, 'utf8')
  } catch { return undefined }
}

async function validJdkHome(home: string): Promise<string | undefined> {
  if (!path.isAbsolute(home)) return undefined
  try {
    const resolved = await realpath(home)
    const [release, java] = await Promise.all([
      stat(path.join(resolved, 'release')),
      stat(path.join(resolved, 'bin', process.platform === 'win32' ? 'java.exe' : 'java'))
    ])
    return release.isFile() && java.isFile() ? resolved : undefined
  } catch { return undefined }
}

async function defaultJdkTableFiles(): Promise<string[]> {
  if (process.platform !== 'darwin') return []
  const root = path.join(os.homedir(), 'Library', 'Application Support', 'JetBrains')
  try {
    const entries = await readdir(root, { withFileTypes: true })
    return entries.filter((entry) => entry.isDirectory() && /^IntelliJ(Idea|Server)/.test(entry.name))
      .map((entry) => path.join(root, entry.name, 'options', 'jdk.table.xml'))
  } catch { return [] }
}

export function parseInstalledMacJdks(output: string): InstalledJdk[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const match = line.match(/^\s*(\S+)\s+\([^)]*\)\s+(?:"[^"]*"\s+-\s+)?"([^"]+)"\s+(\/.*)\s*$/)
    return match ? [{ version: match[1], name: match[2], home: match[3] }] : []
  })
}

export async function installedMacJdks(): Promise<InstalledJdk[]> {
  if (process.platform !== 'darwin') return []
  try {
    const { stdout, stderr } = await execFileAsync('/usr/libexec/java_home', ['-V'], { timeout: 10_000, maxBuffer: 1024 * 1024 })
    return parseInstalledMacJdks(`${stdout}\n${stderr}`)
  } catch { return [] }
}

async function metadataJdks(files: string[]): Promise<InstalledJdk[]> {
  const jdks: InstalledJdk[] = []
  for (const file of files) {
    const xml = await readable(file)
    if (!xml) continue
    for (const match of xml.matchAll(/<jdk\b[^>]*>([\s\S]*?)<\/jdk>/gi)) {
      const block = match[1]
      const readValue = (tag: string) => {
        const value = block.match(new RegExp(`<${tag}\\b[^>]*\\bvalue=["']([^"']*)["'][^>]*\\/>`, 'i'))
        return value ? decodeXml(value[1]) : undefined
      }
      const jdkName = readValue('name')
      const home = readValue('homePath')?.replace(/^\$USER_HOME\$/g, os.homedir())
      if (jdkName && home && readValue('type') !== 'KotlinSDK') jdks.push({ name: jdkName, version: readValue('version') ?? '', home })
    }
  }
  return jdks
}

function normalizedName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9.]+/g, '-').replace(/^-|-$/g, '')
}

async function resolveCandidate(candidate: Candidate, metadata: InstalledJdk[], installed: InstalledJdk[]): Promise<string | undefined> {
  if (candidate.kind === 'path' || path.isAbsolute(candidate.reference)) return validJdkHome(candidate.reference)
  if (candidate.kind === 'name') {
    const exact = metadata.find((jdk) => jdk.name === candidate.reference)
    const exactHome = exact ? await validJdkHome(exact.home) : undefined
    if (exactHome) return exactHome
    const wanted = normalizedName(candidate.reference)
    const named = installed.find((jdk) => normalizedName(jdk.name) === wanted)
      ?? installed.find((jdk) => normalizedName(path.basename(path.dirname(path.dirname(jdk.home)))) === wanted)
      ?? installed.find((jdk) => normalizedName(path.basename(jdk.home)) === wanted)
    if (named) return validJdkHome(named.home)
    const feature = candidate.reference.match(/(?:^|\D)(1\.)?(\d{1,2})(?:\D|$)/)
    if (feature) return selectVersion(installed, feature[1] ? feature[2] : feature[2])
    return undefined
  }
  return selectVersion(installed, candidate.reference)
}

async function selectVersion(installed: InstalledJdk[], version: string): Promise<string | undefined> {
  const feature = Number(version.match(/^(?:1\.)?(\d+)/)?.[1])
  if (!Number.isInteger(feature)) return undefined
  const candidates = installed.filter((jdk) => Number(jdk.version.match(/^(?:1\.)?(\d+)/)?.[1]) === feature)
  for (const jdk of candidates) {
    const home = await validJdkHome(jdk.home)
    if (home) return home
  }
  return undefined
}

async function ideaCandidate(root: string, diagnostics: string[]): Promise<Candidate | undefined> {
  const miscPath = path.join(root, '.idea', 'misc.xml')
  const misc = await readable(miscPath)
  if (misc === undefined) {
    try { await stat(path.join(root, '.idea')); diagnostics.push('.idea/misc.xml is missing, unreadable or too large') } catch { /* No .idea configuration. */ }
  } else {
    const name = xmlAttribute(misc, 'ProjectRootManager', 'project-jdk-name')
    const type = xmlAttribute(misc, 'ProjectRootManager', 'project-jdk-type')
    if (name && (!type || type === 'JavaSDK')) return { source: '.idea', reference: name, kind: path.isAbsolute(name) ? 'path' : 'name' }
    if (name && type) diagnostics.push(`.idea project JDK ${name} has unsupported type ${type}`)
  }
  const modules = await readable(path.join(root, '.idea', 'modules.xml'))
  if (!modules) return undefined
  for (const match of modules.matchAll(/<module\b[^>]*\bfilepath=["']([^"']+)["'][^>]*\/>/gi)) {
    const modulePath = decodeXml(match[1]).replace(/^\$PROJECT_DIR\$/g, root)
    if (!path.isAbsolute(modulePath)) continue
    const iml = await readable(modulePath)
    if (!iml) { diagnostics.push(`.idea module file is unreadable: ${modulePath}`); continue }
    const jdk = iml.match(/<orderEntry\b[^>]*\btype=["']jdk["'][^>]*\bjdkName=["']([^"']+)["'][^>]*\/>/i)
      ?? iml.match(/<orderEntry\b[^>]*\bjdkName=["']([^"']+)["'][^>]*\btype=["']jdk["'][^>]*\/>/i)
    if (jdk) return { source: '.idea', reference: decodeXml(jdk[1]), kind: path.isAbsolute(decodeXml(jdk[1])) ? 'path' : 'name' }
  }
  return undefined
}

async function gradleCandidate(root: string): Promise<Candidate | undefined> {
  const properties = await readable(path.join(root, 'gradle.properties'))
  const home = properties?.match(/^\s*org\.gradle\.java\.home\s*=\s*(\S+)\s*$/m)?.[1]
  if (home) return { source: 'gradle', reference: home, kind: 'path' }
  for (const file of ['build.gradle', 'build.gradle.kts']) {
    const build = await readable(path.join(root, file))
    const version = build?.match(/JavaLanguageVersion\.of\(\s*(\d+)\s*\)/)?.[1]
      ?? build?.match(/languageVersion\s*(?:=|\.set\()\s*(\d+)\s*\)?/)?.[1]
    if (version) return { source: 'gradle', reference: version, kind: 'version' }
  }
  return undefined
}

async function mavenCandidate(root: string, files: string[]): Promise<Candidate | undefined> {
  const pom = await readable(path.join(root, 'pom.xml'))
  if (!pom) return undefined
  const toolchains = (await Promise.all(files.map(readable))).filter((xml): xml is string => xml !== undefined)
  if (!toolchains.length) return undefined
  const requestedVersion = pom.match(/<artifactId>\s*maven-toolchains-plugin\s*<\/artifactId>[\s\S]*?<jdk>\s*<version>\s*([^<\s]+)\s*<\/version>/i)?.[1]
  const requestedVendor = pom.match(/<artifactId>\s*maven-toolchains-plugin\s*<\/artifactId>[\s\S]*?<jdk>[\s\S]*?<vendor>\s*([^<\s]+)\s*<\/vendor>/i)?.[1]
  const candidates: Candidate[] = []
  for (const xml of toolchains) {
    for (const match of xml.matchAll(/<toolchain\b[^>]*>([\s\S]*?)<\/toolchain>/gi)) {
      const block = match[1]
      if (!/<type>\s*jdk\s*<\/type>/i.test(block)) continue
      const home = block.match(/<jdkHome>\s*([^<]+?)\s*<\/jdkHome>/i)?.[1]
      if (!home) continue
      const version = block.match(/<provides>[\s\S]*?<version>\s*([^<]+?)\s*<\/version>/i)?.[1]
      const vendor = block.match(/<provides>[\s\S]*?<vendor>\s*([^<]+?)\s*<\/vendor>/i)?.[1]
      if (requestedVersion && version !== requestedVersion) continue
      if (requestedVendor && vendor?.toLowerCase() !== requestedVendor.toLowerCase()) continue
      candidates.push({ source: 'maven', reference: decodeXml(home), kind: 'path' })
    }
  }
  return candidates.length === 1 || requestedVersion || requestedVendor ? candidates[0] : undefined
}

export async function resolveProjectJdk(root: string, fallback?: string, options: JdkResolverOptions = {}): Promise<JdkResolution> {
  const diagnostics: string[] = []
  const candidates = [
    await ideaCandidate(root, diagnostics),
    await gradleCandidate(root),
    await mavenCandidate(root, options.mavenToolchainsFiles ?? [path.join(root, '.mvn', 'toolchains.xml'), path.join(os.homedir(), '.m2', 'toolchains.xml')])
  ].filter((candidate): candidate is Candidate => candidate !== undefined)
  const metadata = candidates.some((candidate) => candidate.kind === 'name')
    ? await metadataJdks(options.jdkTableFiles ?? await defaultJdkTableFiles()) : []
  const installed = candidates.some((candidate) => candidate.kind !== 'path')
    ? options.installedJdks ?? await installedMacJdks() : []
  for (const candidate of candidates) {
    const home = await resolveCandidate(candidate, metadata, installed)
    if (home) return { home, source: candidate.source, reference: candidate.reference, diagnostics }
    diagnostics.push(`${candidate.source} JDK ${candidate.reference} could not be resolved to an installed JDK`)
  }
  if (fallback) {
    const home = await validJdkHome(fallback)
    if (home) return { home, source: 'projectJavaHome', diagnostics }
    diagnostics.push(`projectJavaHome is not a valid JDK home: ${fallback}`)
  }
  return { source: 'none', diagnostics }
}
