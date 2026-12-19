import { readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export type Workspace = { id: string; root: string }

export function inside(root: string, file: string): boolean {
  const relative = path.relative(root, file)
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
}

export async function findDocument(root: string, text: string): Promise<string[]> {
  const matches: string[] = []
  async function visit(directory: string): Promise<void> {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === '.orca' || entry.name === 'node_modules' || entry.name === 'build' || entry.name === 'out') continue
      const file = path.join(directory, entry.name)
      if (entry.isDirectory()) await visit(file)
      else if (entry.isFile() && /\.(?:kt|kts|java)$/.test(entry.name)) {
        const content = await import('node:fs/promises').then(({ readFile }) => readFile(file, 'utf8')).catch(() => null)
        if (content?.replace(/\r\n/g, '\n') === text.replace(/\r\n/g, '\n')) matches.push(await realpath(file))
      }
    }
  }
  await visit(root)
  return matches
}

export async function projectRoot(file: string, workspaceRoot: string): Promise<string> {
  let current = path.dirname(file)
  while (inside(workspaceRoot, current)) {
    for (const marker of ['.idea', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'WORKSPACE', 'WORKSPACE.bazel']) {
      if (await stat(path.join(current, marker)).then(() => true, () => false)) return current
    }
    if (current === workspaceRoot) break
    current = path.dirname(current)
  }
  return workspaceRoot
}

export function localPath(uri: string): string {
  if (!uri.startsWith('file:')) throw new Error('Only workspace file targets can be opened in this prototype')
  return fileURLToPath(uri)
}
