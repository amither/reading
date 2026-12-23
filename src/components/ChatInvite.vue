<script setup lang="ts">
import { computed, ref } from 'vue'
import { useRouter } from 'vue-router'
import { state } from '../store'
import type { TaskId } from '../types'

const props = defineProps<{ taskId: TaskId; date: string }>()
const router = useRouter()
const hidden = ref(false)
const checkin = computed(() => state.checkins.find((c) => c.taskId === props.taskId && c.date === props.date))
// 开场题准备好、还没聊过才邀请；开场题还在生成时不显示，生成好了会自动出现
const show = computed(() => !hidden.value && !!state.apiKey && !!checkin.value?.chat?.opener && !checkin.value?.chat?.done)
</script>

<template>
  <div v-if="show" class="invite">
    <div class="title">🗣️ 聊一聊</div>
    <p>老师有一个问题想听你说</p>
    <button class="btn green" @click="router.push(`/task/${taskId}/chat/${date}`)">去聊一聊</button>
    <button class="skip" @click="hidden = true">这次先不聊</button>
  </div>
</template>

<style scoped>
.invite { margin: 16px 0; padding: 18px 16px; border-radius: 16px; background: #fff8e6; text-align: center; }
.title { font-size: 24px; font-weight: 700; }
.invite p { margin: 6px 0 14px; font-size: 18px; color: #666; }
.skip { display: block; width: 100%; margin-top: 8px; padding: 8px; border: 0; background: none; color: #3a7bd5; font-size: 17px; }
</style>
