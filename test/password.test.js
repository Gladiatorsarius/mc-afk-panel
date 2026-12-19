'use strict'

const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { createECDH, randomBytes } = require('node:crypto')
const { createPushStore } = require('../agent/push')
const { MIN_LENGTH, BLOCKLIST_FILE, loadBlocklist, validatePassword } = require('../scripts/password-policy')

const ROOT = path.join(__dirname, '..')
const SCRIPT = path.join(ROOT, 'scripts', 'set-password.js')
const { createCredentialStore, verifyPassword } = require('../scripts/credentials')
const STRONG_PASSWORD = 'k9#Qv2!mN4xP7@zL'

function runSetPassword(password, dataDir) {
  return spawnSync(process.execPath, [SCRIPT], {
    cwd: ROOT,
    env: { ...process.env, PANEL_DATA_DIR: dataDir, PANEL_PASSWORD: password },
    encoding: 'utf8'
  })
}

function testPolicy() {
  assert.equal(MIN_LENGTH, 12)
  const blocklist = loadBlocklist()
  assert.ok(blocklist.size >= 10000, 'blocklist file must contain the full 10k common-password list')
  assert.ok(fs.existsSync(BLOCKLIST_FILE))
  assert.ok(fs.existsSync(path.join(path.dirname(BLOCKLIST_FILE), 'common-passwords.LICENSE')), 'blocklist license must be included')

  assert.match(validatePassword('abcdefghijk'), /at least 12/)
  assert.equal(validatePassword('correct-horse-battery'), null)
  assert.equal(validatePassword(STRONG_PASSWORD), null)

  assert.match(validatePassword('password1234'), /too common/)
  assert.match(validatePassword('PASSWORD1234'), /too common/, 'blocklist match must be case-insensitive')
  assert.match(validatePassword('P@ssw0rd1234'), /too common/)
  assert.match(validatePassword('123456789012'), /too common/)
}

function testScript() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mc-panel-password-'))
  try {
    const shortDir = path.join(dir, 'short')
    let result = runSetPassword('abcdefghijk', shortDir)
    assert.equal(result.status, 1, '11-character password must be rejected')
    assert.match(result.stderr, /at least 12/)
    assert.equal(fs.existsSync(path.join(shortDir, 'password.json')), false)

    const commonDir = path.join(dir, 'common')
    result = runSetPassword('password1234', commonDir)
    assert.equal(result.status, 1, 'blocklisted password must be rejected')
    assert.match(result.stderr, /too common/)
    assert.equal(fs.existsSync(path.join(commonDir, 'password.json')), false)

    const strongDir = path.join(dir, 'strong')
    result = runSetPassword(STRONG_PASSWORD, strongDir)
    assert.equal(result.status, 0, result.stderr)
    for (const name of ['password.json', 'password.lock']) {
      assert.equal(fs.statSync(path.join(strongDir, name)).mode & 0o777, 0o600)
    }
    assert.equal(fs.existsSync(path.join(strongDir, 'session-secret')), false)
    const store = createCredentialStore(strongDir)
    const first = store.read()
    assert.ok(verifyPassword(STRONG_PASSWORD, first.password))
    const push = createPushStore(strongDir)
    const key = createECDH('prime256v1')
    key.generateKeys()
    const id = '0'.repeat(64)
    push.add(id, {
      endpoint: 'https://fcm.googleapis.com/fcm/send/password-test',
      keys: { p256dh: key.getPublicKey().toString('base64url'), auth: randomBytes(16).toString('base64url') }
    })
    assert.ok(push.enabled(id))
    result = runSetPassword(STRONG_PASSWORD, strongDir)
    assert.equal(result.status, 0, result.stderr)
    const second = store.read()
    assert.notEqual(second.secret, first.secret)
    assert.notEqual(second.password.salt, first.password.salt)
    assert.ok(verifyPassword(STRONG_PASSWORD, second.password))
    assert.equal(push.enabled(id), false, 'password rotation revokes browser push registrations')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

function main() {
  testPolicy()
  testScript()
  console.log('password tests passed; minimum length and blocklist are enforced')
}

try {
  main()
} catch (err) {
  console.error(err)
  process.exit(1)
}
