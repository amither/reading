import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { answerQuiz, jobKey, reload, runQuiz, state, updateApiKey } from '../../src/store'
import { clearRecords, saveCheckin } from '../../src/storage/repo'
import type { Checkin } from '../../src/types'

const LONG = '小兔子在草地上快乐地跳来跳去找好吃的胡萝卜'
const quizJson = JSON.stringify({ questions: [{ q: '小兔子在找什么？', options: ['胡萝卜', '石头', '铅笔'], answer: 0, explain: '它在找胡萝卜。' }] })
const checkin: Checkin = { taskId: 'chinese', date: '2026-11-23', submittedAt: 1, isMakeup: false, durationSec: 30, audioId: 'a1' }

beforeEach(async () => {
  await clearRecords()
  await saveCheckin(checkin, { id: 'a1', data: new Uint8Array([1]).buffer, mimeType: 'audio/mp4', durationSec: 30 })
  await updateApiKey('sk-test')
  await reload()
})
afterEach(() => vi.unstubAllGlobals())

const stubChat = (content: string, status = 200) =>
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status }))

describe('api key', () => {
  it('is kept in the store and survives reload', async () => {
    expect(state.apiKey).toBe('sk-test')
    state.apiKey = ''
    await reload()
    expect(state.apiKey).toBe('sk-test')
  })
})

describe('runQuiz', () => {
  it('saves transcript and questions on the check-in and marks the job done', async () => {
    stubChat(quizJson)
    await runQuiz('chinese', '2026-11-23', { finish: async () => LONG })
    const c = state.checkins[0]
    expect(c.transcript).toBe(LONG)
    expect(c.quiz?.questions).toHaveLength(1)
    expect(c.quiz?.picks).toEqual([null])
    expect(state.quizJobs[jobKey('chinese', '2026-11-23')]).toBe('done')
  })
  it('marks none and keeps the check-in when the text is too short', async () => {
    stubChat(quizJson)
    await runQuiz('chinese', '2026-11-23', { finish: async () => '太短' })
    expect(state.checkins).toHaveLength(1)
    expect(state.checkins[0].quiz).toBeUndefined()
    expect(state.quizJobs[jobKey('chinese', '2026-11-23')]).toBe('none')
  })
  it('marks none when the request fails', async () => {
    stubChat('', 500)
    await runQuiz('chinese', '2026-11-23', { finish: async () => LONG })
    expect(state.checkins[0].quiz).toBeUndefined()
    expect(state.quizJobs[jobKey('chinese', '2026-11-23')]).toBe('none')
  })
  it('keeps the transcript and word count even when quiz generation fails', async () => {
    stubChat('', 500)
    await runQuiz('chinese', '2026-11-23', { finish: async () => LONG })
    const c = state.checkins[0]
    expect(c.transcript).toBe(LONG)
    expect(c.wordCount).toBe(LONG.length)
    expect(c.quiz).toBeUndefined()
  })
  it('stores the word count as soon as recognition finishes, before the quiz is ready', async () => {
    let release!: (t: string) => void
    stubChat(quizJson)
    const p = runQuiz('chinese', '2026-11-23', { finish: () => new Promise<string>((r) => (release = r)) })
    release(LONG)
    await vi.waitFor(() => expect(state.checkins[0].transcript).toBe(LONG))
    expect(state.checkins[0].wordCount).toBe(LONG.length)
    await p
  })
  it('is running while recognition is still finishing', async () => {
    stubChat(quizJson)
    let release!: (t: string) => void
    const p = runQuiz('chinese', '2026-11-23', { finish: () => new Promise<string>((r) => (release = r)) })
    expect(state.quizJobs[jobKey('chinese', '2026-11-23')]).toBe('running')
    release(LONG)
    await p
  })
})

describe('grade in the prompt', () => {
  it('sends the grade from settings to the model', async () => {
    const bodies: string[] = []
    vi.stubGlobal('fetch', async (_u: string, init: RequestInit) => {
      bodies.push(String(init.body))
      return new Response(JSON.stringify({ choices: [{ message: { content: quizJson } }] }))
    })
    state.settings.grade = '三年级'
    await runQuiz('chinese', '2026-11-23', { finish: async () => LONG })
    // 第一次请求是出题，之后才是开场题和语音合成
    expect(JSON.parse(bodies[0]).messages[0].content).toContain('三年级')
    expect(bodies[0]).not.toContain('一年级')
  })
})

describe('answerQuiz', () => {
  it('records a pick once and ignores later changes', async () => {
    stubChat(quizJson)
    await runQuiz('chinese', '2026-11-23', { finish: async () => LONG })
    await answerQuiz('chinese', '2026-11-23', 0, 1)
    await answerQuiz('chinese', '2026-11-23', 0, 2)
    expect(state.checkins[0].quiz?.picks).toEqual([1])
  })
})

describe('recognition fallback', () => {
  const pcm = (sec: number) => new Float32Array(sec * 16000).fill(0.3)
  let asrCalls: number
  beforeEach(() => {
    asrCalls = 0
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.includes('/v1/tools/asr')) {
        asrCalls++
        return new Response(JSON.stringify({ text: LONG }))
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: quizJson } }] }))
    })
  })

  it('transcribes the saved recording when live recognition got too little audio', async () => {
    const decode = vi.fn(async () => pcm(10))
    await runQuiz('chinese', '2026-11-23', { finish: async () => '', stats: { pcmSec: 2, failed: 0 } }, decode)
    const c = state.checkins[0]
    expect(decode).toHaveBeenCalledOnce()
    expect(c.transcript).toBe(LONG)
    expect(c.wordCount).toBe(LONG.length)
    expect(c.quiz?.questions).toHaveLength(1)
  })

  it('transcribes the saved recording when there was no live recognition at all', async () => {
    await runQuiz('chinese', '2026-11-23', null, async () => pcm(10))
    expect(state.checkins[0].transcript).toBe(LONG)
    expect(state.quizJobs[jobKey('chinese', '2026-11-23')]).toBe('done')
  })

  it('does not touch the recording when live recognition was complete', async () => {
    const decode = vi.fn(async () => pcm(10))
    await runQuiz('chinese', '2026-11-23', { finish: async () => LONG, stats: { pcmSec: 30, failed: 0 } }, decode)
    expect(decode).not.toHaveBeenCalled()
    expect(asrCalls).toBe(0)
  })

  it('falls back when a live segment failed', async () => {
    const decode = vi.fn(async () => pcm(10))
    await runQuiz('chinese', '2026-11-23', { finish: async () => '半句', stats: { pcmSec: 30, failed: 1 } }, decode)
    expect(decode).toHaveBeenCalledOnce()
    expect(state.checkins[0].transcript).toBe(LONG)
  })

  it('reuses the saved transcript on retry instead of recognising again', async () => {
    await runQuiz('chinese', '2026-11-23', { finish: async () => LONG, stats: { pcmSec: 30, failed: 0 } })
    const decode = vi.fn(async () => pcm(10))
    await runQuiz('chinese', '2026-11-23', null, decode)
    expect(decode).not.toHaveBeenCalled()
    expect(asrCalls).toBe(0)
    expect(state.checkins[0].quiz?.questions).toHaveLength(1)
  })

  it('keeps a note of why recognition came back empty', async () => {
    await runQuiz('chinese', '2026-11-23', { finish: async () => '', stats: { pcmSec: 0, failed: 0 } }, async () => {
      throw new Error('bad audio')
    })
    const c = state.checkins[0]
    expect(c.transcript).toBe('')
    expect(c.asrNote).toContain('0/30')
    expect(c.asrNote).toContain('bad audio')
    expect(state.quizJobs[jobKey('chinese', '2026-11-23')]).toBe('none')
  })
})
