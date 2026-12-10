<template>
  <emailScroll ref="scroll"
               :allow-star="false"
               :getEmailList="getEmailList"
               :emailDelete="emailDelete"
               :star-add="starAdd"
               :star-cancel="starCancel"
               @jump="jumpContent"
               actionLeft="6px"
               :show-account-icon="false"
               :show-first-loading="false"
               :showStar="false"
               @delete-draft="deleteDraft"
               :type="'draft'"
  >
    <template #name="props">
      <span class="send-email">{{ props.email.receiveEmail?.join(',') || '(' + $t('noRecipient') + ')' }}</span>
    </template>
    <template #subject="props">
      {{ props.email.subject || '(' + $t('noSubject') + ')' }}
    </template>
  </emailScroll>
</template>

<script setup>
import emailScroll from "@/components/email-scroll/index.vue"
import {emailDelete} from "@/request/email.js";
import {starAdd, starCancel} from "@/request/star.js";
import {ref, watch, toRaw} from "vue";
import {useUiStore} from "@/store/ui.js";
import {userDraftStore} from "@/store/draft.js";
import {session} from "@/auth/session.js";
import {useI18n} from 'vue-i18n'
import {ElMessage} from 'element-plus'
import db from "@/db/db.js"

defineOptions({
  name: 'draft'
})

const draftStore = userDraftStore();
const uiStore = useUiStore();
const scroll = ref(null)
const { t } = useI18n()

async function changeDrafts(mutate) {
  const database = db.value
  if (!database) return
  const lease = session.lease()
  const current = () => lease.current() && database === db.value
  try {
    await database.transaction('rw', database.draft, database.att, () => mutate(database))
    if (current()) draftStore.refreshList++
  } catch {
    if (current()) ElMessage({ message: t('draftStorageErrorMsg'), type: 'error', plain: true })
  }
}

watch(() => draftStore.setDraft, change => {
  const { draftId, attachments = [], ...draft } = toRaw(change)
  if (!draftId) return

  return changeDrafts(async database => {
    if (!draft.content && !draft.subject && !draft.receiveEmail?.length) {
      await database.draft.delete(draftId)
      await database.att.delete(draftId)
      return
    }
    if (await database.draft.update(draftId, draft)) {
      await database.att.put({ draftId, attachments: toRaw(attachments) })
    }
  })
})

watch(() => draftStore.refreshList, async () => {
  const lease = session.lease()
  const {list} = await getEmailList()
  if (!lease.current() || !scroll.value) return
  scroll.value.emailList.length = 0
  scroll.value.handleList(list)
  scroll.value.emailList.push(...list)
})

async function getEmailList() {
  const database = db.value
  if (!database) return { list: [] }
  const lease = session.lease()
  const list = await database.draft.orderBy('createTime').reverse().toArray()
  return { list: lease.current() && database === db.value ? list : [] }
}

function deleteDraft(draftIds) {
  return changeDrafts(async database => {
    await database.draft.bulkDelete(draftIds)
    await database.att.bulkDelete(draftIds)
  })
}

async function jumpContent(email) {
  const database = db.value
  if (!database) return
  const lease = session.lease()
  const att = await database.att.get(email.draftId)
  if (lease.current() && database === db.value) {
    uiStore.writerRef?.openDraft({ ...email, attachments: att?.attachments ?? [] })
  }
}

</script>
<style>
.send-email {
  font-weight: normal;
}
</style>
