import { Resampler } from '../core/wav'
import { PCM_RATE } from './pcmTap'

/** 把保存下来的录音文件（mp4/webm）解码成 16kHz 单声道 PCM，用于事后重新识别 */
export async function decodeToPcm16k(data: ArrayBuffer): Promise<Float32Array> {
  const OAC = window.OfflineAudioContext || (window as any).webkitOfflineAudioContext
  if (!OAC) throw new Error('当前浏览器不能解码录音')
  // decodeAudioData 会把音频重采样到上下文的采样率
  const ctx: OfflineAudioContext = new OAC(1, 1, PCM_RATE)
  const buf = await new Promise<AudioBuffer>((resolve, reject) => {
    // 老版 Safari 只支持回调写法；会转移 ArrayBuffer，所以传副本
    const p = ctx.decodeAudioData(data.slice(0), resolve, reject)
    p?.catch?.(reject)
  })
  const mono = new Float32Array(buf.length)
  for (let ch = 0; ch < buf.numberOfChannels; ch++) {
    const d = buf.getChannelData(ch)
    for (let i = 0; i < d.length; i++) mono[i] += d[i] / buf.numberOfChannels
  }
  if (buf.sampleRate === PCM_RATE) return mono
  // 一般不会走到这里；分块重采样，避免一次处理几十分钟的音频
  const r = new Resampler(buf.sampleRate, PCM_RATE)
  const parts: Float32Array[] = []
  for (let i = 0; i < mono.length; i += buf.sampleRate) parts.push(r.process(mono.subarray(i, i + buf.sampleRate)))
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) {
    out.set(p, o)
    o += p.length
  }
  return out
}
