import { describe, it, expect, vi } from 'vitest'
import { ChatSession, type ChatDeps, type Reply } from '../../src/services/chatSession'
import { FALLBACK_END, type ChatPhase } from '../../src/core/chat'
import type { ChatData } from '../../src/types'

const OPENER = '如果你是小兔子，你会怎么做？'

function deferred<T>() {
  let resolve!: (v: T) => void
  let reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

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

  describe('lifecycle and end() races', () => {
    it('always finishes when a dep throws', async () => {
      const { s, deps } = setup()
      deps.transcribe = async () => { throw new Error('boom') }
      void s.run()
      await untilChild(s, 0)
      s.finishTurn()
      await s.closed
      expect(s.status).toBe('done')
    })

    it('end() while transcribe is pending drops the late text', async () => {
      const { s, deps } = setup()
      const d = deferred<string>()
      deps.transcribe = () => d.promise
      const reply = vi.spyOn(deps, 'reply')
      void s.run()
      await untilChild(s, 0)
      s.finishTurn()
      await vi.waitFor(() => expect(s.status).toBe('thinking'))
      s.end()
      d.resolve('迟到的话')
      await s.closed
      expect(s.turns.map((t) => t.role)).toEqual(['teacher'])
      expect(reply).not.toHaveBeenCalled()
    })

    it('end() while the child-turn save is pending does not call reply', async () => {
      const { s, deps } = setup({ texts: ['我喜欢'] })
      const gate = deferred<void>()
      const orig = deps.save
      let n = 0
      deps.save = async (c) => { if (++n === 1) await gate.promise; return orig(c) }
      const reply = vi.spyOn(deps, 'reply')
      void s.run()
      await untilChild(s, 0)
      s.finishTurn()
      await vi.waitFor(() => expect(n).toBe(1))
      s.end()
      gate.resolve()
      await s.closed
      expect(reply).not.toHaveBeenCalled()
      expect(s.turns.map((t) => t.role)).toEqual(['teacher', 'child'])
    })

    it('end() while reply is pending adds no teacher turn and speaks nothing more', async () => {
      const { s, deps, spoken } = setup({ texts: ['我喜欢'] })
      const d = deferred<Reply | null>()
      deps.reply = () => d.promise
      void s.run()
      await untilChild(s, 0)
      s.finishTurn()
      await vi.waitFor(() => expect(s.childTurns).toBe(1))
      await vi.waitFor(() => expect(s.status).toBe('thinking'))
      s.end()
      d.resolve({ reply: '迟到的回复', end: false })
      await s.closed
      expect(s.turns.map((t) => t.role)).toEqual(['teacher', 'child'])
      expect(spoken).toEqual([OPENER])
    })

    it('end() while speak is pending never asks for an ack', async () => {
      const { s, deps } = setup()
      const d = deferred<boolean>()
      deps.speak = () => d.promise
      let ack = false
      s.onChange = () => { if (s.needsAck) ack = true }
      void s.run()
      await vi.waitFor(() => expect(s.status).toBe('teacher'))
      s.end()
      d.resolve(false)
      await s.closed
      expect(ack).toBe(false)
      expect(s.needsAck).toBe(false)
    })

    it('end() while waiting for an ack finishes cleanly', async () => {
      const { s } = setup({ speakOk: false })
      void s.run()
      await vi.waitFor(() => expect(s.needsAck).toBe(true))
      s.end()
      await s.closed
      expect(s.status).toBe('done')
      expect(s.needsAck).toBe(false)
    })

    it('end() before run() saves nothing and run() then does nothing', async () => {
      const { s, saved, spoken } = setup()
      s.end()
      await s.closed
      expect(s.status).toBe('done')
      await s.run()
      expect(saved).toHaveLength(0)
      expect(spoken).toHaveLength(0)
    })

    it('end() twice gives exactly one final save', async () => {
      const { s, saved } = setup()
      void s.run()
      await untilChild(s, 0)
      const before = saved.length
      s.end()
      s.end()
      await s.closed
      expect(saved.length - before).toBe(1)
      expect(saved.at(-1)!.done).toBe(false)
    })

    it('run() twice only runs once', async () => {
      const { s, spoken } = setup()
      void s.run()
      void s.run()
      await untilChild(s, 0)
      expect(spoken).toEqual([OPENER])
      s.end()
      await s.closed
    })

    it('closed waits for a slow final save', async () => {
      const { s, deps } = setup()
      const gate = deferred<void>()
      void s.run()
      await untilChild(s, 0)
      deps.save = () => gate.promise
      let closed = false
      void s.closed.then(() => { closed = true })
      s.end()
      await new Promise((r) => setTimeout(r, 20))
      expect(closed).toBe(false)
      gate.resolve()
      await s.closed
      expect(closed).toBe(true)
    })

    it('ignores finishTurn() outside child and ack() outside needsAck', async () => {
      const { s, deps } = setup()
      const d = deferred<boolean>()
      deps.speak = () => d.promise
      void s.run()
      await vi.waitFor(() => expect(s.status).toBe('teacher'))
      s.finishTurn()
      expect(s.status).toBe('teacher')
      d.resolve(true)
      await untilChild(s, 0)
      s.ack()
      expect(s.status).toBe('child')
      const t = deferred<string>()
      deps.transcribe = () => t.promise
      s.finishTurn()
      await vi.waitFor(() => expect(s.status).toBe('thinking'))
      s.finishTurn()
      expect(s.status).toBe('thinking')
      t.resolve('')
      s.end()
      await s.closed
    })

    it('does not hang when onChange synchronously finishes the turn', async () => {
      const { s } = setup({ texts: ['a', 'b'] })
      s.onChange = () => { if (s.status === 'child') s.finishTurn() }
      const done = s.run()
      await vi.waitFor(() => expect(s.childTurns).toBeGreaterThanOrEqual(2))
      s.end()
      await done
      await s.closed
    })
  })
})
