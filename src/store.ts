import { reactive } from 'vue'
import type { ChatData, Checkin, Meta, Settings, TaskId } from './types'
import { toDateStr } from './core/date'
import { canCheckin } from './core/checkin'
import { countWords } from './core/wordCount'
import type { ChatContext } from './core/chat'
import * as repo from './storage/repo'
import { generateOpener, generateQuiz, synthesize } from './services/deepseek'
import { LiveAsr } from './services/liveAsr'
import { PCM_RATE } from './services/pcmTap'
import { decodeToPcm16k } from './services/audioDecode'

export const state = reactive({
  ready: false,
  today: toDateStr(new Date()),
  settings: repo.defaultSettings() as Settings,
  checkins: [] as Checkin[],
  roster: null as string[] | null,
  meta: { a2hsPrompted: false } as Meta,
  apiKey: '',
  quizJobs: {} as Record<string, 'running' | 'done' | 'none'>,
  chatJobs: {} as Record<string, 'running' | 'done' | 'none'>,
})

export async function reload() {
  state.settings = await repo.loadSettings()
  state.checkins = await repo.listCheckins()
  state.roster = await repo.loadRoster()
  state.meta = await repo.loadMeta()
  state.apiKey = await repo.loadApiKey()
  state.today = toDateStr(new Date())
  state.ready = true
}

/** 回到前台或跨天时刷新“今天” */
export function refreshToday() {
  state.today = toDateStr(new Date())
}

export async function updateSettings(s: Settings) {
  await repo.saveSettings(s)
  state.settings = s
}

export async function updateRoster(names: string[] | null) {
  await repo.saveRoster(names)
  state.roster = names
}

export async function markA2hsPrompted() {
  state.meta = { ...state.meta, a2hsPrompted: true }
  await repo.saveMeta(state.meta)
}

export async function submitCheckin(
  taskId: TaskId,
  date: string,
  audio: { blob: Blob; mimeType: string; durationSec: number },
) {
  const verdict = canCheckin(state.checkins, taskId, date, state.today)
  if (!verdict.ok) throw new Error(verdict.reason)
  const audioId = crypto.randomUUID()
  const data = await audio.blob.arrayBuffer()
  const checkin: Checkin = { taskId, date, submittedAt: Date.now(), isMakeup: verdict.isMakeup, durationSec: audio.durationSec, audioId }
  await repo.saveCheckin(checkin, { id: audioId, data, mimeType: audio.mimeType, durationSec: audio.durationSec })
  state.checkins = await repo.listCheckins()
}

export const jobKey = (taskId: TaskId, date: string) => `${taskId}|${date}`

export async function updateApiKey(key: string) {
  await repo.saveApiKey(key)
  state.apiKey = key
}

// 写回打卡记录要排队：出题、开场题、聊天、答题可能同时在写，每次都基于最新的记录修改，不会互相覆盖
let writes: Promise<unknown> = Promise.resolve()

function patchCheckin(taskId: TaskId, date: string, patch: Partial<Checkin> | ((cur: Checkin) => Partial<Checkin>)): Promise<void> {
  const run = writes.then(async () => {
    const cur = state.checkins.find((c) => c.taskId === taskId && c.date === date)
    if (!cur) return
    await repo.putCheckin({ ...cur, ...(typeof patch === 'function' ? patch(cur) : patch) })
    state.checkins = await repo.listCheckins()
  })
  writes = run.catch(() => {})
  return run
}

type LiveLike = { finish(): Promise<string>; stats?: { pcmSec: number; failed: number } }
type Decode = (data: ArrayBuffer) => Promise<Float32Array>

/** 实时识别是否完整：没有失败段，且收到的音频不少于录音时长的八成 */
function liveComplete(live: LiveLike, text: string, durationSec: number): boolean {
  if (!text.trim()) return false
  if (!live.stats) return true
  return live.stats.failed === 0 && live.stats.pcmSec >= durationSec * 0.8
}

/** 用保存的录音文件重新识别（实时识别缺失或不完整时的兜底） */
async function transcribeSaved(audioId: string, decode: Decode): Promise<string> {
  const a = await repo.getAudio(audioId)
  if (!a) throw new Error('录音不存在')
  const pcm = await decode(a.data)
  const asr = new LiveAsr(state.apiKey)
  const step = PCM_RATE
  for (let i = 0; i < pcm.length; i += step) asr.push(pcm.subarray(i, i + step))
  const text = await asr.finish()
  if (asr.stats.failed) throw new Error(`${asr.stats.failed} 段识别失败${text ? '（其余已识别）' : ''}`)
  return text
}

/**
 * 后台任务：拿到识别文字 → 写回文字和字数 → 出题 → 写回题目。任何失败都只是“没有题目”。
 * live 为空表示没有实时识别（或是事后点“重新识别”）：已有文字就直接出题，否则用录音文件识别。
 */
export async function runQuiz(taskId: TaskId, date: string, live: LiveLike | null, decode: Decode = decodeToPcm16k) {
  const key = jobKey(taskId, date)
  state.quizJobs[key] = 'running'
  try {
    const cur = state.checkins.find((c) => c.taskId === taskId && c.date === date)
    if (!cur) throw new Error('没有打卡记录')
    let transcript = ''
    const notes: string[] = []
    if (live) {
      transcript = await live.finish()
      const s = live.stats
      notes.push(s ? `实时识别：收到 ${s.pcmSec}/${cur.durationSec} 秒，失败 ${s.failed} 段` : '实时识别')
      if (!liveComplete(live, transcript, cur.durationSec)) {
        try {
          transcript = (await transcribeSaved(cur.audioId, decode)) || transcript
          notes.push('已改用录音文件识别')
        } catch (e: any) {
          notes.push(`录音文件识别失败：${e?.message ?? e}`)
        }
      }
    } else if (cur.transcript?.trim()) {
      transcript = cur.transcript
    } else {
      try {
        transcript = await transcribeSaved(cur.audioId, decode)
        notes.push('录音文件识别')
      } catch (e: any) {
        notes.push(`录音文件识别失败：${e?.message ?? e}`)
      }
    }
    if (!transcript.trim()) notes.push('没有识别出文字')
    // 识别完先写回文字和字数：后面出题即使失败，字数也已经有了
    const wordCount = countWords(transcript, taskId)
    await patchCheckin(taskId, date, { transcript, wordCount: wordCount || undefined, ...(notes.length ? { asrNote: notes.join('；') } : {}) })
    // 出题失败也要接着准备聊天：没有选择题时照样可以聊
    try {
      const questions = await generateQuiz(transcript, taskId, state.apiKey, undefined, state.settings.grade)
      await patchCheckin(taskId, date, {
        quiz: questions.length ? { questions, picks: questions.map(() => null) } : undefined,
      })
      state.quizJobs[key] = questions.length ? 'done' : 'none'
    } catch {
      state.quizJobs[key] = 'none'
    }
    await prepareChat(taskId, date, true)
  } catch {
    state.quizJobs[key] = 'none'
  }
}

/** 记录作答；答过的题不能改 */
export async function answerQuiz(taskId: TaskId, date: string, qi: number, pick: number) {
  await patchCheckin(taskId, date, (cur) => {
    if (!cur.quiz || cur.quiz.picks[qi] !== null) return {}
    const picks = [...cur.quiz.picks]
    picks[qi] = pick
    return { quiz: { ...cur.quiz, picks } }
  })
}

/** 开场题的语音：生成开场题后立即合成，只放在内存里 */
const openerVoices = new Map<string, Promise<ArrayBuffer | null>>()

export function openerVoice(taskId: TaskId, date: string): Promise<ArrayBuffer | null> | undefined {
  return openerVoices.get(jobKey(taskId, date))
}

export function chatContext(c: Checkin): ChatContext {
  return { taskId: c.taskId, task: state.settings.tasks[c.taskId], transcript: c.transcript ?? '', grade: state.settings.grade }
}

/** 准备聊天：生成开场题写回打卡记录，并预先合成语音。任何失败都只是没有「聊一聊」 */
export async function prepareChat(taskId: TaskId, date: string, fromQuiz = false) {
  const key = jobKey(taskId, date)
  const cur = state.checkins.find((c) => c.taskId === taskId && c.date === date)
  if (!cur || state.chatJobs[key] === 'running') return
  // 还在识别或出题时，等 runQuiz 自己来准备，免得用空文字生成开场题
  if (!fromQuiz && state.quizJobs[key] === 'running') return
  if (!state.apiKey) {
    state.chatJobs[key] = 'none'
    return
  }
  if (cur.chat?.opener) {
    state.chatJobs[key] = 'done'
    return
  }
  state.chatJobs[key] = 'running'
  try {
    const opener = await generateOpener(chatContext(cur), state.apiKey)
    if (opener) {
      await patchCheckin(taskId, date, (c) => ({ chat: c.chat?.opener ? c.chat : { opener, turns: [], durationSec: 0, done: false } }))
      // 语音要和实际存下的开场题一致
      const stored = state.checkins.find((c) => c.taskId === taskId && c.date === date)?.chat?.opener
      if (stored) openerVoices.set(key, synthesize(stored, state.apiKey).catch(() => null))
    }
    state.chatJobs[key] = opener ? 'done' : 'none'
  } catch {
    state.chatJobs[key] = 'none'
  }
}

/** 保存聊天进度（每轮结束都会调用）；已经存好的录音编号不丢 */
export async function saveChat(taskId: TaskId, date: string, chat: ChatData) {
  await patchCheckin(taskId, date, (c) => ({ chat: { ...chat, audioId: c.chat?.audioId ?? chat.audioId } }))
}

/** 聊天结束后保存孩子说话部分的录音 */
export async function saveChatAudio(taskId: TaskId, date: string, audio: { blob: Blob; mimeType: string; durationSec: number }) {
  // 没有聊天记录就不存录音，免得留下没人引用的音频
  if (!state.checkins.find((c) => c.taskId === taskId && c.date === date)?.chat) return
  const id = crypto.randomUUID()
  await repo.saveAudio({ id, data: await audio.blob.arrayBuffer(), mimeType: audio.mimeType, durationSec: audio.durationSec })
  await patchCheckin(taskId, date, (c) => (c.chat ? { chat: { ...c.chat, audioId: id } } : {}))
}
