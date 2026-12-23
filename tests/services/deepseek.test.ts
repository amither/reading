import { describe, it, expect } from 'vitest'
import { ApiError, chatReply, checkKey, describeError, generateOpener, generateQuiz, synthesize, transcribeWav } from '../../src/services/deepseek'
import { encodeWav } from '../../src/core/wav'
import { defaultSettings } from '../../src/storage/repo'

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const chat = (content: string) => json({ choices: [{ message: { content } }] })
const LONG = '小兔子在草地上快乐地跳来跳去找好吃的胡萝卜'
const quizJson = JSON.stringify({ questions: [{ q: '小兔子在找什么？', options: ['胡萝卜', '石头', '铅笔'], answer: 0, explain: '它在找胡萝卜。' }] })

describe('transcribeWav', () => {
  it('posts multipart with a bearer token and returns the text', async () => {
    let seen: { url: string; init: RequestInit } | null = null
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, init }
      return json({ text: '你好', duration_ms: 1000 })
    }) as unknown as typeof fetch
    expect(await transcribeWav(new Uint8Array([1, 2, 3]), 'sk-x', f)).toBe('你好')
    expect(seen!.url).toBe('https://api.deepseek.com/v1/tools/asr')
    expect((seen!.init.headers as Record<string, string>).Authorization).toBe('Bearer sk-x')
    expect(seen!.init.body).toBeInstanceOf(FormData)
    expect((seen!.init.body as FormData).get('file')).toBeInstanceOf(Blob)
  })
  it('throws ApiError carrying the status', async () => {
    const f = (async () => json({}, 401)) as unknown as typeof fetch
    await expect(transcribeWav(new Uint8Array(1), 'k', f)).rejects.toMatchObject({ status: 401 })
  })
  it('gives up on a request that hangs instead of waiting forever', async () => {
    const f = ((_u: string, init: RequestInit) =>
      new Promise((_, reject) => init.signal?.addEventListener('abort', () => reject(new Error('aborted'))))) as unknown as typeof fetch
    await expect(transcribeWav(new Uint8Array(1), 'k', f, 20)).rejects.toThrow()
  })
})

describe('generateQuiz', () => {
  it('skips the request when the text is too short', async () => {
    let calls = 0
    const f = (async () => { calls++; return chat(quizJson) }) as unknown as typeof fetch
    expect(await generateQuiz('太短', 'chinese', 'k', f)).toEqual([])
    expect(calls).toBe(0)
  })
  it('sends the documented request and returns shuffled questions', async () => {
    let body: any
    const f = (async (_u: string, init: RequestInit) => { body = JSON.parse(init.body as string); return chat(quizJson) }) as unknown as typeof fetch
    const qs = await generateQuiz(LONG, 'chinese', 'k', f)
    expect(body.model).toBe('deepseek-flash')
    expect(body.thinking).toEqual({ type: 'disabled' })
    expect(body.response_format).toEqual({ type: 'json_object' })
    expect(qs).toHaveLength(1)
    expect(qs[0].options[qs[0].answer]).toBe('胡萝卜')
  })
  it('retries once when the content is blank', async () => {
    const replies = [chat('      '), chat(quizJson)]
    let calls = 0
    const f = (async () => replies[calls++]) as unknown as typeof fetch
    expect(await generateQuiz(LONG, 'chinese', 'k', f)).toHaveLength(1)
    expect(calls).toBe(2)
  })
  it('does not retry when the model deliberately returns no questions', async () => {
    let calls = 0
    const f = (async () => { calls++; return chat('{"questions":[]}') }) as unknown as typeof fetch
    expect(await generateQuiz(LONG, 'chinese', 'k', f)).toEqual([])
    expect(calls).toBe(1)
  })
})

describe('error messages', () => {
  it('maps common statuses', () => {
    expect(describeError(new ApiError(401, 'x'))).toBe('密钥无效')
    expect(describeError(new ApiError(402, 'x'))).toBe('账户余额不足')
    expect(describeError(new TypeError('Failed to fetch'))).toBe('网络连接失败')
  })
  it('checkKey reports success and failure', async () => {
    const ok = (async () => chat('{"ok":true}')) as unknown as typeof fetch
    const bad = (async () => json({}, 401)) as unknown as typeof fetch
    expect(await checkKey('k', ok)).toBe('密钥可用')
    expect(await checkKey('k', bad)).toBe('密钥无效')
  })
})

describe('synthesize', () => {
  const wav = encodeWav(new Float32Array(800).fill(0.1), 16000)
  it('posts the text with the stella voice and returns the wav', async () => {
    let seen: { url: string; body: any } | null = null
    const f = (async (url: string, init: RequestInit) => {
      seen = { url, body: JSON.parse(init.body as string) }
      return new Response(wav.slice(), { headers: { 'Content-Type': 'audio/wav' } })
    }) as unknown as typeof fetch
    const out = await synthesize('你好', 'sk-x', f)
    expect(seen!.url).toBe('https://api.deepseek.com/v1/tools/tts')
    expect(seen!.body).toEqual({ text: '你好', voice_id: 'stella', format: 'wav' })
    expect(out.byteLength).toBe(wav.length)
  })
  it('fails on a truncated response', async () => {
    const f = (async () => new Response(wav.slice(0, 500))) as unknown as typeof fetch
    await expect(synthesize('你好', 'k', f)).rejects.toThrow('不完整')
  })
  it('throws ApiError carrying the status', async () => {
    const f = (async () => json({}, 400)) as unknown as typeof fetch
    await expect(synthesize('你好', 'k', f)).rejects.toMatchObject({ status: 400 })
  })
})

describe('generateOpener', () => {
  const ctx = { taskId: 'chinese' as const, task: defaultSettings().tasks.chinese, transcript: LONG, grade: '' }
  it('returns the question', async () => {
    const f = (async () => chat('{"question":"如果你是小兔子，你会怎么做？"}')) as unknown as typeof fetch
    expect(await generateOpener(ctx, 'k', f)).toBe('如果你是小兔子，你会怎么做？')
  })
  it('retries once after a bad answer or a failed request, then gives up', async () => {
    let calls = 0
    const f = (async () => (++calls === 1 ? json({}, 500) : chat('   '))) as unknown as typeof fetch
    expect(await generateOpener(ctx, 'k', f)).toBe('')
    expect(calls).toBe(2)
  })
})

describe('chatReply', () => {
  const msgs = [{ role: 'user' as const, content: '我喜欢' }]
  it('returns the reply corrected for the phase', async () => {
    const f = (async () => chat('{"reply":"为什么？","end":true}')) as unknown as typeof fetch
    expect(await chatReply(msgs, 'continue', 'k', f)).toEqual({ reply: '为什么？', end: false })
  })
  it('sends assistant turns through unchanged', async () => {
    let body: any
    const f = (async (_u: string, init: RequestInit) => { body = JSON.parse(init.body as string); return chat('{"reply":"好","end":false}') }) as unknown as typeof fetch
    await chatReply([{ role: 'assistant', content: '问' }, ...msgs], 'continue', 'k', f)
    expect(body.messages[0]).toEqual({ role: 'assistant', content: '问' })
  })
  it('retries once and returns null when both attempts fail', async () => {
    let calls = 0
    const f = (async () => { calls++; return json({}, 503) }) as unknown as typeof fetch
    expect(await chatReply(msgs, 'continue', 'k', f)).toBeNull()
    expect(calls).toBe(2)
  })
})
