// This is a display threshold. Only compare timestamps from the same server sample.
const delayThreshold = 10 * 60 * 1000
function delayed(account, observedAt) {
  if (!['active','connecting'].includes(account.status)) return false
  const at = account.health?.lastSuccessAt ??
    (account.status === 'connecting' ? account.health?.lastAttemptAt : null)
  return Number.isSafeInteger(observedAt) && Number.isSafeInteger(at) && at > 0 &&
    observedAt - at >= delayThreshold
}

export function retryState(a, observedAt) {
  const at = a.health?.nextRetryAt
  if (a.status !== 'error' || a.health?.phase === 'partial' ||
      !Number.isSafeInteger(observedAt) || observedAt <= 0 ||
      !Number.isSafeInteger(at) || at <= 0) return null
  return at > observedAt ? 'waiting' : 'due'
}

export function issueCategory(a, observedAt) {
  if (!needsAttention(a, observedAt)) return null
  if (['needs-auth','pending'].includes(a.status)) return 'auth'
  if (a.status === 'paused') return 'paused'
  if (retryState(a, observedAt) === 'waiting') return 'retry'
  return 'sync'
}

export function accountRefreshNotice(code) {
  if (code === 'OFFLINE') return '浏览器已离线，恢复联网后将重新检查邮箱状态。'
  if (code === 'STATUS_TIMEOUT') return '账号状态查询超时，稍后自动重试。'
  if (code === 'STATUS_STALE') return '正在重新核对邮箱状态。'
  return '暂时无法更新账号状态。本地邮箱仍可使用。'
}

export function accountStatus(account, observedAt) {
  if (retryState(account, observedAt) === 'waiting') return '等待自动重试'
  if (account.health?.pendingMessageCount && ['active','connecting'].includes(account.status) ||
      account.status==='error' && account.health?.phase==='partial') return '部分收录'
  if (delayed(account, observedAt)) return account.health?.lastSuccessAt ? '同步延迟' : '检查用时较长'
  if (account.status==='active' && !account.health) return '已连接'
  return ({pending:'等待验证',connecting:'正在连接',active:account.health?.lastSuccessAt?'已同步':'暂无同步记录',
    paused:'已暂停','needs-auth':'需要重新授权',error:'同步异常'}[account.status] || '状态未知')
}

export function needsAttention(a, observedAt) {
  return Boolean(delayed(a, observedAt) || a.health?.pendingMessageCount || !['active','connecting'].includes(a.status))
}

export function diagnosis(a, observedAt) {
  if (delayed(a, observedAt)) {
    return a.health?.lastSuccessAt
      ? '距上次完整同步已达 10 分钟。请先在原邮箱核对急件，再刷新状态。'
      : '本次检查已持续至少 10 分钟。请先在原邮箱核对急件，等待检查结果。'
  }
  if (a.status==='needs-auth') return '新邮件可能延迟。请核对地址，在此账号更新授权。'
  if (a.status==='pending') return '尚未完成验证。请检查授权方式并验证连接。'
  if (a.health?.phase==='partial' && a.status==='error') return '其他邮件继续收录。请在原邮箱查看超限邮件。'
  if (retryState(a, observedAt)) {
    switch (a.errorCode) {
      case 'PROVIDER_TIMEOUT': return '邮件服务响应超时，无需立即更换密码。'
      case 'RATE_LIMITED': return '服务商限制了请求频率。'
      case 'PROVIDER_UNAVAILABLE': return '邮件服务暂不可用。'
      default: return '本轮同步未完成，请先在原邮箱核对急件。'
    }
  }
  const reason = {
    STORAGE_FULL:'存储空间不足。请联系管理员核对容量，恢复前请在原邮箱查看新信。',
    CAPACITY_EXCEEDED:'同步规模达到上限，请联系管理员检查文件夹与邮件数量。',
    RESYNC_REQUIRED:'同步位置发生变化，请核对源端文件夹和邮件，暂勿解绑。',
    PROVIDER_TIMEOUT:'邮件服务响应超时，请稍后重试，无需立即更换密码。',
    PROVIDER_UNAVAILABLE:'邮件服务暂不可用，请稍后重试。',
    RATE_LIMITED:'服务商限制了请求频率，请稍后再试，避免连续点击。',
    SYNC_FAILED:'本轮未完成，请先在原邮箱核对急件，再重试同步。'
  }[a.errorCode]
  return reason || ({paused:'收信已暂停，可恢复并验证连接。',connecting:'正在检查邮箱，请稍候。',
    active:'这里显示收信进度，发信结果请查看操作记录。'}[a.status] || '请刷新账号状态。')
}

const bindingErrors = new Map(Object.entries({
  AUTH_REQUIRED:'需要重新授权。请核对邮箱地址和授权方式。',
  INVALID_INPUT:'请核对邮箱地址、服务器设置和授权方式。',
  INVALID_TRANSITION:'请刷新邮箱状态，已暂停的邮箱需先恢复并验证。',
  INVALID_AUTHORIZATION_URL:'授权地址未通过校验，已阻止跳转。',
  PROVIDER_TIMEOUT:'邮件服务响应超时。请刷新连接状态，暂时无需更换密码。',
  PROVIDER_UNAVAILABLE:'邮件服务暂不可用，请稍后再试。',
  SYNC_UNAVAILABLE:'暂时无法联系同步服务。本地邮箱仍可使用。',
  RATE_LIMITED:'请求过于频繁，请稍后再试。',
  BUSY:'此邮箱正在处理其他操作，请稍后刷新。',
  CONFLICT:'操作未完成，请刷新后核对是否已绑定。',
  UNAUTHORIZED:'请重新登录本站后再试。',
  FORBIDDEN:'当前账号没有执行此操作的权限。',
  NOT_FOUND:'未找到对应账号或授权已过期，请刷新列表。',
  STORAGE_FULL:'存储空间不足，请联系管理员。'
}))
export function bindingError(code) {
  const message = bindingErrors.get(code)
  return message ? message+'（'+code+'）' : '操作结果未确认，请刷新账号状态后再试。'
}

export function accountColor(id) {
  let hash=0
  for (const c of String(id)) hash=(hash*31+c.charCodeAt(0))>>>0
  return ['#4166cc','#098577','#9961ca','#b35a2a','#157ca9','#bb5070','#747c25'][hash%7]
}

export function lastSuccess(a, now) {
  const at=a.health?.lastSuccessAt
  if (!at) return '暂无同步记录'
  if (!now || now<at) return new Date(at).toLocaleString()
  const minutes=Math.floor((now-at)/60000)
  if (!minutes) return '刚刚'
  if (minutes<60) return minutes+' 分钟前'
  if (minutes<1440) return Math.floor(minutes/60)+' 小时前'
  return Math.floor(minutes/1440)+' 天前'
}
export const operationStatus = operation => ({queued:'已排队，尚未完成',running:'正在处理，尚未完成',succeeded:'操作成功',failed:'操作失败',uncertain:'发送状态不确定，请先检查源邮箱；不会自动重发'}[operation?.state] || '状态未知')
export const safeCode = error => error?.response?.data?.error?.code || error?.error?.code || error?.code || 'REQUEST_FAILED'
export const stale = error => ['STALE_SESSION','ERR_CANCELED','AbortError'].includes(safeCode(error))
