import assert from 'node:assert/strict'
import { describe, expect, it } from 'vitest'

import { canonicalize } from './index.ts'

function shuffle<T>(values: readonly T[], random: () => number): T[] {
  const result = [...values]

  for (let index = result.length - 1; index > 0; index -= 1) {
    const target = Math.floor(random() * (index + 1))
    const current = result[index]
    result[index] = result[target]
    result[target] = current
  }

  return result
}

function createRandom(seed: number): () => number {
  let state = seed >>> 0

  return () => {
    state += 1_831_565_813
    let value = state
    value = Math.imul(value ^ (value >>> 15), value | 1)
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61)
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296
  }
}

function buildObjectFromEntries(
  entries: ReadonlyArray<readonly [string, unknown]>,
): Record<string, unknown> {
  const result: Record<string, unknown> = {}

  entries.forEach(([key, value]) => {
    result[key] = value
  })

  return result
}

describe('fixture-inspired-property-tests', () => {
  it('arrays-object-key-canonicalization-inside-arrays-is-permutation-invariant', () => {
    const entries = [
      ['d', true],
      ['10', null],
      ['1', []],
    ] as const
    const random = createRandom(424_242)

    const baseline = canonicalize([56, buildObjectFromEntries(entries)])

    for (let index = 0; index < 30; index += 1) {
      const candidate = canonicalize([56, buildObjectFromEntries(shuffle(entries, random))])
      expect(candidate).toEqual(baseline)
    }
  })

  it('french-key-ordering-follows-code-unit-sort-not-locale-collation', () => {
    const entries = [
      ['peach', 'This sorting order'],
      ['péché', 'is wrong according to French'],
      ['pêche', 'but canonicalization MUST'],
      ['sin', 'ignore locale'],
    ] as const

    const random = createRandom(20_260_217)
    const expectedKeyOrder = ['peach', 'péché', 'pêche', 'sin']

    for (let index = 0; index < 20; index += 1) {
      const input = buildObjectFromEntries(shuffle(entries, random))
      const output = canonicalize(input)
      const parsed: unknown = JSON.parse(output)
      assert(typeof parsed === 'object' && parsed !== null)
      expect(Object.keys(parsed)).toEqual(expectedKeyOrder)
    }
  })

  it('structures-canonicalization-recursively-sorts-nested-object-keys', () => {
    const input = {
      other: [
        {
          e: 'yes',
          E: 'no',
        },
      ],
      root: {
        '\n': 56,
        'f': { f: 'hi', F: 5 },
      },
    }

    expect(canonicalize(input)).toEqual(
      String.raw`{"other":[{"E":"no","e":"yes"}],"root":{"\n":56,"f":{"F":5,"f":"hi"}}}`,
    )
  })

  it.each([12, 13])('sorts-%i-members-without-reordering-hooks', (keyCount) => {
    const keys = Array.from(
      { length: keyCount },
      (_, index) => `key-${String(index).padStart(2, '0')}`,
    )
    const visits: string[] = []
    const input: Record<string, unknown> = {}
    for (const key of keys.toReversed()) {
      input[key] = {
        toJSON(property: string) {
          visits.push(property)
          return property
        },
      }
    }

    const expected =
      '{' + keys.map((key) => `${JSON.stringify(key)}:${JSON.stringify(key)}`).join(',') + '}'
    expect(canonicalize(input)).toBe(expected)
    expect(visits).toEqual(keys.toReversed())
  })

  it('unicode-canonicalization-preserves-unnormalized-string-values', () => {
    const value = 'A\u030A'
    const output = canonicalize({ Unnormalized: value })
    const parsed: unknown = JSON.parse(output)

    expect(parsed).toEqual({ Unnormalized: value })
    expect(parsed).not.toEqual({ Unnormalized: value.normalize('NFC') })
  })

  it('values-numeric-and-string-payload-semantics-match-json-stringify-after-parse', () => {
    const input: unknown = JSON.parse(
      String.raw`{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/","literals":[null,true,false]}`,
    )

    const jsonStringify = JSON.stringify(input)
    const canonical = canonicalize(input)

    expect(JSON.parse(canonical)).toEqual(JSON.parse(jsonStringify))
  })

  it('weird-canonical-key-order-is-stable-across-input-permutations', () => {
    const entries = [
      ['\u20AC', 'Euro Sign'],
      ['\r', 'Carriage Return'],
      ['\n', 'Newline'],
      ['1', 'One'],
      ['\u0080', 'Control\u007F'],
      ['\uD83D\uDE02', 'Smiley'],
      ['\u00F6', 'Latin Small Letter O With Diaeresis'],
      ['\uFB33', 'Hebrew Letter Dalet With Dagesh'],
      ['</script>', 'Browser Challenge'],
    ] as const

    const random = createRandom(999)
    const baseline = canonicalize(buildObjectFromEntries(entries))

    for (let index = 0; index < 30; index += 1) {
      const candidate = canonicalize(buildObjectFromEntries(shuffle(entries, random)))
      expect(candidate).toEqual(baseline)
    }
  })
})
