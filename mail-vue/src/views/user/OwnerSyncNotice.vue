<template>
  <section v-if="status?.unavailable || status?.pending" class="sync-notice" role="status">
    <span aria-hidden="true">⚠</span>
    <span>{{ status.unavailable ? t('ownerSyncUnavailable') :
      t('ownerSyncWaiting', {count: status.more ? '5+' : status.pending}) }}</span>
    <button v-if="canRetry" type="button" :disabled="busy" @click="retry">
      {{ t(busy ? 'ownerSyncBusy' : 'ownerSyncRetry') }}
    </button>
  </section>
</template>
<script setup>
import {ref} from 'vue'
import {useI18n} from 'vue-i18n'
import {retryOwnerSync} from '@/request/user.js'

defineProps({status: Object, canRetry: Boolean})
const emit = defineEmits(['checked'])
const {t} = useI18n()
const busy = ref(false)
async function retry() {
  if (busy.value) return
  busy.value = true
  try {
    const result = await retryOwnerSync()
    emit('checked', Number.isInteger(result?.pending) && result.pending >= 0 ? result : {unavailable: true})
  } catch {
    emit('checked', {unavailable: true})
  } finally {
    busy.value = false
  }
}
</script>
<style scoped>
.sync-notice {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  margin: 10px 12px;
  border-left: 3px solid var(--el-color-warning);
  background: var(--el-color-warning-light-9);
  color: var(--el-text-color-primary);
  font-size: 14px;
  line-height: 1.55;
}
button {
  flex-shrink: 0;
  margin-left: auto;
  padding: 6px 10px;
  background: var(--el-bg-color);
  color: var(--el-text-color-primary);
  border: 1px solid var(--el-border-color);
  border-radius: 5px;
  cursor: pointer;
}
button:disabled { opacity: .7; cursor: wait; }
</style>
