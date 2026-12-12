import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { stripVTControlCharacters } from 'node:util'
import { digest } from './workspace.mjs'

export function redact(value) {
  return stripVTControlCharacters(String(value))
    .replace(/(https?:\/\/)[^\/\s@]+@/gi, '$1[redacted]@')
    .replace(/(Bearer\s+|\bsk-)[\w.\-+/=]+/gi, '$1[redacted]')
    .replace(/((?:password|passwd|secret|token|cookie|authorization|api[_-]?key)["']?\s*[:=]\s*)[^\r\n]+/gi, '$1[redacted]')
    .replace(/\b[\w-]{40,}\b/g, '[redacted]')
    .slice(0, 480)
}

export function recordDirectory(root, create = true) {
  let dir = root
  for (const part of ['artifacts', 'test-platform']) {
    dir = join(dir, part)
    if (!existsSync(dir)) {
      if (!create) throw new Error('当前工作区没有测试记录，请检查 --workspace 或先执行 begin')
      mkdirSync(dir, { recursive: true })
    }
    if (realpathSync(dir) !== dir) throw new Error('不能通过目录链接写入回执')
  }
  return dir
}

export function record(kind, data) {
  return { schema: 1, id: kind + '-' + randomUUID(), created: new Date().toISOString(), ...data }
}

export function save(dir, data) {
  const path = join(dir, data.id + '.json')
  const tmp = path + '.' + randomUUID() + '.tmp'
  const contents = { ...data, checksum: digest(JSON.stringify(data)) }
  writeFileSync(tmp, JSON.stringify(contents, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  renameSync(tmp, path)
  return path
}

export function load(dir, kind, id) {
  if (typeof id !== 'string' || !id.startsWith(kind + '-') || !/^(?:task|plan|run|latest|baseline)-[0-9a-f-]{36}$/.test(id)) {
    throw new Error('无效的 ' + kind + ' 编号')
  }
  const path = join(dir, id + '.json')
  if (!existsSync(path)) throw new Error('在指定工作区找不到记录：' + id)
  const { checksum, ...data } = JSON.parse(readFileSync(path, 'utf8'))
  if (data.id !== id || data.schema !== 1 || checksum !== digest(JSON.stringify(data))) {
    throw new Error('记录内容校验失败：' + id)
  }
  return data
}

export function savedRun(dir, taskId, kind = 'latest') {
  const id = taskId.replace(/^task-/, kind + '-')
  if (!existsSync(join(dir, id + '.json'))) return null
  const ref = load(dir, kind, id)
  return load(dir, 'run', ref.runId)
}

export async function exclusive(dir, operation) {
  const path = join(dir, 'workspace.lock')
  const owner = { pid: process.pid, host: hostname(), started: new Date().toISOString() }
  try {
    writeFileSync(path, JSON.stringify(owner), { flag: 'wx' })
  } catch (error) {
    if (error.code === 'EEXIST') throw new Error('工作区忙，请核对占用记录：' + path)
    throw error
  }
  try {
    return await operation()
  } finally {
    unlinkSync(path)
  }
}
