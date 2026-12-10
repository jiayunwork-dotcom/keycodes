const path = require('path')

const { withSentryConfig } = require('@sentry/nextjs')
const nextTranspileModules = require('next-transpile-modules')

const {
  createPublicSourceMapCleanupPlugin,
  resolveSentryBuildOptions
} = require('./config/source-maps')

const modulesToTranspile = [
  '@toptal/picasso',
  '@toptal/picasso-provider',
  '@toptal/utilities-ui-library'
]

// Build-time source-map upload configuration. Without upload settings the
// Sentry plugin runs in dry-run mode, so no build diagnostics leave the
// machine. The runtime DSN (NEXT_PUBLIC_SENTRY_DSN) is not an upload setting.
const { dryRun: sentryDryRun } = resolveSentryBuildOptions(
  process.env,
  __dirname
)

// NOTE: do not override `include`/`ignore` here. @sentry/nextjs derives
// target-scoped upload includes per webpack build: the client build uploads
// only `.next/static/chunks` (with a basePath-aware `urlPrefix`), while the
// server build uses `.next/server/pages` and `.next/server/chunks`. The
// `sentry.disableServerWebpackPlugin` option below switches the server upload
// off entirely so server-only scripts and maps never reach Sentry.
const sentryWebpackPluginOptions = {
  silent: process.env.NODE_ENV !== 'production',
  configFile: 'sentry.properties',
  dryRun: sentryDryRun
}

if (process.env.NODE_ENV === 'development') {
  const mock = require('mock-require')

  // `mock-require` package needs it :(
  modulesToTranspile.push('date-fns')

  const QUILL_MOCK_PATH = path.join(__dirname, '/lib/patched-quill')

  mock('quill', QUILL_MOCK_PATH)
  mock('quill-delta', QUILL_MOCK_PATH)
  mock('quill-paste-smart', QUILL_MOCK_PATH)
}

const withTM = nextTranspileModules(modulesToTranspile)

const transformClassNamesToCamelCase = config => {
  const rules = config.module.rules
    .find(rule => typeof rule.oneOf === 'object')
    .oneOf.filter(rule => Array.isArray(rule.use))

  rules.forEach(rule => {
    rule.use.forEach(moduleLoader => {
      if (
        typeof moduleLoader === 'object' &&
        moduleLoader.loader.includes('css-loader') &&
        typeof moduleLoader.options.modules === 'object'
      ) {
        moduleLoader.options = {
          ...moduleLoader.options,
          modules: {
            ...moduleLoader.options.modules,
            exportLocalsConvention: 'camelCase'
          }
        }
      }
    })
  })
}

const noindexEnabled =
  typeof process.env.NEXT_PUBLIC_SEARCH_INDEXING === 'undefined'

const buildHeaders = async () => {
  const headers = []

  if (noindexEnabled) {
    headers.push({
      source: '/:path*',
      headers: [
        {
          key: 'X-Robots-Tag',
          value: 'noindex, nofollow, nosnippet, noarchive'
        }
      ]
    })
  }

  return headers
}

const nextConfig = {
  swcMinify: true,
  basePath: process.env.NEXT_PUBLIC_BASE_PATH || '',
  sassOptions: {
    includePaths: [path.join(__dirname, 'styles')], // this is to use `@import 'base.scss';` in scss files
    additionalData: `$basePath: "${process.env.NEXT_PUBLIC_BASE_PATH || ''}";`
  },
  sentry: {
    // Client bundles get `hidden-source-map`: maps are generated for the
    // scoped client upload but no `sourceMappingURL` comment is appended.
    // The cleanup plugin removes the map files from `.next/static` after the
    // upload, so visitors can neither download the maps nor find references
    // to them in the shipped JS/CSS.
    hideSourceMaps: true,
    // Upload source maps for the client build only. Server (Node) and edge
    // (middleware) bundles keep their maps on disk under `.next/server` for
    // Node diagnostics but are never uploaded to Sentry.
    disableServerWebpackPlugin: true,
    // Upload maps for every client chunk, not only `static/chunks/pages`:
    // the home and /table pages each have their own page chunk and share
    // common chunks that contain repository code. Vendor runtimes
    // (framework/main/polyfills/webpack) stay excluded by the plugin defaults.
    widenClientFileUpload: true
  },
  env: {
    noindexEnabled
  },
  webpack: (config, buildContext) => {
    transformClassNamesToCamelCase(config)

    const {
      isServer,
      dev,
      nextRuntime,
      dir: projectDir,
      config: nextResolvedConfig
    } = buildContext || {}
    const distDir =
      (nextResolvedConfig && nextResolvedConfig.distDir) || '.next'

    if (!dev && isServer && nextRuntime !== 'edge') {
      // Next.js defaults production Node-server builds to `devtool: false`.
      // Keep full source maps next to the server bundles so Node diagnostics
      // (e.g. `node --enable-source-maps` or a source-map lookup against
      // `.next/server/pages/api/healthcheck.js.map`) resolve server-generated
      // locations back to the exact repository file and line/column. These
      // maps live outside `.next/static` and are never served by `next start`.
      config.devtool = 'source-map'
    }

    if (!isServer) {
      config.plugins = config.plugins || []
      config.plugins.push(
        createPublicSourceMapCleanupPlugin({
          projectDir: projectDir || __dirname,
          distDir
        })
      )
    }

    return config
  },

  redirects: async () => {
    return [
      {
        source: '/for/:key',
        destination: '/:key',
        permanent: true
      },
      {
        source: '/%',
        destination: '/percent',
        permanent: true
      }
    ]
  },

  headers: buildHeaders
}

const moduleExports = () => {
  const plugins = [withTM] // add plugins here: [withTM, withSomethingElse]

  return plugins.reduce((config, next) => next(config), nextConfig)
}

module.exports = withSentryConfig(moduleExports, sentryWebpackPluginOptions)
