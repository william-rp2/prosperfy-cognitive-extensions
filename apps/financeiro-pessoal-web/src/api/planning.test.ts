import { describe, expect, it } from 'vitest'

import { brl, cents, shiftMonth } from './planning'

describe('planning helpers', () => {
  it('reads money text exactly, without float drift', () => {
    expect(cents('1234.56')).toBe(123456)
    expect(cents('-0.10')).toBe(-10)
    expect(cents('0.1')).toBe(10)
    expect(cents(null)).toBe(0)
    expect(brl('1234.5').replace(/\s/g, ' ')).toBe('R$ 1.234,50')
  })

  it('moves across years', () => {
    expect(shiftMonth('2026-12', 1)).toBe('2027-01')
    expect(shiftMonth('2027-01', -1)).toBe('2026-12')
    expect(shiftMonth('2027-03', 12)).toBe('2028-03')
  })
})
