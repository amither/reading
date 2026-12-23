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
  const note = PHASE_NOTE[phase](elapsedSec)
  const last = msgs[msgs.length - 1]
  if (last.role === 'user') last.content += `\n${note}`
  else msgs.push({ role: 'user', content: note })
  return msgs
}
