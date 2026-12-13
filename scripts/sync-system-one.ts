import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const source = readFileSync(resolve(import.meta.dir, '../shared/system-one/index.ts'), 'utf8')
for (const plugin of ['agent-router', 'subagent-router', 'workers-ai-decision', 'gemini-decision']) {
  const file = resolve(import.meta.dir, '../plugins', plugin, 'hooks/system-one.ts')
  if (!process.argv.includes('--check')) writeFileSync(file, source)
  else if (readFileSync(file, 'utf8') !== source) throw new Error('System One の同梱差分: ' + plugin)
}
