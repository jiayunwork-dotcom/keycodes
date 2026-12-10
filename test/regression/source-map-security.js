'use strict'

/**
 * End-to-end regression for Keycodes source-map hardening.
 *
 * Runs the full scenario matrix against the real repository pages using the
 * existing `yarn build` / `yarn start` entry points (no new app entry point):
 *
 *   1. root path build, no Sentry upload settings
 *   2. root path build, upload to a local Sentry-compatible receiver
 *   3. `/lab/keys` prefix build, no Sentry upload settings
 *   4. `/lab/keys` prefix build, upload to a local receiver
 *
 * For every build it verifies:
 *   - `.next/static` contains no `.map` files and shipped JS/CSS contain no
 *     `sourceMappingURL` / map-address references;
 *   - `/` (or `/lab/keys/`) and `/table` (or `/lab/keys/table`) and every
 *     script, style and font they reference are served successfully under the
 *     correct prefix, and guessing a `.map` URL for a delivered script 404s;
 *   - `/api/healthcheck` (or `/lab/keys/api/healthcheck`) answers;
 *   - the server map for `pages/api/healthcheck.ts` still resolves a
 *     generated position to the exact repository file/line/column;
 *   - with the local receiver: the receiver gets exactly the client chunk
 *     maps (page scripts + shared chunks), no server-only artifacts, and the
 *     captured maps resolve the ACTUAL delivered script addresses (including
 *     the `/lab/keys` prefix) back to repository sources and positions.
 *
 * Run: `node test/regression/source-map-security.js`
 * Optional phase filter: `PHASES=root-clean,root-upload node ...`
 *
 * Exit code is non-zero if any assertion fails.
 */

const fs = require('fs')
const net = require('net')
const os = require('os')
const path = require('path')
const { spawn } = require('child_process')

/* eslint-disable no-console */

const { startLocalSentryReceiver } = require('./lib/local-sentry-receiver')
const {
  createSourceMapConsumer,
  normalizeSource
} = require('./lib/sourcemap-decode')

const ROOT = path.resolve(__dirname, '..', '..')
const NEXT_BIN = path.join(ROOT, 'node_modules', 'next', 'dist', 'bin', 'next')
const REGRESSION_LOG_DIR = path.join(
  os.tmpdir(),
  'keycodes-source-map-regression'
)

const PREFIX = '/lab/keys'

const PHASES = [
  { id: 'root-clean', basePath: '', upload: false },
  { id: 'root-upload', basePath: '', upload: true },
  { id: 'prefix-clean', basePath: PREFIX, upload: false },
  { id: 'prefix-upload', basePath: PREFIX, upload: true }
]

const results = []
const failures = []

function check(name, condition, detail) {
  const ok = Boolean(condition)

  results.push({ name, ok, detail })

  if (ok) {
    console.log(`  PASS  ${name}`)
  } else {
    failures.push({ name, detail })
    console.error(`  FAIL  ${name}${detail ? `\n        ${detail}` : ''}`)
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()

    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()

      server.close(() => resolve(port))
    })
    server.on('error', reject)
  })
}

function buildEnv(basePath, receiverPort) {
  const env = { ...process.env }

  // Start from a clean Sentry configuration so "no upload settings" really
  // means no build-time diagnostics can be sent.
  delete env.SENTRY_URL
  delete env.SENTRY_AUTH_TOKEN
  delete env.SENTRY_API_KEY
  delete env.SENTRY_ORG
  delete env.SENTRY_PROJECT
  delete env.SENTRY_RELEASE
  delete env.SENTRY_PROPERTIES
  delete env.NEXT_PUBLIC_SENTRY_DSN

  env.NEXT_TELEMETRY_DISABLED = '1'
  env.NEXT_PUBLIC_BASE_PATH = basePath

  if (receiverPort) {
    env.SENTRY_URL = `http://127.0.0.1:${receiverPort}`
    env.SENTRY_AUTH_TOKEN = 'regression-local-token'
    env.SENTRY_ORG = 'regression-org'
    env.SENTRY_PROJECT = 'keycode'
  }

  return env
}

// The build is spawned asynchronously (not spawnSync) on purpose: the local
// Sentry receiver lives in this same process and must keep serving the
// sentry-cli upload while `yarn build` is running. Blocking the event loop
// would deadlock the upload.
function runBuild(phase, receiver) {
  fs.mkdirSync(REGRESSION_LOG_DIR, { recursive: true })
  const logPath = path.join(REGRESSION_LOG_DIR, `${phase.id}.build.log`)
  const env = buildEnv(phase.basePath, receiver && receiver.port)

  console.log(
    `\n=== BUILD ${phase.id} (basePath=${JSON.stringify(
      phase.basePath
    )}, upload=${phase.upload}) ===`
  )

  const startedAt = Date.now()

  return new Promise((resolve, reject) => {
    const child = spawn('yarn', ['build'], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      // New process group so a timeout can kill yarn, next and sentry-cli
      // together.
      detached: true
    })

    let stdout = ''
    let stderr = ''
    let timedOut = false

    child.stdout.on('data', chunk => {
      stdout += chunk
    })

    child.stderr.on('data', chunk => {
      stderr += chunk
    })

    const timeout = setTimeout(() => {
      timedOut = true

      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        // process group already gone
      }
    }, 600000)

    timeout.unref()

    child.on('error', error => {
      clearTimeout(timeout)
      reject(new Error(`Failed to launch yarn build: ${error.message}`))
    })

    child.on('close', (code, signal) => {
      clearTimeout(timeout)

      const durationMs = Date.now() - startedAt
      const result = {
        status: timedOut ? 1 : code,
        signal: timedOut ? 'SIGKILL' : signal,
        stdout,
        stderr,
        error: timedOut ? new Error('build exceeded 600s') : null
      }

      fs.writeFileSync(
        logPath,
        [
          `# phase ${phase.id} exit=${result.status} signal=${result.signal} duration=${durationMs}ms`,
          '--- STDOUT ---',
          result.stdout || '',
          '--- STDERR ---',
          result.stderr || ''
        ].join('\n')
      )

      check(
        `${phase.id}: yarn build exits 0 within 600s (${(
          durationMs / 1000
        ).toFixed(1)}s)`,
        result.status === 0 && !timedOut && durationMs <= 600000,
        `exit=${result.status}, signal=${result.signal}, log=${logPath}`
      )

      resolve({ ...result, logPath, durationMs })
    })
  })
}

async function waitForServer(port, prefix) {
  const origin = `http://127.0.0.1:${port}`
  const probePath = prefix ? `${prefix}/` : '/'
  const deadline = Date.now() + 90000

  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${origin}${probePath}`, {
        signal: AbortSignal.timeout(3000)
      })

      if (response.status === 200 || response.status === 404) {
        return true
      }
    } catch {
      // server not ready yet
    }

    await new Promise(resolve => setTimeout(resolve, 500))
  }

  return false
}

function startServer(phase, port) {
  const logPath = path.join(REGRESSION_LOG_DIR, `${phase.id}.start.log`)
  const logStream = fs.createWriteStream(logPath)
  const env = buildEnv(phase.basePath, null)

  const child = spawn(
    process.execPath,
    [NEXT_BIN, 'start', '-p', String(port)],
    {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    }
  )

  child.stdout.pipe(logStream)
  child.stderr.pipe(logStream)

  return {
    child,
    logPath,
    stop: () =>
      new Promise(resolve => {
        if (child.exitCode !== null) {
          logStream.end()
          resolve()

          return
        }

        child.once('exit', () => {
          logStream.end()
          resolve()
        })
        child.kill('SIGTERM')

        setTimeout(() => {
          if (child.exitCode === null) {
            child.kill('SIGKILL')
          }
        }, 5000).unref()
      })
  }
}

async function fetchBody(url, options = {}) {
  const response = await fetch(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(45000),
    ...options
  })
  const body = await response.text()

  return { status: response.status, headers: response.headers, body }
}

function extractHtmlAssetUrls(html, prefix) {
  const urls = new Set()
  const attributePattern = /(?:src|href)\s*=\s*"([^"]+)"/g
  let match

  while ((match = attributePattern.exec(html)) !== null) {
    const url = match[1]

    if (
      url.startsWith(`${prefix}/_next/`) ||
      url.startsWith(`${prefix}/assets/`)
    ) {
      urls.add(url)
    }
  }

  return Array.from(urls)
}

function extractCssUrls(css, cssUrl) {
  const urls = new Set()
  const urlPattern = /url\(\s*(?:"([^"]+)"|'([^']+)'|([^)'"]+))\s*\)/g
  let match

  while ((match = urlPattern.exec(css)) !== null) {
    const raw = match[1] || match[2] || match[3] || ''
    const trimmed = raw.trim()

    if (
      !trimmed ||
      trimmed.startsWith('data:') ||
      /^https?:\/\//.test(trimmed)
    ) {
      continue
    }

    try {
      const resolved = new URL(trimmed, cssUrl)

      urls.add(resolved.pathname)
    } catch {
      // ignore unresolvable references
    }
  }

  return Array.from(urls)
}

function findMapForScript(capturedMaps, scriptUrl) {
  const scriptBase = path.basename(scriptUrl.split('?')[0])

  for (const entry of capturedMaps) {
    const filename = entry.filename || ''

    if (
      path.basename(filename.split('?')[0]).replace(/\.map$/, '') === scriptBase
    ) {
      return entry
    }
  }

  for (const entry of capturedMaps) {
    try {
      const map = JSON.parse(entry.data.toString('utf8'))

      if (map.file && path.basename(map.file) === scriptBase) {
        return entry
      }
    } catch {
      // not JSON
    }
  }

  return null
}

function normalizeArtifactName(filename) {
  return (filename || '').replace(/^~\/?/, '').replace(/^\/+/, '')
}

function checkBuildArtifacts(phase) {
  const staticDir = path.join(ROOT, '.next', 'static')
  const mapFiles = []

  const walk = dir => {
    if (!fs.existsSync(dir)) {
      return
    }

    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)

      if (entry.isDirectory()) {
        walk(full)
      } else if (entry.name.endsWith('.map')) {
        mapFiles.push(path.relative(ROOT, full))
      }
    }
  }

  walk(staticDir)

  check(
    `${phase.id}: .next/static contains no .map files`,
    mapFiles.length === 0,
    mapFiles.slice(0, 10).join(', ')
  )

  const healthcheckMap = path.join(
    ROOT,
    '.next',
    'server',
    'pages',
    'api',
    'healthcheck.js.map'
  )

  check(
    `${phase.id}: server healthcheck source map remains on disk for Node diagnostics`,
    fs.existsSync(healthcheckMap)
  )
}

function checkServerHealthcheckMap(phase) {
  const mapPath = path.join(
    ROOT,
    '.next',
    'server',
    'pages',
    'api',
    'healthcheck.js.map'
  )

  if (!fs.existsSync(mapPath)) {
    check(
      `${phase.id}: healthcheck server map resolution`,
      false,
      'map missing'
    )

    return
  }

  const map = JSON.parse(fs.readFileSync(mapPath, 'utf8'))
  const consumer = createSourceMapConsumer(map)
  const hits = consumer.mappingsForSource('pages/api/healthcheck.ts')

  check(
    `${phase.id}: healthcheck server map has mappings to pages/api/healthcheck.ts`,
    hits.length > 0,
    `mappings=${hits.length}`
  )

  // Anchor on the previously queryable generated location near the
  // `export default withSentry(healthcheckAPI)` line (repository line 32).
  const anchor =
    hits.find(mapping => mapping.originalLine === 32) ||
    hits.reduce((closest, mapping) =>
      Math.abs(mapping.originalLine - 32) < Math.abs(closest.originalLine - 32)
        ? mapping
        : closest
    )

  if (!anchor) {
    check(
      `${phase.id}: healthcheck generated position resolves`,
      false,
      'no anchor mapping'
    )

    return
  }

  const resolved = consumer.originalPositionFor({
    line: anchor.generatedLine,
    column: anchor.generatedColumn
  })

  check(
    `${phase.id}: Node map lookup returns pages/api/healthcheck.ts with accurate line/column`,
    resolved.source &&
      normalizeSource(resolved.source).endsWith('pages/api/healthcheck.ts') &&
      resolved.line === anchor.originalLine &&
      resolved.column === anchor.originalColumn,
    JSON.stringify({ anchor, resolved })
  )

  const repoFile = path.join(ROOT, 'pages', 'api', 'healthcheck.ts')
  const repoLines = fs.readFileSync(repoFile, 'utf8').split('\n')
  const sourceLineText = repoLines[resolved.line - 1] || ''

  check(
    `${phase.id}: resolved server line ${resolved.line} matches the repository healthcheck source`,
    /withSentry|healthcheckAPI/.test(sourceLineText),
    `line ${resolved.line}: ${sourceLineText.trim()}`
  )
}

async function checkSite(phase, port) {
  const prefix = phase.basePath
  const origin = `http://127.0.0.1:${port}`
  const homeUrl = `${origin}${prefix}/`
  const tableUrl = `${origin}${prefix}/table`

  const home = await fetchBody(homeUrl)

  check(
    `${phase.id}: home ${prefix || '/'} responds 200`,
    home.status === 200,
    `status=${home.status}`
  )

  const table = await fetchBody(tableUrl)

  check(
    `${phase.id}: /table ${prefix || ''}/table responds 200`,
    table.status === 200,
    `status=${table.status}`
  )

  const homeAssets = extractHtmlAssetUrls(home.body, prefix)
  const tableAssets = extractHtmlAssetUrls(table.body, prefix)
  const assetUrls = Array.from(new Set([...homeAssets, ...tableAssets]))

  check(
    `${phase.id}: HTML references scripts/styles/fonts under the ${
      prefix ? `'${prefix}' prefix` : 'site root'
    }`,
    assetUrls.some(url => url.includes('/chunks/pages/index-')) &&
      assetUrls.some(url => url.includes('/chunks/pages/table-')),
    assetUrls.join('\n  ')
  )

  const scriptUrls = assetUrls.filter(url => url.endsWith('.js'))
  const fontUrls = assetUrls.filter(url =>
    /\.(woff2?|ttf|otf|eot)(\?|$)/.test(url)
  )

  const assetBodies = new Map()
  const cssExtraUrls = new Set()

  for (const urlPath of assetUrls) {
    const url = `${origin}${urlPath}`
    const response = await fetchBody(url)

    check(
      `${phase.id}: asset ${urlPath} is served (${response.status})`,
      response.status === 200,
      `status=${response.status}`
    )

    if (urlPath.endsWith('.js') || urlPath.endsWith('.css')) {
      assetBodies.set(urlPath, response.body)
    }

    if (urlPath.endsWith('.css') && response.status === 200) {
      extractCssUrls(response.body, url).forEach(cssUrl =>
        cssExtraUrls.add(cssUrl)
      )
    }
  }

  // Fonts referenced from inside the CSS (including hashed media fonts from
  // transpiled UI libraries) must also be served.
  for (const fontPath of cssExtraUrls) {
    if (/\.map$/.test(fontPath)) {
      continue
    }

    const response = await fetchBody(`${origin}${fontPath}`)

    check(
      `${phase.id}: CSS-referenced font/asset ${fontPath} is served`,
      response.status === 200,
      `status=${response.status}`
    )
  }

  check(
    `${phase.id}: font preloads are present (ProximaNova woff2)`,
    fontUrls.some(url => url.includes('ProximaNova-Regular.woff2')) &&
      fontUrls.some(url => url.includes('ProximaNova-Semibold.woff2')),
    fontUrls.join(', ')
  )

  let hasMapReference = false
  let mapAddressSample = ''

  for (const [urlPath, body] of assetBodies) {
    if (/sourceMappingURL/i.test(body)) {
      hasMapReference = true
      mapAddressSample = urlPath
    }

    const mapAddress = /\/_next\/static\/[^\s"'()]+?\.map/g.exec(body)

    if (mapAddress) {
      hasMapReference = true
      mapAddressSample = `${urlPath} -> ${mapAddress[0]}`
    }

    if (/sourceMappingURL=data:/i.test(body)) {
      hasMapReference = true
      mapAddressSample = `${urlPath} -> inline data map`
    }
  }

  check(
    `${phase.id}: delivered JS/CSS contain no source-map references or map addresses`,
    !hasMapReference,
    mapAddressSample
  )

  // The maps are gone from disk; the corresponding URLs must now 404 even
  // though the script itself is served.
  let mapStillServed = false
  const mapProbeFailures = []

  for (const scriptPath of scriptUrls) {
    if (!scriptPath.includes('/chunks/')) {
      continue
    }

    const mapResponse = await fetchBody(`${origin}${scriptPath}.map`)

    if (mapResponse.status !== 404) {
      mapStillServed = true
      mapProbeFailures.push(`${scriptPath}.map -> ${mapResponse.status}`)
    }
  }

  check(
    `${phase.id}: guessed .map URLs for delivered chunks return 404`,
    !mapStillServed,
    mapProbeFailures.join(', ')
  )

  // Live API route smoke test (also exercises the Node server runtime).
  try {
    const health = await fetchBody(`${origin}${prefix}/api/healthcheck`)
    let parsed = null

    try {
      parsed = JSON.parse(health.body)
    } catch {
      // non-JSON
    }

    check(
      `${phase.id}: ${
        prefix || ''
      }/api/healthcheck responds with the healthcheck JSON`,
      health.status === 200 &&
        parsed &&
        typeof parsed.service_status === 'string' &&
        Array.isArray(parsed.checks),
      `status=${health.status} body=${health.body.slice(0, 200)}`
    )
  } catch (error) {
    check(`${phase.id}: /api/healthcheck request`, false, error.message)
  }

  return {
    homeAssets,
    tableAssets,
    assetUrls,
    scriptUrls,
    assetBodies,
    home,
    table
  }
}

async function checkUploads(phase, receiver, site) {
  // Each multipart POST carries one file part whose Content-Disposition
  // filename is the basename, plus a `name` form field with the logical
  // Sentry artifact name (the basePath-aware url-prefixed path).
  const allArtifacts = receiver.uploads.flatMap(upload =>
    upload.files.map(file => ({
      filename: file.filename,
      data: file.data,
      contentType: file.contentType,
      logicalName:
        upload.fields && upload.fields.name
          ? upload.fields.name
          : file.filename,
      release: upload.release
    }))
  )
  const capturedMaps = allArtifacts.filter(
    artifact =>
      (artifact.logicalName || '').endsWith('.map') ||
      (artifact.filename || '').endsWith('.map')
  )

  check(
    `${phase.id}: local Sentry receiver received source-map uploads`,
    receiver.uploads.length > 0 && capturedMaps.length >= 5,
    `upload requests=${receiver.uploads.length}, map parts=${capturedMaps.length}`
  )

  const serverArtifacts = allArtifacts.filter(artifact => {
    const name = normalizeArtifactName(artifact.logicalName)

    return (
      /(^|\/)server\//.test(name) ||
      /middleware/i.test(name) ||
      /healthcheck/i.test(name) ||
      /\.next[\\/]server/.test(name)
    )
  })

  check(
    `${phase.id}: receiver got NO server-only scripts or maps`,
    serverArtifacts.length === 0,
    serverArtifacts.map(artifact => artifact.logicalName).join(', ')
  )

  const outsideChunks = allArtifacts.filter(
    artifact =>
      !normalizeArtifactName(artifact.logicalName).includes('static/chunks/')
  )

  check(
    `${phase.id}: every uploaded artifact belongs to .next/static/chunks`,
    outsideChunks.length === 0,
    outsideChunks.map(artifact => artifact.logicalName).join(', ')
  )

  if (phase.basePath === PREFIX) {
    const prefixed = allArtifacts.some(artifact =>
      (artifact.logicalName || '').includes(`${PREFIX}/_next/static/chunks/`)
    )

    check(
      `${phase.id}: uploaded artifact names carry the new ${PREFIX} prefix`,
      prefixed,
      allArtifacts
        .map(artifact => artifact.logicalName)
        .slice(0, 8)
        .join('\n  ')
    )
  } else {
    const leakedPrefix = allArtifacts.some(artifact =>
      (artifact.logicalName || '').includes(`${PREFIX}/`)
    )

    check(
      `${phase.id}: root build artifacts do not carry the ${PREFIX} prefix`,
      !leakedPrefix,
      allArtifacts
        .map(artifact => artifact.logicalName)
        .filter(name => name.includes(PREFIX))
        .join(', ')
    )
  }

  // Symbolicate the two page scripts and representative shared chunks using
  // exactly the maps the receiver captured for this build, matched to the
  // actual delivered script URLs.
  const pageTargets = [
    {
      label: 'home page script',
      matcher: url => url.includes('/chunks/pages/index-'),
      sourceSuffix: 'pages/index.tsx'
    },
    {
      label: 'table page script',
      matcher: url => url.includes('/chunks/pages/table-'),
      sourceSuffix: 'pages/table.tsx'
    }
  ]

  for (const target of pageTargets) {
    const scriptUrlPath = site.scriptUrls.find(target.matcher)

    check(
      `${phase.id}: delivered ${target.label} URL exists`,
      Boolean(scriptUrlPath),
      target.label
    )

    if (!scriptUrlPath) {
      continue
    }

    const captured = findMapForScript(capturedMaps, scriptUrlPath)

    check(
      `${phase.id}: receiver holds the map for delivered ${path.basename(
        scriptUrlPath
      )}`,
      Boolean(captured),
      `looked for ${path.basename(scriptUrlPath)} among ${capturedMaps.map(m =>
        path.basename(m.filename || '')
      )}`
    )

    if (!captured) {
      continue
    }

    let mapJson

    try {
      mapJson = JSON.parse(captured.data.toString('utf8'))
    } catch (error) {
      check(
        `${phase.id}: captured map is valid JSON for ${target.label}`,
        false,
        error.message
      )
      continue
    }

    const consumer = createSourceMapConsumer(mapJson)
    const repoMappings = consumer.mappingsForSource(target.sourceSuffix)

    check(
      `${phase.id}: captured ${target.label} map resolves generated positions to ${target.sourceSuffix}`,
      repoMappings.length > 0,
      `mappings=${repoMappings.length}`
    )

    // Pick a mapping and resolve it the same way a symbolicator would from the
    // delivered script address + generated line/column.
    const sample = repoMappings[Math.floor(repoMappings.length / 2)]
    const resolved = consumer.originalPositionFor({
      line: sample.generatedLine,
      column: sample.generatedColumn
    })

    const scriptBody = site.assetBodies.get(scriptUrlPath) || ''
    const generatedLineText =
      scriptBody.split('\n')[sample.generatedLine - 1] || ''

    check(
      `${phase.id}: ${target.label} generated position (${sample.generatedLine}:${sample.generatedColumn}) maps to exact repo location`,
      resolved.source &&
        normalizeSource(resolved.source).endsWith(target.sourceSuffix) &&
        resolved.line === sample.originalLine &&
        resolved.column === sample.originalColumn &&
        generatedLineText.length >= sample.generatedColumn,
      JSON.stringify({ sample, resolved })
    )

    const repoFile = path.join(
      ROOT,
      normalizeSource(resolved.source || target.sourceSuffix)
    )
    const repoLines = fs.readFileSync(repoFile, 'utf8').split('\n')
    const repoLine = repoLines[(resolved.line || 1) - 1] || ''

    check(
      `${phase.id}: resolved ${target.label} source line ${resolved.line} exists in the repository`,
      Boolean(repoLine.trim()),
      `${normalizeSource(resolved.source || '')}:${resolved.line} -> ${repoLine
        .trim()
        .slice(0, 120)}`
    )
  }

  // Common/shared scripts referenced by both pages must also be covered.
  const commonScriptPaths = site.scriptUrls.filter(
    url => url.includes('/chunks/pages/_app-') || /\/chunks\/\d+[.-]/.test(url)
  )

  let commonResolved = 0
  const commonFailures = []

  for (const scriptUrlPath of commonScriptPaths) {
    const captured = findMapForScript(capturedMaps, scriptUrlPath)

    if (!captured) {
      continue
    }

    let mapJson

    try {
      mapJson = JSON.parse(captured.data.toString('utf8'))
    } catch {
      continue
    }

    const consumer = createSourceMapConsumer(mapJson)
    const repoMapping = consumer.mappings.find(mapping => {
      const source = normalizeSource(mapping.source || '')

      return /^(pages|components|lib|styles)\//.test(source)
    })

    if (repoMapping) {
      const resolved = consumer.originalPositionFor({
        line: repoMapping.generatedLine,
        column: repoMapping.generatedColumn
      })

      if (
        resolved.source &&
        /^(pages|components|lib|styles)\//.test(
          normalizeSource(resolved.source)
        ) &&
        resolved.line === repoMapping.originalLine
      ) {
        commonResolved += 1
      } else {
        commonFailures.push(
          `${path.basename(scriptUrlPath)} -> ${JSON.stringify(resolved)}`
        )
      }
    }
  }

  check(
    `${phase.id}: shared/common chunks resolve to repository sources via receiver maps`,
    commonResolved >= 1 && commonFailures.length === 0,
    `resolved=${commonResolved}, failures=${commonFailures.join('; ')}`
  )
}

async function runPhase(phase) {
  console.log(`\n########## PHASE ${phase.id} ##########`)

  let receiver = null
  let server = null

  try {
    if (phase.upload) {
      receiver = await startLocalSentryReceiver()
      console.log(`Local Sentry receiver listening on ${receiver.baseUrl}`)
    }

    await runBuild(phase, receiver)
    checkBuildArtifacts(phase)
    checkServerHealthcheckMap(phase)

    const port = await getFreePort()

    server = startServer(phase, port)
    const ready = await waitForServer(port, phase.basePath)

    check(`${phase.id}: yarn start server became ready on port ${port}`, ready)

    if (ready) {
      const site = await checkSite(phase, port)

      if (phase.upload && receiver) {
        await checkUploads(phase, receiver, site)
      }
    }
  } catch (error) {
    check(
      `${phase.id}: phase executed without unexpected error`,
      false,
      error.stack || error.message
    )
  } finally {
    if (server) {
      await server.stop()
    }

    if (receiver) {
      await receiver.close()
    }
  }
}

async function main() {
  const only = process.env.PHASES
    ? process.env.PHASES.split(',')
        .map(part => part.trim())
        .filter(Boolean)
    : null
  const phases = only ? PHASES.filter(phase => only.includes(phase.id)) : PHASES

  if (phases.length === 0) {
    throw new Error(`No matching phases for PHASES=${process.env.PHASES}`)
  }

  fs.mkdirSync(REGRESSION_LOG_DIR, { recursive: true })

  for (const phase of phases) {
    await runPhase(phase)
  }

  console.log('\n========== REGRESSION SUMMARY ==========')
  console.log(
    `Checks: ${results.length - failures.length} passed, ${
      failures.length
    } failed`
  )

  if (failures.length > 0) {
    console.error('\nFailed checks:')
    failures.forEach(({ name, detail }) => {
      console.error(` - ${name}${detail ? `\n   ${detail}` : ''}`)
    })
    process.exitCode = 1
  } else {
    console.log('All source-map security regression checks passed.')
  }
}

main().catch(error => {
  console.error(error)
  process.exit(1)
})
