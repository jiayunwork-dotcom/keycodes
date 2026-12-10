/* eslint-disable @typescript-eslint/no-explicit-any */
import fs from 'fs'
import os from 'os'
import path from 'path'

const sourceMaps = require('../../config/source-maps')

const nextConfigFactory = require('../../next.config.js') as (
  phase: string,
  defaults: Record<string, unknown>
) => any

const ROOT = path.resolve(__dirname, '..', '..')

describe('config/source-maps', () => {
  let tempRoot: string

  beforeEach(() => {
    tempRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), 'keycodes-source-maps-test-')
    )
  })

  afterEach(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  })

  describe('stripSourceMapReferences', () => {
    it('removes a trailing JavaScript sourceMappingURL comment while keeping the code', () => {
      const result = sourceMaps.stripSourceMapReferences(
        'var value = 1;\n//# sourceMappingURL=index-abc.js.map\n',
        'index-abc.js'
      )

      expect(result.removed).toBe(1)
      expect(result.content).not.toContain('sourceMappingURL')
      expect(result.content).toContain('var value = 1;')
    })

    it('removes a CSS sourceMappingURL block comment', () => {
      const result = sourceMaps.stripSourceMapReferences(
        'body { color: red; }/*# sourceMappingURL=table.css.map */',
        'table.css'
      )

      expect(result.removed).toBe(1)
      expect(result.content).toBe('body { color: red; }')
    })

    it('removes inline data-URI source maps from JavaScript', () => {
      const result = sourceMaps.stripSourceMapReferences(
        'console.log(1);//# sourceMappingURL=data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==',
        'chunk.js'
      )

      expect(result.removed).toBe(1)
      expect(result.content).not.toContain('sourceMappingURL')
      expect(result.content).not.toContain('data:application/json')
      expect(result.content).toContain('console.log(1);')
    })

    it('leaves assets without map references untouched', () => {
      const content = 'const answer = 42\n'
      const result = sourceMaps.stripSourceMapReferences(content, 'app.js')

      expect(result.removed).toBe(0)
      expect(result.content).toBe(content)
    })
  })

  describe('removePublicSourceMaps', () => {
    it('deletes public .map files, strips references, and leaves server maps alone', () => {
      const staticDir = path.join(tempRoot, '.next', 'static')
      const pagesDir = path.join(staticDir, 'chunks', 'pages')
      const cssDir = path.join(staticDir, 'css')
      const serverApiDir = path.join(
        tempRoot,
        '.next',
        'server',
        'pages',
        'api'
      )

      fs.mkdirSync(pagesDir, { recursive: true })
      fs.mkdirSync(cssDir, { recursive: true })
      fs.mkdirSync(serverApiDir, { recursive: true })

      fs.writeFileSync(
        path.join(pagesDir, 'index-abc.js.map'),
        JSON.stringify({
          version: 3,
          sources: ['pages/index.tsx'],
          mappings: ''
        })
      )

      fs.writeFileSync(
        path.join(pagesDir, 'index-abc.js'),
        'var home = true;\n//# sourceMappingURL=index-abc.js.map\n'
      )

      fs.writeFileSync(
        path.join(cssDir, 'table.css.map'),
        JSON.stringify({
          version: 3,
          sources: ['styles/pages/table.module.scss'],
          mappings: ''
        })
      )

      fs.writeFileSync(
        path.join(cssDir, 'table.css'),
        '.table { display: block; }/*# sourceMappingURL=table.css.map */'
      )

      fs.writeFileSync(
        path.join(staticDir, 'chunks', 'app.js'),
        'var shared = true;'
      )

      fs.writeFileSync(
        path.join(serverApiDir, 'healthcheck.js.map'),
        JSON.stringify({
          version: 3,
          sources: ['pages/api/healthcheck.ts'],
          mappings: ''
        })
      )

      const summary = sourceMaps.removePublicSourceMaps(staticDir, {
        logger: { info: jest.fn(), warn: jest.fn() }
      })

      expect(summary.removedMaps).toHaveLength(2)
      expect(summary.strippedReferences).toBe(2)
      expect(fs.existsSync(path.join(pagesDir, 'index-abc.js.map'))).toBe(false)
      expect(fs.existsSync(path.join(cssDir, 'table.css.map'))).toBe(false)
      expect(
        fs.readFileSync(path.join(pagesDir, 'index-abc.js'), 'utf8')
      ).not.toContain('sourceMappingURL')

      expect(
        fs.readFileSync(path.join(cssDir, 'table.css'), 'utf8')
      ).not.toContain('sourceMappingURL')

      expect(
        fs.readFileSync(path.join(staticDir, 'chunks', 'app.js'), 'utf8')
      ).toBe('var shared = true;')

      // Server maps are outside the public static directory and must survive.
      expect(fs.existsSync(path.join(serverApiDir, 'healthcheck.js.map'))).toBe(
        true
      )
    })

    it('is a no-op when the static directory does not exist', () => {
      const summary = sourceMaps.removePublicSourceMaps(
        path.join(tempRoot, 'missing', 'static')
      )

      expect(summary.removedMaps).toEqual([])
      expect(summary.strippedReferences).toBe(0)
    })
  })

  describe('createPublicSourceMapCleanupPlugin', () => {
    it('runs the cleanup in the webpack done hook after compilation', async () => {
      const staticDir = path.join(tempRoot, '.next', 'static')

      fs.mkdirSync(staticDir, { recursive: true })
      fs.writeFileSync(path.join(staticDir, 'chunk.js.map'), '{}')

      const doneTaps: Array<
        (stats: unknown, callback: (error?: Error) => void) => void
      > = []
      const fakeCompiler = {
        hooks: {
          done: {
            tapAsync: (_name: string, handler: any) => doneTaps.push(handler)
          }
        }
      }

      const plugin = sourceMaps.createPublicSourceMapCleanupPlugin({
        projectDir: tempRoot,
        distDir: '.next',
        logger: { info: jest.fn(), warn: jest.fn() }
      })

      expect(plugin.name).toBe('KeycodesPublicSourceMapCleanup')
      plugin.apply(fakeCompiler)
      expect(doneTaps).toHaveLength(1)

      await new Promise<void>((resolve, reject) => {
        doneTaps[0]({}, error => (error ? reject(error) : resolve()))
      })

      expect(fs.existsSync(path.join(staticDir, 'chunk.js.map'))).toBe(false)
    })
  })

  describe('Sentry upload configuration resolution', () => {
    it('defaults to dry-run when no upload settings are present', () => {
      const options = sourceMaps.resolveSentryBuildOptions({}, tempRoot)

      expect(options).toEqual({ uploadConfigured: false, dryRun: true })
      expect(sourceMaps.isSentryUploadConfigured({}, tempRoot)).toBe(false)
    })

    it('enables real upload when an auth token or explicit SENTRY_URL is set', () => {
      expect(
        sourceMaps.resolveSentryBuildOptions(
          { SENTRY_AUTH_TOKEN: 'token' },
          tempRoot
        )
      ).toEqual({ uploadConfigured: true, dryRun: false })

      expect(
        sourceMaps.resolveSentryBuildOptions(
          { SENTRY_URL: 'http://127.0.0.1:9' },
          tempRoot
        )
      ).toEqual({ uploadConfigured: true, dryRun: false })
    })

    it('enables upload when sentry.properties contains an auth.token', () => {
      fs.writeFileSync(
        path.join(tempRoot, 'sentry.properties'),
        [
          'defaults.url=http://127.0.0.1:9',
          'defaults.org=local',
          'defaults.project=keycode',
          'auth.token=local-token'
        ].join('\n')
      )

      expect(sourceMaps.isSentryUploadConfigured({}, tempRoot)).toBe(true)
      expect(
        sourceMaps.parsePropertiesFile(
          path.join(tempRoot, 'sentry.properties')
        )['auth.token']
      ).toBe('local-token')
    })

    it('enables upload when sentry.properties points at a local receiver URL without a token', () => {
      fs.writeFileSync(
        path.join(tempRoot, 'sentry.properties'),
        [
          'defaults.url=http://127.0.0.1:45678/',
          'defaults.org=local',
          'defaults.project=keycode'
        ].join('\n')
      )

      expect(sourceMaps.isSentryUploadConfigured({}, tempRoot)).toBe(true)
      expect(sourceMaps.resolveSentryBuildOptions({}, tempRoot).dryRun).toBe(
        false
      )
    })

    it('does not treat the committed sentry.io defaults as configured upload credentials', () => {
      const properties = sourceMaps.parsePropertiesFile(
        path.join(ROOT, 'sentry.properties')
      )

      expect(properties['defaults.url']).toBe('https://sentry.io/')
      expect(properties['auth.token']).toBeUndefined()
      expect(sourceMaps.isSentryUploadConfigured({}, ROOT)).toBe(false)
    })

    it('ignores NEXT_PUBLIC_SENTRY_DSN (runtime SDK config, not build upload config)', () => {
      expect(
        sourceMaps.resolveSentryBuildOptions(
          { NEXT_PUBLIC_SENTRY_DSN: 'https://xxx@yyy.ingest.sentry.io/zzz' },
          tempRoot
        )
      ).toEqual({ uploadConfigured: false, dryRun: true })
    })
  })
})

describe('next.config.js source-map wiring', () => {
  const baseWebpackConfig = (): any => ({
    module: { rules: [{ oneOf: [] }] },
    resolve: {},
    watchOptions: { ignored: [] },
    plugins: [] as any[]
  })

  const buildContext = (overrides: Record<string, unknown> = {}) => ({
    isServer: false,
    dev: false,
    dir: ROOT,
    buildId: 'regression-build-id',
    webpack: { version: '5.76.0' },
    config: { basePath: '', distDir: '.next', target: 'server' },
    defaultLoaders: {},
    ...overrides
  })

  it('configures the client build with hidden maps, the cleanup plugin and scoped chunk upload', () => {
    const config = nextConfigFactory('production', {})
    const webpackConfig = config.webpack(baseWebpackConfig(), buildContext())

    expect(webpackConfig.devtool).toBe('hidden-source-map')
    expect(
      webpackConfig.plugins.some(
        (plugin: any) => plugin.name === 'KeycodesPublicSourceMapCleanup'
      )
    ).toBe(true)

    const sentryPlugin = webpackConfig.plugins.find(
      (plugin: any) =>
        plugin.constructor && plugin.constructor.name === 'SentryCliPlugin'
    )

    expect(sentryPlugin).toBeDefined()
    // Jest runs without Sentry upload settings -> dry run, no network.
    expect(sentryPlugin.options.dryRun).toBe(true)
    expect(sentryPlugin.options.urlPrefix).toBe('~/_next')
    expect(sentryPlugin.options.include[0].paths).toContain(
      '.next/static/chunks'
    )

    expect(sentryPlugin.options.include[0].urlPrefix).toBe(
      '~/_next/static/chunks'
    )
  })

  it('uses the basePath-aware upload prefix for the /lab/keys build', () => {
    const config = nextConfigFactory('production', {})
    const webpackConfig = config.webpack(
      baseWebpackConfig(),
      buildContext({
        config: { basePath: '/lab/keys', distDir: '.next', target: 'server' }
      })
    )

    const sentryPlugin = webpackConfig.plugins.find(
      (plugin: any) =>
        plugin.constructor && plugin.constructor.name === 'SentryCliPlugin'
    )

    expect(sentryPlugin.options.urlPrefix).toBe('~/lab/keys/_next')
    expect(sentryPlugin.options.include[0].urlPrefix).toBe(
      '~/lab/keys/_next/static/chunks'
    )
  })

  it('keeps full source maps for the Node server but does not upload or clean them', () => {
    const config = nextConfigFactory('production', {})
    const webpackConfig = config.webpack(
      baseWebpackConfig(),
      buildContext({
        isServer: true,
        nextRuntime: 'nodejs',
        config: { basePath: '', distDir: '.next', target: 'server' }
      })
    )

    expect(webpackConfig.devtool).toBe('source-map')
    expect(
      webpackConfig.plugins.some(
        (plugin: any) =>
          plugin.constructor && plugin.constructor.name === 'SentryCliPlugin'
      )
    ).toBe(false)

    expect(
      webpackConfig.plugins.some(
        (plugin: any) => plugin.name === 'KeycodesPublicSourceMapCleanup'
      )
    ).toBe(false)
  })

  it('leaves edge/middleware devtool to Next and disables its upload plugin', () => {
    const incoming = baseWebpackConfig()

    incoming.devtool = 'source-map'

    const config = nextConfigFactory('production', {})
    const webpackConfig = config.webpack(
      incoming,
      buildContext({
        isServer: true,
        nextRuntime: 'edge',
        config: {
          basePath: '',
          distDir: '.next',
          target: 'experimental-serverless-trace'
        }
      })
    )

    expect(webpackConfig.devtool).toBe('source-map')
    expect(
      webpackConfig.plugins.some(
        (plugin: any) =>
          plugin.constructor && plugin.constructor.name === 'SentryCliPlugin'
      )
    ).toBe(false)
  })

  it('does not force production server devtool in development', () => {
    const incoming = baseWebpackConfig()

    incoming.devtool = 'eval-source-map'

    const config = nextConfigFactory('development', {})
    const webpackConfig = config.webpack(
      incoming,
      buildContext({
        isServer: true,
        dev: true,
        nextRuntime: 'nodejs'
      })
    )

    expect(webpackConfig.devtool).toBe('eval-source-map')
  })
})
