export function createClaimNotificationRound({ send, now = Date.now, onError = () => {} } = {}) {
  const successes = [];
  let flushed = false;

  const add = (receipt) => {
    if (flushed || !receipt || receipt.ok === false) return false;
    const planName = typeof receipt.planName === "string" ? receipt.planName.trim() : "";
    if (!planName) return false;
    successes.push({ planName });
    return true;
  };

  const flush = () => {
    if (flushed) return false;
    flushed = true;
    if (!successes.length) return false;
    const summary = {
      successCount: successes.length,
      planNames: [...new Set(successes.map(({ planName }) => planName))],
      claimedAt: now(),
    };
    try {
      Promise.resolve(send(summary)).catch((error) => onError(error));
    } catch (error) {
      onError(error);
    }
    return true;
  };

  return { add, flush };
}
