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
const preparing = computed(() => state.chatJobs[jobKey(taskId, date)] === 'running' || state.quizJobs[jobKey(taskId, date)] === 'running')

// 会话对象不是响应式的：每次变化时复制一份给界面
const session = shallowRef<ChatSession | null>(null)
const view = ref({ status: 'teacher' as ChatStatus, turns: [] as ChatTurn[], childSec: 0, needsAck: false, durationSec: 0 })
const error = ref('')
let voice: TeacherVoice | null = null
let recorder: Recorder | null = null
let timer: number | null = null
let gone = false
const starting = ref(false)

const started = computed(() => !!session.value)
const finished = computed(() => (session.value ? view.value.status === 'done' : !!chat.value?.done))
const active = computed(() => started.value && !finished.value)
const turns = computed(() => (session.value ? view.value.turns : chat.value?.turns ?? []))
const duration = computed(() => (session.value ? view.value.durationSec : chat.value?.durationSec ?? 0))
const lastOf = (role: ChatTurn['role']) => [...view.value.turns].reverse().find((t) => t.role === role)?.text ?? ''
const lastTeacher = computed(() => lastOf('teacher'))
const newestIsChild = computed(() => view.value.turns[view.value.turns.length - 1]?.role === 'child')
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
  if (starting.value || !c?.chat?.opener || session.value) return
  starting.value = true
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
  r.onPcmUnavailable = () => {
    error.value = '这台设备不支持语音识别，暂时不能聊天。'
    s.end()
  }
  try {
    await r.start()
    // 老师先说话，录音先暂停
    r.pause()
    if (gone) {
      // 等麦克风授权期间页面已经离开了
      r.cancel()
      v.close()
      starting.value = false
      return
    }
  } catch (e: any) {
    v.close()
    error.value = e?.name === 'NotAllowedError'
      ? '没有麦克风权限。请到系统「设置」中允许使用麦克风后重试。'
      : '无法使用麦克风：' + (e?.message ?? e)
    starting.value = false
    return
  }
  voice = v
  recorder = r
  s.onChange = sync
  session.value = s
  sync()
  timer = window.setInterval(() => s.tick(), 250)
  void s.closed.then(wrapUp).catch(() => {})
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
  if ((session.value?.childTurns ?? 0) > 0) {
    if (result.blob.size > 0) await saveChatAudio(taskId, date, result)
  } else {
    // 一句话都没说就结束了：回到开始页，可以重新开始
    session.value = null
    starting.value = false
  }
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
  gone = true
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
        <div v-if="newestIsChild" class="bubble mine">{{ lastChild }}</div>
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
        <button class="btn green" :disabled="starting" @click="start">开始聊天</button>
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
