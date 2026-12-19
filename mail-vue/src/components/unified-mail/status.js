export function accountStatus(account) {
  if (account.health?.pendingMessageCount && ['active','connecting'].includes(account.status) ||
      account.status==='error' && account.health?.phase==='partial') return '部分收录'
  return ({pending:'等待验证',connecting:'正在连接',active:account.health?.lastSuccessAt?'已同步':'暂无同步记录',
    paused:'已暂停','needs-auth':'需要重新授权',error:'同步异常'}[account.status] || '状态未知')
}

export function needsAttention(a) {
  return Boolean(a.health?.pendingMessageCount || !['active','connecting'].includes(a.status))
}

export function diagnosis(a) {
  if (a.status==='needs-auth') return '新邮件可能延迟。请核对地址，在此账号更新授权。'
  if (a.status==='pending') return '尚未完成验证。请检查授权方式并验证连接。'
  if (a.health?.phase==='partial' && a.status==='error') return '其他邮件继续收录。请在原邮箱查看超限邮件。'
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
