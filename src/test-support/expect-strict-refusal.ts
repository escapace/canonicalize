import { expect } from 'vitest'

import {
  canonicalizeStrict,
  CanonicalizeStrictError,
  type CanonicalizeStrictErrorCode,
  type CanonicalizeStrictOptions,
} from '../index.ts'

export function expectRefusal(
  value: unknown,
  code: CanonicalizeStrictErrorCode,
  path: readonly PropertyKey[],
  options?: CanonicalizeStrictOptions,
): void {
  let refusal: unknown
  try {
    canonicalizeStrict(value, options)
  } catch (error) {
    refusal = error
  }
  expect(refusal).toBeInstanceOf(CanonicalizeStrictError)
  expect(refusal).toBeInstanceOf(TypeError)
  expect(refusal).toMatchObject({ code, name: 'CanonicalizeStrictError', path })
}
