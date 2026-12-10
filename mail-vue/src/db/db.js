import Dexie from "dexie";
import {useUserStore} from "@/store/user.js"
import { watch, shallowRef } from "vue";

const userStore = useUserStore();
const db = shallowRef(null);

watch(() => userStore.user.email, email => {
    if (!email) {
        db.value = null;
        return;
    }
    const database = new Dexie(email);
    database.version(1).stores({ draft: '++draftId,createTime', att: 'draftId' });
    db.value = database;
}, { immediate: true, flush: 'sync' });

export default db;
