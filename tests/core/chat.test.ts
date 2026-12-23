import { describe, it, expect } from 'vitest'
import {
  buildOpenerMessages, buildReplyMessages, chatPhase, formatDuration, isSilent, parseOpener, parseReply, spokenCount,
  type ChatContext,
} from '../../src/core/chat'
import { defaultSettings } from '../../src/storage/repo'

const LONG = '小兔子在草地上快乐地跳来跳去找好吃的胡萝卜'
const ctx = (o: Partial<ChatContext> = {}): ChatContext => ({
  taskId: 'chinese', task: defaultSettings().tasks.chinese, transcript: LONG, grade: '一年级', ...o,
})

describe('chatPhase', () => {
  it('must go on before 3 minutes', () => {
    expect(chatPhase(0, 0, 0)).toBe('continue')
    expect(chatPhase(179, 3, 0)).toBe('continue')
  })
  it('may end between 3 and 4.5 minutes', () => {
    expect(chatPhase(180, 3, 0)).toBe('may_end')
    expect(chatPhase(269, 5, 1)).toBe('may_end')
  })
  it('must end at 4.5 minutes, at the 8th turn, or after 2 silent turns', () => {
    expect(chatPhase(270, 3, 0)).toBe('must_end')
    expect(chatPhase(60, 8, 0)).toBe('must_end')
    expect(chatPhase(60, 2, 2)).toBe('must_end')
  })
})

describe('isSilent', () => {
  it('treats empty text and lone filler as silence', () => {
    expect(isSilent('')).toBe(true)
    expect(isSilent('  。 ')).toBe(true)
    expect(isSilent('嗯')).toBe(true)
  })
  it('counts real answers, including "不知道"', () => {
    expect(isSilent('不知道')).toBe(false)
    expect(isSilent('I like it')).toBe(false)
  })
})

describe('parseOpener', () => {
  it('reads the question and tolerates code fences', () => {
    expect(parseOpener('{"question":" 你会怎么做？ "}')).toBe('你会怎么做？')
    expect(parseOpener('```json\n{"question":"为什么？"}\n```')).toBe('为什么？')
  })
  it('returns empty for anything else', () => {
    expect(parseOpener('   ')).toBe('')
    expect(parseOpener('{"questions":[]}')).toBe('')
    expect(parseOpener('{"question":3}')).toBe('')
  })
})

describe('parseReply', () => {
  it('ignores end before the chat may end', () => {
    expect(parseReply('{"reply":"为什么呢？","end":true}', 'continue')).toEqual({ reply: '为什么呢？', end: false })
  })
  it('follows the model in the may-end window', () => {
    expect(parseReply('{"reply":"真好！","end":true}', 'may_end')).toEqual({ reply: '真好！', end: true })
    expect(parseReply('{"reply":"再说说？","end":false}', 'may_end')).toEqual({ reply: '再说说？', end: false })
    expect(parseReply('{"reply":"再说说？","end":"true"}', 'may_end')).toEqual({ reply: '再说说？', end: false })
  })
  it('forces end when time is up', () => {
    expect(parseReply('{"reply":"今天就到这里","end":false}', 'must_end')).toEqual({ reply: '今天就到这里', end: true })
  })
  it('returns null without a usable reply', () => {
    expect(parseReply('   ', 'continue')).toBeNull()
    expect(parseReply('{"reply":""}', 'continue')).toBeNull()
    expect(parseReply('not json', 'continue')).toBeNull()
  })
})

describe('buildOpenerMessages', () => {
  it('uses the transcript and the grade', () => {
    const [sys, user] = buildOpenerMessages(ctx())
    expect(sys.content).toContain('开放题')
    expect(sys.content).toContain('一年级')
    expect(sys.content).toContain('json')
    expect(user.content).toContain(LONG)
  })
  it('falls back to the task title when the transcript is too short', () => {
    const [, user] = buildOpenerMessages(ctx({ transcript: '太短' }))
    expect(user.content).toContain(defaultSettings().tasks.chinese.title)
    expect(user.content).not.toContain('太短')
  })
  it('lets the child answer in English for the English task', () => {
    const [sys] = buildOpenerMessages(ctx({ taskId: 'english', task: defaultSettings().tasks.english }))
    expect(sys.content).toContain('英文回答')
  })
})

describe('buildReplyMessages', () => {
  const turns = [
    { role: 'teacher' as const, text: '你喜欢小兔子吗？' },
    { role: 'child' as const, text: '喜欢' },
    { role: 'teacher' as const, text: '为什么呢？' },
    { role: 'child' as const, text: '' },
  ]
  it('maps teacher to assistant and child to user, marking silence', () => {
    const msgs = buildReplyMessages(ctx(), turns, 'continue', 40)
    expect(msgs.map((m) => m.role)).toEqual(['system', 'assistant', 'user', 'assistant', 'user'])
    expect(msgs[2].content).toBe('喜欢')
    expect(msgs[4].content).toContain('（孩子没有说话）')
  })
  it('tells the model which phase it is in on the last message', () => {
    expect(buildReplyMessages(ctx(), turns, 'continue', 40).at(-1)!.content).toContain('end 必须是 false')
    expect(buildReplyMessages(ctx(), turns, 'may_end', 200).at(-1)!.content).toContain('200秒')
    expect(buildReplyMessages(ctx(), turns, 'must_end', 280).at(-1)!.content).toContain('必须结束')
  })
  it('puts the note in its own user message when there are no turns', () => {
    const msgs = buildReplyMessages(ctx(), [], 'continue', 0)
    expect(msgs[0].content).not.toContain('end 必须是 false')
    expect(msgs).toHaveLength(2)
    expect(msgs[1].role).toBe('user')
    expect(msgs[1].content).toContain('end 必须是 false')
  })
  it('appends a separate user message when the teacher spoke last', () => {
    const t = [{ role: 'teacher' as const, text: '你喜欢小兔子吗？' }]
    const msgs = buildReplyMessages(ctx(), t, 'may_end', 200)
    expect(msgs.map((m) => m.role)).toEqual(['system', 'assistant', 'user'])
    expect(msgs[1].content).toBe('你喜欢小兔子吗？')
    expect(msgs[2].content).toContain('200秒')
  })
})

describe('formatting', () => {
  it('formats durations', () => {
    expect(formatDuration(45)).toBe('45 秒')
    expect(formatDuration(200)).toBe('3 分 20 秒')
  })
  it('counts only the turns where the child actually spoke', () => {
    expect(spokenCount([{ role: 'teacher', text: '问' }, { role: 'child', text: '我觉得' }, { role: 'child', text: '' }])).toBe(1)
  })
})
