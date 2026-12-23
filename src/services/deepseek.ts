import { buildMessages, enoughText, parseQuiz, shuffleQuestion } from '../core/quiz'
import { buildOpenerMessages, parseOpener, parseReply, type ChatContext, type ChatMessage, type ChatPhase } from '../core/chat'
import { wavComplete } from '../core/wav'
import type { QuizQuestion, TaskId } from '../types'

const BASE = 'https://api.deepseek.com'
const MODEL = 'deepseek-flash'

type Fetch = typeof fetch
type Message = ChatMessage

/** 单次请求超时：网络卡住时不要一直等下去 */
export const ASR_TIMEOUT_MS = 45_000
export const CHAT_TIMEOUT_MS = 60_000
export const TTS_TIMEOUT_MS = 30_000
/** 老师的声音：女声 */
const VOICE = 'stella'

async function fetchWithTimeout(f: Fetch, url: string, init: RequestInit, ms: number): Promise<Response> {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), ms)
  try {
    return await f(url, { ...init, signal: ctrl.signal })
  } finally {
    clearTimeout(timer)
  }
}

export class ApiError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message)
  }
}

/** 语音识别：整段 16-bit PCM WAV（不超过 120 秒） */
export async function transcribeWav(wav: Uint8Array, key: string, f: Fetch = fetch, timeoutMs = ASR_TIMEOUT_MS): Promise<string> {
  const form = new FormData()
  form.append('file', new Blob([wav as BlobPart], { type: 'audio/wav' }), 'segment.wav')
  const res = await fetchWithTimeout(f, `${BASE}/v1/tools/asr`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}` },
    body: form,
  }, timeoutMs)
  if (!res.ok) throw new ApiError(res.status, `ASR ${res.status}`)
  const data = await res.json()
  return typeof data?.text === 'string' ? data.text : ''
}

/** 对话（JSON 输出，关闭思考以降低延迟） */
export async function chatJson(messages: Message[], key: string, f: Fetch = fetch, maxTokens = 1500): Promise<string> {
  const res = await fetchWithTimeout(f, `${BASE}/chat/completions`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: MODEL,
      messages,
      response_format: { type: 'json_object' },
      thinking: { type: 'disabled' },
      temperature: 0.7,
      max_tokens: maxTokens,
    }),
  }, CHAT_TIMEOUT_MS)
  if (!res.ok) throw new ApiError(res.status, `Chat ${res.status}`)
  const data = await res.json()
  return data?.choices?.[0]?.message?.content ?? ''
}

/** 根据识别文字出题；文字太短返回 []；内容为空白时重试一次 */
export async function generateQuiz(transcript: string, taskId: TaskId, key: string, f: Fetch = fetch, grade = ''): Promise<QuizQuestion[]> {
  if (!enoughText(transcript)) return []
  for (let attempt = 0; attempt < 2; attempt++) {
    const content = await chatJson(buildMessages(transcript, taskId, grade), key, f)
    const qs = parseQuiz(content)
    if (qs.length || content.trim()) return qs.map((q) => shuffleQuestion(q))
  }
  return []
}

/** 语音合成：返回完整的 WAV；响应被截断（合成中途失败）时抛错 */
export async function synthesize(text: string, key: string, f: Fetch = fetch, timeoutMs = TTS_TIMEOUT_MS): Promise<ArrayBuffer> {
  const res = await fetchWithTimeout(f, `${BASE}/v1/tools/tts`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, voice_id: VOICE, format: 'wav' }),
  }, timeoutMs)
  if (!res.ok) throw new ApiError(res.status, `TTS ${res.status}`)
  const buf = await res.arrayBuffer()
  if (!wavComplete(buf)) throw new Error('TTS 音频不完整')
  return buf
}

/** 生成开场的开放题；失败或内容不合格时重试一次，仍不行返回空字符串 */
export async function generateOpener(ctx: ChatContext, key: string, f: Fetch = fetch): Promise<string> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const q = parseOpener(await chatJson(buildOpenerMessages(ctx), key, f, 300))
      if (q) return q
    } catch {
      /* 重试一次 */
    }
  }
  return ''
}

/** 老师的下一句；失败或内容不合格时重试一次，仍不行返回 null */
export async function chatReply(messages: Message[], phase: ChatPhase, key: string, f: Fetch = fetch): Promise<{ reply: string; end: boolean } | null> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = parseReply(await chatJson(messages, key, f, 400), phase)
      if (r) return r
    } catch {
      /* 重试一次 */
    }
  }
  return null
}

export function describeError(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.status === 401) return '密钥无效'
    if (e.status === 402) return '账户余额不足'
    if (e.status === 429) return '请求太频繁，请稍后再试'
    return `服务出错（${e.status}）`
  }
  return '网络连接失败'
}

/** 设置页“测试密钥” */
export async function checkKey(key: string, f: Fetch = fetch): Promise<string> {
  try {
    await chatJson([{ role: 'user', content: '请只输出 json：{"ok":true}' }], key, f, 20)
    return '密钥可用'
  } catch (e) {
    return describeError(e)
  }
}
