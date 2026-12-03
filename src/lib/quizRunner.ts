import { waitUntil } from "@vercel/functions";
import {
  getAllPreTestStudies,
  getAllSessions,
  getSessionTotalQuestions,
  saveSession,
} from "./serverStorage";
import {
  advanceQuizSessions,
  finalizeDueSessions,
  getSessionTimePerQuestion,
  NEXT_POLL_GRACE_MS,
} from "./telegramBotEngine";
import { kvGetJson, kvSetJson } from "./kvStore";
import { runDueSchedules } from "./scheduler";
import {
  advancePreTestStudies,
  PRETEST_STUDY_INTERVAL_MS,
  tickPreTestStudyCountdown,
} from "./preTestStudy";

interface RunnerLease {
  runnerId: string;
  expiresAt: number;
  startedAt: string;
  updatedAt: string;
}

const LEASE_KEY = "quiz_runner_lease.json";

export const safeWaitUntil = (promise: Promise<any>): void => {
  try {
    waitUntil(promise);
  } catch {
    promise.catch((err) =>
      console.warn("[quizRunner] background error:", err?.message || err)
    );
  }
};

export const getEffectiveAppUrl = (hostOrigin?: string): string => {
  let url =
    (hostOrigin || "").trim() ||
    (process.env.APP_URL || "").trim() ||
    (process.env.NEXT_PUBLIC_APP_URL || "").trim() ||
    (process.env.VERCEL_PROJECT_PRODUCTION_URL
      ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
      : "") ||
    (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "") ||
    "https://dailyquizeblitz.vercel.app";

  if (!url.startsWith("http://") && !url.startsWith("https://")) {
    url = `https://${url}`;
  }
  return url.replace(/\/+$/, "");
};

export const dispatchNextRunnerInvocation = async (
  hostOrigin?: string
): Promise<boolean> => {
  const baseUrl = getEffectiveAppUrl(hostOrigin);
  const targetUrl = `${baseUrl}/api/telegram/advance?async=1`;
  const secret =
    process.env.CRON_SECRET ||
    process.env.TELEGRAM_WEBHOOK_SECRET ||
    process.env.ADMIN_SESSION_SECRET ||
    "internal";

  try {
    const res = await fetch(targetUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-runner-secret": secret,
        Authorization: `Bearer ${secret}`,
      },
      body: JSON.stringify({
        triggeredAt: new Date().toISOString(),
        source: "chain",
      }),
      cache: "no-store",
      signal: AbortSignal.timeout(6000),
    });
    return res.ok;
  } catch (err: any) {
    console.warn(
      `[quizRunner] Failed to chain runner to ${targetUrl}:`,
      err?.message || err
    );
    return false;
  }
};

let localRunnerRunning = false;

/**
 * High-speed, zero-latency quiz advancement runner.
 * 
 * - While active sessions exist, it sleeps precisely towards the next poll's open_period.
 * - Dispatches next questions within 100ms of timer expiration (eliminates the 7-8s lag).
 * - Safe against runaway loops:
 *   - Only runs while active sessions have pending questions.
 *   - When all questions & leaderboard are finished, exits immediately and clears the lease.
 *   - Invocation capped at ~48 seconds; chains to next invocation ONLY if active sessions still remain.
 *   - Stale sessions (> 30 min) are automatically completed to prevent infinite loops.
 */
export const runQuizAdvanceLoop = async (
  hostOrigin?: string
): Promise<{
  ok: boolean;
  runnerId: string;
  cycles: number;
  advancedTotal: number;
  finalizedTotal: number;
  chained: boolean;
}> => {
  const runnerId = `runner_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  const now = Date.now();

  // Distributed lease check in Redis
  const currentLease = await kvGetJson<RunnerLease | null>(LEASE_KEY, null);
  if (
    currentLease &&
    now < currentLease.expiresAt &&
    currentLease.runnerId !== runnerId
  ) {
    return {
      ok: true,
      runnerId: currentLease.runnerId,
      cycles: 0,
      advancedTotal: 0,
      finalizedTotal: 0,
      chained: false,
    };
  }

  if (localRunnerRunning) {
    return {
      ok: true,
      runnerId,
      cycles: 0,
      advancedTotal: 0,
      finalizedTotal: 0,
      chained: false,
    };
  }

  localRunnerRunning = true;
  const startTime = Date.now();
  const MAX_INVOCATION_DURATION_MS = 48_000;
  let cycles = 0;
  let advancedTotal = 0;
  let finalizedTotal = 0;
  let chained = false;

  try {
    // Initial lease acquisition
    await kvSetJson(LEASE_KEY, {
      runnerId,
      expiresAt: Date.now() + 15_000,
      startedAt: new Date(startTime).toISOString(),
      updatedAt: new Date().toISOString(),
    });

    while (Date.now() - startTime < MAX_INVOCATION_DURATION_MS) {
      cycles++;
      const [sessions, studies] = await Promise.all([
        getAllSessions(),
        getAllPreTestStudies().catch(() => []),
      ]);
      const currentLoopNow = Date.now();

      // Filter active sessions and close any genuinely stuck/abandoned ones (>15m idle)
      const activeSessions: typeof sessions = [];
      for (const s of sessions) {
        if (s.status !== "active") continue;
        const lastPoll = s.polls?.[s.polls.length - 1];
        const lastPollTs = new Date(lastPoll?.sentAt || s.startedAt).getTime();
        const finalizeTs = s.finalizeAt ? new Date(s.finalizeAt).getTime() : 0;
        const latestActivityTs = Math.max(
          Number.isFinite(lastPollTs) ? lastPollTs : 0,
          Number.isFinite(finalizeTs) ? finalizeTs : 0
        );
        const idleMs = latestActivityTs > 0 ? currentLoopNow - latestActivityTs : 0;
        const hardCapMs = currentLoopNow - new Date(s.startedAt).getTime();
        if (idleMs > 15 * 60 * 1000 || hardCapMs > 3 * 60 * 60 * 1000) {
          s.status = "completed";
          s.error = "Session auto-completed after inactivity timeout";
          await saveSession(s).catch(() => {});
          continue;
        }
        activeSessions.push(s);
      }

      const activeStudies = studies.filter(
        (r) =>
          Array.isArray(r.items) &&
          r.items.length > 0 &&
          currentLoopNow < r.scheduledAtMs + 2 * 60 * 1000 &&
          !activeSessions.some((s) => String(s.chatId) === r.groupId)
      );

      if (activeSessions.length === 0 && activeStudies.length === 0) {
        // No active quizzes or pre-test study feeds remain! Clear lease and stop immediately.
        await kvSetJson(LEASE_KEY, null);
        break;
      }

      // Calculate next due timestamp across all active sessions & pre-test study feeds
      let minDueAt = Infinity;

      for (const session of activeSessions) {
        const total = getSessionTotalQuestions(session);
        if (session.polls.length < total) {
          if (session.polls.length === 0) {
            minDueAt = Math.min(minDueAt, currentLoopNow);
          } else {
            const lastPoll = session.polls[session.polls.length - 1];
            const lastSentAt = new Date(lastPoll.sentAt).getTime();
            const timePerQuestion = getSessionTimePerQuestion(session);
            const due = lastSentAt + timePerQuestion * 1000 + NEXT_POLL_GRACE_MS;
            minDueAt = Math.min(minDueAt, due);
          }
        } else {
          // All polls sent; waiting for finalization
          const finalizeAt = session.finalizeAt
            ? new Date(session.finalizeAt).getTime()
            : currentLoopNow;
          minDueAt = Math.min(minDueAt, finalizeAt);
        }
      }

      for (const study of activeStudies) {
        if (currentLoopNow >= study.scheduledAtMs) {
          minDueAt = Math.min(minDueAt, currentLoopNow);
        } else {
          const nextEditAt = Math.min(
            study.scheduledAtMs,
            study.lastEditedAtMs + PRETEST_STUDY_INTERVAL_MS
          );
          minDueAt = Math.min(minDueAt, nextEditAt);
        }
      }

      // If something is due right now (or within 40ms)
      if (minDueAt <= currentLoopNow + 40) {
        if (activeSessions.length > 0) {
          const adv = await advanceQuizSessions().catch((err) => {
            console.warn("[quizRunner] advanceQuizSessions error:", err);
            return { sent: 0, errors: [err?.message || "Advance error"] };
          });
          advancedTotal += adv.sent;

          const fin = await finalizeDueSessions().catch((err) => {
            console.warn("[quizRunner] finalizeDueSessions error:", err);
            return 0;
          });
          finalizedTotal += fin;

          // If a quiz just finished, immediately launch any queued scheduled test waiting for the group
          if (fin > 0) {
            await runDueSchedules(hostOrigin).catch(() => {});
          }
        }

        if (activeStudies.length > 0) {
          const studyDueToStart = activeStudies.some(
            (r) => Date.now() >= r.scheduledAtMs - 500
          );
          if (studyDueToStart) {
            await runDueSchedules(hostOrigin).catch(() => {});
          }
          await advancePreTestStudies().catch((err) => {
            console.warn("[quizRunner] advancePreTestStudies error:", err);
          });
        }

        // Renew lease
        await kvSetJson(LEASE_KEY, {
          runnerId,
          expiresAt: Date.now() + 20_000,
          startedAt: new Date(startTime).toISOString(),
          updatedAt: new Date().toISOString(),
        });

        // Small pause for state persistence
        await new Promise((r) => setTimeout(r, 150));
        continue;
      }

      // Next due item is in the future
      const remainingTimeInInvocation =
        MAX_INVOCATION_DURATION_MS - (Date.now() - startTime);
      const delayUntilDue = minDueAt - currentLoopNow;

      // If next due event is beyond this invocation's safe duration, hand off to next invocation
      if (delayUntilDue > remainingTimeInInvocation) {
        await kvSetJson(LEASE_KEY, null);
        await dispatchNextRunnerInvocation(hostOrigin);
        chained = true;
        break;
      }

      // Renew lease
      await kvSetJson(LEASE_KEY, {
        runnerId,
        expiresAt:
          Date.now() +
          Math.max(20_000, Math.min(delayUntilDue + 8000, 30_000)),
        startedAt: new Date(startTime).toISOString(),
        updatedAt: new Date().toISOString(),
      });

      // Sleep precisely towards due time:
      // - During active quizzes: 1s ticks for 100ms poll precision
      // - During pre-test study-only mode: tick live countdown (15s -> 10s -> 05s) without extra DB writes
      if (activeSessions.length > 0) {
        const sleepStep = Math.max(20, Math.min(delayUntilDue, 1000));
        await new Promise((r) => setTimeout(r, sleepStep));
      } else {
        const targetEnd = Math.min(
          minDueAt,
          startTime + MAX_INVOCATION_DURATION_MS - 400
        );
        const tickTargets = [10, 5];
        for (const secMark of tickTargets) {
          const tickAt = minDueAt - secMark * 1000;
          const waitToTick = tickAt - Date.now();
          if (waitToTick > 250 && tickAt < targetEnd - 500) {
            await new Promise((r) => setTimeout(r, waitToTick));
            if (Date.now() < targetEnd - 300) {
              await tickPreTestStudyCountdown(activeStudies, secMark).catch(
                () => {}
              );
            }
          }
        }
        const finalWait = targetEnd - Date.now();
        if (finalWait > 20) {
          await new Promise((r) => setTimeout(r, finalWait));
        }
      }
    }

    // Check if any active sessions or pre-test study feeds STILL remain after loop exit
    if (!chained) {
      const [postSessions, postStudies] = await Promise.all([
        getAllSessions(),
        getAllPreTestStudies().catch(() => []),
      ]);
      const postNow = Date.now();
      const stillActive =
        postSessions.some(
          (s) =>
            s.status === "active" &&
            (s.polls.length < getSessionTotalQuestions(s) ||
              !s.leaderboardSentAt)
        ) ||
        postStudies.some(
          (r) =>
            Array.isArray(r.items) &&
            r.items.length > 0 &&
            postNow < r.scheduledAtMs
        );
      if (stillActive) {
        await kvSetJson(LEASE_KEY, null);
        await dispatchNextRunnerInvocation(hostOrigin);
        chained = true;
      } else {
        await kvSetJson(LEASE_KEY, null);
      }
    }
  } finally {
    localRunnerRunning = false;
  }

  return {
    ok: true,
    runnerId,
    cycles,
    advancedTotal,
    finalizedTotal,
    chained,
  };
};

export const triggerQuizRunner = async (
  hostOrigin?: string
): Promise<void> => {
  try {
    const [sessions, studies] = await Promise.all([
      getAllSessions(),
      getAllPreTestStudies().catch(() => []),
    ]);
    const now = Date.now();
    const hasActive =
      sessions.some((s) => s.status === "active") ||
      studies.some(
        (r) =>
          Array.isArray(r.items) &&
          r.items.length > 0 &&
          now < r.scheduledAtMs
      );
    if (!hasActive) return;

    safeWaitUntil(runQuizAdvanceLoop(hostOrigin));
  } catch (err: any) {
    console.warn("[quizRunner] triggerQuizRunner error:", err?.message || err);
  }
};
