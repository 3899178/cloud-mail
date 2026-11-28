<template>
  <section v-if="devices.length" class="android-devices">
    <h2>{{ text.title }}</h2>
    <div v-for="device in devices" :key="device.id" class="device">
      <span>
        {{ device.label }}
        <time :datetime="new Date(device.createdAt).toISOString()">{{ date.format(device.createdAt) }}</time>
      </span>
      <el-button :loading="revoking === device.id" :disabled="!!revoking && revoking !== device.id" @click="revoke(device)">
        {{ text.revoke }}
      </el-button>
    </div>
  </section>
</template>

<script setup>
import { computed, onMounted, ref } from 'vue'
import { session } from '@/auth/session.js'
import { request } from '@/request/unified.js'
import { useSettingStore } from '@/store/setting.js'

const devices = ref([])
const revoking = ref(null)
const settings = useSettingStore()
const date = computed(() => new Intl.DateTimeFormat(settings.lang === 'zh' ? 'zh-CN' : 'en', {
  dateStyle: 'medium', timeStyle: 'short',
}))
const text = computed(() => settings.lang === 'zh' ? {
  title: '安卓通知设备',
  revoke: '撤销',
  confirm: '撤销后，这台设备将停止接收新邮件通知。',
  failed: '撤销失败，请重试',
} : {
  title: 'Android notification devices',
  revoke: 'Revoke',
  confirm: 'This device will stop receiving new mail notifications.',
  failed: 'Could not revoke this device. Try again.',
})

onMounted(async () => {
  const lease = session.lease()
  try {
    const response = await request('/devices')
    if (lease.current()) devices.value = response.devices.filter(device => !device.revokedAt && device.expiresAt > Date.now())
  } catch { /* Mailbox settings remain available if the device service is unavailable. */ }
})

async function revoke(device) {
  if (revoking.value) return
  const lease = session.lease()
  revoking.value = device.id
  try {
    await ElMessageBox.confirm(text.value.confirm, text.value.title, { type: 'warning' })
    lease.assertCurrent()
    await request(`/devices/${encodeURIComponent(device.id)}`, { method: 'DELETE', signal: lease.signal })
    if (lease.current()) devices.value = devices.value.filter(item => item.id !== device.id)
  } catch (error) {
    if (lease.current() && error !== 'cancel' && error !== 'close') ElMessage.error(text.value.failed)
  } finally {
    revoking.value = null
  }
}
</script>

<style scoped>
.android-devices { padding: 16px 0; }
h2 { margin: 0 0 8px; font-size: 1rem; }
.device {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 8px 0;
  border-bottom: 1px solid var(--el-border-color-lighter);
}
.device span { overflow-wrap: anywhere; }
.device time { display: block; color: var(--el-text-color-secondary); font-size: .85em; }
</style>
