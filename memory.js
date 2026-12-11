/**
 * dsh-yonyou memory — two-layer editable memory.
 *
 * User layer:    <dataDir>/USER.md                (global preferences)
 * Project layer: <workspace>/.dsh/yonyou/MEMORY.md (workspace facts)
 *
 * Both are injected into the model prompt by ./prompt.js (truncated), and can
 * be edited from the plugin UI.
 *
 * @module dsh-yonyou/memory
 */

import fs from 'node:fs'
import path from 'node:path'

export function createMemory({ dataDir }) {
  const userFile = path.join(dataDir, 'USER.md')
  const projectFile = (workspace) => path.join(workspace, '.dsh', 'yonyou', 'MEMORY.md')

  function read(file) {
    try {
      return fs.readFileSync(file, 'utf8')
    } catch {
      return ''
    }
  }

  function write(file, content) {
    const body = String(content ?? '')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    // temp+rename: a crash or a concurrent reader never sees a half-written
    // memory file, and a failed write keeps the previous content intact.
    const temp = file + '.' + process.pid + '.' + Date.now() + '.tmp'
    try {
      fs.writeFileSync(temp, body, { mode: 0o600 })
      fs.renameSync(temp, file)
    } catch (error) {
      try {
        fs.rmSync(temp, { force: true })
      } catch {
        /* ignore */
      }
      throw error
    }
    try {
      fs.chmodSync(file, 0o600)
    } catch {
      /* best effort: an existing file may keep its mode on some platforms */
    }
  }

  return {
    userFile,
    projectFile,
    getUser: () => read(userFile),
    setUser: (content) => write(userFile, String(content ?? '')),
    getProject: (workspace) => (workspace ? read(projectFile(workspace)) : ''),
    setProject: (workspace, content) => {
      if (!workspace) throw new Error('workspace required')
      write(projectFile(workspace), String(content ?? ''))
    },
  }
}
