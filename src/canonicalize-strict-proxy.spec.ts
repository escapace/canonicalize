import { describe, expect, it } from 'vitest'

import { canonicalize, canonicalizeStrict, CanonicalizeStrictError } from './index.ts'
import { expectRefusal } from './test-support/expect-strict-refusal.ts'

function observe<T extends object>(value: T, reads: string[]): T {
  return new Proxy(value, {
    get() {
      throw new Error('unexpected get trap')
    },
    getOwnPropertyDescriptor(target, key) {
      reads.push(`descriptor:${String(key)}`)
      return Reflect.getOwnPropertyDescriptor(target, key)
    },
    getPrototypeOf(target) {
      reads.push('prototype')
      return Reflect.getPrototypeOf(target)
    },
    has() {
      throw new Error('unexpected has trap')
    },
    ownKeys(target) {
      reads.push('keys')
      return Reflect.ownKeys(target)
    },
  })
}

describe('strict descriptor reads', () => {
  it('reads prototype, keys and one descriptor per object member in native visitation order', () => {
    const input: Record<string, unknown> = {}
    input.b = 1
    input.a = 2
    const reads: string[] = []
    expect(canonicalizeStrict(observe(input, reads))).toBe('{"a":2,"b":1}')
    expect(reads).toEqual(['prototype', 'keys', 'descriptor:b', 'descriptor:a'])
  })

  it('does not move a symbol key to the end of a proxy key list', () => {
    const symbol = Symbol('first')
    const input = new Proxy(
      { later: Number.NaN, [symbol]: 1 },
      {
        getOwnPropertyDescriptor() {
          throw new Error('no descriptor should be read')
        },
        ownKeys: () => [symbol, 'later'],
      },
    )
    expectRefusal(input, 'hidden-property', [symbol])
  })

  it('snapshots array length and keys once, then visits its descriptors in index order', () => {
    const reads: string[] = []
    expect(canonicalizeStrict(observe([1, 2], reads))).toBe('[1,2]')
    expect(reads).toEqual([
      'prototype',
      'descriptor:length',
      'keys',
      'descriptor:0',
      'descriptor:1',
    ])
  })

  it('writes the first value seen rather than reading again after validation', () => {
    let reads = 0
    const input = new Proxy(
      { x: 1 },
      {
        get() {
          throw new Error('unexpected get trap')
        },
        getOwnPropertyDescriptor() {
          reads += 1
          return { configurable: true, enumerable: true, value: reads === 1 ? 1 : Number.NaN }
        },
      },
    )
    expect(canonicalizeStrict(input)).toBe('{"x":1}')
    expect(reads).toBe(1)
  })

  it('refuses a listed object property without a descriptor', () => {
    const input = new Proxy({}, { ownKeys: () => ['x'] })
    expectRefusal(input, 'hidden-property', ['x'])
    const hole = new Proxy([1], {
      getOwnPropertyDescriptor: (target, key) =>
        key === '0' ? undefined : Reflect.getOwnPropertyDescriptor(target, key),
    })
    expectRefusal(hole, 'array-hole', [0])
  })

  it('checks array length before keys, object limits before descriptors, and plainness before keys', () => {
    const reads: string[] = []
    const array: unknown[] = []
    array.length = 1000
    expectRefusal(observe(array, reads), 'max-nodes', [], { maxNodes: 10 })
    expect(reads.splice(0)).toEqual(['prototype', 'descriptor:length'])
    const wide: Record<string, number> = {}
    for (let index = 0; index < 32; index += 1) wide[`key-${index}`] = index
    expectRefusal(observe(wide, reads), 'max-nodes', [], { maxNodes: 10 })
    expect(reads.splice(0)).toEqual(['prototype', 'keys'])
    expectRefusal(observe(new Uint8Array(2), reads), 'not-plain', [])
    expect(reads).toEqual(['prototype'])
  })

  it.each([2 ** 32, Number.MAX_SAFE_INTEGER])(
    'checks the node limit and rejects an unrepresentable array length %s before reading any keys',
    (length) => {
      const reads: string[] = []
      const input = new Proxy([], {
        getOwnPropertyDescriptor(_target, key) {
          if (key !== 'length') throw new Error('unexpected member read')
          reads.push(key)
          return {
            configurable: false,
            enumerable: false,
            value: length,
            writable: true,
          }
        },
        ownKeys() {
          throw new Error('unexpected key list read')
        },
      })

      expectRefusal({ input }, 'max-nodes', ['input'], { maxNodes: length })
      expect(reads.splice(0)).toEqual(['length'])
      expect(() => canonicalizeStrict({ input })).toThrow(
        expect.objectContaining({
          message: 'Array length exceeds the JavaScript array limit',
          name: 'RangeError',
        }),
      )
      expect(reads).toEqual(['length'])
    },
  )

  it('still visits a large array when the runtime accepts its length', () => {
    const reads: string[] = []
    const input = new Proxy([], {
      getOwnPropertyDescriptor(target, key) {
        reads.push(`descriptor:${String(key)}`)
        return key === 'length'
          ? { configurable: false, enumerable: false, value: 2 ** 24, writable: true }
          : Reflect.getOwnPropertyDescriptor(target, key)
      },
      ownKeys() {
        reads.push('keys')
        return ['length']
      },
    })
    expectRefusal(input, 'array-hole', [0])
    expect(reads).toEqual(['descriptor:length', 'keys', 'descriptor:0'])
  })

  it('keeps a checked value even when a later descriptor trap changes it', () => {
    const updated = 1
    function createInput(): object {
      return new Proxy(
        { a: 0, b: 2 },
        {
          getOwnPropertyDescriptor(target, key) {
            if (key === 'b') target.a = updated
            return Reflect.getOwnPropertyDescriptor(target, key)
          },
        },
      )
    }
    expect(canonicalizeStrict(createInput())).toBe('{"a":0,"b":2}')
    expect(canonicalize(createInput())).toBe('{"a":1,"b":2}')
  })

  it('validates proxy options once before reading the value', () => {
    const reads: string[] = []
    const options = observe({ maxNodes: 1 }, reads)
    const input = new Proxy([0], {
      getPrototypeOf(target) {
        reads.push('input prototype')
        return Reflect.getPrototypeOf(target)
      },
    })
    expectRefusal(input, 'max-nodes', [], options)
    expect(reads).toEqual(['prototype', 'keys', 'descriptor:maxNodes', 'input prototype'])
  })

  it('passes through the exact trap exception and native revoked-proxy errors', () => {
    const reason = new Error('ownKeys threw')
    let caught: unknown
    try {
      canonicalizeStrict(
        new Proxy(
          {},
          {
            ownKeys() {
              throw reason
            },
          },
        ),
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(reason)
    const { proxy, revoke } = Proxy.revocable({}, {})
    revoke()
    expect(() => canonicalizeStrict(proxy)).toThrow(TypeError)
    expect(() => canonicalizeStrict(proxy)).not.toThrow(CanonicalizeStrictError)
  })

  it.each([1.5, -1, '1', 1n, Infinity, Number.NaN, 2 ** 53])(
    'rejects an invalid reported array length %s',
    (length) => {
      const input = new Proxy([1], {
        getOwnPropertyDescriptor(target, key) {
          return key === 'length'
            ? { configurable: false, enumerable: false, value: length, writable: true }
            : Reflect.getOwnPropertyDescriptor(target, key)
        },
        ownKeys() {
          throw new Error('keys must not be listed for an invalid length')
        },
      })
      expectRefusal(input, 'not-plain', [])
    },
  )

  it('checks the actual listed keys, not their count or position', () => {
    expectRefusal(new Proxy([1], { ownKeys: () => ['length', 'x'] }), 'array-property', ['x'])
    expect(canonicalizeStrict(new Proxy([1], { ownKeys: () => ['length', '0'] }))).toBe('[1]')
    expectRefusal(new Proxy([Number.NaN], { ownKeys: () => ['length', 'x'] }), 'not-finite', [0])
  })

  it('uses captured built-ins for output and paths even when a trap replaces them', () => {
    const methods = ['slice', 'sort', 'push', 'reverse', 'find', 'join'] as const
    const targets: Array<readonly [object, string]> = [
      ...methods.map((key) => [Array.prototype, key] as const),
      [RegExp.prototype, 'exec'],
      [String.prototype, 'charCodeAt'],
      [String.prototype, 'isWellFormed'],
    ]
    const originals = targets.map(([target, key]) => ({
      descriptor: Object.getOwnPropertyDescriptor(target, key),
      key,
      target,
    }))
    const unexpectedLookup = new Error('unexpected live method lookup')
    const replace = () => {
      throw unexpectedLookup
    }
    const keys = Array.from({ length: 16 }, (_, index) => `k${String(index).padStart(2, '0')}`)
    const record: Record<string, number | string> = {}
    for (const key of keys.toReversed()) record[key] = 1
    // Force both the surrogate check and the final fragment join.
    record[keys[0]] = '😀'.repeat(4500)
    function intercept<T extends object>(target: T): T {
      return new Proxy(target, {
        ownKeys(value) {
          for (const { key, target } of originals)
            Object.defineProperty(target, key, { value: replace })
          return Reflect.ownKeys(value)
        },
      })
    }
    function restore() {
      for (const { descriptor, key, target } of originals) {
        if (descriptor === undefined) Reflect.deleteProperty(target, key)
        else Object.defineProperty(target, key, descriptor)
      }
    }

    let text: string
    try {
      text = canonicalizeStrict(intercept(record))
    } finally {
      restore()
    }
    expect(text).toBe(`{${keys.map((key) => `"${key}":${JSON.stringify(record[key])}`).join(',')}}`)

    let refusal: unknown
    try {
      canonicalizeStrict({ root: [intercept({ x: Number.NaN })] })
    } catch (error) {
      refusal = error
    } finally {
      restore()
    }
    expect(refusal).toBeInstanceOf(CanonicalizeStrictError)
    expect(refusal).toMatchObject({ code: 'not-finite', path: ['root', 0, 'x'] })
  })

  it('does not mistake an inherited descriptor value for an own one', () => {
    // Descriptors inherit from Object.prototype, so an accessor can appear to have a value.
    const { prototype } = Object
    const inputs: object[] = [
      Object.defineProperty({}, 'x', { enumerable: true, get: () => 1 }),
      Object.defineProperty({}, 'x', { enumerable: true, get: undefined, set: undefined }),
      Object.defineProperty([0], '0', { enumerable: true, get: () => 1 }),
    ]
    const outcomes: unknown[] = []
    try {
      Object.defineProperty(prototype, 'value', { configurable: true, value: 'inherited' })
      for (const input of inputs) {
        try {
          outcomes.push(canonicalizeStrict(input))
        } catch (error) {
          outcomes.push(error)
        }
      }
    } finally {
      Reflect.deleteProperty(prototype, 'value')
    }
    expect(outcomes).toEqual([
      expect.objectContaining({ code: 'accessor', path: ['x'] }),
      expect.objectContaining({ code: 'accessor', path: ['x'] }),
      expect.objectContaining({ code: 'accessor', path: [0] }),
    ])
  })

  it('checks each name before reading its descriptor', () => {
    const lone = '\uD800'
    const reads: string[] = []
    expectRefusal(observe({ a: 1, [lone]: 2, z: 3 }, reads), 'lone-surrogate', [lone])
    expect(reads).toEqual(['prototype', 'keys', 'descriptor:a'])
  })

  it('ignores hooks added to Object.prototype and Array.prototype', () => {
    const prototypes: object[] = [Object.prototype, Array.prototype]
    const descriptors = prototypes.map((prototype) =>
      Object.getOwnPropertyDescriptor(prototype, 'toJSON'),
    )
    const input = { a: [1], b: {} }
    let calls = 0
    function hook(): number {
      calls += 1
      return 9
    }
    let text: string
    try {
      for (const prototype of prototypes) {
        Object.defineProperty(prototype, 'toJSON', { configurable: true, value: hook })
      }
      text = canonicalizeStrict(input)
    } finally {
      prototypes.forEach((prototype, index) => {
        const descriptor = descriptors[index]
        if (descriptor === undefined) Reflect.deleteProperty(prototype, 'toJSON')
        else Object.defineProperty(prototype, 'toJSON', descriptor)
      })
    }
    expect(text).toBe('{"a":[1],"b":{}}')
    expect(calls).toBe(0)
  })
})
