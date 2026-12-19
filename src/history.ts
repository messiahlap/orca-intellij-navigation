import type { LocationSnapshot } from './types.ts'

export class NavigationHistory {
  private back: LocationSnapshot[] = []
  private forward: LocationSnapshot[] = []

  record(origin: LocationSnapshot): void {
    this.back.push(origin)
    if (this.back.length > 100) this.back.shift()
    this.forward = []
  }

  move(direction: 'back' | 'forward', origin: LocationSnapshot): LocationSnapshot | undefined {
    const from = direction === 'back' ? this.back : this.forward
    const into = direction === 'back' ? this.forward : this.back
    const target = from.pop()
    if (target) into.push(origin)
    return target
  }

  get state(): { back: boolean; forward: boolean } {
    return { back: this.back.length > 0, forward: this.forward.length > 0 }
  }
}
