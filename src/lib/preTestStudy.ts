/**
 * Pre-Test 1-Hour Live Explanation Revision Feed.
 *
 * Starting 60 minutes before a scheduled test begins, collects ALL explanations
 * from the scheduled test's full candidate pool, posts ONE clean study message
 * in the group, and edits that same message in-place every 15 seconds (with
 * live countdown ticks 15s -> 10s -> 05s) in a continuous loop until the test starts.
 */

import {
  PreTestStudyItem,
  PreTestStudyRecord,
  Question,
  ScheduledDailyTest,
} from "@/types";
import {
  clearPreTestStudy,
  getAllPreTestStudies,
  getAllServerSchedules,
  getAllSessions,
  getPreTestStudyForGroup,
  getServerBotConfig,
  savePreTestStudy,
} from "./serverStorage";
import { acquireRedisLock, releaseRedisLock } from "./kvStore";
import {
  deleteTelegramMessageSafe,
  editMessageTextDetailed,
  sendMessageAndGetId,
} from "./telegramBotEngine";

export const PRETEST_STUDY_INTERVAL_MS = 15_000;
export const PRETEST_STUDY_WINDOW_MINUTES = 60;
const MAX_STUDY_EXPLANATIONS = 350; // Covers >87 minutes of unique 15s slides while keeping storage fast

const escapeHtml = (value: unknown): string =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");

const truncateText = (value: string, maxLen: number): string => {
  const clean = String(value || "").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
};

export const computeScheduledUtcMs = (
  targetDay: string,
  scheduledTime: string
): number => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(scheduledTime || "").trim());
  if (!match) return Date.now() + 60 * 60 * 1000;
  const hh = match[1].padStart(2, "0");
  const mm = match[2].padStart(2, "0");
  const ts = new Date(`${targetDay}T${hh}:${mm}:00+05:30`).getTime();
  return Number.isFinite(ts) ? ts : Date.now() + 60 * 60 * 1000;
};

export const renderPreTestStudyMessage = (
  record: PreTestStudyRecord,
  secondsLeft = 15
): string => {
  const total = Math.max(1, record.items.length);
  const idx = Math.max(0, Math.min(total - 1, record.currentIndex));
  const item = record.items[idx] || record.items[0];
  const secLabel = String(Math.max(1, Math.min(15, Math.round(secondsLeft)))).padStart(
    2,
    "0"
  );
  const explanationHtml = escapeHtml(
    truncateText(item?.explanation || "", 3200)
  );

  return (
    `📖 <b>પ્રી-ટેસ્ટ લાઈવ રિવિઝન</b>  ✨\n\n` +
    `📝 <b>ટેસ્ટ:</b> <b>${escapeHtml(record.title)}${escapeHtml(
      record.setHint || ""
    )}</b>\n` +
    (record.subject
      ? `📚 <b>વિષય:</b> <b>${escapeHtml(record.subject)}</b>\n`
      : "") +
    `\n💡 <b>સમજૂતી (Explanation):-</b>\n\n` +
    `<blockquote><b>${explanationHtml}</b></blockquote>\n\n` +
    `⏰ <b>${secLabel} સેકન્ડ</b> — <i>ટેસ્ટ શરૂ થાય તે પહેલાં વાંચી લો!</i>`
  );
};

export interface StudyPoolPayload {
  title: string;
  subject: string;
  setHint: string;
  questions: Question[];
}

/**
 * Ensures an active 1-hour pre-test live study message is running for a group's
 * upcoming scheduled test using ALL candidate explanations from that test/pool.
 * Runs side-by-side with the normal upcoming countdown reminder.
 */
export const ensurePreTestStudyForSchedule = async (params: {
  token: string;
  groupId: string;
  schedule: ScheduledDailyTest;
  targetDay: string;
  loadStudyPool: (schedule: ScheduledDailyTest) => Promise<StudyPoolPayload | null>;
}): Promise<{ active: boolean; startedNew: boolean }> => {
  const { token, groupId, schedule, targetDay, loadStudyPool } = params;
  const existing = await getPreTestStudyForGroup(groupId);

  if (
    existing &&
    existing.scheduleId === schedule.id &&
    existing.targetDay === targetDay &&
    existing.items.length > 0 &&
    Date.now() < existing.scheduledAtMs
  ) {
    return { active: true, startedNew: false };
  }

  const initLockKey = `pretest_init:${groupId}:${schedule.id}:${targetDay}`;
  const gotLock = await acquireRedisLock(initLockKey, 60_000);
  if (!gotLock) {
    return { active: true, startedNew: false };
  }

  try {
    const recheck = await getPreTestStudyForGroup(groupId);
    if (
      recheck &&
      recheck.scheduleId === schedule.id &&
      recheck.targetDay === targetDay &&
      recheck.items.length > 0 &&
      Date.now() < recheck.scheduledAtMs
    ) {
      return { active: true, startedNew: false };
    }

    const poolData = await loadStudyPool(schedule);
    if (!poolData || !Array.isArray(poolData.questions) || poolData.questions.length === 0) {
      return { active: false, startedNew: false };
    }

    // Collect ALL unique non-empty explanations from the entire candidate test/pool
    const seenExp = new Set<string>();
    const items: PreTestStudyItem[] = [];
    for (let i = 0; i < poolData.questions.length; i++) {
      const exp = String(poolData.questions[i]?.explanation || "").trim();
      if (!exp) continue;
      const normKey = exp.toLowerCase().replace(/\s+/g, " ");
      if (seenExp.has(normKey)) continue;
      seenExp.add(normKey);
      items.push({
        questionNumber: i + 1,
        explanation: exp,
      });
      if (items.length >= MAX_STUDY_EXPLANATIONS) break;
    }

    if (items.length === 0) {
      return { active: false, startedNew: false };
    }

    // Clean up any stale study message from an older schedule/day in this group
    // (keep the normal upcoming reminder intact so both run together!)
    if (recheck?.messageId) {
      await deleteTelegramMessageSafe(token, Number(groupId), recheck.messageId);
    }

    const nowMs = Date.now();
    const scheduledAtMs = computeScheduledUtcMs(targetDay, schedule.scheduledTime);

    const draft: PreTestStudyRecord = {
      groupId,
      scheduleId: schedule.id,
      targetDay,
      scheduledTime: schedule.scheduledTime,
      scheduledAtMs,
      title: poolData.title,
      subject: poolData.subject,
      setHint: poolData.setHint,
      questionCount: schedule.questionCount || poolData.questions.length,
      timePerQuestion: schedule.timePerQuestion || 30,
      messageId: 0,
      items,
      currentIndex: 0,
      round: 1,
      lastEditedAtMs: nowMs,
      createdAt: new Date(nowMs).toISOString(),
    };

    const initialText = renderPreTestStudyMessage(draft, 15);
    const sent = await sendMessageAndGetId(token, groupId, initialText);
    if (!sent.ok || !sent.messageId) {
      return { active: false, startedNew: false };
    }

    draft.messageId = sent.messageId;
    await savePreTestStudy(draft);
    return { active: true, startedNew: true };
  } finally {
    await releaseRedisLock(initLockKey).catch(() => {});
  }
};

/**
 * Lightweight live-countdown edit (10s / 05s) on active study messages
 * without writing to Supabase. Keeps Telegram edits comfortably under
 * the 20 edits/minute group limit (12 edits/min total).
 */
export const tickPreTestStudyCountdown = async (
  records: PreTestStudyRecord[],
  secondsLeft: number
): Promise<void> => {
  if (!Array.isArray(records) || records.length === 0) return;
  const config = await getServerBotConfig().catch(() => null);
  const token = config?.botToken || process.env.TELEGRAM_BOT_TOKEN || "";
  if (!token) return;

  const now = Date.now();
  await Promise.all(
    records.map(async (record) => {
      if (!record.messageId || now >= record.scheduledAtMs) return;
      const text = renderPreTestStudyMessage(record, secondsLeft);
      await editMessageTextDetailed(
        token,
        Number(record.groupId),
        record.messageId,
        text
      ).catch(() => {});
    })
  );
};

/**
 * Advances all active pre-test study messages whose 15-second interval has
 * elapsed by editing the SAME message in-place with the next explanation,
 * looping seamlessly until the scheduled test begins.
 */
export const advancePreTestStudies = async (): Promise<{
  edited: number;
  activeCount: number;
  minDueAt: number;
  updatedRecords: PreTestStudyRecord[];
}> => {
  const studies = await getAllPreTestStudies();
  if (studies.length === 0) {
    return { edited: 0, activeCount: 0, minDueAt: Infinity, updatedRecords: [] };
  }

  const [config, sessions, schedules] = await Promise.all([
    getServerBotConfig(),
    getAllSessions().catch(() => []),
    getAllServerSchedules().catch(() => []),
  ]);
  const token = config.botToken || process.env.TELEGRAM_BOT_TOKEN || "";
  if (!token) {
    return { edited: 0, activeCount: 0, minDueAt: Infinity, updatedRecords: [] };
  }

  const now = Date.now();
  let edited = 0;
  let activeCount = 0;
  let minDueAt = Infinity;
  const updatedRecords: PreTestStudyRecord[] = [];

  for (const record of studies) {
    const sched = schedules.find((s) => s.id === record.scheduleId);
    const hasActiveQuiz = sessions.some(
      (s) => String(s.chatId) === record.groupId && s.status === "active"
    );

    const scheduleInvalid =
      !sched ||
      !sched.isActive ||
      sched.preTestStudyEnabled === false ||
      sched.lastRunDay === record.targetDay;

    if (
      hasActiveQuiz ||
      scheduleInvalid ||
      now > record.scheduledAtMs + 2 * 60 * 1000 ||
      !Array.isArray(record.items) ||
      record.items.length === 0
    ) {
      if (record.messageId) {
        await deleteTelegramMessageSafe(
          token,
          Number(record.groupId),
          record.messageId
        );
      }
      await clearPreTestStudy(record.groupId).catch(() => {});
      continue;
    }

    if (now >= record.scheduledAtMs) {
      continue;
    }

    const dueAt = record.lastEditedAtMs + PRETEST_STUDY_INTERVAL_MS;
    if (now < dueAt) {
      activeCount += 1;
      minDueAt = Math.min(minDueAt, dueAt);
      updatedRecords.push(record);
      continue;
    }

    const editLockKey = `pretest_edit:${record.groupId}`;
    const gotLock = await acquireRedisLock(editLockKey, 12_000);
    if (!gotLock) {
      activeCount += 1;
      minDueAt = Math.min(minDueAt, now + 3000);
      continue;
    }

    try {
      const fresh = await getPreTestStudyForGroup(record.groupId);
      if (
        !fresh ||
        fresh.scheduleId !== record.scheduleId ||
        fresh.targetDay !== record.targetDay ||
        Date.now() >= fresh.scheduledAtMs
      ) {
        continue;
      }

      const freshNow = Date.now();
      if (freshNow < fresh.lastEditedAtMs + PRETEST_STUDY_INTERVAL_MS - 500) {
        activeCount += 1;
        minDueAt = Math.min(
          minDueAt,
          fresh.lastEditedAtMs + PRETEST_STUDY_INTERVAL_MS
        );
        updatedRecords.push(fresh);
        continue;
      }

      const nextIndex = (fresh.currentIndex + 1) % fresh.items.length;
      const nextRound = nextIndex === 0 ? fresh.round + 1 : fresh.round;

      const updated: PreTestStudyRecord = {
        ...fresh,
        currentIndex: nextIndex,
        round: nextRound,
        lastEditedAtMs: freshNow,
      };

      const nextText = renderPreTestStudyMessage(updated, 15);
      const editRes = await editMessageTextDetailed(
        token,
        Number(updated.groupId),
        updated.messageId,
        nextText
      );

      if (editRes.ok) {
        await savePreTestStudy(updated);
        edited += 1;
        activeCount += 1;
        minDueAt = Math.min(minDueAt, freshNow + PRETEST_STUDY_INTERVAL_MS);
        updatedRecords.push(updated);
      } else if (editRes.messageGone) {
        const resent = await sendMessageAndGetId(
          token,
          updated.groupId,
          nextText
        );
        if (resent.ok && resent.messageId) {
          updated.messageId = resent.messageId;
          await savePreTestStudy(updated);
          edited += 1;
          activeCount += 1;
          minDueAt = Math.min(minDueAt, freshNow + PRETEST_STUDY_INTERVAL_MS);
          updatedRecords.push(updated);
        }
      } else if (editRes.retryAfterSec) {
        updated.lastEditedAtMs = freshNow + editRes.retryAfterSec * 1000;
        updated.currentIndex = fresh.currentIndex;
        updated.round = fresh.round;
        await savePreTestStudy(updated);
        activeCount += 1;
        minDueAt = Math.min(
          minDueAt,
          updated.lastEditedAtMs + PRETEST_STUDY_INTERVAL_MS
        );
      } else {
        activeCount += 1;
        minDueAt = Math.min(minDueAt, freshNow + PRETEST_STUDY_INTERVAL_MS);
      }
    } finally {
      await releaseRedisLock(editLockKey).catch(() => {});
    }
  }

  return { edited, activeCount, minDueAt, updatedRecords };
};
