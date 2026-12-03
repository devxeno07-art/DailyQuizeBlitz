/**
 * Pre-Test 1-Hour Live Explanation Revision Feed.
 *
 * Starting 60 minutes before a scheduled test begins, pre-builds the exact quiz
 * that will run, posts ONE message in the group, and edits that same message
 * every 15 seconds to cycle through every question's explanation so students
 * can revise calmly without chat spam.
 */

import {
  PreTestStudyItem,
  PreTestStudyRecord,
  ScheduledDailyTest,
  TelegramQuiz,
} from "@/types";
import {
  clearPreTestStudy,
  getAllPreTestStudies,
  getAllServerSchedules,
  getAllSessions,
  getPreTestStudyForGroup,
  getServerBotConfig,
  savePreTestStudy,
  saveServerQuiz,
} from "./serverStorage";
import { acquireRedisLock, releaseRedisLock } from "./kvStore";
import {
  clearGroupUpcomingReminder,
  deleteTelegramMessageSafe,
  editMessageTextDetailed,
  sendMessageAndGetId,
} from "./telegramBotEngine";

export const PRETEST_STUDY_INTERVAL_MS = 15_000;
export const PRETEST_STUDY_WINDOW_MINUTES = 60;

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

const formatTime12h = (time24: string): string => {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(time24 || "").trim());
  if (!match) return time24;
  const h = Number(match[1]) % 24;
  const m = match[2];
  const suffix = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${m} ${suffix}`;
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

const buildProgressBar = (currentOneBased: number, total: number): string => {
  const safeTotal = Math.max(1, total);
  const ratio = Math.min(1, Math.max(0, currentOneBased / safeTotal));
  const filled = Math.round(ratio * 10);
  const pct = Math.round(ratio * 100);
  return `${"▓".repeat(filled)}${"░".repeat(10 - filled)} ${pct}%`;
};

export const renderPreTestStudyMessage = (
  record: PreTestStudyRecord,
  nowMs = Date.now()
): string => {
  const total = Math.max(1, record.items.length);
  const idx = Math.max(0, Math.min(total - 1, record.currentIndex));
  const item = record.items[idx] || record.items[0];
  const msLeft = Math.max(0, record.scheduledAtMs - nowMs);
  const minsLeft = Math.ceil(msLeft / 60_000);

  let countdownLabel = "થોડી જ ક્ષણોમાં શરૂ!";
  if (minsLeft >= 60) {
    const hrs = Math.floor(minsLeft / 60);
    const rem = minsLeft % 60;
    countdownLabel = `${hrs} કલાક${rem > 0 ? ` ${rem} મિનિટ` : ""} બાકી`;
  } else if (minsLeft > 0) {
    countdownLabel = `${minsLeft} મિનિટ બાકી`;
  }

  const roundTag = record.round > 1 ? `  •  🔁 રાઉન્ડ ${record.round}` : "";
  const timeFormatted = formatTime12h(record.scheduledTime);
  const progress = buildProgressBar(idx + 1, total);
  const explanationHtml = escapeHtml(
    truncateText(item?.explanation || "", 3000)
  );

  return (
    `📖 <b>પ્રી-ટેસ્ટ લાઈવ રિવિઝન (Live Study Mode)</b> ✨\n\n` +
    `📝 <b>ટેસ્ટ:</b> ${escapeHtml(record.title)}${escapeHtml(record.setHint || "")}\n` +
    (record.subject
      ? `📚 <b>વિષય:</b> ${escapeHtml(record.subject)}\n`
      : "") +
    `🕒 <b>સમય:</b> ${timeFormatted} IST  •  ⏳ <b>${countdownLabel}</b>\n` +
    `📊 <b>કુલ પ્રશ્નો:</b> ${record.questionCount} MCQs  •  ⏱ <b>${record.timePerQuestion} સે./પ્રશ્ન</b>\n\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `💡 <b>સમજૂતી (Explanation) — ${idx + 1} / ${total}</b>${roundTag}\n` +
    `<code>${progress}</code>\n\n` +
    `${explanationHtml}\n` +
    `━━━━━━━━━━━━━━━━━━━━\n\n` +
    `🔄 <i>દર 15 સેકન્ડે આ જ મેસેજ Edit થઈને નવી સમજૂતી બતાવશે — ટેસ્ટ શરૂ થાય તે પહેલાં વાંચી લો!</i> 🎯`
  );
};

/**
 * Ensures an active 1-hour pre-test live study message is running for a group's
 * upcoming scheduled test. Returns `active: true` if handled via study mode,
 * or `active: false` if the quiz has no explanations (caller falls back to
 * standard countdown reminder).
 */
export const ensurePreTestStudyForSchedule = async (params: {
  token: string;
  groupId: string;
  schedule: ScheduledDailyTest;
  targetDay: string;
  buildQuiz: (schedule: ScheduledDailyTest) => Promise<TelegramQuiz | null>;
}): Promise<{ active: boolean; startedNew: boolean }> => {
  const { token, groupId, schedule, targetDay, buildQuiz } = params;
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
    // Another tick is initializing this exact study board right now
    return { active: true, startedNew: false };
  }

  try {
    // Re-check inside distributed lock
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

    // Build and persist the EXACT quiz that will run at scheduledTime
    const quiz = await buildQuiz(schedule);
    if (!quiz || !Array.isArray(quiz.questions) || quiz.questions.length === 0) {
      return { active: false, startedNew: false };
    }

    const items: PreTestStudyItem[] = quiz.questions
      .map((q, index) => ({
        questionNumber: index + 1,
        explanation: String(q.explanation || "").trim(),
      }))
      .filter((entry) => entry.explanation.length > 0);

    if (items.length === 0) {
      return { active: false, startedNew: false };
    }

    // Persist pre-built quiz so dispatchSchedule() launches the exact same questions
    await saveServerQuiz(quiz);

    // Clean up any stale study card or plain reminder currently in this group
    if (recheck?.messageId) {
      await deleteTelegramMessageSafe(token, Number(groupId), recheck.messageId);
    }
    await clearGroupUpcomingReminder(token, groupId).catch(() => {});

    const nowMs = Date.now();
    const scheduledAtMs = computeScheduledUtcMs(targetDay, schedule.scheduledTime);
    const setHint = schedule.useSetProgression
      ? ` (Set ${(schedule.currentSetIndex || 0) + 1})`
      : "";

    const draft: PreTestStudyRecord = {
      groupId,
      scheduleId: schedule.id,
      targetDay,
      scheduledTime: schedule.scheduledTime,
      scheduledAtMs,
      title: schedule.title || quiz.title,
      subject: schedule.subject || quiz.subject,
      setHint,
      questionCount: quiz.questions.length,
      timePerQuestion: quiz.timePerQuestion || schedule.timePerQuestion || 30,
      preparedQuizCode: quiz.code,
      messageId: 0,
      items,
      currentIndex: 0,
      round: 1,
      lastEditedAtMs: nowMs,
      createdAt: new Date(nowMs).toISOString(),
    };

    const initialText = renderPreTestStudyMessage(draft, nowMs);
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
 * Advances all active pre-test study messages whose 15-second interval has
 * elapsed by editing the SAME message in-place with the next explanation.
 */
export const advancePreTestStudies = async (): Promise<{
  edited: number;
  activeCount: number;
  minDueAt: number;
}> => {
  const studies = await getAllPreTestStudies();
  if (studies.length === 0) {
    return { edited: 0, activeCount: 0, minDueAt: Infinity };
  }

  const [config, sessions, schedules] = await Promise.all([
    getServerBotConfig(),
    getAllSessions().catch(() => []),
    getAllServerSchedules().catch(() => []),
  ]);
  const token = config.botToken || process.env.TELEGRAM_BOT_TOKEN || "";
  if (!token) {
    return { edited: 0, activeCount: 0, minDueAt: Infinity };
  }

  const now = Date.now();
  let edited = 0;
  let activeCount = 0;
  let minDueAt = Infinity;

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

    // Clean up immediately if quiz already started, schedule disabled/deleted,
    // or more than 2 minutes past scheduled start time.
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

    // Stop editing right when start time arrives so scheduled test launches cleanly
    if (now >= record.scheduledAtMs) {
      continue;
    }

    const dueAt = record.lastEditedAtMs + PRETEST_STUDY_INTERVAL_MS;
    if (now < dueAt) {
      activeCount += 1;
      minDueAt = Math.min(minDueAt, dueAt);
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

      const nextText = renderPreTestStudyMessage(updated, freshNow);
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
      } else if (editRes.messageGone) {
        // Message was deleted manually in the group — repost once so students still see it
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

  return { edited, activeCount, minDueAt };
};
