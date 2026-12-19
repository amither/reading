import type { Checkin, TaskId } from '../types'
import { periodOf } from './period'

export type CountUnit = 'char' | 'word'

const CJK = /[一-鿿]/g
const UNITS: Record<CountUnit, string> = { char: '字', word: '词' }

/** 语文按字、英语按词 */
export function unitOf(taskId: TaskId): CountUnit {
  return taskId === 'english' ? 'word' : 'char'
}

/**
 * 数阅读字数：汉字每个算 1；其余按连续字母数字算一个单位
 * （英语里 don't 算一个词）。标点、空白不计。
 */
export function countWords(text: string, taskId: TaskId): number {
  const cjk = (text.match(CJK) ?? []).length
  const rest = text.replace(CJK, ' ')
  const runs = unitOf(taskId) === 'word'
    ? rest.match(/[A-Za-z0-9]+(?:'[A-Za-z]+)*/g) ?? []
    : rest.match(/[A-Za-z0-9]+/g) ?? []
  return cjk + runs.length
}

export function formatCount(n: number, unit: CountUnit): string {
  return `约 ${n} ${UNITS[unit]}`
}

/** 旧记录没有 wordCount 时用识别文字现算；没有可统计的文字返回 null */
export function wordCountOf(c: Checkin): number | null {
  if (typeof c.wordCount === 'number') return c.wordCount > 0 ? c.wordCount : null
  if (!c.transcript) return null
  const n = countWords(c.transcript, c.taskId)
  return n > 0 ? n : null
}

/** 某一科本周（自然周）的累计字数；一条都没有返回 null */
export function periodWords(all: Checkin[], taskId: TaskId, today: string): number | null {
  const days = new Set(periodOf(today))
  let sum = 0
  let any = false
  for (const c of all) {
    if (c.taskId !== taskId || !days.has(c.date)) continue
    const n = wordCountOf(c)
    if (n === null) continue
    sum += n
    any = true
  }
  return any ? sum : null
}

/** 语速：每分钟多少字/词 */
export function readingSpeed(count: number, durationSec: number, unit: CountUnit): string | null {
  if (count <= 0 || durationSec <= 0) return null
  return `语速约 ${Math.round(count / (durationSec / 60))} ${UNITS[unit]}/分`
}
