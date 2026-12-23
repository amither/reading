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
