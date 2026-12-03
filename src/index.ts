import { fileURLToPath } from 'node:url'
import { registerAll } from './host/adapter'

export const name = 'dsh-odd'
// Hard dependencies. `subagents` is required because odd_dispatch / odd_delegate read ctx.subagents, and Cordis
// throws `cannot get property "subagents" without inject` otherwise (found in a real session on 0.2.2-rc.5).
// Trade-off: in a profile without the subagent plugins ODD does not load at all.
export const inject = ['commands', 'tools', 'subagents']

export interface Config { rootDir?: string; cwd?: string }

// Registrations are wrapped in ctx.effect inside the adapter, so they unload with the plugin.
export function apply(ctx: any, config: Config = {}) {
  // dist/index.js -> ../skills (the plugin's own skills, lowest precedence)
  const builtin = fileURLToPath(new URL('../skills', import.meta.url))
  // cwd is only an explicit override; otherwise the project is resolved per call from the session.
  registerAll(ctx, { cwd: config.cwd, rootDir: config.rootDir ?? '.odd', builtinDirs: [builtin] })
}
