import { NextRequest, NextResponse } from "next/server";
import {
  extractUserMistakesFromSession,
  getUserActiveMistakePacks,
  recordUserMistakeRetestResult,
  verifyMistakeAccessToken,
} from "@/lib/mistakes";
import { getLatestSessionByCode } from "@/lib/serverStorage";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const uid = String(req.nextUrl.searchParams.get("uid") || "").trim();
  const code = String(req.nextUrl.searchParams.get("code") || "")
    .trim()
    .toUpperCase();
  const sig = String(req.nextUrl.searchParams.get("sig") || "").trim();

  if (!uid || !sig) {
    return NextResponse.json(
      { ok: false, error: "ટેલિગ્રામ બોટમાં 'My Mistakes' બટન દ્વારા આ પેજ ખોલો." },
      { status: 401 }
    );
  }

  const valid = await verifyMistakeAccessToken(uid, sig, code);
  if (!valid) {
    return NextResponse.json(
      { ok: false, error: "અમાન્ય અથવા જૂની લિંક. બોટમાંથી ફરીથી લિંક ખોલો." },
      { status: 403 }
    );
  }

  let packs = await getUserActiveMistakePacks(uid);

  if (code && !packs.some((p) => p.code.toUpperCase() === code)) {
    const sess = await getLatestSessionByCode(code).catch(() => null);
    if (sess && sess.participants?.[uid]?.answeredCount > 0) {
      const doneAt = new Date(
        sess.leaderboardSentAt || sess.finalizeAt || sess.startedAt
      ).getTime();
      if (Date.now() - doneAt <= 24 * 60 * 60 * 1000) {
        const extracted = extractUserMistakesFromSession(sess, uid);
        if (extracted) {
          extracted.expiresAt = new Date(
            doneAt + 24 * 60 * 60 * 1000
          ).toISOString();
          packs = [extracted, ...packs];
        }
      }
    }
  }

  return NextResponse.json({
    ok: true,
    uid,
    requestedCode: code,
    packs,
  });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const uid = String(body?.uid || "").trim();
    const code = String(body?.code || "").trim().toUpperCase();
    const sig = String(body?.sig || "").trim();
    const score = Math.max(0, Number(body?.score) || 0);

    if (!uid || !code || !sig) {
      return NextResponse.json(
        { ok: false, error: "Missing fields" },
        { status: 400 }
      );
    }

    const valid = await verifyMistakeAccessToken(uid, sig, code);
    if (!valid) {
      return NextResponse.json(
        { ok: false, error: "Invalid token" },
        { status: 403 }
      );
    }

    const updated = await recordUserMistakeRetestResult(uid, code, score);
    return NextResponse.json({ ok: true, pack: updated });
  } catch (err: any) {
    return NextResponse.json(
      { ok: false, error: err?.message || "Failed to save score" },
      { status: 500 }
    );
  }
}
