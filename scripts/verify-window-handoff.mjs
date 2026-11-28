// Opens a real Chrome window briefly, using only a throwaway profile and a loopback fixture.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BrowserDriver } from '../src/browser/driver.ts'

const profile = await mkdtemp(join(tmpdir(), 'dsh-window-handoff-'))
const driver = new BrowserDriver({ userDataDir: profile, headless: true, executablePath: process.env.SIDEBROWSER_CHROME })
const server = createServer((req, res) => {
  if (req.url === '/set') res.setHeader('Set-Cookie', 'fixture=present; Max-Age=3600; Path=/; HttpOnly; SameSite=Lax')
  res.setHeader('Content-Type', 'text/html; charset=utf-8')
  res.end('<!doctype html><title>Handoff fixture</title><main>' + (req.headers.cookie?.includes('fixture=present') ? 'saved session' : 'no session') + '</main>')
})
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  await driver.open(origin + '/set', { name: 'setup', owner: 'fixture' })
  for (let i = 1; i <= 4; i++) await driver.open(origin + '/read?tab=' + i, { name: 'fixture-' + i, owner: 'fixture', shared: i === 4 })
  const state = async () => (await driver.listTabs()).filter(tab => tab.owner === 'fixture').map(({ id, url, name, owner, shared, selected, createdAt }) => ({ id, url, name, owner, shared, selected, createdAt }))
  const before = await state()
  assert.equal(before.length, 5)
  const active = before.find(tab => tab.selected)
  assert.ok(active)
  for (const visible of [true, false]) {
    await driver.setWindowVisible(visible)
    assert.deepEqual(driver.windowStatus(), { visible, owned: true, running: true, restarting: false })
    const ready = await driver.waitFor({ text: 'saved session' }, active.id)
    assert.equal(ready.waited, true)
    assert.deepEqual(await state(), before)
    console.log('PASS', visible ? 'headed' : 'headless', 'retains persistent cookie and all five logical tabs')
  }
} finally {
  await driver.dispose()
  server.closeAllConnections()
  server.close()
  await rm(profile, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 })
}
