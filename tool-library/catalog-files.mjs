import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export function readMcpSnapshot(filename) {
  const snapshot = JSON.parse(readFileSync(filename, 'utf8'))
  let launches
  try {
    launches = JSON.parse(readFileSync(join(dirname(filename), 'local-mcps.local.json'), 'utf8')).mcpServers
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
    return snapshot
  }
  for (const [name, entry] of Object.entries(snapshot.servers ?? {})) {
    const launch = launches?.[name]
    if (entry.command || typeof launch?.command !== 'string' || !launch.command) continue
    entry.command = launch.command
    entry.args = launch.args ?? []
    entry.env = launch.env ?? {}
    entry.cwd = launch.cwd ?? null
  }
  return snapshot
}

export function resolveSkillPath(directory, path) {
  return path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : resolve(directory, path)
}
