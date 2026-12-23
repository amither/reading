<script setup lang="ts">
import { isSilent } from '../core/chat'
import type { ChatTurn } from '../types'

defineProps<{ turns: ChatTurn[] }>()
const silent = (t: ChatTurn) => t.role === 'child' && isSilent(t.text)
</script>

<template>
  <div class="log">
    <div v-for="(t, i) in turns" :key="i" class="row" :class="t.role">
      <span class="who">{{ t.role === 'teacher' ? '👩‍🏫' : '🧒' }}</span>
      <div class="bubble" :class="{ silent: silent(t) }">{{ silent(t) ? '（没有听清）' : t.text }}</div>
    </div>
  </div>
</template>

<style scoped>
.log { display: flex; flex-direction: column; gap: 12px; }
.row { display: flex; align-items: flex-start; gap: 10px; }
.row.child { flex-direction: row-reverse; }
.who { flex: none; font-size: 30px; line-height: 1; }
.bubble { max-width: 78%; padding: 10px 14px; border-radius: 16px; font-size: 18px; line-height: 1.6; background: #f1f5fd; }
.row.child .bubble { background: #e8f8f0; }
.bubble.silent { color: #aaa; }
</style>
