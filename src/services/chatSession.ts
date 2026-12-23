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
  private startedAt: number | null = null
  private turnStart = 0
  private stopped = false
  private silent = 0
  private wake: (() => void) | null = null

  constructor(private readonly opener: string, private readonly deps: ChatDeps) {
    this.closed = new Promise((r) => (this.closeResolve = r))
  }

  get elapsedSec(): number {
    return this.startedAt !== null ? Math.round((this.deps.now() - this.startedAt) / 1000) : 0
  }

  get childTurns(): number {
    return this.turns.filter((t) => t.role === 'child').length
  }

  async run() {
    if (this.stopped || this.startedAt !== null) return
    this.startedAt = this.deps.now()
    try {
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
        this.onChange()
        this.silent = isSilent(text) ? this.silent + 1 : 0
        await this.persist()
        if (this.stopped) break
        const elapsed = this.elapsedSec
        const phase = chatPhase(elapsed, this.childTurns, this.silent)
        const r = (await this.deps.reply(this.turns, phase, elapsed)) ?? { reply: FALLBACK_END, end: true }
        if (this.stopped) break
        this.turns.push({ role: 'teacher', text: r.reply })
        await this.persist()
        end = r.end
        await this.say(r.reply)
      }
    } catch {
      // 依赖出错也要走到 finally 收尾，不向外抛
    } finally {
      await this.finish()
    }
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
      const wait = new Promise<void>((r) => (this.wake = r))
      this.needsAck = true
      this.onChange()
      await wait
      this.needsAck = false
    }
  }

  private async listen(): Promise<Float32Array> {
    if (this.stopped) return new Float32Array(0)
    this.childSec = 0
    this.turnStart = this.deps.now()
    this.deps.startListening()
    const wait = new Promise<void>((r) => (this.wake = r))
    this.set('child')
    await wait
    return this.deps.stopListening()
  }

  private async finish() {
    if (this.status === 'done') return
    this.durationSec = this.elapsedSec
    this.needsAck = false
    this.status = 'done'
    this.onChange()
    if (this.startedAt !== null) await this.persist()
    this.closeResolve()
  }

  private async persist(): Promise<void> {
    const ended = this.status === 'done'
    try {
      await this.deps.save({
        opener: this.opener,
        turns: this.turns.map((t) => ({ ...t })),
        durationSec: ended ? this.durationSec : this.elapsedSec,
        done: ended && this.childTurns > 0,
      })
    } catch {
      // 保存失败不影响对话
    }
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
