import { reactive } from 'vue'
import type { Checkin, Meta, Settings, TaskId } from './types'
import { toDateStr } from './core/date'
import { canCheckin } from './core/checkin'
import { countWords } from './core/wordCount'
import * as repo from './storage/repo'
import { generateQuiz } from './services/deepseek'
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

async function patchCheckin(taskId: TaskId, date: string, patch: Partial<Checkin>) {
  const cur = state.checkins.find((c) => c.taskId === taskId && c.date === date)
  if (!cur) return
  await repo.putCheckin({ ...cur, ...patch })
  state.checkins = await repo.listCheckins()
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
    const questions = await generateQuiz(transcript, taskId, state.apiKey, undefined, state.settings.grade)
    await patchCheckin(taskId, date, {
      quiz: questions.length ? { questions, picks: questions.map(() => null) } : undefined,
    })
    state.quizJobs[key] = questions.length ? 'done' : 'none'
  } catch {
    state.quizJobs[key] = 'none'
  }
}

/** 记录作答；答过的题不能改 */
export async function answerQuiz(taskId: TaskId, date: string, qi: number, pick: number) {
  const cur = state.checkins.find((c) => c.taskId === taskId && c.date === date)
  if (!cur?.quiz || cur.quiz.picks[qi] !== null) return
  const picks = [...cur.quiz.picks]
  picks[qi] = pick
  await patchCheckin(taskId, date, { quiz: { ...cur.quiz, picks } })
}
