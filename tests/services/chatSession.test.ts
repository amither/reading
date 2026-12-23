import { describe, it, expect, vi } from 'vitest'
import { ChatSession, type ChatDeps, type Reply } from '../../src/services/chatSession'
import { FALLBACK_END, type ChatPhase } from '../../src/core/chat'
import type { ChatData } from '../../src/types'

const OPENER = '如果你是小兔子，你会怎么做？'

function setup(o: { replies?: (Reply | null)[]; texts?: string[]; speakOk?: boolean } = {}) {
  let t = 0
  const saved: ChatData[] = []
  const spoken: string[] = []
  const phases: ChatPhase[] = []
  const replies = [...(o.replies ?? [])]
  const texts = [...(o.texts ?? [])]
  const deps: ChatDeps = {
    speak: async (text) => { spoken.push(text); return o.speakOk ?? true },
    stopSpeaking: vi.fn(),
    startListening: vi.fn(),
    stopListening: () => new Float32Array(16000),
    transcribe: async () => texts.shift() ?? '',
    reply: async (_turns, phase) => {
      phases.push(phase)
      if (replies.length) return replies.shift()!
      return phase === 'must_end' ? { reply: '今天就聊到这里', end: true } : { reply: '再说说？', end: false }
    },
    save: async (c) => { saved.push(JSON.parse(JSON.stringify(c))) },
    now: () => t,
  }
  const s = new ChatSession(OPENER, deps)
  return { s, deps, saved, spoken, phases, advance: (sec: number) => (t += sec * 1000) }
}

/** 等到孩子开始第 n+1 轮说话（n 是已说完的轮数） */
const untilChild = (s: ChatSession, n: number) =>
  vi.waitFor(() => expect(s.status === 'child' && s.childTurns === n).toBe(true))

describe('ChatSession', () => {
  it('runs teacher → child → teacher until the model ends the chat', async () => {
    const { s, saved, spoken } = setup({
      texts: ['我会去找胡萝卜', '因为我饿了'],
      replies: [{ reply: '为什么呢？', end: false }, { reply: '你说得真清楚，下次再聊！', end: true }],
    })
    const done = s.run()
    await untilChild(s, 0)
    s.finishTurn()
    await untilChild(s, 1)
    s.finishTurn()
    await done
    expect(spoken).toEqual([OPENER, '为什么呢？', '你说得真清楚，下次再聊！'])
    expect(s.status).toBe('done')
    expect(s.turns.map((t) => t.role)).toEqual(['teacher', 'child', 'teacher', 'child', 'teacher'])
    const last = saved.at(-1)!
    expect(last.done).toBe(true)
    expect(last.turns[1].text).toBe('我会去找胡萝卜')
    await s.closed
  })

  it('saves after every turn', async () => {
    const { s, saved } = setup({ texts: ['我喜欢'] })
    void s.run()
    await untilChild(s, 0)
    s.finishTurn()
    await untilChild(s, 1)
    expect(saved.at(-1)!.turns.map((t) => t.role)).toEqual(['teacher', 'child', 'teacher'])
    expect(saved.at(-1)!.done).toBe(false)
    s.end()
    await s.closed
  })

  it('passes the elapsed time to the phase rules', async () => {
    const { s, phases, advance } = setup({ texts: ['我喜欢', '因为好玩'] })
    void s.run()
    await untilChild(s, 0)
    advance(100)
    s.finishTurn()
    await untilChild(s, 1)
    advance(100)
    s.finishTurn()
    await untilChild(s, 2)
    expect(phases).toEqual(['continue', 'may_end'])
    s.end()
    await s.closed
  })

  it('wraps up after two silent turns', async () => {
    const { s, phases } = setup({ texts: ['', ''] })
    const done = s.run()
    await untilChild(s, 0)
    s.finishTurn()
    await untilChild(s, 1)
    s.finishTurn()
    await done
    expect(phases).toEqual(['continue', 'must_end'])
    expect(s.turns.at(-1)!.text).toBe('今天就聊到这里')
  })

  it('ends with the fixed goodbye when the model fails', async () => {
    const { s, spoken } = setup({ texts: ['我喜欢'], replies: [null] })
    const done = s.run()
    await untilChild(s, 0)
    s.finishTurn()
    await done
    expect(spoken.at(-1)).toBe(FALLBACK_END)
    expect(s.status).toBe('done')
  })

  it('ends the turn by itself after 60 seconds', async () => {
    const { s, advance } = setup({ texts: ['我说了很久'] })
    void s.run()
    await untilChild(s, 0)
    advance(59)
    s.tick()
    expect(s.childSec).toBe(59)
    expect(s.status).toBe('child')
    advance(1)
    s.tick()
    await untilChild(s, 1)
    s.end()
    await s.closed
  })

  it('waits for "我听完了" when the teacher could not be heard', async () => {
    const { s } = setup({ speakOk: false })
    void s.run()
    await vi.waitFor(() => expect(s.needsAck).toBe(true))
    expect(s.status).toBe('teacher')
    s.ack()
    await untilChild(s, 0)
    expect(s.needsAck).toBe(false)
    s.end()
    await s.closed
  })

  it('manual end before the child spoke is not a finished chat', async () => {
    const { s, saved, deps } = setup()
    void s.run()
    await untilChild(s, 0)
    s.end()
    await s.closed
    expect(s.status).toBe('done')
    expect(deps.stopSpeaking).toHaveBeenCalled()
    expect(saved.at(-1)!.done).toBe(false)
  })

  it('manual end after the child spoke keeps the turns and marks it done', async () => {
    const { s, saved, advance } = setup({ texts: ['我喜欢'] })
    void s.run()
    await untilChild(s, 0)
    advance(30)
    s.finishTurn()
    await untilChild(s, 1)
    advance(10)
    s.end()
    await s.closed
    const last = saved.at(-1)!
    expect(last.done).toBe(true)
    expect(last.durationSec).toBe(40)
    expect(last.turns.filter((t) => t.role === 'child')).toHaveLength(1)
  })
})
