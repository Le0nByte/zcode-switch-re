import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createScheduledClaim,
  lastOccurrence,
  nextOccurrence,
  normalizeWeekday,
  parseTime,
} from '../src/claim-schedule.js';

function fakeClock() {
  let time = 0;
  let nextId = 1;
  const timers = new Map();
  const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  return {
    now: () => time,
    setTimer(fn, delay) {
      const id = nextId++;
      timers.set(id, { at: time + delay, fn });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    async advance(ms) {
      const target = time + ms;
      await flush();
      let turns = 0;
      while (true) {
        const due = [...timers]
          .filter(([, value]) => value.at <= target)
          .sort((a, b) => a[1].at - b[1].at || a[0] - b[0])[0];
        if (!due) break;
        assert.ok(++turns < 2000, 'scheduler must not spin at the same instant');
        time = due[1].at;
        timers.delete(due[0]);
        due[1].fn();
        await flush();
      }
      time = target;
      await flush();
    },
  };
}

function makeScheduler(baseMs, runRound, overrides = {}) {
  const clock = fakeClock();
  const now = () => baseMs + clock.now();
  const scheduler = createScheduledClaim({
    now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    runRound,
    ...overrides,
  });
  return { clock, scheduler, now };
}

function fridayAt(hours, minutes) {
  const at = new Date(2026, 11, 25, hours, minutes, 0, 0); // 2026-12-25, Friday
  assert.equal(at.getDay(), 5);
  return at.getTime();
}

const WEEK_MS = 7 * 24 * 3600 * 1000;

test('parseTime accepts 24h HH:MM and rejects loose forms', () => {
  assert.deepEqual(parseTime('21:00'), { hours: 21, minutes: 0 });
  assert.deepEqual(parseTime('09:05'), { hours: 9, minutes: 5 });
  assert.deepEqual(parseTime('23:59'), { hours: 23, minutes: 59 });
  for (const bad of ['24:00', '9:00', '21:0', '21:60', '2100', '', null]) {
    assert.equal(parseTime(bad), null, String(bad));
  }
});

test('nextOccurrence/lastOccurrence wrap across the week in local time', () => {
  assert.equal(nextOccurrence(fridayAt(20, 0), 5, '21:00'), fridayAt(21, 0));
  assert.equal(nextOccurrence(fridayAt(22, 0), 5, '21:00'), fridayAt(21, 0) + WEEK_MS);
  assert.equal(lastOccurrence(fridayAt(22, 0), 5, '21:00'), fridayAt(21, 0));
  // Invalid weekday falls back to Friday.
  assert.equal(nextOccurrence(fridayAt(20, 0), 9, '21:00'), fridayAt(21, 0));
});

test('normalizeWeekday falls back to Friday for invalid values', () => {
  assert.equal(normalizeWeekday(0), 0);
  assert.equal(normalizeWeekday(6), 6);
  assert.equal(normalizeWeekday(7), 5);
  assert.equal(normalizeWeekday(-1), 5);
  assert.equal(normalizeWeekday('x'), 5);
});

test('fires once at the slot and schedules next week', async (t) => {
  const slot = fridayAt(21, 0);
  const calls = [];
  const h = makeScheduler(slot - 60_000, async () => {
    calls.push(h.now());
    return { claimed: 1, plans: 1 };
  });
  t.after(() => h.scheduler.dispose());
  h.scheduler.configure({ enabled: true, weekday: 5, time: '21:00' });
  await h.clock.advance(60_000);
  assert.equal(calls.length, 1);
  assert.equal(calls[0], slot);
  assert.equal(h.scheduler.getStatus().nextAt, slot + WEEK_MS);
});

test('no-plan rounds retry only inside the recovery window', async (t) => {
  const slot = fridayAt(21, 0);
  const calls = [];
  const h = makeScheduler(slot - 60_000, async () => {
    calls.push(h.now());
    return { claimed: 0, plans: 0 };
  }, { retryWindowMs: 5_000, retryIntervalMs: 1_000 });
  t.after(() => h.scheduler.dispose());
  h.scheduler.configure({ enabled: true, weekday: 5, time: '21:00' });
  await h.clock.advance(60_000 + 5_000);
  // 21:00 … 21:05 inclusive, one call per second.
  assert.ok(calls.length >= 5, `expected retries, got ${calls.length}`);
  assert.ok(calls.every((at) => at >= slot && at <= slot + 5_000));
  assert.equal(h.scheduler.getStatus().nextAt, slot + WEEK_MS);
});

test('transient failure with plans still reported retries inside window when not manual', async (t) => {
  const slot = fridayAt(21, 0);
  const calls = [];
  const h = makeScheduler(slot - 60_000, async (attempt, ctx) => {
    calls.push({ attempt, ctx });
    return { claimed: 0, plans: 1, needsManual: false };
  }, { retryWindowMs: 5_000, retryIntervalMs: 1_000 });
  t.after(() => h.scheduler.dispose());
  h.scheduler.configure({ enabled: true, weekday: 5, time: '21:00' });
  await h.clock.advance(60_000 + 5_000);
  assert.ok(calls.length >= 5, `expected retries, got ${calls.length}`);
  assert.ok(calls.every(({ at, ctx }) => ctx?.slot === slot && ctx?.windowEnd === slot + 5_000));
  assert.ok(calls.some(({ ctx }) => ctx?.finalAttempt));
});

test('explicit manual-needed result stops retries immediately', async (t) => {
  const slot = fridayAt(21, 0);
  const calls = [];
  const h = makeScheduler(slot - 60_000, async () => {
    calls.push(h.now());
    return { claimed: 0, plans: 1, needsManual: true };
  }, { retryWindowMs: 10 * 60_000, retryIntervalMs: 1_000 });
  t.after(() => h.scheduler.dispose());
  h.scheduler.configure({ enabled: true, weekday: 5, time: '21:00' });
  await h.clock.advance(10 * 60_000);
  assert.equal(calls.length, 1);
});

test('claimable-but-unclaimed round stops retries (manual verification)', async (t) => {
  const slot = fridayAt(21, 0);
  const calls = [];
  const h = makeScheduler(slot - 60_000, async () => {
    calls.push(h.now());
    return { claimed: 0, plans: 1 };
  }, { retryWindowMs: 10 * 60_000, retryIntervalMs: 1_000 });
  t.after(() => h.scheduler.dispose());
  h.scheduler.configure({ enabled: true, weekday: 5, time: '21:00' });
  await h.clock.advance(10 * 60_000);
  assert.equal(calls.length, 1);
});

test('configure is idempotent and disabling cancels the timer', async (t) => {
  const slot = fridayAt(21, 0);
  const calls = [];
  const h = makeScheduler(slot - 60_000, async () => {
    calls.push(h.now());
    return { claimed: 1, plans: 1 };
  });
  t.after(() => h.scheduler.dispose());

  h.scheduler.configure({ enabled: true, weekday: 5, time: '21:00' });
  h.scheduler.configure({ enabled: true, weekday: 5, time: '21:00' });
  await h.clock.advance(60_000);
  assert.equal(calls.length, 1);

  h.scheduler.configure({ enabled: true, weekday: 5, time: '21:00' });
  assert.ok(h.scheduler.getStatus().nextAt > h.now());
  h.scheduler.configure({ enabled: false, weekday: 5, time: '21:00' });
  assert.equal(h.scheduler.getStatus().nextAt, null);
  await h.clock.advance(WEEK_MS);
  assert.equal(calls.length, 1);
});

test('startup inside the recovery window runs the missed slot once', async (t) => {
  const slot = fridayAt(21, 0);
  const calls = [];
  const h = makeScheduler(slot + 5 * 60_000, async () => {
    calls.push(h.now());
    return { claimed: 1, plans: 1 };
  });
  t.after(() => h.scheduler.dispose());
  h.scheduler.configure({ enabled: true, weekday: 5, time: '21:00' });
  await h.clock.advance(0);
  assert.equal(calls.length, 1);
  assert.equal(h.scheduler.getStatus().nextAt, slot + WEEK_MS);
});

test('runNow fires once even when the weekly schedule is disabled', async (t) => {
  const slot = fridayAt(21, 0);
  const calls = [];
  const h = makeScheduler(slot - 3600_000, async () => {
    calls.push(h.now());
    return { claimed: 1, plans: 1 };
  });
  t.after(() => h.scheduler.dispose());
  h.scheduler.configure({ enabled: false, weekday: 5, time: '21:00' });
  h.scheduler.runNow();
  h.scheduler.runNow(); // ignored while the first round is running
  await h.clock.advance(0);
  assert.equal(calls.length, 1);
  assert.equal(h.scheduler.getStatus().nextAt, null);
  // After the round finishes, another manual click runs again.
  h.scheduler.runNow();
  await h.clock.advance(0);
  assert.equal(calls.length, 2);
});
