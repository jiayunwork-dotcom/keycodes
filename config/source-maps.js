'use strict'

/**
 * Source-map hardening for the Keycodes production build.
 *
 * The Sentry Next.js integration generates source maps for the client and
 * uploads the client ones to the configured Sentry receiver. The maps must not
 * remain in the publicly served `.next/static` directory: after the Sentry
 * webpack plugin has uploaded them (its work happens in the webpack
 * `afterEmit` hook), the cleanup plugin hooked into `done` removes every
 * `*.map` under `.next/static` and strips any `sourceMappingURL` reference
 * from the shipped JavaScript and CSS.
 *
 * Server bundles under `.next/server` keep their maps so Node diagnostics can
 * resolve server-generated locations (for example `/api/healthcheck`) back to
 * the repository. The Sentry upload plugin is disabled for server builds, so
 * those maps are neither served by `next start` nor uploaded.
 */

const fs = require('fs')
const path = require('path')

const MAP_EXTENSION = '.map'
const STRIPPABLE_ASSET_EXTENSIONS = new Set(['.js', '.css'])

// JS source-map comment: `//# sourceMappingURL=...` (also `//@`). The optional
// leading newline is consumed and re-inserted so a comment that was the final
// line of a minified bundle does not join the preceding statement.
const JS_SOURCE_MAP_COMMENT = /\r?\n?\/\/[#@][ \t]*sourceMappingURL=[^\r\n]*/g

// CSS source-map comment: `/*# sourceMappingURL=... */` (also `/*@`).
const CSS_SOURCE_MAP_COMMENT = /\/\*[#@][ \t]*sourceMappingURL=[\s\S]*?\*\//g

/**
 * Remove source-map references from the contents of a shipped JS/CSS asset.
 *
 * @param {string} content File contents
 * @param {string} fileName File name (used to pick the comment syntax)
 * @returns {{ content: string, removed: number }}
 */
const stripSourceMapReferences = (content, fileName) => {
  const extension = path.extname(fileName).toLowerCase()
  const pattern =
    extension === '.css' ? CSS_SOURCE_MAP_COMMENT : JS_SOURCE_MAP_COMMENT

  let removed = 0
  const stripped = content.replace(pattern, match => {
    removed += 1

    if (extension !== '.css') {
      if (match.startsWith('\r\n')) {
        return '\r\n'
      }
      if (match.startsWith('\n') || match.startsWith('\r')) {
        return '\n'
      }
    }

    return ''
  })

  return { content: stripped, removed }
}

/**
 * Recursively list every file under `rootDir`.
 *
 * @param {string} rootDir
 * @returns {string[]}
 */
const listFilesRecursive = rootDir => {
  const files = []
  const stack = [rootDir]

  while (stack.length > 0) {
    const current = stack.pop()
    let entries

    try {
      entries = fs.readdirSync(current, { withFileTypes: true })
    } catch {
      continue
    }

    entries.forEach(entry => {
      const fullPath = path.join(current, entry.name)

      if (entry.isDirectory()) {
        stack.push(fullPath)
      } else if (entry.isFile()) {
        files.push(fullPath)
      }
    })
  }

  return files
}

/**
 * Delete all `*.map` files from a public static directory and strip
 * source-map references from the remaining JS/CSS assets.
 *
 * This only touches `staticDir` (normally `.next/static`); server maps living
 * in `.next/server` are intentionally left untouched.
 *
 * @param {string} staticDir Absolute or project-relative path to the static dir
 * @param {{ logger?: Pick<Console, 'info'|'warn'> }} [options]
 * @returns {{ staticDir: string, removedMaps: string[], strippedReferences: number, rewrittenAssets: string[], scannedAssets: number }}
 */
const removePublicSourceMaps = (staticDir, options = {}) => {
  const { logger = console } = options
  const resolvedStaticDir = path.resolve(staticDir)
  const summary = {
    staticDir: resolvedStaticDir,
    removedMaps: [],
    strippedReferences: 0,
    rewrittenAssets: [],
    scannedAssets: 0
  }

  if (!fs.existsSync(resolvedStaticDir)) {
    return summary
  }

  const stats = fs.statSync(resolvedStaticDir)

  if (!stats.isDirectory()) {
    throw new Error(
      `Source-map cleanup target is not a directory: ${resolvedStaticDir}`
    )
  }

  listFilesRecursive(resolvedStaticDir).forEach(file => {
    const relativePath = path.relative(resolvedStaticDir, file)

    // Defensive guard: never operate outside the target directory.
    if (relativePath.startsWith('..') || path.isAbsolute(relativePath)) {
      return
    }

    const extension = path.extname(file).toLowerCase()

    if (extension === MAP_EXTENSION) {
      fs.rmSync(file, { force: true })
      summary.removedMaps.push(relativePath)

      return
    }

    if (STRIPPABLE_ASSET_EXTENSIONS.has(extension)) {
      summary.scannedAssets += 1

      const original = fs.readFileSync(file, 'utf8')
      const { content, removed } = stripSourceMapReferences(original, file)

      if (removed > 0) {
        fs.writeFileSync(file, content)
        summary.strippedReferences += removed
        summary.rewrittenAssets.push(relativePath)
      }
    }
  })

  if (summary.removedMaps.length > 0 && typeof logger.info === 'function') {
    logger.info(
      `[source-maps] Removed ${summary.removedMaps.length} source map(s) from the public static directory`
    )
  }

  return summary
}

/**
 * Webpack plugin that runs the public source-map cleanup after the whole
 * compilation (and therefore after the Sentry plugin's `afterEmit` upload)
 * has finished.
 *
 * @param {{ projectDir?: string, distDir?: string, logger?: Pick<Console, 'info'|'warn'> }} [options]
 */
const createPublicSourceMapCleanupPlugin = (options = {}) => {
  const {
    projectDir = process.cwd(),
    distDir = '.next',
    logger = console
  } = options
  const staticDir = path.resolve(projectDir, distDir, 'static')

  return {
    name: 'KeycodesPublicSourceMapCleanup',
    apply(compiler) {
      compiler.hooks.done.tapAsync(
        'KeycodesPublicSourceMapCleanup',
        (_stats, callback) => {
          try {
            removePublicSourceMaps(staticDir, { logger })
            callback()
          } catch (error) {
            callback(error)
          }
        }
      )
    }
  }
}

/**
 * Parse a Java-properties-style Sentry configuration file (`sentry.properties`).
 *
 * @param {string} filePath
 * @returns {Record<string, string>}
 */
const parsePropertiesFile = filePath => {
  const properties = {}
  let content

  try {
    content = fs.readFileSync(filePath, 'utf8')
  } catch {
    return properties
  }

  content.split(/\r?\n/).forEach(rawLine => {
    const line = rawLine.trim()

    if (!line || line.startsWith('#') || line.startsWith('!')) {
      return
    }

    const equalsIndex = line.indexOf('=')

    if (equalsIndex === -1) {
      return
    }

    const key = line.slice(0, equalsIndex).trim()
    const value = line.slice(equalsIndex + 1).trim()

    properties[key] = value
  })

  return properties
}

/**
 * Resolve the path of the Sentry properties file used by sentry-cli.
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {string} projectDir
 * @returns {string}
 */
const getSentryPropertiesPath = (
  env = process.env,
  projectDir = process.cwd()
) => {
  if (env.SENTRY_PROPERTIES) {
    return path.resolve(projectDir, env.SENTRY_PROPERTIES)
  }

  return path.join(projectDir, 'sentry.properties')
}

/**
 * Decide whether a build has enough Sentry upload configuration to perform a
 * real source-map upload. Explicit environment configuration (used by local
 * receivers and CI), a token in `sentry.properties`, or a custom
 * `defaults.url` in `sentry.properties` (for example a local receiver) counts
 * as configured.
 *
 * `NEXT_PUBLIC_SENTRY_DSN` is intentionally ignored: it configures the
 * browser/server runtime SDK, not the build-time source-map upload.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [projectDir]
 * @returns {boolean}
 */
const isSentryUploadConfigured = (
  env = process.env,
  projectDir = process.cwd()
) => {
  if (env.SENTRY_AUTH_TOKEN || env.SENTRY_API_KEY || env.SENTRY_URL) {
    return true
  }

  const properties = parsePropertiesFile(
    getSentryPropertiesPath(env, projectDir)
  )

  if (properties['auth.token'] || properties['auth.api_key']) {
    return true
  }

  // A properties file pointing at anything other than the public Sentry SaaS
  // (e.g. `defaults.url=http://127.0.0.1:PORT/` for a local receiver) means
  // an upload target has been configured.
  const defaultUrl = (properties['defaults.url'] || '').trim()

  return Boolean(defaultUrl) && !/^https:\/\/sentry\.io\/?$/i.test(defaultUrl)
}

/**
 * Build the Sentry webpack plugin mode for the current environment. When no
 * upload settings are present the plugin runs in dry-run mode: it never spawns
 * `sentry-cli` and never sends build diagnostics over the network.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [projectDir]
 * @returns {{ uploadConfigured: boolean, dryRun: boolean }}
 */
const resolveSentryBuildOptions = (
  env = process.env,
  projectDir = process.cwd()
) => {
  const uploadConfigured = isSentryUploadConfigured(env, projectDir)

  return {
    uploadConfigured,
    dryRun: !uploadConfigured
  }
}

module.exports = {
  JS_SOURCE_MAP_COMMENT,
  CSS_SOURCE_MAP_COMMENT,
  stripSourceMapReferences,
  listFilesRecursive,
  removePublicSourceMaps,
  createPublicSourceMapCleanupPlugin,
  parsePropertiesFile,
  getSentryPropertiesPath,
  isSentryUploadConfigured,
  resolveSentryBuildOptions
}
