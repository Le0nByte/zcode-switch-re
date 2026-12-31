// Weekly scheduled claim: compute the next local weekday/time, run the claim
// round at that instant, and retry inside a short recovery window.
export const DEFAULT_WEEKDAY = 5; // Friday
export const DEFAULT_TIME = "21:00";
export const RETRY_WINDOW_MS = 10 * 60 * 1000;
export const RETRY_INTERVAL_MS = 60 * 1000;
export const BUSY_RETRY_MS = 5 * 1000;

export function parseTime(value) {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(value ?? "").trim());
  return match ? { hours: Number(match[1]), minutes: Number(match[2]) } : null;
}

export function normalizeWeekday(value) {
  const day = Number(value);
  return Number.isInteger(day) && day >= 0 && day <= 6 ? day : DEFAULT_WEEKDAY;
}

function occurrence(nowMs, weekday, time, direction) {
  const parsed = parseTime(time);
  if (!parsed) return null;
  const now = new Date(nowMs);
  const day = normalizeWeekday(weekday);
  for (let step = 0; step <= 7; step += 1) {
    const offset = direction === "next" ? step : -step;
    const at = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + offset,
      parsed.hours,
      parsed.minutes,
      0,
      0,
    );
    if (at.getDay() !== day) continue;
    const stamp = at.getTime();
    if (direction === "next" ? stamp > nowMs : stamp <= nowMs) return stamp;
  }
  return null;
}

export function nextOccurrence(nowMs, weekday, time) {
  return occurrence(nowMs, weekday, time, "next");
}

export function lastOccurrence(nowMs, weekday, time) {
  return occurrence(nowMs, weekday, time, "last");
}

export function createScheduledClaim({
  runRound,
  isBusy = () => false,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  onStatus = () => {},
  onError = () => {},
  retryWindowMs = RETRY_WINDOW_MS,
  retryIntervalMs = RETRY_INTERVAL_MS,
  busyRetryMs = BUSY_RETRY_MS,
} = {}) {
  let config = { enabled: false, weekday: DEFAULT_WEEKDAY, time: DEFAULT_TIME };
  let configKey = "";
  let timer = null;
  let nextAt = null;
  let activeSlot = null;
  let running = false;
  let disposed = false;
  let lastHandledSlot = null;
  let lastResult = null;

  const status = () => ({
    ...config,
    nextAt,
    activeSlot,
    running,
    lastHandledSlot,
    lastResult,
  });
  const emit = () => onStatus(status());
  const clear = () => {
    if (timer !== null) clearTimer(timer);
    timer = null;
    nextAt = null;
  };
  const sleep = (ms) => new Promise((resolve) => {
    if (ms <= 0) {
      resolve();
      return;
    }
    setTimer(resolve, ms);
  });
  const arm = (at) => {
    clear();
    if (!config.enabled || disposed) {
      emit();
      return;
    }
    nextAt = at;
    timer = setTimer(() => {
      timer = null;
      void fire(at);
    }, Math.max(0, at - now()));
    emit();
  };
  const scheduleNext = (from = now()) => {
    if (!config.enabled || disposed) {
      clear();
      emit();
      return;
    }
    const at = nextOccurrence(from, config.weekday, config.time);
    if (at == null) {
      clear();
      emit();
      return;
    }
    arm(at);
  };

  async function fire(slot, force = false) {
    if ((!config.enabled && !force) || disposed || running) return;
    running = true;
    activeSlot = slot;
    lastResult = null;
    const windowEnd = slot + retryWindowMs;
    let attempt = 0;
    emit();
    try {
      while (!disposed && (config.enabled || force)) {
        if (isBusy()) {
          if (now() >= windowEnd) break;
          await sleep(Math.min(busyRetryMs, Math.max(0, windowEnd - now())));
          continue;
        }
        const result = await runRound(attempt, {
          slot,
          windowEnd,
          finalAttempt: now() + retryIntervalMs >= windowEnd,
        });
        lastResult = result ?? null;
        attempt += 1;
        const claimed = Number(result?.claimed) || 0;
        const plans = Number(result?.plans) || 0;
        if (claimed > 0) break;
        // Older callers only report plans; explicit needsManual distinguishes
        // interactive verification from transient/rate-limit failures.
        const needsManual = result?.needsManual === true
          || (result?.needsManual === undefined && plans > 0);
        if (needsManual) break;
        if (now() >= windowEnd) break;
        await sleep(Math.min(retryIntervalMs, Math.max(0, windowEnd - now())));
      }
    } catch (error) {
      onError(error);
    } finally {
      running = false;
      activeSlot = null;
      lastHandledSlot = slot;
      emit();
      if (!disposed && config.enabled) {
        scheduleNext(Math.max(now(), slot + 1));
      } else if (!disposed) {
        clear();
        emit();
      }
    }
  }

  function runNow() {
    if (disposed || running) return;
    void fire(now(), true);
  }

  function configure(next = {}) {
    if (disposed) return;
    const normalized = {
      enabled: !!next.enabled,
      weekday: normalizeWeekday(next.weekday),
      time: parseTime(next.time) ? String(next.time).trim() : DEFAULT_TIME,
    };
    const nextKey = `${normalized.enabled}|${normalized.weekday}|${normalized.time}`;
    config = normalized;
    if (!config.enabled) {
      clear();
      if (!running) activeSlot = null;
      emit();
      return;
    }
    if (nextKey === configKey) {
      if (nextAt === null && !running) {
        const last = lastOccurrence(now(), config.weekday, config.time);
        if (last != null && last !== lastHandledSlot && now() - last <= retryWindowMs) {
          arm(now());
        } else {
          scheduleNext();
        }
      }
      return;
    }
    configKey = nextKey;
    clear();
    if (running) {
      emit();
      return;
    }
    const last = lastOccurrence(now(), config.weekday, config.time);
    if (last != null && last !== lastHandledSlot && now() - last <= retryWindowMs) {
      arm(now());
    } else {
      scheduleNext();
    }
  }

  function dispose() {
    disposed = true;
    clear();
    config = { ...config, enabled: false };
    emit();
  }

  return { configure, dispose, runNow, getStatus: status };
}
