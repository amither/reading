import 'fake-indexeddb/auto'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { answerQuiz, jobKey, openerVoice, prepareChat, reload, runQuiz, saveChat, saveChatAudio, state, updateApiKey } from '../../src/store'
import { clearRecords, getAudio, saveCheckin } from '../../src/storage/repo'
import { encodeWav } from '../../src/core/wav'
import type { Checkin } from '../../src/types'

const LONG = '小兔子在草地上快乐地跳来跳去找好吃的胡萝卜'
const DATE = '2026-11-23'
const KEY = jobKey('chinese', DATE)
const quizJson = JSON.stringify({ questions: [{ q: '小兔子在找什么？', options: ['胡萝卜', '石头', '铅笔'], answer: 0, explain: '它在找胡萝卜。' }] })
const openerJson = JSON.stringify({ question: '如果你是小兔子，你会怎么做？' })
const checkin: Checkin = { taskId: 'chinese', date: DATE, submittedAt: 1, isMakeup: false, durationSec: 30, audioId: 'a1' }
const wav = encodeWav(new Float32Array(800).fill(0.1), 16000)

let bodies: string[]
/** 按请求内容分别回应：开场题、选择题、语音合成 */
function stub(o: { quizStatus?: number; openerStatus?: number } = {}) {
  bodies = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url.includes('/v1/tools/tts')) return new Response(wav.slice())
    const body = String(init.body)
    bodies.push(body)
    // 选择题的提示词里也有“开放题”三个字，用开场题提示词独有的句子来区分
    const isOpener = body.includes('鼓励孩子开口表达')
    const status = (isOpener ? o.openerStatus : o.quizStatus) ?? 200
    const content = isOpener ? openerJson : quizJson
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status })
  })
}

beforeEach(async () => {
  await clearRecords()
  await saveCheckin(checkin, { id: 'a1', data: new Uint8Array([1]).buffer, mimeType: 'audio/mp4', durationSec: 30 })
  await updateApiKey('sk-test')
  await reload()
  state.chatJobs = {}
})
afterEach(() => vi.unstubAllGlobals())

describe('prepareChat', () => {
  it('saves the opener and prefetches its voice', async () => {
    stub()
    await patchTranscript(LONG)
    await prepareChat('chinese', DATE)
    expect(state.checkins[0].chat).toEqual({ opener: '如果你是小兔子，你会怎么做？', turns: [], durationSec: 0, done: false })
    expect(state.chatJobs[KEY]).toBe('done')
    expect((await openerVoice('chinese', DATE))?.byteLength).toBe(wav.length)
  })
  it('asks about the task itself when nothing was recognised', async () => {
    stub()
    await prepareChat('chinese', DATE)
    expect(bodies[0]).toContain(state.settings.tasks.chinese.title)
  })
  it('keeps an existing opener without asking again', async () => {
    stub()
    await prepareChat('chinese', DATE)
    const n = bodies.length
    await prepareChat('chinese', DATE)
    expect(bodies.length).toBe(n)
  })
  it('marks none without an api key', async () => {
    stub()
    await updateApiKey('')
    await prepareChat('chinese', DATE)
    expect(state.chatJobs[KEY]).toBe('none')
    expect(bodies).toHaveLength(0)
  })
  it('marks none when the opener cannot be generated', async () => {
    stub({ openerStatus: 500 })
    await prepareChat('chinese', DATE)
    expect(state.checkins[0].chat).toBeUndefined()
    expect(state.chatJobs[KEY]).toBe('none')
  })
})

describe('runQuiz prepares the chat', () => {
  it('after the questions', async () => {
    stub()
    await runQuiz('chinese', DATE, { finish: async () => LONG })
    expect(state.checkins[0].quiz?.questions).toHaveLength(1)
    expect(state.checkins[0].chat?.opener).toBeTruthy()
  })
  it('waits for recognition when prepareChat is called early', async () => {
    stub()
    let release!: (t: string) => void
    const pending = new Promise<string>((r) => { release = r })
    const run = runQuiz('chinese', DATE, { finish: () => pending })
    await prepareChat('chinese', DATE)
    expect(bodies).toHaveLength(0)
    release(LONG)
    await run
    expect(bodies.some((b) => b.includes('鼓励孩子开口表达') && b.includes(LONG))).toBe(true)
    expect(state.checkins[0].chat?.opener).toBeTruthy()
  })
  it('even when the quiz request fails', async () => {
    stub({ quizStatus: 500 })
    await runQuiz('chinese', DATE, { finish: async () => LONG })
    expect(state.checkins[0].quiz).toBeUndefined()
    expect(state.quizJobs[KEY]).toBe('none')
    expect(state.checkins[0].chat?.opener).toBeTruthy()
  })
  it('even when the text is too short for questions', async () => {
    stub()
    await runQuiz('chinese', DATE, { finish: async () => '太短' })
    expect(state.checkins[0].quiz).toBeUndefined()
    expect(state.checkins[0].chat?.opener).toBeTruthy()
  })
})

describe('saving the chat', () => {
  it('stores turns and then the recording', async () => {
    stub()
    await prepareChat('chinese', DATE)
    const turns = [{ role: 'teacher' as const, text: '问' }, { role: 'child' as const, text: '答' }]
    await saveChat('chinese', DATE, { opener: '问', turns, durationSec: 200, done: true })
    await saveChatAudio('chinese', DATE, { blob: new Blob([new Uint8Array([5, 6])]), mimeType: 'audio/mp4', durationSec: 80 })
    const chat = state.checkins[0].chat!
    expect(chat.turns).toEqual(turns)
    expect(chat.done).toBe(true)
    const audio = await getAudio(chat.audioId!)
    expect(audio?.durationSec).toBe(80)
    expect(new Uint8Array(audio!.data)).toEqual(new Uint8Array([5, 6]))
  })
  it('saveChatAudio without a chat writes nothing', async () => {
    const before = JSON.stringify(state.checkins[0])
    await saveChatAudio('chinese', DATE, { blob: new Blob([new Uint8Array([5])]), mimeType: 'audio/mp4', durationSec: 1 })
    expect(JSON.stringify(state.checkins[0])).toBe(before)
  })
  it('saveChat after saveChatAudio keeps the audioId', async () => {
    stub()
    await prepareChat('chinese', DATE)
    await saveChatAudio('chinese', DATE, { blob: new Blob([new Uint8Array([5])]), mimeType: 'audio/mp4', durationSec: 1 })
    const id = state.checkins[0].chat!.audioId
    expect(id).toBeTruthy()
    await saveChat('chinese', DATE, { opener: '问', turns: [], durationSec: 5, done: true })
    expect(state.checkins[0].chat?.audioId).toBe(id)
  })
  it('concurrent writes do not overwrite each other', async () => {
    stub()
    await runQuiz('chinese', DATE, { finish: async () => LONG })
    await Promise.all([
      answerQuiz('chinese', DATE, 0, 1),
      saveChat('chinese', DATE, { opener: '问', turns: [{ role: 'child', text: '答' }], durationSec: 10, done: true }),
    ])
    expect(state.checkins[0].quiz?.picks).toEqual([1])
    expect(state.checkins[0].chat?.done).toBe(true)
  })
})

/** 模拟已经识别过的打卡 */
async function patchTranscript(transcript: string) {
  const { putCheckin, listCheckins } = await import('../../src/storage/repo')
  await putCheckin({ ...checkin, transcript })
  state.checkins = await listCheckins()
}
