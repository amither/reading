export type TaskId = 'chinese' | 'english'

export interface Checkin {
  taskId: TaskId
  date: string // YYYY-MM-DD，本地时区
  submittedAt: number // 真实提交时间戳
  isMakeup: boolean
  durationSec: number
  audioId: string
  transcript?: string // 语音识别出的全文
  wordCount?: number // 识别文字的字数（语文按字、英语按词），0 不保存
  asrNote?: string // 识别过程说明（收到多少音频、哪步失败），用于排查没出题的原因
  quiz?: QuizData
  chat?: ChatData
}

export interface AudioRecord {
  id: string
  data: ArrayBuffer
  mimeType: string
  durationSec: number
}

export interface TaskText {
  title: string
  author: string
  desc: string
}

export interface Settings {
  name: string
  grade: string
  className: string
  tasks: Record<TaskId, TaskText>
}

export interface Meta {
  a2hsPrompted: boolean
}

export interface QuizQuestion {
  q: string
  options: string[] // 恰好 3 个
  answer: number // 0..2
  explain: string
}

export interface QuizData {
  questions: QuizQuestion[]
  picks: (number | null)[] // 与 questions 等长，未答为 null
}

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
