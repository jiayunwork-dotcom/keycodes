'use strict'

/**
 * Minimal Source Map v3 reader sufficient for the regression checks:
 * decode VLQ mappings and resolve generated (line, column) positions back to
 * original source files and 1-based lines / 0-based columns.
 *
 * This keeps the regression harness dependency-free (it only reads the maps
 * captured by the local Sentry receiver or the server maps shipped under
 * `.next/server`).
 */

const BASE64_ALPHABET =
  'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const BASE64_VALUE = new Map(
  Array.from(BASE64_ALPHABET, (character, index) => [character, index])
)

/**
 * Decode a single base64 VLQ value starting at `position` in `encoded`.
 *
 * @param {string} encoded
 * @param {number} position
 * @returns {{ value: number, next: number }}
 */
function decodeVlq(encoded, position) {
  let result = 0
  let shift = 0
  let continuation = true
  let current = position

  while (continuation) {
    const digit = BASE64_VALUE.get(encoded[current])

    if (digit === undefined) {
      throw new Error(
        `Invalid VLQ character at position ${current}: ${encoded[current]}`
      )
    }

    current += 1
    continuation = (digit & 32) !== 0
    result += (digit & 31) << shift
    shift += 5
  }

  const isNegative = (result & 1) === 1
  const magnitude = result >> 1

  return { value: isNegative ? -magnitude : magnitude, next: current }
}

/**
 * Build a queryable consumer from a parsed source map object.
 *
 * @param {{ version?: number, sources: string[], mappings: string }} map
 * @returns {{ mappings: Array, originalPositionFor: (query: { line: number, column: number }) => ({ source: string|null, line: number|null, column: number|null }), mappingsForSource: (suffix: string) => Array }}
 */
function createSourceMapConsumer(map) {
  if (!map || typeof map.mappings !== 'string' || !Array.isArray(map.sources)) {
    throw new Error('Not a valid source map (missing sources/mappings)')
  }

  const mappings = []
  let sourceIndex = 0
  let originalLine = 0
  let originalColumn = 0
  let nameIndex = 0

  map.mappings.split(';').forEach((lineSegments, generatedLineIndex) => {
    const generatedLine = generatedLineIndex + 1
    let generatedColumn = 0

    if (lineSegments === '') {
      return
    }

    lineSegments.split(',').forEach(segment => {
      if (segment === '') {
        return
      }

      let position = 0
      const readValue = () => {
        const decoded = decodeVlq(segment, position)

        position = decoded.next

        return decoded.value
      }

      generatedColumn += readValue()

      const mapping = {
        generatedLine,
        generatedColumn,
        source: null,
        originalLine: null,
        originalColumn: null,
        name: null
      }

      // A segment with only the generated column is a positioning marker.
      if (position < segment.length) {
        sourceIndex += readValue()
        originalLine += readValue()
        originalColumn += readValue()
        mapping.source = map.sources[sourceIndex] || null
        mapping.originalLine = originalLine + 1
        mapping.originalColumn = originalColumn

        if (position < segment.length) {
          nameIndex += readValue()
          mapping.name = map.names ? map.names[nameIndex] || null : null
        }
      }

      mappings.push(mapping)
    })
  })

  const byGeneratedLine = new Map()

  mappings.forEach(mapping => {
    if (!byGeneratedLine.has(mapping.generatedLine)) {
      byGeneratedLine.set(mapping.generatedLine, [])
    }

    byGeneratedLine.get(mapping.generatedLine).push(mapping)
  })

  const originalPositionFor = ({ line, column }) => {
    const lineMappings = byGeneratedLine.get(line)

    if (!lineMappings || lineMappings.length === 0) {
      return { source: null, line: null, column: null }
    }

    let best = null

    for (const mapping of lineMappings) {
      if (mapping.generatedColumn <= column) {
        if (!best || mapping.generatedColumn > best.generatedColumn) {
          best = mapping
        }
      } else {
        break
      }
    }

    if (!best) {
      best = lineMappings[0]
    }

    return {
      source: best.source,
      line: best.originalLine,
      column: best.originalColumn
    }
  }

  const mappingsForSource = suffix =>
    mappings.filter(
      mapping =>
        mapping.source &&
        normalizeSource(mapping.source).endsWith(normalizeSource(suffix))
    )

  return { mappings, originalPositionFor, mappingsForSource }
}

/**
 * Normalize webpack source paths (`webpack://_N_E/./pages/index.tsx`,
 * `webpack://keycodes/./pages/api/healthcheck.ts`) to repository-relative
 * paths (`pages/index.tsx`).
 *
 * @param {string} source
 * @returns {string}
 */
function normalizeSource(source) {
  return source
    .replace(/^webpack:\/\/[^/]+\/?/, '')
    .replace(/^\.\//, '')
    .replace(/^\/+/, '')
}

module.exports = {
  decodeVlq,
  createSourceMapConsumer,
  normalizeSource
}
