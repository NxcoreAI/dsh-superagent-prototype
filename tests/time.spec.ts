import { expect, it } from 'vitest'
import { localTimestamp } from '../src/core/time.ts'

it('formats an ISO timestamp in the host zone with its numeric offset', () => {
  const iso = '2026-12-16T19:01:57.019Z'
  const local = localTimestamp(iso)
  expect(local).toMatch(/^2026-12-1[67]T\d{2}:\d{2}:\d{2}\.019[+-]\d{2}:\d{2}$/)
  expect(Date.parse(local)).toBe(Date.parse(iso))
})

it('keeps a value it cannot parse unchanged', () => {
  expect(localTimestamp('not a time')).toBe('not a time')
})
