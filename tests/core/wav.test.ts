import { describe, it, expect } from 'vitest'
import { Resampler, encodeWav, findQuietCut, wavComplete } from '../../src/core/wav'

describe('Resampler', () => {
  it('48k -> 16k keeps a constant signal and divides the length by 3', () => {
    const out = new Resampler(48000, 16000).process(new Float32Array(4800).fill(0.5))
    expect(out.length).toBe(1600)
    expect([...out].every((v) => Math.abs(v - 0.5) < 1e-6)).toBe(true)
  })
  it('gives the same output no matter how the input is chunked (48k -> 16k)', () => {
    const input = Float32Array.from({ length: 9999 }, (_, i) => Math.sin(i / 7))
    const whole = new Resampler(48000, 16000).process(input)
    const r = new Resampler(48000, 16000)
    const parts = [r.process(input.slice(0, 1000)), r.process(input.slice(1000, 1001)), r.process(input.slice(1001, 5000)), r.process(input.slice(5000))]
    const joined = parts.flatMap((p) => [...p])
    expect(joined.length).toBe(whole.length)
    expect(joined).toEqual([...whole])
  })
  it('44.1k -> 16k gives about one second of output per second of input', () => {
    const out = new Resampler(44100, 16000).process(new Float32Array(44100).fill(0.25))
    expect(Math.abs(out.length - 16000)).toBeLessThanOrEqual(1)
    expect([...out].every((v) => Math.abs(v - 0.25) < 1e-6)).toBe(true)
  })
})

describe('encodeWav', () => {
  it('writes a 16-bit mono PCM header and clips samples', () => {
    const wav = encodeWav(Float32Array.from([1, -1, 0, 2]), 16000)
    const v = new DataView(wav.buffer)
    expect(String.fromCharCode(...wav.slice(0, 4))).toBe('RIFF')
    expect(String.fromCharCode(...wav.slice(8, 12))).toBe('WAVE')
    expect(v.getUint16(22, true)).toBe(1) // mono
    expect(v.getUint32(24, true)).toBe(16000)
    expect(v.getUint16(34, true)).toBe(16)
    expect(v.getUint32(40, true)).toBe(8)
    expect(wav.length).toBe(52)
    expect([44, 46, 48, 50].map((o) => v.getInt16(o, true))).toEqual([32767, -32768, 0, 32767])
  })
})

describe('findQuietCut', () => {
  const rate = 16000
  it('picks the quietest window inside the range', () => {
    const s = new Float32Array(60 * rate).fill(0.5)
    s.fill(0, 54.8 * rate, 55.2 * rate)
    const cut = findQuietCut(s, rate, 50, 60)
    expect(cut).toBeGreaterThan(54.8 * rate)
    expect(cut).toBeLessThan(55.2 * rate)
  })
  it('returns the buffer length when the buffer is shorter than the range', () => {
    const s = new Float32Array(10 * rate)
    expect(findQuietCut(s, rate, 50, 60)).toBe(s.length)
  })
})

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
  // 手工拼 WAV：chunks 依次排在 RIFF/WAVE 头后面，size 可单独指定（默认取内容长度）
  const build = (chunks: { id: string; body: number[]; size?: number }[]) => {
    const total = 12 + chunks.reduce((n, c) => n + 8 + c.body.length + (c.body.length % 2), 0)
    const u = new Uint8Array(total)
    const v = new DataView(u.buffer)
    const put = (o: number, t: string) => [...t].forEach((ch, i) => v.setUint8(o + i, ch.charCodeAt(0)))
    put(0, 'RIFF')
    v.setUint32(4, total - 8, true)
    put(8, 'WAVE')
    let o = 12
    for (const c of chunks) {
      put(o, c.id)
      v.setUint32(o + 4, c.size ?? c.body.length, true)
      u.set(c.body, o + 8)
      o += 8 + c.body.length + (c.body.length % 2)
    }
    return u
  }
  const fmt = { id: 'fmt ', body: new Array(16).fill(0) }
  const samples = new Array(40).fill(1)
  it('walks past an odd-sized chunk and its pad byte to reach the data', () => {
    const u = build([fmt, { id: 'LIST', body: [1, 2, 3] }, { id: 'data', body: samples }])
    expect(wavComplete(buf(u))).toBe(true)
    expect(wavComplete(buf(u.subarray(0, u.length - 5)))).toBe(false)
  })
  it('accepts a data size placeholder of 0 when samples are present', () => {
    const u = build([fmt, { id: 'data', body: samples, size: 0 }])
    expect(wavComplete(buf(u))).toBe(true)
  })
  it('rejects a non-data chunk whose declared size runs past the end', () => {
    const u = build([fmt, { id: 'LIST', body: [1, 2, 3, 4], size: 1000 }, { id: 'data', body: samples }])
    expect(wavComplete(buf(u))).toBe(false)
  })
  it('rejects anything that is not a wav or has no samples', () => {
    expect(wavComplete(buf(new TextEncoder().encode('{"error":"x"}')))).toBe(false)
    expect(wavComplete(buf(encodeWav(new Float32Array(0), 16000)))).toBe(false)
  })
})
