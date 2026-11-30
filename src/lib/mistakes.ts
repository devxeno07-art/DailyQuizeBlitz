import crypto from "crypto";
import {
  TelegramQuizSession,
  UserMistakePack,
  UserMistakeQuestion,
} from "@/types";
import { kvGetJson, kvSetJson, withKeyLock } from "./kvStore";
import { getServerBotConfig } from "./serverStorage";

const MISTAKE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const MAX_PACKS_PER_USER = 25;

const mistakeStoreKey = (telegramUserId: string): string =>
  `mistakes_${String(telegramUserId || "").replace(/[^a-zA-Z0-9_-]/g, "")}.json`;

const getSigningSecret = async (): Promise<string> => {
  const cfg = await getServerBotConfig().catch(() => null);
  return (
    process.env.MISTAKE_TOKEN_SECRET ||
    process.env.ADMIN_SESSION_SECRET ||
    process.env.TELEGRAM_WEBHOOK_SECRET ||
    cfg?.webhookSecret ||
    process.env.TELEGRAM_BOT_TOKEN ||
    "gsrtc-mistake-secret"
  );
};

export const createMistakeAccessToken = async (
  telegramUserId: string,
  code?: string
): Promise<string> => {
  const secret = await getSigningSecret();
  const payload = `${String(telegramUserId)}:${String(code || "").toUpperCase()}`;
  return crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("hex")
    .slice(0, 24);
};

export const verifyMistakeAccessToken = async (
  telegramUserId: string,
  token: string,
  code?: string
): Promise<boolean> => {
  if (!telegramUserId || !token) return false;
  const expectedPrimary = await createMistakeAccessToken(telegramUserId, code);
  const expectedWildcard = await createMistakeAccessToken(telegramUserId, "");
  return token === expectedPrimary || token === expectedWildcard;
};

export const extractUserMistakesFromSession = (
  session: TelegramQuizSession,
  telegramUserId: string
): UserMistakePack | null => {
  const participant = session.participants?.[String(telegramUserId)];
  if (!participant || participant.answeredCount <= 0) return null;

  const sentPolls = Array.isArray(session.polls) ? session.polls : [];
  const questions = Array.isArray(session.quiz?.questions)
    ? session.quiz.questions
    : [];

  const mistakes: UserMistakeQuestion[] = [];

  for (const poll of sentPolls) {
    const q = questions[poll.questionIndex];
    if (!q) continue;
    const ans = participant.answers?.[poll.pollId];
    const selectedOption = ans !== undefined ? Number(ans.optionId) : -1;
    const correctAnswer = Number(poll.correctOptionId);

    if (selectedOption !== correctAnswer) {
      mistakes.push({
        questionId: q.id || `q_${poll.questionIndex}`,
        questionNumber: poll.questionIndex + 1,
        passageText: q.passageText || undefined,
        questionText: String(q.questionText || ""),
        options: Array.isArray(q.options) ? q.options : [],
        correctAnswer,
        selectedOption,
        explanation: q.explanation || "",
      });
    }
  }

  const createdMs = Date.now();
  return {
    id: `${session.code}@${session.chatId}`,
    telegramUserId: String(telegramUserId),
    userName: participant.name || "વિદ્યાર્થી",
    code: session.code,
    chatId: session.chatId,
    title: session.quiz?.title || session.code,
    subject: session.quiz?.subject || "સામાન્ય જ્ઞાન",
    totalQuestions: sentPolls.length || questions.length,
    score: participant.score,
    wrongCount: mistakes.length,
    mistakes,
    createdAt: new Date(createdMs).toISOString(),
    expiresAt: new Date(createdMs + MISTAKE_TTL_MS).toISOString(),
  };
};

export const saveSessionMistakePacks = async (
  session: TelegramQuizSession
): Promise<number> => {
  const participants = Object.values(session.participants || {}).filter(
    (p) => p.answeredCount > 0
  );
  if (participants.length === 0) return 0;

  let saved = 0;
  const now = Date.now();

  await Promise.all(
    participants.map(async (p) => {
      const pack = extractUserMistakesFromSession(session, p.userId);
      if (!pack) return;
      const key = mistakeStoreKey(p.userId);
      await withKeyLock(key, async () => {
        const existing = await kvGetJson<UserMistakePack[]>(key, []);
        const active = (Array.isArray(existing) ? existing : []).filter(
          (item) =>
            item.id !== pack.id &&
            new Date(item.expiresAt).getTime() > now
        );
        const prevSame = Array.isArray(existing)
          ? existing.find((item) => item.id === pack.id)
          : undefined;

        const merged: UserMistakePack = prevSame
          ? {
              ...pack,
              retestCompletedAt: prevSame.retestCompletedAt,
              retestBestScore: prevSame.retestBestScore,
            }
          : pack;

        const next = [merged, ...active].slice(0, MAX_PACKS_PER_USER);
        await kvSetJson(key, next);
        saved++;
      }).catch(() => {});
    })
  );

  return saved;
};

export const getUserActiveMistakePacks = async (
  telegramUserId: string
): Promise<UserMistakePack[]> => {
  if (!telegramUserId) return [];
  const key = mistakeStoreKey(telegramUserId);
  const stored = await kvGetJson<UserMistakePack[]>(key, []);
  const now = Date.now();
  return (Array.isArray(stored) ? stored : []).filter(
    (pack) => new Date(pack.expiresAt).getTime() > now
  );
};

export const recordUserMistakeRetestResult = async (
  telegramUserId: string,
  codeOrId: string,
  score: number
): Promise<UserMistakePack | null> => {
  const key = mistakeStoreKey(telegramUserId);
  const targetUpper = String(codeOrId || "").trim().toUpperCase();
  if (!key || !targetUpper) return null;

  let updatedPack: UserMistakePack | null = null;
  await withKeyLock(key, async () => {
    const existing = await kvGetJson<UserMistakePack[]>(key, []);
    const now = Date.now();
    const list = (Array.isArray(existing) ? existing : []).filter(
      (p) => new Date(p.expiresAt).getTime() > now
    );
    const idx = list.findIndex(
      (p) =>
        p.code.toUpperCase() === targetUpper ||
        p.id.toUpperCase() === targetUpper
    );
    if (idx < 0) return;

    const current = list[idx];
    const nextPack: UserMistakePack = {
      ...current,
      retestCompletedAt: new Date(now).toISOString(),
      retestBestScore: Math.max(Number(current.retestBestScore) || 0, score),
    };
    list[idx] = nextPack;
    updatedPack = nextPack;
    await kvSetJson(key, list);
  });

  return updatedPack;
};
