import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import type { NavigationKind, NavigationServer, Position, Range, Target } from './types.ts'

const SKIPPED_DIRECTORIES = new Set(['.git', '.gradle', '.idea', 'build', 'out', 'node_modules', 'target'])
const MAX_KOTLIN_FILES = 2000
const MAX_IMPLEMENTATION_CANDIDATES = 100

export function identifierAt(text: string, position: Position): string {
  const line = text.split('\n')[position.line] ?? ''
  let from = position.character
  let to = position.character
  while (from > 0 && /[\w$]/.test(line[from - 1])) from--
  while (to < line.length && /[\w$]/.test(line[to])) to++
  return line.slice(from, to)
}

async function kotlinFiles(root: string): Promise<string[]> {
  const files: string[] = []
  async function walk(directory: string): Promise<void> {
    if (files.length >= MAX_KOTLIN_FILES) return
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
    for (const entry of entries) {
      if (files.length >= MAX_KOTLIN_FILES) return
      const full = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name) && !entry.name.startsWith('.')) await walk(full)
      } else if (entry.name.endsWith('.kt') || entry.name.endsWith('.kts')) files.push(full)
    }
  }
  await walk(root)
  return files
}

function nameRange(lines: string[], line: number, name: string, from: number): Range {
  const character = lines[line].indexOf(name, from)
  return { start: { line, character }, end: { line, character: character + name.length } }
}

function declarationTargets(file: string, text: string, name: string): Target[] {
  const targets: Target[] = []
  const lines = text.split('\n')
  const declaration = new RegExp(`\\b(?:class|interface|object|fun|val|var|typealias)\\s+(?:<[^>]*>\\s*)?${name}\\b`, 'g')
  for (let line = 0; line < lines.length; line++) {
    declaration.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = declaration.exec(lines[line]))) {
      targets.push({ uri: pathToFileURL(file).href, range: nameRange(lines, line, name, match.index) })
    }
  }
  return targets
}

function inheritorCandidates(file: string, text: string, name: string): { name: string; range: Range; supertypes: Position[] }[] {
  const lines = text.split('\n')
  const candidates: { name: string; range: Range; supertypes: Position[] }[] = []
  const declaration = /\b(?:class|object)\s+([A-Za-z_$][\w$]*)[^{]*?:\s*([^{]+)/g
  for (let line = 0; line < lines.length; line++) {
    declaration.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = declaration.exec(lines[line]))) {
      const className = match[1]
      const list = match[2]
      const listStart = match.index + match[0].length - list.length
      const supertypes: Position[] = []
      const identifier = /[A-Za-z_$][\w$]*/g
      let part: RegExpExecArray | null
      while ((part = identifier.exec(list))) {
        if (part[0] === name) supertypes.push({ line, character: listStart + part.index })
      }
      if (supertypes.length) candidates.push({ name: className, range: nameRange(lines, line, className, match.index), supertypes })
    }
  }
  return candidates
}

function containingTypeName(text: string, position: Position): string | undefined {
  const lines = text.split('\n')
  for (let line = position.line; line >= 0; line--) {
    const match = /\b(?:class|interface|object)\s+([A-Za-z_$][\w$]*)/.exec(lines[line])
    if (match) return match[1]
  }
  return undefined
}

function overrideTargets(file: string, text: string, name: string): Target[] {
  const targets: Target[] = []
  const lines = text.split('\n')
  const declaration = new RegExp(`\\boverride\\s+(?:suspend\\s+)?fun\\s+(?:<[^>]*>\\s*)?${name}\\b`, 'g')
  for (let line = 0; line < lines.length; line++) {
    declaration.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = declaration.exec(lines[line]))) {
      targets.push({ uri: pathToFileURL(file).href, range: nameRange(lines, line, name, match.index) })
    }
  }
  return targets
}

type KotlinSource = { file: string; uri: string; text: string }

async function findInheritors(root: string, kotlinServer: NavigationServer, typeName: string, typeUri: string): Promise<{ targets: Target[]; classes: { name: string; uri: string; file: string }[] }> {
  const targets: Target[] = []
  const classes: { name: string; uri: string; file: string }[] = []
  const queue = [{ name: typeName, uri: typeUri }]
  const seen = new Set([typeName])
  const sources = new Map<string, KotlinSource>()
  const files = await kotlinFiles(root)
  while (queue.length && targets.length < MAX_IMPLEMENTATION_CANDIDATES) {
    const current = queue.shift()!
    for (const file of files) {
      if (targets.length >= MAX_IMPLEMENTATION_CANDIDATES) break
      let source = sources.get(file)
      if (!source) {
        const text = await readFile(file, 'utf8').catch(() => '')
        source = { file, uri: pathToFileURL(file).href, text }
        sources.set(file, source)
      }
      if (!source.text.includes(current.name)) continue
      for (const candidate of inheritorCandidates(file, source.text, current.name)) {
        for (const point of candidate.supertypes) {
          const definitions = await kotlinServer.navigate(source.uri, source.text, point, 'definition').catch(() => [] as Target[])
          if (definitions.some((target) => target.uri === current.uri)) {
            targets.push({ uri: source.uri, range: candidate.range })
            classes.push({ name: candidate.name, uri: source.uri, file })
            if (!seen.has(candidate.name)) {
              seen.add(candidate.name)
              queue.push({ name: candidate.name, uri: source.uri })
            }
            break
          }
        }
        if (targets.length >= MAX_IMPLEMENTATION_CANDIDATES) break
      }
    }
  }
  return { targets, classes }
}

export async function crossLanguageTargets(
  kind: NavigationKind,
  root: string,
  kotlinServer: NavigationServer,
  uri: string,
  text: string,
  position: Position
): Promise<Target[]> {
  if (kind === 'references') return []
  const name = identifierAt(text, position)
  if (!name) return []
  if (kind === 'implementation') {
    const line = text.split('\n')[position.line] ?? ''
    const isMethod = line.slice(position.character).includes('(')
    if (isMethod) {
      const typeName = containingTypeName(text, position)
      if (!typeName) return []
      const { classes } = await findInheritors(root, kotlinServer, typeName, uri)
      const targets: Target[] = []
      for (const inheritor of classes) {
        const content = await readFile(inheritor.file, 'utf8').catch(() => '')
        if (content.includes(name)) targets.push(...overrideTargets(inheritor.file, content, name))
      }
      return targets
    }
    return (await findInheritors(root, kotlinServer, name, uri)).targets
  }
  const sourceFile = fileURLToPath(uri)
  const targets: Target[] = []
  for (const file of await kotlinFiles(root)) {
    if (file === sourceFile) continue
    const content = await readFile(file, 'utf8').catch(() => '')
    if (!content.includes(name)) continue
    targets.push(...declarationTargets(file, content, name))
  }
  return targets
}
