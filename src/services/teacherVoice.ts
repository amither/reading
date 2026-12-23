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
