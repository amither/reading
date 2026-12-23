/**
 * 播放老师的话：优先播放 TTS 返回的 wav，失败时用系统朗读（speechSynthesis）。
 * iOS 只允许在点击手势里启动音频，所以 prime() 必须在点击的同步流程里调用。
 */
export class TeacherVoice {
  private ctx: AudioContext | null = null
  private src: AudioBufferSourceNode | null = null
  private done: (() => void) | null = null
  /** stop() 的次数：异步等待回来后发现变了，就说明已被叫停，不能再出声 */
  private gen = 0
  private closed = false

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

  /** 播放一段 wav，播完才返回；stop() 也会让它返回；被停掉后不会再出声 */
  async play(wav: ArrayBuffer): Promise<void> {
    const gen = this.gen
    const ctx = this.ctx
    if (!ctx || this.closed) throw new Error('音频没有启动')
    await withTimeout(ctx.resume(), 5000)
    if (this.cancelled(gen)) return
    const buf = await withTimeout(
      new Promise<AudioBuffer>((resolve, reject) => {
        // 老版 Safari 只支持回调写法；会转移 ArrayBuffer，所以传副本
        const p = ctx.decodeAudioData(wav.slice(0), resolve, reject)
        p?.catch?.(reject)
      }),
      5000,
    )
    if (this.cancelled(gen)) return
    await new Promise<void>((resolve) => {
      const src = ctx.createBufferSource()
      src.buffer = buf
      src.connect(ctx.destination)
      src.onended = () => {
        if (this.src === src) this.settle()
      }
      this.src = src
      this.done = resolve
      src.start()
      // onended 偶尔不来：按时长兜底
      setTimeout(() => {
        if (this.src === src) this.settle()
      }, buf.duration * 1000 + 2000)
    })
  }

  /** 用系统朗读念出来；不支持或出错时抛错 */
  speakText(text: string): Promise<void> {
    return new Promise((resolve, reject) => {
      if (this.closed) return resolve()
      if (!('speechSynthesis' in window)) return reject(new Error('不支持系统朗读'))
      const u = new SpeechSynthesisUtterance(text)
      u.lang = 'zh-CN'
      u.onend = () => {
        if (this.done === resolve) this.settle()
      }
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
    this.gen++
    try {
      this.src?.stop()
    } catch {
      /* 已经停了 */
    }
    if ('speechSynthesis' in window) speechSynthesis.cancel()
    this.settle()
  }

  close() {
    this.closed = true
    this.stop()
    void this.ctx?.close().catch(() => {})
    this.ctx = null
  }

  private cancelled(gen: number) {
    return this.closed || this.gen !== gen
  }

  private settle() {
    this.src = null
    const d = this.done
    this.done = null
    d?.()
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('音频超时')), ms)
    p.then(
      (x) => {
        clearTimeout(t)
        resolve(x)
      },
      (e) => {
        clearTimeout(t)
        reject(e)
      },
    )
  })
}
