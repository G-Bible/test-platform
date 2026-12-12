import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execute = promisify(execFile)
const gitOptions = { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true }
const excluded = /(^|\/)(?:\.git|\.venv|\.test-tmp|\.tool-cache|node_modules|artifacts|backups|Testing|__pycache__)(?:\/|$)|^data\/|(^|\/)\.env(?:\.|$)|\.(?:pem|key|pfx|p12|jks|token|sqlite3?|db)$/i

export function digest(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function fileDigest(path) {
  return digest(readFileSync(path, 'utf8').replaceAll('\r\n', '\n'))
}

async function git(cwd, ...args) {
  const { stdout } = await execute('git', ['--no-optional-locks', ...args], { cwd, ...gitOptions })
  return stdout.split('\0').filter(Boolean)
}

function hashWorkingFiles(cwd, names) {
  if (!names.length) return []
  // Git applies the same clean filters as the index, including CRLF normalization.
  const input = names.map(name => JSON.stringify(name)).join('\n') + '\n'
  const hashes = execFileSync('git', ['hash-object', '--stdin-paths'], { cwd, input, ...gitOptions, stdio: 'pipe' })
    .trim().split(/\r?\n/)
  if (hashes.length !== names.length) throw new Error('Git 返回的文件摘要数量不一致')
  return hashes
}

async function repository(root, folder) {
  const cwd = join(root, folder)
  if (!existsSync(join(cwd, '.git')) || realpathSync(cwd) !== cwd) {
    throw new Error('缺少独立的 Git 工作区或目录为链接：' + (folder || root))
  }
  const [index, status] = await Promise.all([
    git(cwd, 'ls-files', '--stage', '-z'),
    git(cwd, 'status', '--porcelain=v2', '--branch', '--no-renames',
      '--untracked-files=all', '--ignore-submodules=dirty', '-z'),
  ])
  const prefix = folder ? folder + '/' : ''
  const files = new Map()
  const links = {}
  const dirty = []
  const unstaged = new Map()
  let head
  for (const entry of index) {
    const [, mode, oid, stage, name] = /^(\d+) (\w+) (\d)\t([\s\S]+)$/.exec(entry)
    if (stage !== '0') throw new Error('需先处理 Git 冲突：' + prefix + name)
    if (mode === '160000') links[name] = oid
    else if (!excluded.test(name)) files.set(name, mode + ':' + oid)
  }

  for (const entry of status) {
    if (entry.startsWith('# branch.oid ')) head = entry.slice(13)
    if (entry.startsWith('#')) continue
    const untracked = entry.startsWith('? ')
    const fields = untracked ? null : /^1 (..) (\S+) \d+ \d+ (\d+) \w+ \w+ ([\s\S]+)$/.exec(entry)
    if (!untracked && !fields) throw new Error('Git 状态不完整，请先检查冲突或子仓状态')
    const name = untracked ? entry.slice(2) : fields[4]
    if (excluded.test(name) || fields?.[2].startsWith('S')) continue
    dirty.push(prefix + name)
    if (!untracked && fields[1][1] === '.') continue
    if (!untracked && fields[3] === '000000') {
      files.delete(name)
      continue
    }
    const stat = lstatSync(join(cwd, name))
    if (!stat.isFile()) throw new Error('不能将链接或嵌套仓库作为普通源文件：' + prefix + name)
    const mode = untracked ? (stat.mode & 0o111 ? '100755' : '100644') : fields[3]
    unstaged.set(name, mode)
  }

  const names = [...unstaged.keys()]
  const hashes = hashWorkingFiles(cwd, names)
  names.forEach((name, i) => files.set(name, unstaged.get(name) + ':' + hashes[i]))
  return {
    revision: { folder: folder || '.', head, links, index: digest(index.join('\0')), dirty },
    entries: [...files].map(([name, value]) => [prefix + name, value]),
  }
}

export async function snapshot(root, repositories) {
  const repos = await Promise.all(repositories.map(folder => repository(root, folder)))
  const entries = repos.flatMap(repo => repo.entries).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  const revisions = repos.map(repo => repo.revision)
  return {
    revisions,
    files: Object.fromEntries(entries),
    fingerprint: digest(JSON.stringify([entries, revisions.map(repo => repo.links)])),
  }
}

export function changesSince(start, current) {
  if (!start) return [...new Set(current.revisions.flatMap(repo => repo.dirty))].sort()
  const oldLinks = start.revisions[0].links
  const links = current.revisions[0].links
  const names = new Set([...Object.keys(start.files), ...Object.keys(current.files),
    ...Object.keys(oldLinks), ...Object.keys(links)])
  return [...names].filter(name =>
    start.files[name] !== current.files[name] || oldLinks[name] !== links[name]
  ).sort()
}
