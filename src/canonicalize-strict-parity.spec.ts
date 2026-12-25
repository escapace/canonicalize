import { expect, it } from 'vitest'

import {
  canonicalize,
  canonicalizeStrict,
  CanonicalizeStrictError,
  type CanonicalizeStrictErrorCode,
  type CanonicalizeStrictOptions,
} from './index.ts'

const codes = [
  'accessor',
  'array-hole',
  'array-property',
  'circular',
  'hidden-property',
  'lone-surrogate',
  'max-depth',
  'max-nodes',
  'not-finite',
  'not-plain',
  'not-safe-integer',
  'unsupported-type',
] as const satisfies readonly CanonicalizeStrictErrorCode[]

type Outcome =
  | {
      readonly code: CanonicalizeStrictErrorCode
      readonly path: readonly PropertyKey[]
    }
  | { readonly text: string }

class ReferenceFailure extends Error {
  constructor(
    readonly code: CanonicalizeStrictErrorCode,
    readonly path: readonly PropertyKey[],
  ) {
    super(code)
  }
}

function read(
  value: object,
  key: PropertyKey,
  path: PropertyKey[],
  missing: 'array-hole' | 'hidden-property',
): unknown {
  const property = Object.getOwnPropertyDescriptor(value, key)
  if (property === undefined) throw new ReferenceFailure(missing, path)
  if (property.enumerable !== true) throw new ReferenceFailure('hidden-property', path)
  if ('get' in property || 'set' in property) throw new ReferenceFailure('accessor', path)
  return property.value as unknown
}

function string(text: string, path: PropertyKey[]): string {
  for (const character of text) {
    const code = character.codePointAt(0)
    if (code !== undefined && code >= 0xd8_00 && code <= 0xdf_ff) {
      throw new ReferenceFailure('lone-surrogate', path)
    }
  }
  return JSON.stringify(text)
}

// Deliberately recursive and local to bounded test inputs. It does not share the production
// walker, key buffers, Unicode expression, output writer, or error class.
function reference(input: unknown, options: CanonicalizeStrictOptions): Outcome {
  const active = new Set<object>()
  let nodes = 1
  const depthLimit = options.maxDepth ?? Infinity
  const nodeLimit = options.maxNodes ?? Infinity

  function visit(value: unknown, path: PropertyKey[]): string {
    if (value === null || typeof value === 'boolean') return JSON.stringify(value)
    if (typeof value === 'string') return string(value, path)
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) throw new ReferenceFailure('not-finite', path)
      if (options.numbers === 'safe-integer' && !Number.isSafeInteger(value))
        throw new ReferenceFailure('not-safe-integer', path)
      return JSON.stringify(value)
    }
    if (typeof value !== 'object') throw new ReferenceFailure('unsupported-type', path)
    if (active.has(value)) throw new ReferenceFailure('circular', path)
    if (active.size >= depthLimit) throw new ReferenceFailure('max-depth', path)

    const array = Array.isArray(value)
    const prototype: unknown = Object.getPrototypeOf(value)
    if (
      array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null
    ) {
      throw new ReferenceFailure('not-plain', path)
    }
    // The generated values do not contain raw JSON or proxies. Their runtime-only behavior has
    // independent, explicit tests in canonicalize-strict.spec.ts and canonicalize-strict-proxy.spec.ts.
    active.add(value)
    try {
      if (array) {
        nodes += value.length
        if (nodes > nodeLimit) throw new ReferenceFailure('max-nodes', path)
        const keys = Reflect.ownKeys(value)
        const visited = new Set<PropertyKey>(['length'])
        const elements: string[] = []
        for (let index = 0; index < value.length; index += 1) {
          visited.add(String(index))
          const child = [...path, index]
          elements.push(visit(read(value, index, child, 'array-hole'), child))
        }
        for (const key of keys) {
          if (!visited.has(key)) throw new ReferenceFailure('array-property', [...path, key])
        }
        return `[${elements.join(',')}]`
      }

      const keys = Reflect.ownKeys(value)
      nodes += keys.length * 2
      if (nodes > nodeLimit) throw new ReferenceFailure('max-nodes', path)
      const fields = new Map<string, string>()
      for (const key of keys) {
        const child = [...path, key]
        if (typeof key !== 'string') throw new ReferenceFailure('hidden-property', child)
        const quoted = string(key, child)
        fields.set(key, quoted + ':' + visit(read(value, key, child, 'hidden-property'), child))
      }
      return `{${Array.from(fields.keys())
        .toSorted()
        .map((key) => fields.get(key))
        .join(',')}}`
    } finally {
      active.delete(value)
    }
  }

  try {
    if (nodes > nodeLimit) throw new ReferenceFailure('max-nodes', [])
    return { text: visit(input, []) }
  } catch (error) {
    if (!(error instanceof ReferenceFailure)) throw error
    return { code: error.code, path: error.path }
  }
}

function outcome(value: unknown, options: CanonicalizeStrictOptions): Outcome {
  try {
    return { text: canonicalizeStrict(value, options) }
  } catch (error) {
    if (!(error instanceof CanonicalizeStrictError)) throw error
    return { code: error.code, path: error.path }
  }
}

function seeded(seed: number): (upper: number) => number {
  let state = seed
  return (upper) => {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    return (state >>> 0) % upper
  }
}

type Json = boolean | number | string | Json[] | { [key: string]: Json } | null

const edgeNames = ['', 'a,b', '"', '\\', '20', '3', '😀', '\uFFFF', '__proto__', '\r', 'toJSON']
const edgeValues = ['', '0', 'null', '[]', '{}', ',', '"', '\\', '€', '😀', '\x7F', '\n', '\uFFFF']

function plain(random: (upper: number) => number, depth: number, safe: boolean): Json {
  const kind = random(depth === 4 ? 5 : 8)
  if (kind === 0) return null
  if (kind === 1) return random(2) === 0
  if (kind === 2) return safe ? 2 * random(100) - 99 : (random(1000) - 500) / 8
  if (kind === 3) {
    if (random(2) === 0) return edgeValues[random(edgeValues.length)]
    const codePoint = random(0x10_f8_00)
    return String.fromCodePoint(codePoint < 0xd8_00 ? codePoint : codePoint + 0x8_00)
  }
  if (kind === 4) return -0
  const length = random(4)
  if (kind === 5) return Array.from({ length }, () => plain(random, depth + 1, safe))
  const fields = Array.from(
    { length },
    (_, index) =>
      [
        edgeNames[(index + random(edgeNames.length)) % edgeNames.length],
        plain(random, depth + 1, safe),
      ] as const,
  )
  const object = Object.fromEntries(fields)
  if (kind === 7) Object.setPrototypeOf(object, null)
  return object
}

function reformat(value: Json): Json {
  if (value === 0) return Object.is(value, -0) ? 0 : -0
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(reformat)
  const result = Object.fromEntries(
    Object.entries(value)
      .toReversed()
      .map(([key, item]) => [key, reformat(item)]),
  )
  Object.setPrototypeOf(result, Object.getPrototypeOf(value) === null ? Object.prototype : null)
  return result
}

// Compare the data itself without serializing it, including mixtures of lookalike strings,
// numbers and delimiters. Signed zero and prototype differences are intentionally irrelevant.
function sameData(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object')
    return false
  if (Array.isArray(left) || Array.isArray(right)) {
    return (
      Array.isArray(left) &&
      Array.isArray(right) &&
      left.length === right.length &&
      left.every((item: unknown, index) => sameData(item, right[index]))
    )
  }
  const keys = Object.keys(left)
  return (
    keys.length === Object.keys(right).length &&
    keys.every(
      (key) =>
        Object.hasOwn(right, key) && sameData(Reflect.get(left, key), Reflect.get(right, key)),
    )
  )
}

function faulty(code: CanonicalizeStrictErrorCode): unknown {
  switch (code) {
    case 'accessor':
      return Object.defineProperty({}, 'x', { enumerable: true, get: () => 1 }) as unknown
    case 'array-hole': {
      const hole: unknown[] = []
      hole.length = 1
      return hole
    }
    case 'array-property':
      return Object.assign([1], { extra: 2 })
    case 'circular': {
      const cycle: unknown[] = []
      cycle.push(cycle)
      return cycle
    }
    case 'hidden-property':
      return Object.defineProperty({}, 'hidden', { value: 1 }) as unknown
    case 'lone-surrogate':
      return { '\uD800': 1 }
    case 'max-depth':
      return [[1]]
    case 'max-nodes':
      return [1]
    case 'not-finite':
      return Number.NaN
    case 'not-plain':
      return new Date(0)
    case 'not-safe-integer':
      return 0.5
    case 'unsupported-type':
      return 1n
    default:
      throw new Error('Unknown fixture fault')
  }
}

function injectFault(
  value: Json,
  replacement: unknown,
  random: (upper: number) => number,
): unknown {
  if (value === null || typeof value !== 'object' || random(3) === 0) return replacement
  if (Array.isArray(value)) {
    if (value.length === 0) return replacement
    const selected = random(value.length)
    return value.map((item, index) =>
      index === selected ? injectFault(item, replacement, random) : item,
    )
  }
  const entries = Object.entries(value)
  if (entries.length === 0) return replacement
  const selected = random(entries.length)
  return Object.fromEntries(
    entries.map(([key, item], index) => [
      key,
      index === selected ? injectFault(item, replacement, random) : item,
    ]),
  )
}

it('matches an independent recursive oracle for 10,000 deterministic cases', () => {
  const random = seeded(0x52_e6_ab_21)
  const witnessed = new Set<CanonicalizeStrictErrorCode>()
  let accepted = 0
  for (let index = 0; index < 10_000; index += 1) {
    const fault = index % 2 === 0 ? undefined : codes[random(codes.length)]
    const safe = random(2) === 0 || fault === 'not-safe-integer'
    const options: CanonicalizeStrictOptions = {
      maxDepth: fault === 'max-depth' ? random(2) : [4, 6, Infinity][random(3)],
      maxNodes: fault === 'max-nodes' ? random(2) : [1024, 2048, Infinity][random(3)],
      numbers: safe ? 'safe-integer' : 'finite',
    }
    const data = plain(random, 0, safe)
    const value = fault === undefined ? data : injectFault(data, faulty(fault), random)
    const expected = reference(value, options)
    expect(outcome(value, options), `case ${index}; fault ${fault ?? 'none'}`).toEqual(expected)
    if ('text' in expected) {
      accepted += 1
      expect(expected.text).toBe(canonicalize(value))
      const parsed: unknown = JSON.parse(expected.text)
      expect(sameData(parsed, data)).toBe(true)
      expect(canonicalizeStrict(parsed, options)).toBe(expected.text)
      expect(canonicalizeStrict(reformat(data), options)).toBe(expected.text)
      const other = plain(random, 0, safe)
      expect(canonicalizeStrict(other, options) === expected.text).toBe(sameData(other, data))
    } else {
      witnessed.add(expected.code)
    }
  }
  expect(accepted).toBe(5000)
  expect(witnessed).toEqual(new Set(codes))
})
