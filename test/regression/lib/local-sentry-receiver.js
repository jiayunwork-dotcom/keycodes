/* eslint-disable no-console */
'use strict'

/**
 * A tiny local receiver implementing just enough of the Sentry HTTP API for
 * `@sentry/webpack-plugin` / `sentry-cli` 1.x source-map uploads:
 *
 *   POST /api/0/projects/:org/:project/releases/          (create release)
 *   POST /api/0/projects/:org/:project/releases/:rel/files/ (multipart upload)
 *   POST /api/0/projects/:org/:project/releases/:rel/finalize/
 *
 * Every request is recorded and every multipart file part from the files
 * endpoint is captured so regression tests can assert which artifacts the
 * build uploaded and symbolicate positions with the exact maps received for
 * that build.
 */

const crypto = require('crypto')
const http = require('http')

/**
 * Minimal multipart/form-data parser. Returns parts as
 * `{ name, filename, contentType, data }`.
 *
 * @param {Buffer} body
 * @param {string} contentType
 * @returns {Array<{ name: string, filename?: string, contentType?: string, data: Buffer }>}
 */
function parseMultipart(body, contentType) {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(
    contentType || ''
  )

  if (!boundaryMatch) {
    return []
  }

  const boundary = boundaryMatch[1] || boundaryMatch[2]
  const delimiter = Buffer.from(`--${boundary}`)
  const parts = []

  let start = body.indexOf(delimiter)

  while (start !== -1) {
    const partStart = start + delimiter.length
    const nextBoundary = body.indexOf(delimiter, partStart)

    if (nextBoundary === -1) {
      break
    }

    // The segment between two boundaries starts with CRLF and ends with CRLF.
    let segment = body.subarray(partStart, nextBoundary)

    if (segment.subarray(0, 2).equals(Buffer.from('\r\n'))) {
      segment = segment.subarray(2)
    }

    if (segment.subarray(segment.length - 2).equals(Buffer.from('\r\n'))) {
      segment = segment.subarray(0, segment.length - 2)
    }

    const headerSeparator = segment.indexOf(Buffer.from('\r\n\r\n'))

    if (headerSeparator !== -1) {
      const headerBlock = segment.subarray(0, headerSeparator).toString('utf8')
      const data = segment.subarray(headerSeparator + 4)
      const headers = {}

      headerBlock.split('\r\n').forEach(line => {
        const colon = line.indexOf(':')

        if (colon !== -1) {
          headers[line.slice(0, colon).trim().toLowerCase()] = line
            .slice(colon + 1)
            .trim()
        }
      })

      const disposition = headers['content-disposition'] || ''
      const nameMatch = /name="([^"]*)"/i.exec(disposition)
      const filenameMatch = /filename="([^"]*)"/i.exec(disposition)
      const contentTypeMatch = /content-type:\s*(.+)/i.exec(
        headerBlock.replace(/\r\n/g, '\n')
      )
      // Prefer the header parsed above for content type.
      const contentTypeHeader =
        Object.keys(headers).find(key => key === 'content-type') &&
        headers['content-type'].split(';')[0].trim()

      parts.push({
        name: nameMatch ? nameMatch[1] : '',
        filename: filenameMatch ? filenameMatch[1] : undefined,
        contentType:
          contentTypeHeader ||
          (contentTypeMatch ? contentTypeMatch[1].trim() : undefined),
        data: Buffer.from(data)
      })
    }

    start = nextBoundary
  }

  return parts
}

/**
 * Build a Sentry API-shaped Release JSON object. sentry-cli deserializes the
 * create/finalize responses and requires at least the `version` field.
 *
 * @param {string|null} release
 * @returns {Record<string, unknown>}
 */
function releasePayload(release) {
  const version = release || 'local-regression-release'
  const now = new Date().toISOString()

  return {
    id: `local-release-${version}`,
    version,
    shortVersion: version,
    ref: null,
    url: null,
    dateCreated: now,
    dateReleased: now,
    dateStarted: now,
    lastCommit: null,
    authors: [],
    projects: [{ id: '1', name: 'keycode', slug: 'keycode' }],
    deployCount: 0,
    commitCount: 0
  }
}

/**
 * Start the receiver on an ephemeral loopback port.
 *
 * @returns {Promise<{ server: http.Server, port: number, requests: Array, uploads: Array, close: () => Promise<void> }>}
 */
function startLocalSentryReceiver() {
  const requests = []
  const uploads = []

  const sendJson = (res, statusCode, payload) => {
    res.writeHead(statusCode, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(payload))
  }

  const server = http.createServer((req, res) => {
    const chunks = []

    req.on('data', chunk => chunks.push(chunk))

    req.on('end', () => {
      const body = Buffer.concat(chunks)
      const requestRecord = {
        method: req.method,
        url: req.url,
        headers: req.headers,
        body
      }

      requests.push(requestRecord)

      const url = req.url || ''
      // Strip query string for route matching.
      const pathname = url.split('?')[0]
      let requestBodyJson = null

      try {
        requestBodyJson =
          body.length > 0 ? JSON.parse(body.toString('utf8')) : null
      } catch {
        // multipart / non-JSON body
      }

      const isFilesUpload =
        req.method === 'POST' && /\/releases\/[^/]+\/files\/?$/.test(pathname)
      const isFilesList =
        req.method === 'GET' && /\/releases\/[^/]+\/files\/?$/.test(pathname)
      const releaseMatch = /\/releases\/([^/]+)/.exec(pathname)
      const orgProjectMatch = /\/projects\/([^/]+)\/([^/]+)/.exec(pathname)
      const release = releaseMatch ? decodeURIComponent(releaseMatch[1]) : null

      if (isFilesUpload) {
        const parts = parseMultipart(body, req.headers['content-type'] || '')
        const files = parts
          .filter(part => part.filename !== undefined)
          .map(part => ({
            field: part.name,
            filename: part.filename,
            contentType: part.contentType,
            data: part.data
          }))
        const fields = {}

        parts
          .filter(part => part.filename === undefined)
          .forEach(part => {
            fields[part.name] = part.data.toString('utf8')
          })

        uploads.push({
          release,
          org: orgProjectMatch ? orgProjectMatch[1] : null,
          project: orgProjectMatch ? orgProjectMatch[2] : null,
          url,
          fields,
          files
        })

        const artifactNames = files
          .map(file => fields.name || file.filename || '<unnamed>')
          .join(', ')

        console.log(
          `[sentry-receiver] ${req.method} ${url} -> ${files.length} file part(s): ${artifactNames}`
        )

        // sentry-cli deserializes the response as a single Sentry Artifact
        // (`{ id, sha1: string, name: string, size: u64, dist, headers }`).
        const file = files[0]
        const artifactName =
          fields.name || (file && file.filename) || 'artifact'
        const sha1 = file
          ? crypto.createHash('sha1').update(file.data).digest('hex')
          : crypto.createHash('sha1').update(body).digest('hex')

        sendJson(res, 201, {
          id: `local-artifact-${uploads.length}`,
          sha1,
          name: artifactName,
          size: file ? file.data.length : body.length,
          dist: fields.dist || null,
          headers: {}
        })

        return
      }

      // sentry-cli lists existing release files (with ?cursor= pagination)
      // before/around the upload; an empty sequence is the correct answer.
      if (isFilesList) {
        console.log(`[sentry-receiver] ${req.method} ${url} -> [] (file list)`)
        sendJson(res, 200, [])

        return
      }

      const isReleaseCreate =
        req.method === 'POST' &&
        /\/projects\/[^/]+\/[^/]+\/releases\/?$/.test(pathname)
      const isReleaseFinalize =
        req.method === 'POST' &&
        /\/releases\/[^/]+\/finalize\/?$/.test(pathname)
      const isReleaseUpdate =
        req.method === 'PUT' &&
        /\/projects\/[^/]+\/[^/]+\/releases\/[^/]+\/?$/.test(pathname)
      const isReleaseGet =
        req.method === 'GET' &&
        /\/projects\/[^/]+\/[^/]+\/releases\/[^/]+\/?$/.test(pathname)
      const isChunkUploadOptions =
        req.method === 'GET' &&
        /\/organizations\/[^/]+\/chunk-upload\/?$/.test(pathname)

      // The local receiver implements the legacy multipart release-files
      // endpoint only. Answer 404 to the chunk-upload capability probe so
      // sentry-cli falls back to the legacy files upload.
      if (isChunkUploadOptions) {
        console.log(
          `[sentry-receiver] ${req.method} ${url} -> 404 (chunk upload unsupported)`
        )

        sendJson(res, 404, {
          detail: 'chunk upload is not supported by this local receiver'
        })

        return
      }

      if (
        isReleaseCreate ||
        isReleaseFinalize ||
        isReleaseUpdate ||
        isReleaseGet
      ) {
        // The create URL has no release segment; echo the version from the
        // request body so sentry-cli addresses the same release afterwards.
        const responseVersion =
          (isReleaseCreate && requestBodyJson && requestBodyJson.version) ||
          release

        console.log(
          `[sentry-receiver] ${req.method} ${url} -> release payload for ${responseVersion}`
        )

        sendJson(
          res,
          isReleaseCreate ? 201 : 200,
          releasePayload(responseVersion)
        )

        return
      }

      console.log(`[sentry-receiver] ${req.method} ${url} -> 200 (mock)`)

      // Other Sentry API calls (project/org lookups) are acknowledged so
      // sentry-cli proceeds.
      sendJson(res, 200, {})
    })

    req.on('error', () => {
      res.writeHead(500)
      res.end()
    })
  })

  return new Promise((resolve, reject) => {
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()

      resolve({
        server,
        port: address.port,
        baseUrl: `http://127.0.0.1:${address.port}`,
        requests,
        uploads,
        close: () =>
          new Promise((resolve, reject) => {
            server.close(error => (error ? reject(error) : resolve()))
          })
      })
    })
  })
}

module.exports = {
  parseMultipart,
  startLocalSentryReceiver
}
