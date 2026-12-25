import vm from 'node:vm'
import { describe, expect, it, vi } from 'vitest'

import { canonicalize, canonicalizeStrict, CanonicalizeStrictError } from './index.ts'
import { expectRefusal } from './test-support/expect-strict-refusal.ts'

function testText(value: unknown, text: string): void {
  expect(canonicalizeStrict(value)).toBe(text)
  expect(canonicalize(value)).toBe(text)
}

// RFC 8785, Appendix B. The bits, rather than parsed decimal literals, specify the input.
const finiteNumberVectors = [
  ['0000000000000000', '0'],
  ['8000000000000000', '0'],
  ['0000000000000001', '5e-324'],
  ['8000000000000001', '-5e-324'],
  ['7fefffffffffffff', '1.7976931348623157e+308'],
  ['ffefffffffffffff', '-1.7976931348623157e+308'],
  ['4340000000000000', '9007199254740992'],
  ['c340000000000000', '-9007199254740992'],
  ['4430000000000000', '295147905179352830000'],
  ['44b52d02c7e14af5', '9.999999999999997e+22'],
  ['44b52d02c7e14af6', '1e+23'],
  ['44b52d02c7e14af7', '1.0000000000000001e+23'],
  ['444b1ae4d6e2ef4e', '999999999999999700000'],
  ['444b1ae4d6e2ef4f', '999999999999999900000'],
  ['444b1ae4d6e2ef50', '1e+21'],
  ['3eb0c6f7a0b5ed8c', '9.999999999999997e-7'],
  ['3eb0c6f7a0b5ed8d', '0.000001'],
  ['41b3de4355555553', '333333333.3333332'],
  ['41b3de4355555554', '333333333.33333325'],
  ['41b3de4355555555', '333333333.3333333'],
  ['41b3de4355555556', '333333333.3333334'],
  ['41b3de4355555557', '333333333.33333343'],
  ['becbf647612f3696', '-0.0000033333333333333333'],
  ['43143ff3c1cb0959', '1424953923781206.2'],
] as const

describe('accepted strict JSON', () => {
  it.each(finiteNumberVectors)('writes RFC 8785 number %s as %s', (bits, text) => {
    const view = new DataView(new ArrayBuffer(8))
    view.setBigUint64(0, BigInt(`0x${bits}`))
    testText(view.getFloat64(0), text)
  })

  it('writes the 1e20 and 1e21 formatting boundary', () => {
    testText([1e20, 1e21], '[100000000000000000000,1e+21]')
  })

  it('writes the RFC 8785 property-name order', () => {
    const input: unknown = JSON.parse(String.raw`{
      "\u20ac":"Euro Sign", "\r":"Carriage Return", "\ufb33":"Hebrew Letter Dalet With Dagesh",
      "1":"One", "\ud83d\ude00":"Emoji: Grinning Face", "\u0080":"Control",
      "\u00f6":"Latin Small Letter O With Diaeresis"
    }`)
    testText(
      input,
      '{"\\r":"Carriage Return","1":"One","\u0080":"Control","ö":"Latin Small Letter O With Diaeresis","€":"Euro Sign","😀":"Emoji: Grinning Face","דּ":"Hebrew Letter Dalet With Dagesh"}',
    )
  })

  it('preserves unescaped Unicode in names and values', () => {
    const characters = '\u2028\u007F\uD83D\uDE00\uFFFE\uFFFF'
    testText({ [characters]: characters }, `{"${characters}":"${characters}"}`)
  })

  // Strings are scanned or encoded differently depending on their length.
  it.each([0, 7, 40, 400])(
    'agrees with native JSON on every UTF-16 code unit next to %i others',
    (padding) => {
      const mismatches: number[] = []
      for (let unit = 0; unit <= 0xff_ff; unit += 1) {
        const text = 'a'.repeat(padding) + String.fromCodePoint(unit)
        const native = JSON.stringify(text)
        if (canonicalize(text) !== native) mismatches.push(unit)
        let strict: string | undefined
        try {
          strict = canonicalizeStrict(text)
        } catch (error) {
          if (!(error instanceof CanonicalizeStrictError) || error.code !== 'lone-surrogate')
            throw error
        }
        const surrogate = unit >= 0xd8_00 && unit <= 0xdf_ff
        if (strict !== (surrogate ? undefined : native)) mismatches.push(unit)
      }
      expect(mismatches).toEqual([])
    },
  )

  it('keeps the order of small and large items once the output is split into fragments', () => {
    const long = 'x'.repeat(9000)
    // Integer-like names list in ascending order, but '10' sorts before '9' in the output.
    const input = Array.from({ length: 6000 }, (_, index) => {
      if (index % 1500 === 7) return long
      if (index % 1000 === 9) return { 10: long, 9: [long, index] }
      return index % 5 === 0 ? [index] : index
    })
    const items = input.map((item, index) =>
      index % 1000 === 9 && index % 1500 !== 7
        ? `{"10":"${long}","9":["${long}",${index}]}`
        : JSON.stringify(item),
    )
    testText({ input }, `{"input":[${items.join(',')}]}`)
  })

  it('checks surrogates the same way without String.prototype.isWellFormed', async () => {
    const { prototype } = String
    const descriptor = Object.getOwnPropertyDescriptor(prototype, 'isWellFormed')
    vi.resetModules()
    let fallback: typeof import('./index.ts')
    try {
      Reflect.deleteProperty(prototype, 'isWellFormed')
      fallback = await import('./index.ts')
    } finally {
      if (descriptor !== undefined) Object.defineProperty(prototype, 'isWellFormed', descriptor)
    }
    expect(fallback.canonicalizeStrict).not.toBe(canonicalizeStrict)
    for (const padding of ['', 'a'.repeat(40), 'a'.repeat(400)]) {
      const valid = `${padding}\uD83D\uDE00`
      expect(fallback.canonicalizeStrict({ [valid]: valid })).toBe(`{"${valid}":"${valid}"}`)
      for (const lone of ['\uD83D', '\uDE00', '\uDE00\uD83D']) {
        expect(() => fallback.canonicalizeStrict([padding + lone])).toThrow(
          expect.objectContaining({ code: 'lone-surrogate', path: [0] }),
        )
      }
    }
  })

  it('writes frozen containers with ordinary and null prototypes', () => {
    const record = Object.setPrototypeOf({ 10: [], 2: {} }, null) as unknown
    testText(Object.freeze([Object.freeze(record), Object.freeze({})]), '[{"10":[],"2":{}},{}]')
  })

  it('does not give special names special meaning', () => {
    const input: unknown = JSON.parse(
      '{"toJSON":12,"rawJSON":"1.2300","":0,"__proto__":{},"constructor":false}',
    )
    testText(input, '{"":0,"__proto__":{},"constructor":false,"rawJSON":"1.2300","toJSON":12}')
  })

  it('serializes shared data in each branch', () => {
    const shared = { x: 1 }
    testText({ a: shared, b: [shared] }, '{"a":{"x":1},"b":[{"x":1}]}')
  })

  it('judges plainness by the prototype alone', () => {
    const map = new Map([['a', 1]])
    const boxed = Object.setPrototypeOf(new Object(3), Object.prototype) as unknown
    Object.setPrototypeOf(map, Object.prototype)
    expect(canonicalizeStrict([map, boxed])).toBe('[{},{}]')
  })

  it('accepts a copy made in the caller realm', () => {
    const foreign: unknown = vm.runInNewContext('({ items: [1] })')
    expectRefusal(foreign, 'not-plain', [])
    expectRefusal(vm.runInNewContext('[1]') as unknown, 'not-plain', [])
    testText(structuredClone(foreign), '{"items":[1]}')
  })

  it('serializes 100,000 nested arrays without recursion', () => {
    const depth = 100_000
    let value: unknown = 0
    for (let index = 0; index < depth; index += 1) value = [value]
    testText(value, '['.repeat(depth) + '0' + ']'.repeat(depth))
  })
})

describe('strict refusals', () => {
  it('checks the descriptor and value before escaping an object name', async () => {
    const key = '\nname that simulates exceeding the output limit'
    const sizeError = new RangeError('Output is too large')
    const descriptorError = new Error('Descriptor trap failed')
    const stringify = JSON.stringify
    const descriptor = Object.getOwnPropertyDescriptor(JSON, 'stringify')
    if (descriptor === undefined) throw new Error('Missing JSON.stringify descriptor')
    vi.resetModules()
    let serialize: typeof canonicalizeStrict
    try {
      Object.defineProperty(JSON, 'stringify', {
        ...descriptor,
        value(value: unknown) {
          // Simulate the runtime limit without allocating a huge key or output string.
          if (value === key) throw sizeError
          return stringify(value)
        },
      })
      const imported = await import('./index.ts')
      serialize = imported.canonicalizeStrict
    } finally {
      Object.defineProperty(JSON, 'stringify', descriptor)
    }

    const proxy = new Proxy(
      { [key]: 1 },
      {
        getOwnPropertyDescriptor() {
          throw descriptorError
        },
      },
    )
    expect(() => serialize(proxy)).toThrow(descriptorError)
    expect(() => serialize({ [key]: Number.NaN })).toThrow(
      expect.objectContaining({ code: 'not-finite', path: [key] }),
    )
    expect(() => serialize({ [key]: [Number.NaN] })).toThrow(
      expect.objectContaining({ code: 'not-finite', path: [key, 0] }),
    )
    expect(() => serialize({ [key]: 1 })).toThrow(sizeError)
    expect(() => serialize({ [key]: [1] })).toThrow(sizeError)
  })

  it('refuses each unsupported type at root and in a container', () => {
    for (const value of [undefined, () => 1, Symbol('value'), 1n]) {
      expectRefusal(value, 'unsupported-type', [])
      expectRefusal({ value }, 'unsupported-type', ['value'])
    }
  })

  it.each([Number.NaN, Infinity, -Infinity])('refuses non-finite number %s', (value) => {
    expectRefusal(value, 'not-finite', [])
  })

  it('rejects invalid error codes without coercing them to strings', () => {
    let coercions = 0
    const code = {
      toString() {
        coercions += 1
        return 'array-hole'
      },
    }
    expect(() => Reflect.construct(CanonicalizeStrictError, [code, []]) as unknown).toThrow(
      'Unknown strict error code',
    )
    expect(coercions).toBe(0)
  })

  it('has a fixed message without embedding the path', () => {
    const key = 'untrusted\npath'
    expect(() => canonicalizeStrict({ [key]: [1, Number.NaN] })).toThrow(
      /^Expected a finite number$/,
    )
    expectRefusal({ [key]: [1, Number.NaN] }, 'not-finite', [key, 1])
  })

  it('refuses non-plain objects and arrays', () => {
    class Example {
      readonly value = 1
    }
    const values: unknown[] = [
      new Date(),
      new Map(),
      new Uint8Array(),
      new Object(1),
      new Example(),
    ]
    values.push(Object.setPrototypeOf([1], null) as unknown)
    for (const value of values) expectRefusal([value], 'not-plain', [0])
    const json: typeof JSON & { rawJSON?: (text: string) => unknown } = JSON
    if (json.rawJSON !== undefined) expectRefusal(json.rawJSON('1.2300'), 'not-plain', [])
  })

  it.each(['\uD800', '\uDC00', '\uDC00\uD800'])(
    'refuses a malformed UTF-16 value and name %j',
    (value) => {
      expectRefusal([value], 'lone-surrogate', [0])
      expectRefusal({ [value]: null }, 'lone-surrogate', [value])
    },
  )

  it('refuses hidden and accessor properties without invoking them', () => {
    const key = Symbol('own')
    const unexpectedAccess = new Error('accessor must not run')
    const accessor = () => {
      throw unexpectedAccess
    }
    expectRefusal({ [key]: 1 }, 'hidden-property', [key])
    expectRefusal(Object.defineProperty({}, 'x', { value: 1 }), 'hidden-property', ['x'])
    expectRefusal(Object.defineProperty([0], '0', { enumerable: false }), 'hidden-property', [0])
    expectRefusal(Object.defineProperty({}, 'x', { enumerable: true, get: accessor }), 'accessor', [
      'x',
    ])
    expectRefusal(
      Object.defineProperty([0], '0', { enumerable: true, get: accessor, set: accessor }),
      'accessor',
      [0],
    )
    expectRefusal(Object.defineProperty({}, 'x', { get: accessor }), 'hidden-property', ['x'])
  })

  it('refuses toJSON methods without calling them', () => {
    const unexpectedCall = new Error('hook must not run')
    const toJSON = () => {
      throw unexpectedCall
    }
    expectRefusal({ toJSON }, 'unsupported-type', ['toJSON'])
  })

  it('refuses extra array keys but reports a hole first', () => {
    const key = Symbol('extra')
    expectRefusal(Object.assign([], { x: 1 }), 'array-property', ['x'])
    expectRefusal(Object.assign([1], { '01': 1 }), 'array-property', ['01'])
    expectRefusal(Object.assign([1], { [key]: 1 }), 'array-property', [key])
    const hole: unknown[] = []
    hole.length = 1
    expectRefusal(Object.assign(hole, { x: 1 }), 'array-hole', [0])
  })

  it('reports the full path of a repeated ancestor', () => {
    const root: unknown[] = []
    root.push({ x: root })
    expectRefusal(root, 'circular', [0, 'x'])
  })
})

describe('strict precedence and options', () => {
  it('reads in own-key order, not output order', () => {
    const value: Record<string, unknown> = {}
    value.b = [1n]
    value.a = Number.NaN
    expectRefusal(value, 'unsupported-type', ['b', 0])
    expectRefusal({ '\uD800': Number.NaN }, 'lone-surrogate', ['\uD800'])
    expectRefusal({ a: Number.NaN, [Symbol('later')]: 0 }, 'not-finite', ['a'])
  })

  it('checks cycles, depth, plainness and node limits in that order', () => {
    const cycle: unknown[] = []
    cycle.push(cycle)
    expectRefusal(cycle, 'circular', [0], { maxDepth: 1 })
    expectRefusal({ x: new Date() }, 'max-depth', ['x'], { maxDepth: 1 })
    expectRefusal(Object.setPrototypeOf([0, 1], null), 'not-plain', [], { maxNodes: 1 })
    expectRefusal(cycle, 'max-nodes', [], { maxDepth: 0, maxNodes: 0 })
  })

  it('accepts exactly the specified depth and number of nodes', () => {
    const input = { a: [1, 2], b: null }
    expect(canonicalizeStrict(input, { maxDepth: 2, maxNodes: 7 })).toBe('{"a":[1,2],"b":null}')
    expect(canonicalizeStrict(0, { maxDepth: 0, maxNodes: 1 })).toBe('0')
    expectRefusal(input, 'max-depth', ['a'], { maxDepth: 1 })
    expectRefusal([], 'max-depth', [], { maxDepth: 0 })
    expectRefusal(input, 'max-nodes', ['a'], { maxNodes: 6 })
    expectRefusal(input, 'max-nodes', [], { maxNodes: 4 })
    expectRefusal(undefined, 'max-nodes', [], { maxNodes: 0 })
  })

  it('counts each occurrence and bounds exponential traversal', () => {
    let input: unknown = 0
    for (let index = 0; index < 60; index += 1) input = [input, input]
    expectRefusal(input, 'max-nodes', [0, 0, 0, 0, 0], { maxNodes: 11 })
  })

  it('enforces safe integers without changing finite number formatting', () => {
    const options = { numbers: 'safe-integer' } as const
    expect(
      canonicalizeStrict([Number.MIN_SAFE_INTEGER, -0, Number.MAX_SAFE_INTEGER], options),
    ).toBe('[-9007199254740991,0,9007199254740991]')
    expectRefusal(0.5, 'not-safe-integer', [], options)
    expectRefusal(2 ** 53, 'not-safe-integer', [], options)
    expectRefusal(Number.NaN, 'not-finite', [], options)
    expect(
      canonicalizeStrict(0.5, { maxDepth: undefined, maxNodes: Infinity, numbers: undefined }),
    ).toBe('0.5')
  })

  it('does not silently ignore limits on a custom options prototype', () => {
    class Limits {
      get maxNodes(): number {
        throw new Error('inherited getter must not run')
      }
    }
    const inherited = {}
    Object.setPrototypeOf(inherited, { maxNodes: 1 })
    const plain = { maxNodes: 1 }
    Object.setPrototypeOf(plain, null)
    for (const options of [inherited, new Limits()]) {
      expect(() => canonicalizeStrict([0], options)).toThrow(TypeError)
      expect(() => canonicalizeStrict([0], options)).not.toThrow(CanonicalizeStrictError)
    }
    expectRefusal([0], 'max-nodes', [], plain)
  })

  it('reports invalid options before reading the value', () => {
    let reads = 0
    const input = new Proxy(
      {},
      {
        getPrototypeOf() {
          reads += 1
          return Object.prototype
        },
      },
    )
    const invalid = [
      null,
      1,
      { maxDepth: -1 },
      { maxDepth: 1.5 },
      { maxDepth: Number.NaN },
      { maxNodes: '1' },
      { maxNodes: -Infinity },
      { maxNodes: 2 ** 53 },
      { numbers: 'round' },
      { numbers: null },
      { maxNode: 1 },
      { [Symbol('limit')]: 1 },
      {
        get maxDepth() {
          throw new Error('option getter must not run')
        },
      },
    ]
    for (const options of invalid) {
      const call = () => Reflect.apply(canonicalizeStrict, undefined, [input, options]) as unknown
      expect(call).toThrow(TypeError)
      expect(call).not.toThrow(CanonicalizeStrictError)
    }
    expect(reads).toBe(0)
  })
})
