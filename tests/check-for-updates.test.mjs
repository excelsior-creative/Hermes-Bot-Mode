import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { webcrypto } from 'node:crypto'

const pluginSource = readFileSync(new URL('../plugin.js', import.meta.url), 'utf8')

function loadUpdateSeam() {
  const start = pluginSource.indexOf('const BOT_MODE_UPDATE_API_URL')
  const end = pluginSource.indexOf('/** Captured in register()')

  assert.ok(start >= 0 && end > start, 'update helper block must remain extractable')

  const context = {
    AbortController,
    TextDecoder,
    TextEncoder,
    Uint8Array,
    atob: value => Buffer.from(value, 'base64').toString('binary'),
    crypto: webcrypto,
    setTimeout,
    clearTimeout
  }
  vm.runInNewContext(
    `${pluginSource.slice(start, end)}\nglobalThis.__updates = { gitBlobSha, parseGitHubContents, classifyBotModeUpdate, readDesktopPluginSource, runBotModeUpdateCheck, checkBotModeUpdates };`,
    context
  )
  return context.__updates
}

test('Git blob SHA matches a known Git literal', async () => {
  const { gitBlobSha } = loadUpdateSeam()

  assert.equal(await gitBlobSha('test\n'), '9daeafb9864cf43055ae93beb0afd6c7d144bfa4')
})

test('GitHub contents payload decodes validated source and classifies equal/update states', async () => {
  const { gitBlobSha, parseGitHubContents, classifyBotModeUpdate } = loadUpdateSeam()
  const currentSource = 'export default {}\n'
  const currentSha = await gitBlobSha(currentSource)
  const remote = parseGitHubContents({
    type: 'file',
    encoding: 'base64',
    content: Buffer.from(currentSource).toString('base64'),
    sha: currentSha,
    html_url: 'https://github.com/NousResearch/Hermes-Bot-Mode/blob/main/plugin.js'
  })

  assert.equal(remote.source, currentSource)
  assert.equal(remote.sha, currentSha)
  assert.equal(classifyBotModeUpdate(currentSha, remote.sha), 'current')
  assert.equal(classifyBotModeUpdate('0000000000000000000000000000000000000000', remote.sha), 'update')
  assert.equal(classifyBotModeUpdate('not-a-sha', remote.sha), 'error')
})

test('malformed GitHub contents payload is rejected before use', () => {
  const { parseGitHubContents } = loadUpdateSeam()

  assert.throws(
    () => parseGitHubContents({ encoding: 'base64', content: 'not base64!', sha: 'nope' }),
    /valid GitHub file payload/
  )
})

function updateHarness({
  localSource = 'old source\n',
  gitRoot = null,
  repoStatus = null,
  confirm = true,
  corruptTemp = false
} = {}) {
  const installedPath = '/plugins/hermes-bots/plugin.js'
  const files = new Map([[installedPath, localSource]])
  const operations = []
  const writes = []
  const renames = []
  const trashed = []
  const notifications = []
  const remoteSource = 'new source\n'
  const bridge = {
    desktopPluginsRoot: async () => '/plugins',
    gitRoot: async () => gitRoot,
    readFileText: async path => {
      operations.push({ type: 'read', path })
      if (!files.has(path)) throw new Error(`ENOENT: ${path}`)
      return {
        path,
        text: corruptTemp && /\.update-[a-z0-9]+-[a-z0-9]+\.tmp$/.test(path) ? 'partial\n' : files.get(path),
        truncated: false,
        binary: false
      }
    },
    writeTextFile: async (path, content) => {
      operations.push({ type: 'write', path })
      writes.push({ path, content })
      files.set(path, content)
    },
    renamePath: async (path, newName) => {
      const target = `${path.slice(0, path.lastIndexOf('/') + 1)}${newName}`
      operations.push({ type: 'rename', path, newName, target })
      renames.push({ path, newName, target })
      if (!files.has(path)) throw new Error(`ENOENT: ${path}`)
      if (files.has(target)) throw new Error(`EEXIST: ${target}`)
      files.set(target, files.get(path))
      files.delete(path)
      return { path: target }
    },
    trashPath: async path => {
      operations.push({ type: 'trash', path })
      trashed.push(path)
      files.delete(path)
      return true
    },
    git: { repoStatus: async () => repoStatus }
  }
  const dependencies = {
    bridge,
    confirm: async () => confirm,
    fetch: async () => ({
      ok: true,
      json: async () => ({
        type: 'file',
        encoding: 'base64',
        content: Buffer.from(remoteSource).toString('base64'),
        sha: 'ae0e780ae6c95e9fbbc7c8fce39aa2430ddbe2df',
        html_url: 'https://github.com/NousResearch/Hermes-Bot-Mode/blob/main/plugin.js'
      })
    }),
    notify: value => notifications.push(value)
  }
  return { dependencies, files, installedPath, notifications, operations, renames, trashed, writes }
}

test('Desktop read results expose only complete plugin source text', () => {
  const { readDesktopPluginSource } = loadUpdateSeam()
  const path = '/plugins/hermes-bots/plugin.js'

  assert.equal(readDesktopPluginSource({ path, text: 'export default {}\n', truncated: false }), 'export default {}\n')
  assert.throws(() => readDesktopPluginSource({ path, truncated: false }), /does not contain text/)
  assert.throws(() => readDesktopPluginSource({ path, text: 'partial', truncated: true }), /truncated/)
  assert.throws(() => readDesktopPluginSource({ path, text: 'binary', binary: true }), /binary/)
})

test('a clean Git checkout reports ff-only instructions and never writes', async () => {
  const { runBotModeUpdateCheck } = loadUpdateSeam()
  const harness = updateHarness({
    repoStatus: { branch: 'main', defaultBranch: 'main', detached: false, changed: 0, ahead: 0, behind: 1 }
  })

  const result = await runBotModeUpdateCheck(harness.dependencies)

  assert.equal(result.kind, 'git')
  assert.match(result.instructions, /git status --short/)
  assert.match(result.instructions, /git fetch origin main/)
  assert.match(result.instructions, /git merge --ff-only origin\/main/)
  assert.equal(harness.writes.length, 0)
})

test('dirty and detached Git checkouts are warned and never written', async () => {
  const { runBotModeUpdateCheck } = loadUpdateSeam()
  const harness = updateHarness({
    repoStatus: { branch: null, defaultBranch: 'main', detached: true, changed: 1, ahead: 1, behind: 2 }
  })

  const result = await runBotModeUpdateCheck(harness.dependencies)

  assert.equal(result.kind, 'git')
  assert.match(result.instructions, /local changes/)
  assert.match(result.instructions, /detached HEAD/)
  assert.equal(harness.writes.length, 0)
})

test('a Git root with unavailable repo status fails closed and never writes', async () => {
  const { runBotModeUpdateCheck } = loadUpdateSeam()
  const harness = updateHarness({ gitRoot: '/plugins/hermes-bots', repoStatus: null })

  const result = await runBotModeUpdateCheck(harness.dependencies)

  assert.equal(result.kind, 'manual')
  assert.match(result.message, /Git status.*unavailable/i)
  assert.match(result.message, /git status --short/)
  assert.match(result.message, /git fetch origin main/)
  assert.match(result.message, /git merge --ff-only origin\/main/)
  assert.equal(harness.writes.length, 0)
  assert.equal(harness.renames.length, 0)
  assert.equal(harness.trashed.length, 0)
})

test('a failed Git root check fails closed and never writes', async () => {
  const { runBotModeUpdateCheck } = loadUpdateSeam()
  const harness = updateHarness()
  harness.dependencies.bridge.gitRoot = async () => {
    throw new Error('git root unavailable')
  }

  const result = await runBotModeUpdateCheck(harness.dependencies)

  assert.equal(result.kind, 'manual')
  assert.match(result.message, /Git checkout check failed/i)
  assert.match(result.message, /not overwritten/i)
  assert.equal(harness.writes.length, 0)
  assert.equal(harness.renames.length, 0)
  assert.equal(harness.trashed.length, 0)
})

test('a copied install stages and verifies a temp candidate before replacing the live plugin', async () => {
  const { runBotModeUpdateCheck } = loadUpdateSeam()
  const declined = updateHarness({ confirm: false })
  const accepted = updateHarness({ confirm: true })

  assert.equal((await runBotModeUpdateCheck(declined.dependencies)).kind, 'cancelled')
  assert.equal(declined.writes.length, 0)
  assert.equal((await runBotModeUpdateCheck(accepted.dependencies)).kind, 'applied')
  assert.equal(accepted.writes.length, 1)
  assert.match(accepted.writes[0].path, /^\/plugins\/hermes-bots\/plugin\.js\.update-[a-z0-9]+-[a-z0-9]+\.tmp$/)
  assert.equal(accepted.writes[0].content, 'new source\n')

  const tempPath = accepted.writes[0].path
  const tempRead = accepted.operations.findIndex(value => value.type === 'read' && value.path === tempPath)
  const liveRename = accepted.operations.findIndex(
    value => value.type === 'rename' && value.path === accepted.installedPath
  )
  assert.ok(tempRead >= 0 && liveRename > tempRead, 'live plugin must remain untouched until temp verification')
  assert.match(accepted.renames[0].newName, /^plugin\.js\.backup-[a-z0-9]+-[a-z0-9]+$/)
  assert.deepEqual(accepted.renames[1], {
    path: tempPath,
    newName: 'plugin.js',
    target: accepted.installedPath
  })
  assert.equal(accepted.files.get(accepted.installedPath), 'new source\n')
})

test('a copied install leaves the live plugin untouched when temp verification fails', async () => {
  const { runBotModeUpdateCheck } = loadUpdateSeam()
  const harness = updateHarness({ confirm: true, corruptTemp: true })

  await assert.rejects(() => runBotModeUpdateCheck(harness.dependencies), /temporary update.*could not be verified/i)
  assert.equal(harness.files.get(harness.installedPath), 'old source\n')
  assert.equal(harness.renames.length, 0)
  assert.deepEqual(harness.trashed, [harness.writes[0].path])
})

test('a copied install cleans the staged candidate when preserving the live plugin fails', async () => {
  const { runBotModeUpdateCheck } = loadUpdateSeam()
  const harness = updateHarness()
  const rename = harness.dependencies.bridge.renamePath
  const trash = harness.dependencies.bridge.trashPath
  harness.dependencies.bridge.renamePath = async (path, newName) => {
    if (path === harness.installedPath) throw new Error('backup rename failed')
    return rename(path, newName)
  }
  harness.dependencies.bridge.trashPath = async path => {
    await trash(path)
    throw new Error('candidate cleanup failed')
  }

  await assert.rejects(() => runBotModeUpdateCheck(harness.dependencies), /backup rename failed/)
  assert.equal(harness.files.get(harness.installedPath), 'old source\n')
  assert.deepEqual(harness.trashed, [harness.writes[0].path])
})

test('a copied install restores the backup when promotion fails', async () => {
  const { runBotModeUpdateCheck } = loadUpdateSeam()
  const harness = updateHarness()
  const rename = harness.dependencies.bridge.renamePath
  harness.dependencies.bridge.renamePath = async (path, newName) => {
    if (/\.update-.*\.tmp$/.test(path) && newName === 'plugin.js') throw new Error('promotion failed')
    return rename(path, newName)
  }

  await assert.rejects(
    () => runBotModeUpdateCheck(harness.dependencies),
    /could not be promoted.*restored: promotion failed/i
  )
  assert.equal(harness.files.get(harness.installedPath), 'old source\n')
  assert.deepEqual(harness.trashed, [harness.writes[0].path])
})

test('candidate cleanup failure does not mask a promotion failure after rollback', async () => {
  const { runBotModeUpdateCheck } = loadUpdateSeam()
  const harness = updateHarness()
  const rename = harness.dependencies.bridge.renamePath
  const trash = harness.dependencies.bridge.trashPath
  harness.dependencies.bridge.renamePath = async (path, newName) => {
    if (/\.update-.*\.tmp$/.test(path) && newName === 'plugin.js') throw new Error('promotion failed')
    return rename(path, newName)
  }
  harness.dependencies.bridge.trashPath = async path => {
    await trash(path)
    throw new Error('candidate cleanup failed')
  }

  await assert.rejects(
    () => runBotModeUpdateCheck(harness.dependencies),
    /could not be promoted.*restored: promotion failed/i
  )
  assert.equal(harness.files.get(harness.installedPath), 'old source\n')
  assert.deepEqual(harness.trashed, [harness.writes[0].path])
})

test('candidate cleanup failure does not mask an unsafe rollback failure', async () => {
  const { runBotModeUpdateCheck } = loadUpdateSeam()
  const harness = updateHarness()
  const rename = harness.dependencies.bridge.renamePath
  const trash = harness.dependencies.bridge.trashPath
  harness.dependencies.bridge.renamePath = async (path, newName) => {
    if (/\.update-.*\.tmp$/.test(path) && newName === 'plugin.js') throw new Error('promotion failed')
    if (/\.backup-/.test(path) && newName === 'plugin.js') throw new Error('rollback failed')
    return rename(path, newName)
  }
  harness.dependencies.bridge.trashPath = async path => {
    await trash(path)
    throw new Error('candidate cleanup failed')
  }

  await assert.rejects(
    () => runBotModeUpdateCheck(harness.dependencies),
    /could not be restored safely: rollback failed/i
  )
  assert.deepEqual(harness.trashed, [harness.writes[0].path])
})

test('a copied install rolls back when final installed verification fails', async () => {
  const { runBotModeUpdateCheck } = loadUpdateSeam()
  const harness = updateHarness()
  const read = harness.dependencies.bridge.readFileText
  harness.dependencies.bridge.readFileText = async path => {
    const result = await read(path)
    return path === harness.installedPath && harness.renames.length >= 2 ? { ...result, text: 'invalid\n' } : result
  }

  await assert.rejects(() => runBotModeUpdateCheck(harness.dependencies), /failed final verification.*restored/i)
  assert.equal(harness.files.get(harness.installedPath), 'old source\n')
})

test('older Desktop bridges require a manual update and never write in place', async () => {
  const { runBotModeUpdateCheck } = loadUpdateSeam()
  for (const missing of ['repoStatus', 'renamePath', 'trashPath']) {
    const harness = updateHarness()
    if (missing === 'repoStatus') delete harness.dependencies.bridge.git.repoStatus
    else delete harness.dependencies.bridge[missing]

    const result = await runBotModeUpdateCheck(harness.dependencies)
    assert.equal(result.kind, 'manual')
    assert.match(result.message, /manually/)
    assert.equal(harness.writes.length, 0)
  }
})

test('a copied install surfaces a write failure', async () => {
  const { runBotModeUpdateCheck } = loadUpdateSeam()
  const harness = updateHarness({ confirm: true })
  harness.dependencies.bridge.writeTextFile = async () => {
    throw new Error('disk is read-only')
  }

  await assert.rejects(() => runBotModeUpdateCheck(harness.dependencies), /disk is read-only/)
})

test('offline and missing Desktop APIs fail clearly', async () => {
  const { runBotModeUpdateCheck } = loadUpdateSeam()

  await assert.rejects(() => runBotModeUpdateCheck({ bridge: null }), /Desktop bridge/)
  await assert.rejects(
    () =>
      runBotModeUpdateCheck({
        bridge: {
          desktopPluginsRoot: async () => '/plugins',
          readFileText: async path => ({ path, text: 'old', truncated: false })
        },
        fetch: async () => {
          throw new Error('offline')
        }
      }),
    /offline/
  )
})

test('missing local plugin and GitHub HTTP failure fail clearly', async () => {
  const { runBotModeUpdateCheck } = loadUpdateSeam()
  await assert.rejects(
    () =>
      runBotModeUpdateCheck({
        bridge: {
          desktopPluginsRoot: async () => '/plugins',
          readFileText: async () => {
            throw new Error('ENOENT')
          }
        }
      }),
    /local Bot Mode plugin file is missing or unreadable/
  )

  const harness = updateHarness()
  harness.dependencies.fetch = async () => ({ ok: false, status: 429 })
  await assert.rejects(() => runBotModeUpdateCheck(harness.dependencies), /rate-limited/)
})

test('incomplete local Desktop reads fail clearly before hashing or fetching', async () => {
  const { runBotModeUpdateCheck } = loadUpdateSeam()
  let fetches = 0

  for (const result of [
    { path: '/plugins/hermes-bots/plugin.js', truncated: false },
    { path: '/plugins/hermes-bots/plugin.js', text: 'partial', truncated: true }
  ]) {
    await assert.rejects(
      () =>
        runBotModeUpdateCheck({
          bridge: {
            desktopPluginsRoot: async () => '/plugins',
            readFileText: async () => result
          },
          fetch: async () => {
            fetches += 1
            throw new Error('must not fetch')
          }
        }),
      /local Bot Mode plugin file is missing or unreadable.*(does not contain text|truncated)/
    )
  }

  assert.equal(fetches, 0)
})

test('a truncated post-write Desktop read is never hashed as a complete update', async () => {
  const { runBotModeUpdateCheck } = loadUpdateSeam()
  const harness = updateHarness({ confirm: true })
  const read = harness.dependencies.bridge.readFileText
  let reads = 0
  harness.dependencies.bridge.readFileText = async path => {
    reads += 1
    if (reads === 1) return read(path)
    return { path, text: 'new source\n', truncated: true }
  }

  await assert.rejects(() => runBotModeUpdateCheck(harness.dependencies), /truncated/)
})

test('concurrent checks share one in-flight operation', async () => {
  const { checkBotModeUpdates } = loadUpdateSeam()
  const harness = updateHarness({ localSource: 'new source\n' })
  let fetches = 0
  const fetch = harness.dependencies.fetch
  harness.dependencies.fetch = async (...args) => {
    fetches += 1
    return fetch(...args)
  }

  await Promise.all([checkBotModeUpdates(harness.dependencies), checkBotModeUpdates(harness.dependencies)])

  assert.equal(fetches, 1)
})

test('Bots toolbar and command palette register the shared update action', () => {
  assert.match(pluginSource, /label: 'Check for Bot Mode updates'/)
  assert.match(pluginSource, /title: 'Check for Bot Mode updates'/)
  assert.match(pluginSource, /'aria-label': 'Check for Bot Mode updates'/)
  assert.match(pluginSource, /checkingForUpdates[\s\S]*?jsx\(GlyphSpinner[\s\S]*?jsx\(Codicon, \{ name: 'cloud-download' \}\)/)
  assert.match(pluginSource, /area: PALETTE_AREA[\s\S]*?id: `\$\{ID\}\.check-for-updates`/)

  const sharedCalls = pluginSource.match(/requestBotModeUpdateCheck\(\)/g) || []
  assert.ok(sharedCalls.length >= 2, 'toolbar and palette must call the shared action')
})
