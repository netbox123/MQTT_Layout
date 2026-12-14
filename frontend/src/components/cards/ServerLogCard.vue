<template>
  <div class="card log-card">
    <div class="card-header">
      <svg viewBox="0 0 24 24" fill="currentColor" class="header-icon"><path :d="mdiTextBoxOutline" /></svg>
      <span class="header-title">{{ card.title || 'Server Log' }}</span>
      <input class="filter-input" type="search" v-model="filter" placeholder="Filter…" />
      <button class="level-btn" :class="{ 'level-btn--on': problemsOnly }" title="Show only warnings and errors" @click="problemsOnly = !problemsOnly">⚠</button>
    </div>

    <div v-if="loadError" class="empty-msg">Could not load the server log</div>
    <div v-else ref="listEl" class="log-list" @scroll="onScroll">
      <div v-if="!shown.length" class="empty-msg">No matching lines</div>
      <div
        v-for="e in shown"
        :key="e.seq"
        class="log-line"
        :class="['log-line--' + e.level, { 'log-line--start': e.text.includes('──── started ────') }]"
      >
        <span class="log-time" :title="new Date(e.ts).toLocaleString()">{{ fmtTime(e.ts) }}</span>
        <span class="log-text"><span v-if="tag(e)" class="log-tag">{{ tag(e) }}</span>{{ rest(e) }}</span>
      </div>
    </div>
    <button v-if="!stuck && !loadError" class="jump-btn" @click="scrollToBottom">↓ Latest</button>
  </div>
</template>

<script>
export const icon = '📜';
</script>

<script setup>
import { ref, computed, nextTick, onMounted, onUnmounted } from 'vue';
import { mdiTextBoxOutline } from '@mdi/js';

defineProps({ card: { type: Object, required: true } });

const MAX = 1000;
const entries = ref([]);
const filter = ref('');
const problemsOnly = ref(false);
const loadError = ref(false);
const listEl = ref(null);
const stuck = ref(true); // follow new lines while scrolled to the bottom
let lastSeq = 0;
let timer = null;

const shown = computed(() => {
  const q = filter.value.trim().toLowerCase();
  return entries.value.filter(e =>
    (!problemsOnly.value || e.level !== 'info') &&
    (!q || e.text.toLowerCase().includes(q)));
});

async function poll() {
  try {
    const res = await fetch(`/api/logs?after=${lastSeq}`);
    if (!res.ok) throw new Error(res.statusText);
    const data = await res.json();
    loadError.value = false;
    if (data.seq < lastSeq) { entries.value = []; lastSeq = 0; return poll(); } // log was reset
    if (!data.entries.length) return;
    entries.value = [...entries.value, ...data.entries].slice(-MAX);
    lastSeq = data.seq;
    if (stuck.value) { await nextTick(); scrollToBottom(); }
  } catch {
    loadError.value = true;
  }
}

function onScroll() {
  const el = listEl.value;
  if (el) stuck.value = el.scrollHeight - el.scrollTop - el.clientHeight < 20;
}

function scrollToBottom() {
  const el = listEl.value;
  if (el) el.scrollTop = el.scrollHeight;
  stuck.value = true;
}

function fmtTime(iso) {
  const d = new Date(iso);
  const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
  if (d.toDateString() === new Date().toDateString()) return time;
  return `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })} ${time}`;
}

const TAG_RE = /^(\[[^\]]{1,24}\])\s*/;
function tag(e) { return TAG_RE.exec(e.text)?.[1] ?? ''; }
function rest(e) { return e.text.replace(TAG_RE, ''); }

onMounted(() => {
  poll();
  timer = setInterval(poll, 3000);
});
onUnmounted(() => clearInterval(timer));
</script>

<style scoped>
.log-card {
  position: relative;
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 0.5rem 0.65rem 0.4rem;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.card-header {
  font-size: 0.75rem;
  font-weight: 500;
  color: var(--text-secondary);
  letter-spacing: 0.04em;
  display: flex;
  align-items: center;
  gap: 0.35rem;
  padding-bottom: 0.4rem;
  margin-bottom: 0.25rem;
  border-bottom: 1px solid var(--border);
  flex-shrink: 0;
}
.header-icon { width: 13px; height: 13px; flex-shrink: 0; }
.header-title { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

.filter-input {
  width: 110px;
  min-width: 0;
  background: var(--bg-base);
  border: 1px solid var(--border);
  border-radius: 5px;
  color: var(--text-primary);
  font-size: 0.72rem;
  font-family: inherit;
  padding: 0.15rem 0.4rem;
  outline: none;
}
.filter-input:focus { border-color: var(--accent-blue); }

.level-btn {
  background: none;
  border: 1px solid var(--border);
  border-radius: 5px;
  color: var(--text-muted);
  font-size: 0.72rem;
  padding: 0.1rem 0.35rem;
  cursor: pointer;
  flex-shrink: 0;
}
.level-btn--on { color: var(--accent-yellow); border-color: var(--accent-yellow); }

.empty-msg {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  text-align: center;
  font-size: 0.8rem;
  color: #9aa3bc;
  padding: 1rem 0;
}

.log-list {
  flex: 1;
  overflow-y: auto;
  margin: 0 -0.65rem;
  padding: 0 0.65rem;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 0.68rem;
  line-height: 1.45;
}

.log-line { display: flex; gap: 0.5rem; padding: 0.05rem 0; }
.log-time { color: var(--text-muted); flex-shrink: 0; white-space: nowrap; }
.log-text { color: var(--text-secondary); word-break: break-word; min-width: 0; }
.log-tag { color: var(--accent-blue); margin-right: 0.35rem; }
.log-line--warn .log-text { color: var(--accent-yellow); }
.log-line--error .log-text { color: var(--accent-red); }
.log-line--start { border-top: 1px dashed var(--border); margin-top: 0.3rem; padding-top: 0.3rem; }

.jump-btn {
  position: absolute;
  right: 0.8rem;
  bottom: 0.6rem;
  background: var(--accent-blue);
  color: #fff;
  border: none;
  border-radius: 12px;
  font-size: 0.7rem;
  font-family: inherit;
  padding: 0.2rem 0.6rem;
  cursor: pointer;
  box-shadow: 0 2px 6px rgba(0,0,0,0.4);
}
</style>
