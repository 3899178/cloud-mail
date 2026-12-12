// Wait for the original deadline, then the first visible moment. A hidden tab
// must not consume a retry or start a second request when it becomes visible.
export function whenVisibleAfter(delay, callback) {
  let active = true
  const timer = setTimeout(run, delay)
  function cancel() {
    active = false
    clearTimeout(timer)
    document.removeEventListener('visibilitychange', run)
  }
  function run() {
    if (!active) return
    if (document.hidden) {
      document.addEventListener('visibilitychange', run)
      return
    }
    cancel()
    callback()
  }
  return cancel
}
