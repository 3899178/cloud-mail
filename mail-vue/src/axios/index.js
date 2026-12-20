import { session } from '@/auth/session.js';
import { loginLocation } from '@/auth/login-return.mjs';
import { isStaleSession } from '@/auth/session-core.mjs';
import { installSessionFence } from '@/auth/http-session.mjs';
import axios from "axios";
import router from "@/router";
import i18n from "@/i18n/index.js";
import {useSettingStore} from "@/store/setting.js";

let http = axios.create({
    baseURL: import.meta.env.VITE_BASE_URL,
    withCredentials: true
});

installSessionFence(http, session);

function expireSession() {
    const current = router.currentRoute.value
    session.reset()
    if (current.name !== 'login') router.replace(loginLocation(current))
}

http.interceptors.request.use(config => {
    const { lang } = useSettingStore();
    if (session.csrfToken && !['get','head','options'].includes((config.method || 'get').toLowerCase())) config.headers['X-CSRF-Token'] = session.csrfToken;
    config.headers['accept-language'] = lang
    return config
})

http.interceptors.response.use((res) => {
        // Check again at the state-writing consumer, after earlier interceptor microtasks.
        res.config.sessionLease?.assertCurrent();
        // Owned local attachment imports use a bounded streaming consumer. Keep
        // the same HTTP/session fence without treating original bytes as JSON.
        if (res.config.ownedAttachmentStream) return res.data;

        return new Promise((resolve, reject) => {

            const noMsg = res.config.noMsg;
            const data = res.data

            if (noMsg) {

                data.code === 200 ? resolve(data.data) : reject(data)

            } else if (data.code === 401) {
                ElMessage({
                    message: data.message,
                    type: 'error',
                    plain: true,
                    grouping: true,
                    repeatNum: -4,
                })
                expireSession()
                reject(data)
            } else if (data.code === 403) {
                ElMessage({
                    message: data.message,
                    type: 'warning',
                    plain: true,
                    grouping: true,
                    repeatNum: -4,
                })
                reject(data)

            } else if (data.code === 502) {
                ElMessage({
                    dangerouslyUseHTMLString: true,
                    message: data.message,
                    type: 'error',
                    plain: true,
                    grouping: true,
                    repeatNum: -4,
                })
                reject(data)
            } else if (data.code !== 200) {
                ElMessage({
                    message: data.message,
                    type: 'error',
                    plain: true,
                    grouping: true,
                    repeatNum: -4,
                })
                reject(data)
            }
            resolve(data.data)
        })
    },
    (error) => {
        error.config?.sessionLease?.assertCurrent();

        if (isStaleSession(error)) return Promise.reject(error);

        if (error.response?.status === 401 && (error.response?.data?.error?.code === 'UNAUTHORIZED' || error.config?.ownedAttachmentStream)) {
            expireSession();
        }

        const noMsg = error.config?.noMsg;

        if (noMsg) {
            return Promise.reject(error)
        } else if (error.message.includes('Network Error')) {
            ElMessage({
                message: i18n.global.t('networkErrorMsg'),
                type: 'error',
                plain: true,
                grouping: true,
                repeatNum: -4,
            })
        } else if (error.code === 'ECONNABORTED') {
            ElMessage({
                message: i18n.global.t('timeoutErrorMsg'),
                type: 'error',
                plain: true,
                grouping: true
            })
            ElMessage.error('')
        } else if (error.response) {
            ElMessage({
                message: i18n.global.t('serverBusyErrorMsg'),
                type: 'error',
                plain: true,
                grouping: true,
                repeatNum: -4,
            })
        } else {
            ElMessage({
                message: i18n.global.t('reqFailErrorMsg'),
                type: 'error',
                plain: true,
                grouping: true,
                repeatNum: -4,
            })
        }
        return Promise.reject(error)
    })

export default http


