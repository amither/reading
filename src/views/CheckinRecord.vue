<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { jobKey, runQuiz, state } from '../store'
import { streakDays } from '../core/checkin'
import { getAudio } from '../storage/repo'
import Avatar from '../components/Avatar.vue'
import AudioPlayer from '../components/AudioPlayer.vue'
import QuizReview from '../components/QuizReview.vue'
import ChatLog from '../components/ChatLog.vue'
import { formatDuration } from '../core/chat'
import { quizScore } from '../core/quiz'
import { formatCount, readingSpeed, unitOf, wordCountOf } from '../core/wordCount'
import type { TaskId } from '../types'

const route = useRoute()
const router = useRouter()
const taskId = route.params.id as TaskId
const date = route.params.date as string
const checkin = computed(() => state.checkins.find((c) => c.taskId === taskId && c.date === date))
const blob = ref<Blob | null>(null)
const chatBlob = ref<Blob | null>(null)
const chatAudioSec = ref(0)
const streak = computed(() => streakDays(state.checkins, taskId, state.today))
const name = computed(() => state.settings.name || '我')
const klass = computed(() => state.settings.grade + state.settings.className)
const score = computed(() => quizScore(checkin.value?.quiz))
const unit = unitOf(taskId)
const words = computed(() => (checkin.value ? wordCountOf(checkin.value) : null))
const speed = computed(() => (words.value === null || !checkin.value ? null : readingSpeed(words.value, checkin.value.durationSec, unit)))
// 有密钥、没在出题、还没有题目时，可以重新识别并出题（比如出题时 App 被关掉了）
const running = computed(() => state.quizJobs[jobKey(taskId, date)] === 'running')
const canRetry = computed(() => !!state.apiKey && !!checkin.value && !checkin.value.quiz && !running.value)
function retry() {
  void runQuiz(taskId, date, null)
  router.push(`/task/${taskId}/quiz/${date}`)
}
const when = computed(() => {
  if (!checkin.value) return ''
  const d = new Date(checkin.value.submittedAt)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
})

onMounted(async () => {
  if (!checkin.value) return
  const a = await getAudio(checkin.value.audioId)
  if (a) blob.value = new Blob([a.data], { type: a.mimeType })
})

// 聊天录音可能在页面打开之后才保存完，所以跟着 audioId 加载
watch(
  () => checkin.value?.chat?.audioId,
  async (id) => {
    if (!id) return
    const ca = await getAudio(id)
    if (ca) {
      chatBlob.value = new Blob([ca.data], { type: ca.mimeType })
      chatAudioSec.value = ca.durationSec
    }
  },
  { immediate: true },
)
</script>

<template>
  <div class="page">
    <div class="top"><button class="back" @click="router.back()">‹</button><span>打卡记录</span></div>
    <div v-if="checkin" class="card">
      <div class="who">
        <Avatar :name="name" :size="52" color="#8AB4F8" />
        <div class="info">
          <div><strong class="name">{{ name }}</strong> <span class="streak">已坚持{{ streak }}天</span></div>
          <div class="muted">{{ klass }}</div>
        </div>
        <div class="muted time">{{ when }}<br /><span v-if="checkin.isMakeup">补卡</span></div>
      </div>
      <div class="audio">
        <AudioPlayer v-if="blob" :blob="blob" :duration-sec="checkin.durationSec" />
        <p v-else class="muted">录音不存在或已丢失</p>
        <p v-if="words !== null" class="words">
          <strong>{{ formatCount(words, unit) }}</strong><span v-if="speed"> · {{ speed }}</span>
        </p>
      </div>
      <div v-if="!checkin.quiz && (canRetry || running)" class="quiz-sum">
        <span>{{ running ? '正在识别和出题…' : words === null ? '这次没有识别出文字，也没有题目' : '这次没有题目' }}</span>
        <a v-if="canRetry" @click="retry">重新识别并出题</a>
      </div>
      <p v-if="!checkin.quiz && words === null && checkin.asrNote && !running" class="muted note">{{ checkin.asrNote }}</p>
      <template v-if="checkin.quiz">
        <div class="quiz-sum">
          <span>阅读小测：答对 {{ score.right }}/{{ score.total }}<template v-if="score.answered < score.total">（还有 {{ score.total - score.answered }} 题没答）</template></span>
          <router-link v-if="score.answered < score.total" :to="`/task/${taskId}/quiz/${date}`">去答题</router-link>
        </div>
        <QuizReview :quiz="checkin.quiz" class="quiz-review" />
      </template>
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
    </div>
    <div v-else class="card muted">没有这天的打卡记录</div>
    <div class="bottom-bar"><div class="end">{{ date < state.today ? '已过打卡日期' : '今日已打卡' }}</div></div>
  </div>
</template>

<style scoped>
.chat-box { margin: 12px 0 0 64px; }
.chat-audio { margin-bottom: 12px; }
.who { display: flex; gap: 12px; align-items: center; }
.info { flex: 1; }
.name { font-size: 20px; }
.streak { color: #43c7a8; font-size: 15px; }
.time { text-align: right; }
.audio { margin: 16px 0 0 64px; }
.words { margin: 10px 0 0; font-size: 17px; color: #666; }
.words strong { color: #e08a00; }
.quiz-sum { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin: 16px 0 0 64px; padding: 12px 14px; border-radius: 12px; background: #fff8e6; font-size: 17px; }
.quiz-sum a { color: #3a7bd5; text-decoration: none; font-weight: 600; white-space: nowrap; }
.quiz-sum a { cursor: pointer; }
.note { margin: 8px 0 0 64px; font-size: 13px; }
.quiz-review { margin-top: 12px; }
.end { text-align: center; color: #bbb; font-size: 20px; padding: 10px; }
</style>
