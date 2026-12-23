# 读后聊一聊 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 选择题之后加一段 3～5 分钟的语音对话：老师（DeepSeek TTS）念开放题，孩子说完点「我说完了」，识别后大模型肯定并追问，来回几轮后总结鼓励。

**Architecture:** 规则和提示词是 `src/core/chat.ts` 里的纯函数。网络调用在 `src/services/deepseek.ts`（新增 TTS、开场题、每轮回复）。一次对话由 `src/services/chatSession.ts` 的状态机驱动，外部能力（播放、取音、识别、对话、保存、时钟）通过 `ChatDeps` 注入，测试时全部用假的。浏览器里的实现放在 `chatDeps.ts` 和 `teacherVoice.ts`。录音复用现有 `Recorder`：老师说话时暂停，孩子说话时恢复，一份录音同时提供回放音频和每轮的 PCM。开场题在 `runQuiz` 出完选择题后生成，语音预先合成放在内存里。

**Tech Stack:** 沿用现有栈（Vue 3、TypeScript、Vite、Vitest、fake-indexeddb），不新增依赖。

**Spec:** `docs/superpowers/specs/2026-12-23-reading-chat-design.md`

**Branch:** 从 `main` 新建 `feat/chat`：`git checkout -b feat/chat`

**命令：** 单测 `npx vitest run <file>`；全部测试 `npm test`；类型检查加构建 `npm run build`。

---

## File Structure

```
src/types.ts                       修改：ChatTurn、ChatData，Checkin.chat
src/core/wav.ts                    修改：wavComplete（TTS 截断检测）
src/core/chat.ts                   新增：时长阶段、没说话判断、解析、提示词、时长格式化
src/services/deepseek.ts           修改：Message 支持 assistant；synthesize、generateOpener、chatReply
src/services/liveAsr.ts            修改：transcribeOnce（识别一轮）
src/services/chatSession.ts        新增：ChatSession 状态机和 ChatDeps 接口
src/services/teacherVoice.ts       新增：播放 TTS 的 wav，speechSynthesis 兜底
src/services/chatDeps.ts           新增：浏览器里的 ChatDeps 组装
src/storage/repo.ts                修改：saveAudio
src/storage/backup.ts              修改：恢复时保留聊天录音
src/store.ts                       修改：写回排队、chatJobs、prepareChat、openerVoice、saveChat、saveChatAudio、runQuiz 末尾准备聊天
src/components/ChatLog.vue         新增：对话气泡列表
src/components/ChatInvite.vue      新增：「聊一聊」邀请卡片
src/views/Chat.vue                 新增：聊天页
src/views/Quiz.vue                 修改：结果页和"没有题目"页加邀请卡片
src/views/CheckinRecord.vue        修改：显示聊天记录、录音和入口
src/router.ts                      修改：/task/:id/chat/:date
tests/core/wav.test.ts             修改
tests/core/chat.test.ts            新增
tests/services/deepseek.test.ts    修改
tests/services/liveAsr.test.ts     修改
tests/services/chatSession.test.ts 新增
tests/storage/backup.test.ts       修改
tests/store/chat.test.ts           新增
```

---

### Task 1: 数据类型与 WAV 完整性检查

**Files:**
- Modify: `src/types.ts`
- Modify: `src/core/wav.ts`
- Test: `tests/core/wav.test.ts`

- [ ] **Step 1: 增加类型**

在 `src/types.ts` 的 `Checkin` 里 `quiz?: QuizData` 下面加一行：

```ts
  chat?: ChatData
```

文件末尾追加：

```ts
export interface ChatTurn {
  role: 'teacher' | 'child'
  text: string // 孩子没说话或没识别出来时为空字符串
}

export interface ChatData {
  opener: string // 开场的开放题
  turns: ChatTurn[] // 第一条是老师念的开场题
  durationSec: number // 从老师开口到结束
  audioId?: string // 孩子说话部分的录音
  done: boolean // 孩子至少说过一轮并且已结束
}
```

- [ ] **Step 2: 写失败的测试**

在 `tests/core/wav.test.ts` 顶部的 import 改为：

```ts
import { Resampler, encodeWav, findQuietCut, wavComplete } from '../../src/core/wav'
```

文件末尾追加：

```ts
describe('wavComplete', () => {
  const wav = () => encodeWav(new Float32Array(1000).fill(0.1), 16000)
  const buf = (u: Uint8Array) => u.slice().buffer as ArrayBuffer
  it('accepts a whole file', () => {
    expect(wavComplete(buf(wav()))).toBe(true)
  })
  it('rejects a file cut off in the middle of the data', () => {
    expect(wavComplete(buf(wav().subarray(0, 900)))).toBe(false)
  })
  it('accepts a streamed file whose header carries a placeholder length', () => {
    const u = wav()
    new DataView(u.buffer).setUint32(40, 0xffffffff, true)
    expect(wavComplete(buf(u))).toBe(true)
  })
  it('rejects anything that is not a wav or has no samples', () => {
    expect(wavComplete(buf(new TextEncoder().encode('{"error":"x"}')))).toBe(false)
    expect(wavComplete(buf(encodeWav(new Float32Array(0), 16000)))).toBe(false)
  })
})
```

- [ ] **Step 3: 运行，确认失败**

Run: `npx vitest run tests/core/wav.test.ts`
Expected: FAIL，提示 `wavComplete` 不存在。

- [ ] **Step 4: 实现**

在 `src/core/wav.ts` 末尾追加：

```ts
/**
 * TTS 返回的 WAV 是否完整：合成中途失败时响应会被截断。
 * 流式返回的头里数据长度可能是占位值（0 或 0xFFFFFFFF），这时只要求有数据。
 */
export function wavComplete(buf: ArrayBuffer): boolean {
  if (buf.byteLength <= 44) return false
  const v = new DataView(buf)
  const tag = (o: number) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3))
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') return false
  let o = 12
  while (o + 8 <= buf.byteLength) {
    const size = v.getUint32(o + 4, true)
    if (tag(o) === 'data') {
      const have = buf.byteLength - o - 8
      if (size === 0 || size === 0xffffffff) return have > 0
      return have >= size
    }
    o += 8 + size + (size % 2)
  }
  return false
}
```

- [ ] **Step 5: 运行，确认通过**

Run: `npx vitest run tests/core/wav.test.ts`
Expected: PASS

- [ ] **Step 6: 提交**

```bash
git add src/types.ts src/core/wav.ts tests/core/wav.test.ts
git commit -m "feat(chat): chat data types and wav completeness check"
```

---

### Task 2: 对话规则与提示词（`src/core/chat.ts`）

**Files:**
- Create: `src/core/chat.ts`
- Test: `tests/core/chat.test.ts`

- [ ] **Step 1: 写失败的测试**

新建 `tests/core/chat.test.ts`：

```ts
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
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run tests/core/chat.test.ts`
Expected: FAIL，找不到 `src/core/chat`。

- [ ] **Step 3: 实现**

新建 `src/core/chat.ts`：

```ts
import { enoughText } from './quiz'
import type { ChatTurn, TaskId, TaskText } from '../types'

/** 不到这个时长必须继续追问 */
export const CONTINUE_SEC = 180
/** 到这个时长必须收尾 */
export const MUST_END_SEC = 270
/** 孩子说到第几轮必须收尾 */
export const MAX_TURNS = 8
/** 连续几轮没说话就收尾 */
export const MAX_SILENT = 2
/** 孩子每轮最长说多久，到了自动结束本轮 */
export const TURN_MAX_SEC = 60
/** 本轮说到这个时长时提示孩子说完点按钮 */
export const TURN_HINT_SEC = 50
/** 对话接口失败时的结束语 */
export const FALLBACK_END = '今天聊得很开心，下次再聊吧！'
/** 识别文字放进提示词的最大长度，读得很长时只取开头 */
const MAX_CONTEXT = 1500

export type ChatPhase = 'continue' | 'may_end' | 'must_end'
export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string }

export interface ChatContext {
  taskId: TaskId
  task: TaskText
  transcript: string
  grade: string
}

/** 由代码决定的时长阶段：elapsedSec 从老师开口算起，childTurns 是孩子已说的轮数 */
export function chatPhase(elapsedSec: number, childTurns: number, silentStreak: number): ChatPhase {
  if (elapsedSec >= MUST_END_SEC || childTurns >= MAX_TURNS || silentStreak >= MAX_SILENT) return 'must_end'
  if (elapsedSec >= CONTINUE_SEC) return 'may_end'
  return 'continue'
}

/** 去掉标点、符号和空白后不足 2 个字，就当作孩子没说话 */
export function isSilent(text: string): boolean {
  return text.replace(/[\s\p{P}\p{S}]/gu, '').length < 2
}

export function spokenCount(turns: ChatTurn[]): number {
  return turns.filter((t) => t.role === 'child' && !isSilent(t.text)).length
}

export function formatDuration(sec: number): string {
  const m = Math.floor(sec / 60)
  const s = sec % 60
  return m ? `${m} 分 ${s} 秒` : `${s} 秒`
}

function parseJson(raw: string): any {
  const text = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '')
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

export function parseOpener(raw: string): string {
  const d = parseJson(raw)
  return typeof d?.question === 'string' ? d.question.trim() : ''
}

/** 解析老师的回应，并按阶段修正 end：还不能结束时忽略 end，必须结束时强制 end */
export function parseReply(raw: string, phase: ChatPhase): { reply: string; end: boolean } | null {
  const d = parseJson(raw)
  const reply = typeof d?.reply === 'string' ? d.reply.trim() : ''
  if (!reply) return null
  const end = phase === 'must_end' ? true : phase === 'continue' ? false : d.end === true
  return { reply, end }
}

function levelLine(grade: string): { level: string; fit: string } {
  const g = grade.trim()
  return { level: g ? `${g}的孩子` : '小学生', fit: g ? `用词要符合${g}的水平。` : '' }
}

function langLine(taskId: TaskId): string {
  return taskId === 'english'
    ? '孩子读的是英语内容。你用简单的中文说话，需要时可以引用原文里的英文单词；孩子用中文或英文回答都可以。'
    : '孩子读的是语文内容，你用简单的中文说话。'
}

/** 读了什么：识别文字足够就用文字，否则用任务的标题和简介 */
function readingLine(ctx: ChatContext): string {
  if (enoughText(ctx.transcript)) {
    return `孩子刚才朗读内容的语音识别文字（可能有错别字或断句错误，请忽略这些错误）：\n${ctx.transcript.slice(0, MAX_CONTEXT)}`
  }
  return `没有识别出孩子朗读的具体内容。今天的朗读任务是「${ctx.task.title}」：${ctx.task.desc}\n可以问孩子今天读了什么、最喜欢哪里、读的时候想到了什么。`
}

const SPOKEN = '像面对面说话一样口语化，不用表情符号和括号。'

export function buildOpenerMessages(ctx: ChatContext): ChatMessage[] {
  const { level, fit } = levelLine(ctx.grade)
  const system = [
    `你是小学生的阅读老师，读完后要用语音和${level}聊一聊，鼓励孩子开口表达。${fit}`,
    '请出1道开放题：没有标准答案；把读到的内容和孩子自己的生活、感受或想象联系起来，比如“如果你是……你会怎么做？为什么？”“你有没有遇到过像……这样的事？”。',
    `只问一个问题，可以先用一句话引入，不超过40个字。${SPOKEN}`,
    langLine(ctx.taskId),
    '只输出 json，格式如下：{"question":"老师要说的话"}',
  ].join('\n')
  return [
    { role: 'system', content: system },
    { role: 'user', content: readingLine(ctx) },
  ]
}

const PHASE_NOTE: Record<ChatPhase, (sec: number) => string> = {
  continue: (s) => `（已经聊了${s}秒，还不能结束：end 必须是 false，请继续追问。）`,
  may_end: (s) => `（已经聊了${s}秒，可以在合适的时候结束：如果孩子已经说得比较充分，就把 end 设为 true 并总结；否则继续追问。）`,
  must_end: () => '（时间到了，这一句必须结束：end 设为 true，不再提问，总结并鼓励孩子。）',
}

export function buildReplyMessages(ctx: ChatContext, turns: ChatTurn[], phase: ChatPhase, elapsedSec: number): ChatMessage[] {
  const { level, fit } = levelLine(ctx.grade)
  const system = [
    `你是小学生的阅读老师，正在用语音和${level}聊刚读的内容，目的是鼓励孩子多说。${fit}`,
    readingLine(ctx),
    '每次回应：先用一句话具体地肯定孩子刚说的内容（提到孩子说的某个点，不要只说“真棒”），再问一个追问，比如为什么、后来呢、换成你会怎样、能举个例子吗。一次只问一个问题，不超过60个字。',
    '孩子的话是语音识别出来的，可能有错别字，按最可能的意思理解。',
    '如果孩子没有说话或者说不知道，不要批评，换一种更简单的问法，或者给两个选项让孩子挑一个再说说为什么。',
    SPOKEN,
    langLine(ctx.taskId),
    '只输出 json，格式如下：{"reply":"老师要说的话","end":false}。end 为 true 表示这是最后一句：这时不再提问，而是总结并鼓励，夸孩子今天说得最好的一点，不超过80个字。',
  ].join('\n')
  const msgs: ChatMessage[] = [{ role: 'system', content: system }]
  for (const t of turns) {
    if (t.role === 'teacher') msgs.push({ role: 'assistant', content: t.text })
    else msgs.push({ role: 'user', content: isSilent(t.text) ? '（孩子没有说话）' : t.text })
  }
  msgs[msgs.length - 1].content += `\n${PHASE_NOTE[phase](elapsedSec)}`
  return msgs
}
```

- [ ] **Step 4: 运行，确认通过**

Run: `npx vitest run tests/core/chat.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/core/chat.ts tests/core/chat.test.ts
git commit -m "feat(chat): phase rules, parsing and prompts for the open-ended chat"
```

---

### Task 3: DeepSeek 语音合成、开场题和每轮回复

**Files:**
- Modify: `src/services/deepseek.ts`
- Test: `tests/services/deepseek.test.ts`

- [ ] **Step 1: 写失败的测试**

`tests/services/deepseek.test.ts` 顶部 import 改为：

```ts
import { describe, it, expect } from 'vitest'
import { ApiError, chatReply, checkKey, describeError, generateOpener, generateQuiz, synthesize, transcribeWav } from '../../src/services/deepseek'
import { encodeWav } from '../../src/core/wav'
import { defaultSettings } from '../../src/storage/repo'
```

文件末尾追加：

```ts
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
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run tests/services/deepseek.test.ts`
Expected: FAIL，`synthesize`、`generateOpener`、`chatReply` 不存在。

- [ ] **Step 3: 实现**

修改 `src/services/deepseek.ts`：

1. 顶部 import 改为：

```ts
import { buildMessages, enoughText, parseQuiz, shuffleQuestion } from '../core/quiz'
import { buildOpenerMessages, parseOpener, parseReply, type ChatContext, type ChatMessage, type ChatPhase } from '../core/chat'
import { wavComplete } from '../core/wav'
import type { QuizQuestion, TaskId } from '../types'
```

2. 把 `type Message = { role: 'system' | 'user'; content: string }` 改为：

```ts
type Message = ChatMessage
```

3. 在 `export const CHAT_TIMEOUT_MS = 60_000` 下面加：

```ts
export const TTS_TIMEOUT_MS = 30_000
/** 老师的声音：女声 */
const VOICE = 'stella'
```

4. 在 `describeError` 之前追加：

```ts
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
```

- [ ] **Step 4: 运行，确认通过**

Run: `npx vitest run tests/services/deepseek.test.ts`
Expected: PASS（原有用例也通过）

- [ ] **Step 5: 提交**

```bash
git add src/services/deepseek.ts tests/services/deepseek.test.ts
git commit -m "feat(chat): DeepSeek TTS, opener question and per-turn reply"
```

---

### Task 4: 识别一轮孩子说的话

**Files:**
- Modify: `src/services/liveAsr.ts`
- Test: `tests/services/liveAsr.test.ts`

- [ ] **Step 1: 写失败的测试**

`tests/services/liveAsr.test.ts` 的 import 改为：

```ts
import { LiveAsr, transcribeOnce } from '../../src/services/liveAsr'
```

文件末尾追加：

```ts
describe('transcribeOnce', () => {
  it('recognises one turn in a single request', async () => {
    let calls = 0
    const f = (async () => { calls++; return json({ text: ' 我喜欢小兔子 ' }) }) as unknown as typeof fetch
    expect(await transcribeOnce(pcm(5), 'k', f, 0)).toBe('我喜欢小兔子')
    expect(calls).toBe(1)
  })
  it('skips the request for less than half a second of audio', async () => {
    let calls = 0
    const f = (async () => { calls++; return json({ text: 'x' }) }) as unknown as typeof fetch
    expect(await transcribeOnce(pcm(0.3), 'k', f, 0)).toBe('')
    expect(calls).toBe(0)
  })
  it('returns empty after retries keep failing', async () => {
    let calls = 0
    const f = (async () => { calls++; return json({}, 500) }) as unknown as typeof fetch
    expect(await transcribeOnce(pcm(5), 'k', f, 0)).toBe('')
    expect(calls).toBe(3)
  })
})
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run tests/services/liveAsr.test.ts`
Expected: FAIL，`transcribeOnce` 不存在。

- [ ] **Step 3: 实现**

在 `src/services/liveAsr.ts` 的 `withRetry` 函数下面追加：

```ts
/** 识别一轮对话里孩子说的话（不超过 120 秒）；不足半秒或识别失败返回空字符串 */
export async function transcribeOnce(pcm: Float32Array, key: string, f: typeof fetch = fetch, retryDelayMs = 800): Promise<string> {
  if (pcm.length < RATE / 2) return ''
  const wav = encodeWav(pcm, RATE)
  try {
    return (await withRetry(() => transcribeWav(wav, key, f), retryDelayMs)).trim()
  } catch {
    return ''
  }
}
```

- [ ] **Step 4: 运行，确认通过**

Run: `npx vitest run tests/services/liveAsr.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/services/liveAsr.ts tests/services/liveAsr.test.ts
git commit -m "feat(chat): recognise a single chat turn"
```

---

### Task 5: 对话状态机 `ChatSession`

**Files:**
- Create: `src/services/chatSession.ts`
- Test: `tests/services/chatSession.test.ts`

- [ ] **Step 1: 写失败的测试**

新建 `tests/services/chatSession.test.ts`：

```ts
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
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run tests/services/chatSession.test.ts`
Expected: FAIL，找不到 `src/services/chatSession`。

- [ ] **Step 3: 实现**

新建 `src/services/chatSession.ts`：

```ts
import { chatPhase, FALLBACK_END, isSilent, TURN_MAX_SEC, type ChatPhase } from '../core/chat'
import type { ChatData, ChatTurn } from '../types'

export type ChatStatus = 'teacher' | 'child' | 'thinking' | 'done'
export type Reply = { reply: string; end: boolean }

/** 对话需要的外部能力；浏览器里的实现见 chatDeps.ts，测试里用假的 */
export interface ChatDeps {
  /** 念出老师的话，念完才返回；完全念不出声音时返回 false */
  speak(text: string): Promise<boolean>
  /** 立即停止正在念的话，让 speak 尽快返回 */
  stopSpeaking(): void
  startListening(): void
  /** 结束本轮取音，返回这一轮的 16kHz PCM */
  stopListening(): Float32Array
  /** 识别失败返回空字符串 */
  transcribe(pcm: Float32Array): Promise<string>
  /** 失败返回 null */
  reply(turns: ChatTurn[], phase: ChatPhase, elapsedSec: number): Promise<Reply | null>
  save(chat: ChatData): Promise<void>
  now(): number
}

/**
 * 一次聊天：老师说话 → 孩子说话 → 老师在想 → 老师说话 …… → 结束。
 * 每轮结束都保存；什么时候结束由 core/chat.ts 的 chatPhase 决定。
 */
export class ChatSession {
  status: ChatStatus = 'teacher'
  readonly turns: ChatTurn[] = []
  /** 本轮孩子已说的秒数 */
  childSec = 0
  /** 老师的话没能念出声音，等孩子点「我听完了」 */
  needsAck = false
  /** 结束时的总时长 */
  durationSec = 0
  onChange: () => void = () => {}
  /** 结束并保存完成后兑现 */
  readonly closed: Promise<void>
  private closeResolve!: () => void
  private startedAt = 0
  private turnStart = 0
  private stopped = false
  private silent = 0
  private wake: (() => void) | null = null

  constructor(private readonly opener: string, private readonly deps: ChatDeps) {
    this.closed = new Promise((r) => (this.closeResolve = r))
  }

  get elapsedSec(): number {
    return this.startedAt ? Math.round((this.deps.now() - this.startedAt) / 1000) : 0
  }

  get childTurns(): number {
    return this.turns.filter((t) => t.role === 'child').length
  }

  async run() {
    if (this.stopped) return
    this.startedAt = this.deps.now()
    this.turns.push({ role: 'teacher', text: this.opener })
    await this.say(this.opener)
    let end = false
    while (!this.stopped && !end) {
      const pcm = await this.listen()
      if (this.stopped) break
      this.set('thinking')
      const text = (await this.deps.transcribe(pcm)).trim()
      if (this.stopped) break
      this.turns.push({ role: 'child', text })
      this.silent = isSilent(text) ? this.silent + 1 : 0
      await this.persist()
      const phase = chatPhase(this.elapsedSec, this.childTurns, this.silent)
      const r = (await this.deps.reply(this.turns, phase, this.elapsedSec)) ?? { reply: FALLBACK_END, end: true }
      if (this.stopped) break
      this.turns.push({ role: 'teacher', text: r.reply })
      await this.persist()
      end = r.end
      await this.say(r.reply)
    }
    await this.finish()
  }

  /** 孩子点「我说完了」 */
  finishTurn() {
    if (this.status === 'child') this.release()
  }

  /** 老师的话没念出来时，孩子点「我听完了」 */
  ack() {
    if (this.needsAck) this.release()
  }

  /** 界面定时调用：更新本轮时长，满 60 秒自动结束本轮 */
  tick() {
    if (this.status !== 'child') return
    this.childSec = Math.floor((this.deps.now() - this.turnStart) / 1000)
    this.onChange()
    if (this.childSec >= TURN_MAX_SEC) this.release()
  }

  /** 手动结束（按钮、离开页面、麦克风中断）：停止播放，还在路上的请求结果不再使用 */
  end() {
    if (this.stopped) return
    this.stopped = true
    this.deps.stopSpeaking()
    this.release()
    void this.finish()
  }

  private async say(text: string) {
    if (this.stopped) return
    this.set('teacher')
    const ok = await this.deps.speak(text)
    if (!ok && !this.stopped) {
      this.needsAck = true
      this.onChange()
      await new Promise<void>((r) => (this.wake = r))
      this.needsAck = false
    }
  }

  private async listen(): Promise<Float32Array> {
    if (this.stopped) return new Float32Array(0)
    this.childSec = 0
    this.turnStart = this.deps.now()
    this.deps.startListening()
    this.set('child')
    await new Promise<void>((r) => (this.wake = r))
    return this.deps.stopListening()
  }

  private async finish() {
    if (this.status === 'done') return
    this.durationSec = this.elapsedSec
    this.needsAck = false
    this.status = 'done'
    this.onChange()
    await this.persist()
    this.closeResolve()
  }

  private persist(): Promise<void> {
    const ended = this.status === 'done'
    return this.deps
      .save({
        opener: this.opener,
        turns: this.turns.map((t) => ({ ...t })),
        durationSec: ended ? this.durationSec : this.elapsedSec,
        done: ended && this.childTurns > 0,
      })
      .catch(() => {})
  }

  private set(s: ChatStatus) {
    if (this.status === 'done') return
    this.status = s
    this.onChange()
  }

  private release() {
    const w = this.wake
    this.wake = null
    w?.()
  }
}
```

- [ ] **Step 4: 运行，确认通过**

Run: `npx vitest run tests/services/chatSession.test.ts`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/services/chatSession.ts tests/services/chatSession.test.ts
git commit -m "feat(chat): chat session state machine with injected deps"
```

---

### Task 6: 保存聊天录音，备份恢复时保留

**Files:**
- Modify: `src/storage/repo.ts`
- Modify: `src/storage/backup.ts:58-81`
- Test: `tests/storage/backup.test.ts`

- [ ] **Step 1: 写失败的测试**

在 `tests/storage/backup.test.ts` 的 `describe('export/import', ...)` 里，`merge keeps existing settings...` 用例之后加：

```ts
  it('keeps the chat recording on import', async () => {
    const withChat: Checkin = { ...c('2026-11-09', 20), chat: { opener: '问', turns: [], durationSec: 100, audioId: 'chat-1', done: true } }
    const bytes = packBackup({ checkins: [withChat], settings: defaultSettings(), audios: [a('a-2026-11-09'), a('chat-1', 9)] })
    await importBackup(bytes, 'merge')
    expect(new Uint8Array((await getAudio('chat-1'))!.data)).toEqual(new Uint8Array([9, 9]))
    await importBackup(bytes, 'merge')
    expect(await getAudio('chat-1')).toBeDefined()
  })
```

在 `tests/storage/repo.test.ts` 的 import 里加上 `saveAudio`，并在 `describe('repo', ...)` 里加：

```ts
  it('saves a standalone audio record', async () => {
    await saveAudio({ id: 'chat-x', data: new Uint8Array([4]).buffer, mimeType: 'audio/mp4', durationSec: 3 })
    expect((await getAudio('chat-x'))?.durationSec).toBe(3)
  })
```

- [ ] **Step 2: 运行，确认失败**

Run: `npx vitest run tests/storage`
Expected: FAIL，`saveAudio` 不存在；`chat-1` 没有被写入。

- [ ] **Step 3: 实现**

`src/storage/repo.ts` 在 `getAudio` 之前追加：

```ts
/** 单独保存一段录音（聊天录音） */
export async function saveAudio(a: AudioRecord) {
  await (await getDb()).put('audios', a)
}
```

`src/storage/backup.ts` 的 `importBackup` 中，把

```ts
  const keepAudioIds = new Set(merged.map((c) => c.audioId))
```

改为

```ts
  // 打卡录音和聊天录音都要保留
  const audioIdsOf = (c: Checkin) => [c.audioId, c.chat?.audioId].filter((x): x is string => !!x)
  const keepAudioIds = new Set(merged.flatMap(audioIdsOf))
```

把

```ts
  for (const c of merged) {
    await cs.put(c)
    const audio = incomingAudio.get(c.audioId)
    if (audio) await as.put(audio)
  }
```

改为

```ts
  for (const c of merged) {
    await cs.put(c)
    for (const id of audioIdsOf(c)) {
      const audio = incomingAudio.get(id)
      if (audio) await as.put(audio)
    }
  }
```

- [ ] **Step 4: 运行，确认通过**

Run: `npx vitest run tests/storage`
Expected: PASS

- [ ] **Step 5: 提交**

```bash
git add src/storage/repo.ts src/storage/backup.ts tests/storage/backup.test.ts tests/storage/repo.test.ts
git commit -m "feat(chat): save chat recordings and keep them through backup import"
```

---

### Task 7: Store：写回排队、准备聊天、保存聊天

**Files:**
- Modify: `src/store.ts`
- Test: `tests/store/chat.test.ts`

- [ ] **Step 1: 写失败的测试**

新建 `tests/store/chat.test.ts`：

```ts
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
```

- [ ] **Step 2: 修改原有的年级测试**

`runQuiz` 出完题后还会请求开场题和语音合成，`tests/store/quiz.test.ts` 里 `sends the grade from settings to the model` 记录的"最后一次请求"就不再是出题请求了。把这个用例改为只看第一次请求：

```ts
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
```

- [ ] **Step 3: 运行，确认失败**

Run: `npx vitest run tests/store/chat.test.ts`
Expected: FAIL，`prepareChat` 等不存在。

- [ ] **Step 4: 实现**

修改 `src/store.ts`：

1. import 改为：

```ts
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
```

2. `state` 里 `quizJobs` 下面加：

```ts
  chatJobs: {} as Record<string, 'running' | 'done' | 'none'>,
```

3. 把现有的 `patchCheckin` 整个替换为：

```ts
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
```

4. `runQuiz` 中，把从 `const questions = await generateQuiz(` 到 `state.quizJobs[key] = questions.length ? 'done' : 'none'` 这几行替换为：

```ts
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
    await prepareChat(taskId, date)
```

（外层的 `try { ... } catch { state.quizJobs[key] = 'none' }` 保留，用来兜住找不到打卡记录等错误。）

5. 把 `answerQuiz` 替换为：

```ts
/** 记录作答；答过的题不能改 */
export async function answerQuiz(taskId: TaskId, date: string, qi: number, pick: number) {
  await patchCheckin(taskId, date, (cur) => {
    if (!cur.quiz || cur.quiz.picks[qi] !== null) return {}
    const picks = [...cur.quiz.picks]
    picks[qi] = pick
    return { quiz: { ...cur.quiz, picks } }
  })
}
```

6. 文件末尾追加：

```ts
/** 开场题的语音：生成开场题后立即合成，只放在内存里 */
const openerVoices = new Map<string, Promise<ArrayBuffer | null>>()

export function openerVoice(taskId: TaskId, date: string): Promise<ArrayBuffer | null> | undefined {
  return openerVoices.get(jobKey(taskId, date))
}

export function chatContext(c: Checkin): ChatContext {
  return { taskId: c.taskId, task: state.settings.tasks[c.taskId], transcript: c.transcript ?? '', grade: state.settings.grade }
}

/** 准备聊天：生成开场题写回打卡记录，并预先合成语音。任何失败都只是没有「聊一聊」 */
export async function prepareChat(taskId: TaskId, date: string) {
  const key = jobKey(taskId, date)
  const cur = state.checkins.find((c) => c.taskId === taskId && c.date === date)
  if (!cur || !state.apiKey || state.chatJobs[key] === 'running') return
  if (cur.chat?.opener) {
    state.chatJobs[key] = 'done'
    return
  }
  state.chatJobs[key] = 'running'
  try {
    const opener = await generateOpener(chatContext(cur), state.apiKey)
    if (opener) {
      await patchCheckin(taskId, date, (c) => ({ chat: c.chat?.opener ? c.chat : { opener, turns: [], durationSec: 0, done: false } }))
      openerVoices.set(key, synthesize(opener, state.apiKey).catch(() => null))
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
  const id = crypto.randomUUID()
  await repo.saveAudio({ id, data: await audio.blob.arrayBuffer(), mimeType: audio.mimeType, durationSec: audio.durationSec })
  await patchCheckin(taskId, date, (c) => (c.chat ? { chat: { ...c.chat, audioId: id } } : {}))
}
```

- [ ] **Step 5: 运行，确认通过**

Run: `npx vitest run tests/store`
Expected: PASS（`tests/store/quiz.test.ts` 原有用例也通过）

- [ ] **Step 6: 提交**

```bash
git add src/store.ts tests/store/chat.test.ts tests/store/quiz.test.ts
git commit -m "feat(chat): prepare the opener after the quiz and persist chat turns and audio"
```

---

### Task 8: 浏览器里的老师声音和依赖组装

这两个文件直接操作浏览器的音频接口，不写单元测试；在 Task 11 用类型检查和 iPad 真机验证。

**Files:**
- Create: `src/services/teacherVoice.ts`
- Create: `src/services/chatDeps.ts`

- [ ] **Step 1: 老师的声音**

新建 `src/services/teacherVoice.ts`：

```ts
/**
 * 播放老师的话：优先播放 TTS 返回的 wav，失败时用系统朗读（speechSynthesis）。
 * iOS 只允许在点击手势里启动音频，所以 prime() 必须在点击的同步流程里调用。
 */
export class TeacherVoice {
  private ctx: AudioContext | null = null
  private src: AudioBufferSourceNode | null = null
  private done: (() => void) | null = null

  prime() {
    const AC = window.AudioContext || (window as any).webkitAudioContext
    if (AC && !this.ctx) {
      this.ctx = new AC()
      void this.ctx.resume()
    }
    // 系统朗读也要先在手势里说一次（空字符串），之后才能自动播放
    try {
      if ('speechSynthesis' in window) speechSynthesis.speak(new SpeechSynthesisUtterance(''))
    } catch {
      /* 不支持就算了 */
    }
  }

  /** 播放一段 wav，播完才返回；stop() 也会让它返回 */
  async play(wav: ArrayBuffer): Promise<void> {
    const ctx = this.ctx
    if (!ctx) throw new Error('音频没有启动')
    await ctx.resume()
    const buf = await new Promise<AudioBuffer>((resolve, reject) => {
      // 老版 Safari 只支持回调写法；会转移 ArrayBuffer，所以传副本
      const p = ctx.decodeAudioData(wav.slice(0), resolve, reject)
      p?.catch?.(reject)
    })
    await new Promise<void>((resolve) => {
      const src = ctx.createBufferSource()
      src.buffer = buf
      src.connect(ctx.destination)
      src.onended = () => this.settle()
      this.src = src
      this.done = resolve
      src.start()
    })
  }

  /** 用系统朗读念出来；不支持或出错时抛错 */
  speakText(text: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (!('speechSynthesis' in window)) return reject(new Error('不支持系统朗读'))
      const u = new SpeechSynthesisUtterance(text)
      u.lang = 'zh-CN'
      u.onend = () => this.settle()
      u.onerror = () => {
        if (this.done === resolve) this.done = null
        reject(new Error('系统朗读失败'))
      }
      this.done = resolve
      speechSynthesis.cancel()
      speechSynthesis.speak(u)
      // iOS 偶尔不触发 onend：按字数估一个最长时间，到了就当念完
      setTimeout(() => {
        if (this.done === resolve) this.settle()
      }, text.length * 350 + 3000)
    })
  }

  stop() {
    try {
      this.src?.stop()
    } catch {
      /* 已经停了 */
    }
    if ('speechSynthesis' in window) speechSynthesis.cancel()
    this.settle()
  }

  close() {
    this.stop()
    void this.ctx?.close().catch(() => {})
    this.ctx = null
  }

  private settle() {
    this.src = null
    const d = this.done
    this.done = null
    d?.()
  }
}
```

- [ ] **Step 2: 依赖组装**

新建 `src/services/chatDeps.ts`：

```ts
import { buildReplyMessages, type ChatContext } from '../core/chat'
import type { ChatData } from '../types'
import type { ChatDeps } from './chatSession'
import { chatReply, synthesize } from './deepseek'
import { transcribeOnce } from './liveAsr'
import type { Recorder } from './recorder'
import type { TeacherVoice } from './teacherVoice'

function concat(parts: Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}

/**
 * 浏览器里的 ChatDeps。录音器在整个聊天里一直开着：孩子说话时恢复，其余时间暂停，
 * 这样同一份录音既能回放，又能在每轮结束时取出这一轮的 PCM 去识别。
 * 必须在 recorder.start() 之前调用（要先挂上 onPcm）。
 */
export function createChatDeps(o: {
  key: string
  ctx: ChatContext
  opener: string
  openerVoice?: Promise<ArrayBuffer | null>
  voice: TeacherVoice
  recorder: Recorder
  save: (chat: ChatData) => Promise<void>
}): ChatDeps {
  let chunks: Float32Array[] = []
  let listening = false
  o.recorder.onPcm = (pcm) => {
    if (listening) chunks.push(pcm)
  }
  return {
    async speak(text) {
      try {
        const cached = text === o.opener && o.openerVoice ? await o.openerVoice : null
        await o.voice.play(cached ?? (await synthesize(text, o.key)))
        return true
      } catch {
        /* 改用系统朗读 */
      }
      try {
        await o.voice.speakText(text)
        return true
      } catch {
        return false
      }
    },
    stopSpeaking: () => o.voice.stop(),
    startListening() {
      chunks = []
      listening = true
      o.recorder.resume()
    },
    stopListening() {
      if (listening) {
        listening = false
        try {
          o.recorder.pause()
        } catch {
          /* 录音器已经停了（聊天被手动结束） */
        }
      }
      return concat(chunks)
    },
    transcribe: (pcm) => transcribeOnce(pcm, o.key),
    reply: (turns, phase, elapsedSec) => chatReply(buildReplyMessages(o.ctx, turns, phase, elapsedSec), phase, o.key),
    save: o.save,
    now: () => Date.now(),
  }
}
```

- [ ] **Step 3: 类型检查**

Run: `npx vue-tsc --noEmit`
Expected: 无错误

- [ ] **Step 4: 提交**

```bash
git add src/services/teacherVoice.ts src/services/chatDeps.ts
git commit -m "feat(chat): teacher voice playback and browser chat deps"
```

---

### Task 9: 聊天页和对话气泡

**Files:**
- Create: `src/components/ChatLog.vue`
- Create: `src/views/Chat.vue`
- Modify: `src/router.ts`

- [ ] **Step 1: 对话气泡组件**

新建 `src/components/ChatLog.vue`：

```vue
<script setup lang="ts">
import { isSilent } from '../core/chat'
import type { ChatTurn } from '../types'

defineProps<{ turns: ChatTurn[] }>()
const silent = (t: ChatTurn) => t.role === 'child' && isSilent(t.text)
</script>

<template>
  <div class="log">
    <div v-for="(t, i) in turns" :key="i" class="row" :class="t.role">
      <span class="who">{{ t.role === 'teacher' ? '👩‍🏫' : '🧒' }}</span>
      <div class="bubble" :class="{ silent: silent(t) }">{{ silent(t) ? '（没有听清）' : t.text }}</div>
    </div>
  </div>
</template>

<style scoped>
.log { display: flex; flex-direction: column; gap: 12px; }
.row { display: flex; align-items: flex-start; gap: 10px; }
.row.child { flex-direction: row-reverse; }
.who { flex: none; font-size: 30px; line-height: 1; }
.bubble { max-width: 78%; padding: 10px 14px; border-radius: 16px; font-size: 18px; line-height: 1.6; background: #f1f5fd; }
.row.child .bubble { background: #e8f8f0; }
.bubble.silent { color: #aaa; }
</style>
```

- [ ] **Step 2: 聊天页**

新建 `src/views/Chat.vue`：

```vue
<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from 'vue'
import { onBeforeRouteLeave, useRoute, useRouter } from 'vue-router'
import { chatContext, jobKey, openerVoice, prepareChat, saveChat, saveChatAudio, state } from '../store'
import { ChatSession, type ChatStatus } from '../services/chatSession'
import { createChatDeps } from '../services/chatDeps'
import { TeacherVoice } from '../services/teacherVoice'
import { Recorder } from '../services/recorder'
import { formatDuration, spokenCount, TURN_HINT_SEC } from '../core/chat'
import ChatLog from '../components/ChatLog.vue'
import type { ChatTurn, TaskId } from '../types'

const route = useRoute()
const router = useRouter()
const taskId = route.params.id as TaskId
const date = route.params.date as string

const checkin = computed(() => state.checkins.find((c) => c.taskId === taskId && c.date === date))
const chat = computed(() => checkin.value?.chat)
const preparing = computed(() => state.chatJobs[jobKey(taskId, date)] === 'running')

// 会话对象不是响应式的：每次变化时复制一份给界面
const session = shallowRef<ChatSession | null>(null)
const view = ref({ status: 'teacher' as ChatStatus, turns: [] as ChatTurn[], childSec: 0, needsAck: false, durationSec: 0 })
const error = ref('')
let voice: TeacherVoice | null = null
let recorder: Recorder | null = null
let timer: number | null = null

const started = computed(() => !!session.value)
const finished = computed(() => (session.value ? view.value.status === 'done' : !!chat.value?.done))
const active = computed(() => started.value && !finished.value)
const turns = computed(() => (session.value ? view.value.turns : chat.value?.turns ?? []))
const duration = computed(() => (session.value ? view.value.durationSec : chat.value?.durationSec ?? 0))
const lastOf = (role: ChatTurn['role']) => [...view.value.turns].reverse().find((t) => t.role === role)?.text ?? ''
const lastTeacher = computed(() => lastOf('teacher'))
const lastChild = computed(() => lastOf('child'))

// 旧的打卡、或出题时 App 被关掉了：进来时再生成开场题
onMounted(() => {
  if (!chat.value?.opener) void prepareChat(taskId, date)
})

function sync() {
  const s = session.value
  if (!s) return
  view.value = { status: s.status, turns: [...s.turns], childSec: s.childSec, needsAck: s.needsAck, durationSec: s.durationSec }
}

async function start() {
  const c = checkin.value
  if (!c?.chat?.opener || session.value) return
  error.value = ''
  // 下面到 recorder.start() 为止必须在点击的同步流程里：iOS 只允许在手势里启动音频
  const v = new TeacherVoice()
  v.prime()
  const r = new Recorder()
  const opener = c.chat.opener
  const s = new ChatSession(opener, createChatDeps({
    key: state.apiKey,
    ctx: chatContext(c),
    opener,
    openerVoice: openerVoice(taskId, date),
    voice: v,
    recorder: r,
    save: (d) => saveChat(taskId, date, d),
  }))
  r.onInterrupted = () => {
    error.value = '麦克风被系统中断了，这次聊天先到这里。'
    s.end()
  }
  try {
    await r.start()
    // 老师先说话，录音先暂停
    r.pause()
  } catch (e: any) {
    v.close()
    error.value = e?.name === 'NotAllowedError'
      ? '没有麦克风权限。请到系统「设置」中允许使用麦克风后重试。'
      : '无法使用麦克风：' + (e?.message ?? e)
    return
  }
  voice = v
  recorder = r
  s.onChange = sync
  session.value = s
  sync()
  timer = window.setInterval(() => s.tick(), 250)
  void s.closed.then(wrapUp)
  void s.run()
}

/** 聊天结束：停计时、关声音、保存孩子说话部分的录音 */
async function wrapUp() {
  if (timer !== null) clearInterval(timer)
  timer = null
  voice?.close()
  voice = null
  const r = recorder
  recorder = null
  if (!r) return
  const result = await r.stop()
  if ((session.value?.childTurns ?? 0) > 0 && result.blob.size > 0) await saveChatAudio(taskId, date, result)
}

function endChat() {
  if (window.confirm('要结束聊天吗？')) session.value?.end()
}
function leave() {
  router.back()
}

onBeforeRouteLeave(() => {
  if (!active.value) return true
  if (!window.confirm('要结束聊天吗？')) return false
  session.value?.end()
  return true
})
// 切到后台或锁屏：已聊的部分已保存，这次聊天就此结束
function onVisibility() {
  if (document.hidden && active.value) {
    error.value = '离开了页面，这次聊天先到这里。'
    session.value?.end()
  }
}
document.addEventListener('visibilitychange', onVisibility)
onBeforeUnmount(() => {
  document.removeEventListener('visibilitychange', onVisibility)
  session.value?.end()
})
</script>

<template>
  <div class="page">
    <div class="top">
      <button class="back" @click="leave">‹</button><span>聊一聊</span><span class="spacer" />
      <button v-if="active" class="stop" @click="endChat">结束聊天</button>
    </div>

    <div v-if="finished" class="card">
      <div class="done">
        <div class="big">🌟</div>
        <h2>今天聊了 {{ formatDuration(duration) }}</h2>
        <p class="muted">你说了 {{ spokenCount(turns) }} 句话，说得真棒！</p>
      </div>
      <ChatLog :turns="turns" />
    </div>

    <div v-else-if="started" class="card stage">
      <template v-if="view.status === 'teacher'">
        <div class="face talking">👩‍🏫</div>
        <div class="bubble">{{ lastTeacher }}</div>
      </template>
      <template v-else-if="view.status === 'child'">
        <div class="bubble faded">{{ lastTeacher }}</div>
        <div class="mic">🎤</div>
        <div class="sec">{{ view.childSec }} 秒</div>
        <p v-if="view.childSec >= TURN_HINT_SEC" class="hint">还可以再说一会儿，说完点按钮哦</p>
        <p v-else class="muted">老师在听，慢慢说～</p>
      </template>
      <template v-else>
        <div v-if="lastChild" class="bubble mine">{{ lastChild }}</div>
        <div class="big spin">⭐</div>
        <p class="muted">老师在认真听…</p>
      </template>
    </div>

    <div v-else-if="chat?.opener" class="card center">
      <div class="face">👩‍🏫</div>
      <h2>老师有一个问题想听你说</h2>
      <p class="muted">准备好了就点「开始聊天」，大约聊 3～5 分钟</p>
    </div>

    <div v-else-if="preparing" class="card center">
      <div class="big spin">⭐</div>
      <h2>老师在准备问题…</h2>
    </div>

    <div v-else class="card center">
      <h2>这次没有准备好问题</h2>
      <p class="muted">{{ state.apiKey ? '可以稍后再试' : '没有设置 DeepSeek 密钥' }}</p>
    </div>

    <p v-if="error" class="error">{{ error }}</p>

    <div class="bottom-bar">
      <button v-if="finished" class="btn green" @click="leave">完成</button>
      <template v-else-if="started">
        <button v-if="view.status === 'child'" class="btn green" @click="session?.finishTurn()">我说完了</button>
        <button v-else-if="view.needsAck" class="btn" @click="session?.ack()">我听完了</button>
      </template>
      <template v-else-if="chat?.opener">
        <button class="btn green" @click="start">开始聊天</button>
        <button class="skip" @click="leave">这次先不聊</button>
      </template>
      <button v-else class="btn" @click="leave">返回</button>
    </div>
  </div>
</template>

<style scoped>
.card { margin: 12px; border-radius: 20px; }
.center { text-align: center; padding: 40px 16px; }
.stage { display: flex; flex-direction: column; align-items: center; gap: 16px; padding: 32px 16px; text-align: center; }
.done { text-align: center; padding: 8px 0 16px; }
.done h2 { margin: 4px 0; }
.big { font-size: 72px; }
.spin { display: inline-block; animation: spin 1.6s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
.face { font-size: 88px; line-height: 1; }
.talking { animation: talk 0.5s ease-in-out infinite alternate; }
@keyframes talk { to { transform: scale(1.08); } }
.bubble { max-width: 90%; padding: 16px 20px; border-radius: 20px; background: #f1f5fd; font-size: 26px; line-height: 1.6; }
.bubble.faded { font-size: 20px; color: #666; }
.bubble.mine { background: #e8f8f0; font-size: 22px; }
.mic { width: 140px; height: 140px; line-height: 140px; border-radius: 50%; background: #e8f8f0; font-size: 72px; animation: pulse 1.2s ease-in-out infinite; }
@keyframes pulse { 50% { box-shadow: 0 0 0 18px rgba(67, 181, 129, 0.18); } }
.sec { font-size: 22px; color: #43B581; font-variant-numeric: tabular-nums; }
.hint { color: #e08a00; font-size: 20px; margin: 0; }
.stop { border: 0; background: none; color: #e5534b; font-size: 18px; }
.skip { display: block; width: 100%; margin-top: 8px; padding: 10px; border: 0; background: none; color: #3a7bd5; font-size: 18px; }
.error { margin: 0 16px; color: #e5534b; }
</style>
```

- [ ] **Step 3: 路由**

`src/router.ts` 的 `routes` 数组末尾（`quiz` 那一行之后）加：

```ts
    { path: '/task/:id/chat/:date', component: () => import('./views/Chat.vue') },
```

- [ ] **Step 4: 类型检查**

Run: `npx vue-tsc --noEmit`
Expected: 无错误

- [ ] **Step 5: 提交**

```bash
git add src/components/ChatLog.vue src/views/Chat.vue src/router.ts
git commit -m "feat(chat): chat page with teacher, child and thinking states"
```

---

### Task 10: 入口：小测页的邀请卡片、打卡记录页

**Files:**
- Create: `src/components/ChatInvite.vue`
- Modify: `src/views/Quiz.vue`
- Modify: `src/views/CheckinRecord.vue`

- [ ] **Step 1: 邀请卡片**

新建 `src/components/ChatInvite.vue`：

```vue
<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { state } from '../store'
import type { TaskId } from '../types'

const props = defineProps<{ taskId: TaskId; date: string }>()
const router = useRouter()
const hidden = ref(false)
const checkin = computed(() => state.checkins.find((c) => c.taskId === props.taskId && c.date === props.date))
// 开场题准备好、还没聊过才邀请；开场题还在生成时不显示，生成好了会自动出现
const show = computed(() => !hidden.value && !!state.apiKey && !!checkin.value?.chat?.opener && !checkin.value?.chat?.done)
</script>

<template>
  <div v-if="show" class="invite">
    <div class="title">🗣️ 聊一聊</div>
    <p>老师有一个问题想听你说</p>
    <button class="btn green" @click="router.push(`/task/${taskId}/chat/${date}`)">去聊一聊</button>
    <button class="skip" @click="hidden = true">这次先不聊</button>
  </div>
</template>

<style scoped>
.invite { margin: 16px 0; padding: 18px 16px; border-radius: 16px; background: #fff8e6; text-align: center; }
.title { font-size: 24px; font-weight: 700; }
.invite p { margin: 6px 0 14px; font-size: 18px; color: #666; }
.skip { display: block; width: 100%; margin-top: 8px; padding: 8px; border: 0; background: none; color: #3a7bd5; font-size: 17px; }
</style>
```

- [ ] **Step 2: 小测页**

`src/views/Quiz.vue`：

在 `import QuizReview from '../components/QuizReview.vue'` 下面加：

```ts
import ChatInvite from '../components/ChatInvite.vue'
```

在结果卡片里，把

```vue
        <h2>答对 {{ score.right }}/{{ score.total }}</h2>
      </div>
      <QuizReview :quiz="quiz" />
```

改为

```vue
        <h2>答对 {{ score.right }}/{{ score.total }}</h2>
      </div>
      <ChatInvite :task-id="taskId" :date="date" />
      <QuizReview :quiz="quiz" />
```

在"没有题目"卡片里，`<button v-if="state.apiKey && checkin" ...>重新识别并出题</button>` 之后加：

```vue
      <ChatInvite :task-id="taskId" :date="date" />
```

- [ ] **Step 3: 打卡记录页**

`src/views/CheckinRecord.vue`：

import 区加：

```ts
import ChatLog from '../components/ChatLog.vue'
import { formatDuration } from '../core/chat'
```

在 `const blob = ref<Blob | null>(null)` 下面加：

```ts
const chatBlob = ref<Blob | null>(null)
const chatAudioSec = ref(0)
```

`onMounted` 的末尾（`if (a) blob.value = ...` 之后）加：

```ts
  const chatAudioId = checkin.value.chat?.audioId
  if (chatAudioId) {
    const ca = await getAudio(chatAudioId)
    if (ca) {
      chatBlob.value = new Blob([ca.data], { type: ca.mimeType })
      chatAudioSec.value = ca.durationSec
    }
  }
```

模板里，在 `</template>`（`v-if="checkin.quiz"` 那段的结束标签）之后、卡片的 `</div>` 之前加：

```vue
      <template v-if="checkin.chat?.done">
        <div class="quiz-sum"><span>聊一聊：聊了 {{ formatDuration(checkin.chat.durationSec) }}</span></div>
        <div class="chat-box">
          <AudioPlayer v-if="chatBlob" :blob="chatBlob" :duration-sec="chatAudioSec" class="chat-audio" />
          <ChatLog :turns="checkin.chat.turns" />
        </div>
      </template>
      <div v-else-if="state.apiKey && !running" class="quiz-sum">
        <span>聊一聊：老师有一个问题想听你说</span>
        <router-link :to="`/task/${taskId}/chat/${date}`">去聊一聊</router-link>
      </div>
```

`<style scoped>` 里加：

```css
.chat-box { margin: 12px 0 0 64px; }
.chat-audio { margin-bottom: 12px; }
```

- [ ] **Step 4: 类型检查和全部测试**

Run: `npx vue-tsc --noEmit && npm test`
Expected: 无类型错误；全部测试 PASS

- [ ] **Step 5: 提交**

```bash
git add src/components/ChatInvite.vue src/views/Quiz.vue src/views/CheckinRecord.vue
git commit -m "feat(chat): chat entry on the quiz page and chat log on the check-in record"
```

---

### Task 11: 构建与真机验证

- [ ] **Step 1: 全部测试和构建**

Run: `npm test && npm run build`
Expected: 全部 PASS，构建成功

- [ ] **Step 2: 本地冒烟**

Run: `npm run dev`，用桌面 Safari 或 Chrome 打开，在设置里填好密钥，然后录一段不少于 20 字的朗读并提交：
- 答完选择题后出现「聊一聊」卡片；点进去显示"老师有一个问题想听你说"。
- 点「开始聊天」：老师马上开口（开场语音已预先合成好），说完自动出现麦克风和「我说完了」按钮。
- 说一句话后点「我说完了」：出现"老师在认真听…"，几秒后老师肯定加追问。
- 点右上「结束聊天」并确认：显示结束页和对话内容；打卡记录页能看到对话内容，并能回放孩子说话部分的录音。
- 把识别文字太短的那次打卡点进去：没有选择题，但「聊一聊」照样出现。

- [ ] **Step 3: iPad 真机验证（部署后）**

- 老师的声音能自动播放（点击手势里已解锁音频），音量正常。注意：麦克风开着时 iOS 可能把播放音量压低。
- 老师说话时扬声器的声音没有混进孩子的识别文字。
- 一轮说满 60 秒会自动结束这一轮，50 秒时有提示。
- 完整聊满约 4 分钟后，老师自动总结并结束。
- 聊天中锁屏再回来：聊天已结束，已聊的内容保存好了。
- 断网后点「我说完了」：老师说出固定结束语，聊天正常结束。

- [ ] **Step 4: 收尾**

使用 superpowers:finishing-a-development-branch 决定合并方式。
