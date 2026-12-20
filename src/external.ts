import { fileURLToPath } from 'node:url'
import { inside } from './project.ts'

export function externalLibrary(root: string, uri: string): string | undefined {
  if (uri.startsWith('file:')) {
    let file: string
    try { file = fileURLToPath(uri) } catch { return uri }
    return inside(root, file) ? undefined : libraryFromPath(file) ?? file
  }
  const jdt = /^jdt:\/\/contents\/([^/]+)/.exec(uri)
  if (jdt) {
    try { return libraryFromPath(decodeURIComponent(jdt[1])) ?? decodeURIComponent(jdt[1]) } catch { return jdt[1] }
  }
  const jrt = /^jrt:\/\/.*?!\/([^/]+)/.exec(uri)
  if (jrt) return jrt[1]
  return libraryFromPath(uri) ?? uri
}

function libraryFromPath(value: string): string | undefined {
  const gradle = /modules-2\/files-2\.1\/([^/]+)\/([^/]+)\/([^/]+)/.exec(value)
  if (gradle) return `${gradle[1]}:${gradle[2]}:${gradle[3]}`
  const maven = /\.m2\/repository\/((?:[^/]+\/)+)([^/]+)\.jar/.exec(value)
  if (maven) {
    const parts = maven[1].split('/').filter(Boolean)
    if (parts.length >= 3) {
      const version = parts[parts.length - 1]
      const artifact = parts[parts.length - 2]
      return `${parts.slice(0, -2).join('.')}:${artifact}:${version}`
    }
  }
  const jar = /([^/]+)\.jar(?:!|$|\/)/.exec(value)
  if (jar) return jar[1]
  return undefined
}
