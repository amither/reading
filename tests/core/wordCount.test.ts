import { describe, it, expect } from 'vitest'
import { countWords, formatCount, periodWords, readingSpeed, unitOf, wordCountOf } from '../../src/core/wordCount'
import type { Checkin } from '../../src/types'

describe('countWords', () => {
  it('counts each Han character once and ignores punctuation and spaces', () => {
    expect(countWords('小兔子，在草地上 快乐地跳！', 'chinese')).toBe(11)
  })

  it('counts a run of latin letters or digits as one unit', () => {
    expect(countWords('第3课 ABC 读完了', 'chinese')).toBe(7)
  })

  it('counts English by words, keeping apostrophes inside a word', () => {
    expect(countWords("Don't stop, it's a cat!", 'english')).toBe(5)
  })

  it('counts numbers in English as one word each', () => {
    expect(countWords('Unit 1 has 3 cats', 'english')).toBe(5)
  })

  it('counts stray Han characters in an English transcript one each', () => {
    expect(countWords('小猫 cat', 'english')).toBe(3)
  })

  it('returns 0 for empty, blank or punctuation-only text', () => {
    expect(countWords('', 'chinese')).toBe(0)
    expect(countWords('   ', 'english')).toBe(0)
    expect(countWords('，。！？...', 'chinese')).toBe(0)
  })
})

describe('unitOf', () => {
  it('uses 字 for Chinese and 词 for English', () => {
    expect(unitOf('chinese')).toBe('char')
    expect(unitOf('english')).toBe('word')
  })
})

describe('formatCount', () => {
  it('prefixes an approximate sign and uses the right unit', () => {
    expect(formatCount(123, 'char')).toBe('约 123 字')
    expect(formatCount(45, 'word')).toBe('约 45 词')
  })
})

describe('wordCountOf', () => {
  const base: Checkin = { taskId: 'chinese', date: '2026-11-23', submittedAt: 1, isMakeup: false, durationSec: 60, audioId: 'a' }

  it('uses the stored count when present', () => {
    expect(wordCountOf({ ...base, transcript: '别的文字', wordCount: 88 })).toBe(88)
  })

  it('falls back to counting the transcript for older records', () => {
    expect(wordCountOf({ ...base, transcript: '小兔子跳' })).toBe(4)
  })

  it('returns null when there is no transcript or the text has no count', () => {
    expect(wordCountOf(base)).toBeNull()
    expect(wordCountOf({ ...base, transcript: '' })).toBeNull()
  })
})

describe('periodWords', () => {
  const base = { submittedAt: 1, isMakeup: false, durationSec: 60, audioId: 'a' }
  const records: Checkin[] = [
    { ...base, taskId: 'chinese', date: '2026-11-23', wordCount: 100 },
    { ...base, taskId: 'chinese', date: '2026-11-24', transcript: '一二三四五' },
    { ...base, taskId: 'chinese', date: '2026-11-22', wordCount: 999 }, // 上周日
    { ...base, taskId: 'english', date: '2026-11-23', wordCount: 50 },
  ]

  it('sums the current week for one task, counting legacy records too', () => {
    expect(periodWords(records, 'chinese', '2026-11-25')).toBe(105)
    expect(periodWords(records, 'english', '2026-11-25')).toBe(50)
  })

  it('returns null when this week has no word counts', () => {
    expect(periodWords(records, 'english', '2026-12-03')).toBeNull()
  })
})

describe('readingSpeed', () => {
  it('reports units per minute', () => {
    expect(readingSpeed(240, 120, 'char')).toBe('语速约 120 字/分')
    expect(readingSpeed(60, 60, 'word')).toBe('语速约 60 词/分')
  })

  it('returns null when the count or duration is unusable', () => {
    expect(readingSpeed(0, 60, 'char')).toBeNull()
    expect(readingSpeed(100, 0, 'char')).toBeNull()
  })
})
