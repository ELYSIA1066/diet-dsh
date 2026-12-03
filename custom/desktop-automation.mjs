/** Drive an isolated DeepSeek Harness Electron window through its normal composer. */
import { strict as assert } from 'node:assert'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { isAbsolute, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

export const repository = fileURLToPath(new URL('../', import.meta.url))
const desktop = join(repository, 'apps/desktop')
const require = createRequire(import.meta.url)

export function isolatedEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(?:DSH_|ELECTRON_RUN_AS_NODE$|NODE_OPTIONS$)|KEY|TOKEN|SECRET|PASSWORD/iu.test(name)))
}

export async function openDesktop(root, extraEnv = {}) {
  assert.ok(isAbsolute(root) && relative(repository, root) !== '', 'Use an absolute experiment directory')
  const { _electron } = require('../node_modules/.pnpm/node_modules/playwright')
  const userData = join(root, 'electron-user-data')
  const app = await _electron.launch({
    executablePath: require('../apps/desktop/node_modules/electron'),
    args: [`--user-data-dir=${userData}`, desktop],
    cwd: desktop,
    env: {
      ...isolatedEnvironment(), ...extraEnv,
      DSH_HOME: join(root, 'home'), DSH_AGENTS_HOME: join(root, 'agents'),
      DSH_DESKTOP_DSH_DIR: join(desktop, '.desktop-build/development/project'),
      DSH_DESKTOP_USER_DATA_DIR: userData, DSH_DESKTOP_OPEN_DEVTOOLS: '0',
      DSH_DESKTOP_LEAN_PATCH: join(repository, 'custom/lean.patch.yml'),
      DSH_DESKTOP_TEST_BACKGROUND: '1',
      DSH_TELEMETRY_DISABLED: '1', DSH_PERMISSION_MODE: extraEnv.DSH_PERMISSION_MODE ?? 'workspace-write',
    },
    timeout: 45_000,
  })
  try {
    const page = await app.firstWindow({ timeout: 45_000 })
    await page.waitForURL('dsh-app://app/', { timeout: 45_000 })
    const composer = page.locator('[data-composer-input][contenteditable="true"]').first()
    await composer.waitFor({ timeout: 45_000 })
    const boot = await page.evaluate(async () => (await window.dshDesktopBoot.ready()).streamBaseUrl)
    assert.equal(new URL(boot).hostname, '127.0.0.1')
    await assertBackground(app)
    return { app, page, composer, boot }
  } catch (error) {
    await app.close()
    throw error
  }
}

export async function assertBackground(app) {
  const state = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map(window => ({
    visible: window.isVisible(), focused: window.isFocused(), alwaysOnTop: window.isAlwaysOnTop(),
  })))
  assert.ok(state.length > 0 && state.every(window => !window.visible && !window.focused && !window.alwaysOnTop),
    'An automated test window became visible or took focus')
}

export async function submit(desktop, prompt) {
  await assertBackground(desktop.app)
  await desktop.composer.fill(prompt)
  await desktop.composer.press('Enter')
}

export function idle(desktop, timeout = 20_000) {
  return desktop.page.getByRole('button', { name: 'Stop generating', exact: true }).waitFor({ state: 'hidden', timeout })
}

export async function closeDesktop(desktop) {
  if (!desktop) return
  const { app } = desktop
  const child = app.process()
  if (child.exitCode !== null) return
  const exiting = once(child, 'exit', { signal: AbortSignal.timeout(15_000) })
  try {
    await app.evaluate(({ BrowserWindow }) => {
      const window = BrowserWindow.getAllWindows().find(candidate => candidate.webContents.getURL() === 'dsh-app://app/')
      setTimeout(() => window?.close(), 50)
    })
    await exiting
  } catch (error) {
    child.kill()
    await exiting.catch(() => {})
    throw error
  }
}
