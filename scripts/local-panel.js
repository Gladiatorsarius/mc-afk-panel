'use strict'

const fs = require('node:fs')
const { createHash } = require('node:crypto')
const path = require('node:path')
const { createCredentialStore } = require('./credentials')

const root = path.join(__dirname, '..')
const marker = path.join(root, '.panel-qa.json')

function stat(file) {
  try { return fs.lstatSync(file) } catch (err) {
    if (err.code !== 'ENOENT') throw err
    return null
  }
}

function requireSafe(condition, message) {
  if (!condition) throw new Error(message)
}

function inside(candidate, parent) {
  return candidate === parent || candidate.startsWith(parent + path.sep)
}

function checkAuthTree(dir) {
  const info = stat(dir)
  if (!info) return
  requireSafe(info.isDirectory(), 'QA auth directory must not be a symlink')
  for (const name of fs.readdirSync(dir)) {
    const entry = path.join(dir, name)
    const child = stat(entry)
    if (child?.isDirectory()) checkAuthTree(entry)
    else requireSafe(child?.isFile() && child.nlink === 1, 'QA auth files must not be symlinks, hard links or special files')
  }
}

function readQa(expected) {
  const info = stat(marker)
  if (!info && !expected) return null
  requireSafe(info?.isFile() && info.size < 8192, 'isolated startup requires a small regular .panel-qa.json file')
  const raw = fs.readFileSync(marker, 'utf8')
  const fingerprint = createHash('sha256').update(raw).digest('hex')
  requireSafe(!expected || expected === fingerprint, '.panel-qa.json changed before startup')
  const { dataDir, port, productionDataDir, productionSocket } = JSON.parse(raw)
  requireSafe([dataDir, productionDataDir, productionSocket].every((value) => typeof value === 'string' && path.isAbsolute(value) && fs.realpathSync(value) === value),
    'QA data, production data and production socket must be existing absolute paths without symlinks')
  const dir = stat(dataDir)
  requireSafe(dir?.isDirectory() && (dir.mode & 0o077) === 0 && dir.uid === process.getuid() &&
    dataDir !== path.join(root, 'data') && stat(productionDataDir)?.isDirectory() &&
    !inside(dataDir, productionDataDir) && !inside(productionDataDir, dataDir) && !inside(productionSocket, dataDir),
  'QA data must be private and disjoint from production data and socket')
  requireSafe(Number.isInteger(port) && port > 1024 && port < 65536 && port !== 3005, 'QA needs a non-production port')
  requireSafe(stat(productionSocket)?.isSocket(), 'production agent socket is unavailable')
  requireSafe(['state.json', 'password.json'].every((file) => stat(path.join(dataDir, file))?.isFile()) &&
    createCredentialStore(dataDir).read(), 'QA state or password is missing; do not fall back to another data directory')
  const socket = path.join(dataDir, 'agent.sock')
  requireSafe(socket !== productionSocket, 'QA socket must not be the production socket')
  return { dataDir, port, productionSocket, socket, fingerprint }
}

async function main(role) {
  if (role === 'dev') {
    const qa = readQa()
    requireSafe(qa, 'npm run dev needs .panel-qa.json; refusing to use default panel data')
    return require('./dev-panel').run(qa)
  }
  requireSafe(role === 'agent' || role === 'web', 'choose agent, web, or dev')
  const qa = readQa(process.argv[3])
  if (!qa) return require(path.join(root, role, 'index.js'))
  const { dataDir, port, productionSocket, socket } = qa
  if (role === 'agent') {
    checkAuthTree(path.join(dataDir, 'auth'))
    const lock = path.join(dataDir, 'npm-agent.lock')
    const fd = fs.openSync(lock, 'wx', 0o600)
    process.on('exit', () => {
      try { fs.unlinkSync(lock) } catch {}
    })
    fs.closeSync(fd)
    requireSafe(!stat(socket), 'QA agent socket already exists; check the running agent before trying again')
  }
  Object.assign(process.env, { PANEL_DATA_DIR: dataDir, PANEL_SOCKET: socket, PANEL_PORT: String(port), PANEL_PUBLIC_ORIGIN: '', PANEL_SECURE: '0', PANEL_QA_PRODUCTION_SOCKET: productionSocket })
  require(path.join(root, role, 'index.js'))
}

main(process.argv[2]).catch((err) => {
  // JSON parse errors can include raw file excerpts. Never echo them.
  console.error(`[panel startup] ${err instanceof SyntaxError ? 'could not read QA JSON' : err.message}`)
  process.exitCode = 1
})
