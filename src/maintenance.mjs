// Run a recurring task at its existing cadence, skipping ticks while it is busy.
// stop() prevents further ticks and lets callers drain the current task.
export function scheduleMaintenance(ms, task, onError = error => console.error('maintenance', error.message)) {
  let pending = null;
  let stopped = false;
  const tick = () => {
    if (stopped || pending) return;
    pending = Promise.resolve().then(task).catch(onError).finally(() => { pending = null; });
  };
  const timer = setInterval(tick, ms);
  timer.unref?.();
  return {
    async stop() {
      stopped = true;
      clearInterval(timer);
      await pending;
    }
  };
}
