"use client";

import React, { Suspense, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import Link from "next/link";
import confetti from "canvas-confetti";
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  CheckCircle2,
  Clock,
  Play,
  RotateCcw,
  Sparkles,
  Trophy,
  XCircle,
} from "lucide-react";
import { UserMistakePack } from "@/types";

function formatRemaining(expiresAt: string, nowMs: number): string {
  const diff = Math.max(0, new Date(expiresAt).getTime() - nowMs);
  if (diff === 0) return "સમય પૂર્ણ (Expired)";
  const h = Math.floor(diff / (60 * 60 * 1000));
  const m = Math.floor((diff % (60 * 60 * 1000)) / (60 * 1000));
  const s = Math.floor((diff % (60 * 1000)) / 1000);
  return `${h}h ${String(m).padStart(2, "0")}m ${String(s).padStart(2, "0")}s`;
}

function MistakesContent() {
  const searchParams = useSearchParams();
  const uid = searchParams.get("uid") || "";
  const requestedCode = (searchParams.get("code") || "").toUpperCase();
  const sig = searchParams.get("sig") || "";

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [packs, setPacks] = useState<UserMistakePack[]>([]);
  const [selectedCode, setSelectedCode] = useState<string>(requestedCode);
  const [viewMode, setViewMode] = useState<"review" | "retest">("review");
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Re-test state
  const [qIndex, setQIndex] = useState(0);
  const [pickedAnswers, setPickedAnswers] = useState<Record<number, number>>({});
  const [retestFinished, setRetestFinished] = useState(false);
  const [savingScore, setSavingScore] = useState(false);

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);

    const params = new URLSearchParams();
    if (uid) params.set("uid", uid);
    if (requestedCode) params.set("code", requestedCode);
    if (sig) params.set("sig", sig);

    fetch(`/api/telegram/mistakes?${params.toString()}`, { cache: "no-store" })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!active) return;
        if (!res.ok || !data.ok) {
          setError(data?.error || "My Mistakes લોડ થઈ શક્યા નહીં.");
          setPacks([]);
          return;
        }
        const list: UserMistakePack[] = Array.isArray(data.packs)
          ? data.packs
          : [];
        setPacks(list);
        if (list.length > 0) {
          const match =
            list.find((p) => p.code.toUpperCase() === requestedCode) || list[0];
          setSelectedCode(match.code);
        }
      })
      .catch(() => {
        if (active) setError("નેટવર્ક એરર! ફરી પ્રયાસ કરો.");
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [uid, requestedCode, sig]);

  const activePack = useMemo(
    () =>
      packs.find((p) => p.code.toUpperCase() === selectedCode.toUpperCase()) ||
      packs[0] ||
      null,
    [packs, selectedCode]
  );

  const isExpired =
    activePack ? new Date(activePack.expiresAt).getTime() <= nowMs : false;

  const startRetest = () => {
    setQIndex(0);
    setPickedAnswers({});
    setRetestFinished(false);
    setViewMode("retest");
  };

  const handleSelectOption = async (optIdx: number) => {
    if (!activePack || retestFinished) return;
    if (pickedAnswers[qIndex] !== undefined) return; // already answered this Q
    const nextAnswers = { ...pickedAnswers, [qIndex]: optIdx };
    setPickedAnswers(nextAnswers);
  };

  const handleNextOrFinish = async () => {
    if (!activePack) return;
    const total = activePack.mistakes.length;
    if (qIndex < total - 1) {
      setQIndex((i) => i + 1);
      return;
    }

    setRetestFinished(true);
    const correct = activePack.mistakes.reduce(
      (sum, m, idx) => (pickedAnswers[idx] === m.correctAnswer ? sum + 1 : sum),
      0
    );

    if (correct > 0) {
      try {
        confetti({ particleCount: 70, spread: 65, origin: { y: 0.65 } });
      } catch {}
    }

    if (uid && sig) {
      setSavingScore(true);
      try {
        const res = await fetch("/api/telegram/mistakes", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            uid,
            code: activePack.code,
            sig,
            score: correct,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (res.ok && data.pack) {
          setPacks((prev) =>
            prev.map((p) => (p.id === data.pack.id ? data.pack : p))
          );
        }
      } catch {} finally {
        setSavingScore(false);
      }
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
        <div className="text-center space-y-3">
          <div className="w-10 h-10 border-4 border-emerald-500 border-t-transparent rounded-full animate-spin mx-auto" />
          <p className="text-sm font-bold text-slate-600">
            તમારા 24 કલાકના My Mistakes લોડ થઈ રહ્યા છે...
          </p>
        </div>
      </div>
    );
  }

  if (error || !activePack) {
    return (
      <div className="min-h-screen bg-slate-50 flex items-center justify-center p-4">
        <div className="max-w-md w-full bg-white rounded-3xl border border-slate-200 shadow-lg p-6 text-center space-y-4">
          <div className="w-14 h-14 rounded-2xl bg-amber-100 text-amber-700 flex items-center justify-center mx-auto">
            <Clock className="w-7 h-7" />
          </div>
          <h1 className="text-lg font-black text-slate-900">
            {error ? "My Mistakes ઉપલબ્ધ નથી" : "24 કલાકનો સમય પૂરો થયો અથવા 0 ભૂલો"}
          </h1>
          <p className="text-xs text-slate-500 leading-relaxed">
            {error ||
              "તમારા છેલ્લા 24 કલાકના કોઈપણ ટેસ્ટમાં સુધારવા માટે બાકી ભૂલો મળી નથી. ટેલિગ્રામ ગ્રૂપમાં નવો ટેસ્ટ રમ્યા પછી લીડરબોર્ડ નીચેના 'My Mistakes' બટનથી અહીં આવો."}
          </p>
          <Link
            href="/"
            className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-slate-900 text-white text-xs font-bold hover:bg-slate-800"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>હોમ પેજ પર જાઓ</span>
          </Link>
        </div>
      </div>
    );
  }

  const totalMistakes = activePack.mistakes.length;
  const currentMistake = activePack.mistakes[qIndex];
  const currentPicked = pickedAnswers[qIndex];
  const retestScore = activePack.mistakes.reduce(
    (sum, m, idx) => (pickedAnswers[idx] === m.correctAnswer ? sum + 1 : sum),
    0
  );

  return (
    <div className="min-h-screen bg-gradient-to-b from-emerald-50/60 via-slate-50 to-slate-100 pb-12">
      {/* Header */}
      <div className="bg-gradient-to-r from-emerald-600 to-teal-700 text-white px-4 py-5 shadow-md">
        <div className="max-w-3xl mx-auto space-y-3">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <div className="inline-flex items-center gap-2 bg-white/15 px-3 py-1 rounded-full text-xs font-bold">
              <Sparkles className="w-3.5 h-3.5 text-amber-300" />
              <span>My Mistakes (24h Revision)</span>
            </div>
            <div className="inline-flex items-center gap-1.5 bg-black/20 px-3 py-1 rounded-full text-xs font-mono font-bold">
              <Clock className="w-3.5 h-3.5 text-amber-300" />
              <span>{formatRemaining(activePack.expiresAt, nowMs)}</span>
            </div>
          </div>

          <div>
            <h1 className="text-lg sm:text-xl font-black leading-snug">
              {activePack.title}
            </h1>
            <p className="text-xs text-emerald-100 mt-1">
              👤 {activePack.userName} • 🔑 {activePack.code} • સ્કોર:{" "}
              <strong>
                {activePack.score}/{activePack.totalQuestions}
              </strong>{" "}
              • ❌ ભૂલો: <strong>{totalMistakes}</strong>
            </p>
          </div>

          {packs.length > 1 && (
            <div className="flex items-center gap-1.5 overflow-x-auto pb-1">
              {packs.map((p) => (
                <button
                  key={p.id}
                  onClick={() => {
                    setSelectedCode(p.code);
                    setViewMode("review");
                    setRetestFinished(false);
                    setPickedAnswers({});
                    setQIndex(0);
                  }}
                  className={`px-3 py-1.5 rounded-xl text-[11px] font-bold whitespace-nowrap transition-all ${
                    p.id === activePack.id
                      ? "bg-white text-emerald-800 shadow-sm"
                      : "bg-white/15 text-white hover:bg-white/25"
                  }`}
                >
                  {p.code} ({p.mistakes.length} ભૂલો)
                </button>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="max-w-3xl mx-auto px-4 mt-5 space-y-4">
        {isExpired ? (
          <div className="p-6 rounded-2xl bg-rose-50 border border-rose-200 text-center space-y-2">
            <AlertTriangle className="w-8 h-8 text-rose-600 mx-auto" />
            <h2 className="font-bold text-rose-900 text-sm">
              આ ટેસ્ટની 24 કલાકની સમય મર્યાદા પૂરી થઈ ગઈ છે!
            </h2>
          </div>
        ) : totalMistakes === 0 ? (
          <div className="p-8 rounded-3xl bg-white border border-emerald-200 shadow-sm text-center space-y-3">
            <Trophy className="w-12 h-12 text-amber-500 mx-auto" />
            <h2 className="text-lg font-black text-slate-900">
              🎉 શાબાશ! આ ટેસ્ટમાં તમારી 0 ભૂલો હતી!
            </h2>
            <p className="text-xs text-slate-500">
              તમે બધા પ્રશ્નોના સાચા જવાબ આપ્યા હતા ({activePack.score}/
              {activePack.totalQuestions}).
            </p>
          </div>
        ) : (
          <>
            {/* Mode Switcher Tabs */}
            <div className="grid grid-cols-2 gap-2 p-1.5 bg-white rounded-2xl border border-slate-200 shadow-xs">
              <button
                onClick={() => setViewMode("review")}
                className={`h-10 rounded-xl text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-all ${
                  viewMode === "review"
                    ? "bg-slate-900 text-white shadow-sm"
                    : "text-slate-600 hover:bg-slate-100"
                }`}
              >
                <BookOpen className="w-4 h-4" />
                <span>ભૂલો & સમજૂતી ({totalMistakes})</span>
              </button>
              <button
                onClick={startRetest}
                className={`h-10 rounded-xl text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-all ${
                  viewMode === "retest"
                    ? "bg-emerald-600 text-white shadow-sm"
                    : "bg-emerald-50 text-emerald-700 hover:bg-emerald-100"
                }`}
              >
                <Play className="w-4 h-4" />
                <span>ફરીથી ટેસ્ટ આપો (Re-Test)</span>
              </button>
            </div>

            {activePack.retestCompletedAt && (
              <div className="px-4 py-2.5 rounded-xl bg-emerald-100/80 border border-emerald-300 text-emerald-900 text-xs font-semibold flex items-center justify-between">
                <span>
                  ✅ તમે આ Mistake Test ફરીથી આપેલ છે!
                </span>
                <span className="font-mono font-bold">
                  Best: {activePack.retestBestScore ?? 0}/{totalMistakes}
                </span>
              </div>
            )}

            {/* REVIEW MODE */}
            {viewMode === "review" && (
              <div className="space-y-3">
                {activePack.mistakes.map((m, idx) => (
                  <div
                    key={`${m.questionId}_${idx}`}
                    className="bg-white rounded-2xl border border-slate-200 p-4 shadow-xs space-y-3"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded-lg bg-slate-100 text-slate-700">
                        પ્રશ્ન #{m.questionNumber}
                      </span>
                      <span
                        className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                          m.selectedOption < 0
                            ? "bg-amber-100 text-amber-800"
                            : "bg-rose-100 text-rose-800"
                        }`}
                      >
                        {m.selectedOption < 0 ? "⏭️ છોડી દીધેલ" : "❌ ખોટો જવાબ"}
                      </span>
                    </div>

                    {m.passageText && (
                      <div className="p-3 rounded-xl bg-indigo-50/70 border border-indigo-200 text-xs text-indigo-950 whitespace-pre-line leading-relaxed">
                        <strong className="text-indigo-800 mr-1">🧠 વધારાની માહિતી:</strong>
                        {m.passageText}
                      </div>
                    )}

                    <p className="text-sm font-bold text-slate-900 leading-relaxed">
                      {m.questionText}
                    </p>

                    <div className="space-y-1.5">
                      {m.options.map((opt, optIdx) => {
                        const isCorrect = optIdx === m.correctAnswer;
                        const isPickedWrong =
                          optIdx === m.selectedOption && !isCorrect;
                        return (
                          <div
                            key={optIdx}
                            className={`px-3 py-2 rounded-xl border text-xs flex items-center justify-between gap-2 ${
                              isCorrect
                                ? "bg-emerald-50 border-emerald-400 text-emerald-950 font-bold"
                                : isPickedWrong
                                ? "bg-rose-50 border-rose-300 text-rose-900 font-semibold"
                                : "bg-slate-50 border-slate-200 text-slate-600"
                            }`}
                          >
                            <span>
                              <strong className="mr-1.5">
                                {String.fromCharCode(65 + optIdx)}.
                              </strong>
                              {opt}
                            </span>
                            {isCorrect && (
                              <span className="text-emerald-700 font-bold shrink-0 inline-flex items-center gap-1">
                                <CheckCircle2 className="w-3.5 h-3.5" /> સાચો
                              </span>
                            )}
                            {isPickedWrong && (
                              <span className="text-rose-700 font-bold shrink-0 inline-flex items-center gap-1">
                                <XCircle className="w-3.5 h-3.5" /> તમારો જવાબ
                              </span>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {m.explanation && (
                      <div className="p-3 rounded-xl bg-amber-50/80 border border-amber-200 text-xs text-amber-950">
                        <strong>💡 સમજૂતી:</strong> {m.explanation}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}

            {/* INTERACTIVE RE-TEST MODE */}
            {viewMode === "retest" && !retestFinished && currentMistake && (
              <div className="bg-white rounded-3xl border border-slate-200 shadow-sm p-5 space-y-4">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-bold text-emerald-700">
                    પ્રશ્ન {qIndex + 1} / {totalMistakes} (અસલ પ્રશ્ન #
                    {currentMistake.questionNumber})
                  </span>
                  <span className="font-mono font-bold text-slate-500">
                    સાચા: {retestScore}
                  </span>
                </div>

                <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden">
                  <div
                    className="h-full bg-emerald-500 transition-all"
                    style={{ width: `${((qIndex + 1) / totalMistakes) * 100}%` }}
                  />
                </div>

                {currentMistake.passageText && (
                  <div className="p-3.5 rounded-2xl bg-indigo-50/80 border border-indigo-200 text-xs sm:text-sm text-indigo-950 whitespace-pre-line leading-relaxed">
                    <strong className="text-indigo-800 mr-1">🧠 વધારાની માહિતી / સંદર્ભ:</strong>
                    {currentMistake.passageText}
                  </div>
                )}

                <h3 className="text-base font-bold text-slate-900 leading-relaxed">
                  {currentMistake.questionText}
                </h3>

                <div className="space-y-2">
                  {currentMistake.options.map((opt, optIdx) => {
                    const answered = currentPicked !== undefined;
                    const isCorrect = optIdx === currentMistake.correctAnswer;
                    const isPicked = optIdx === currentPicked;

                    let cls =
                      "bg-slate-50 border-slate-200 hover:bg-emerald-50/50 hover:border-emerald-300 text-slate-800";
                    if (answered) {
                      if (isCorrect) {
                        cls =
                          "bg-emerald-50 border-emerald-500 text-emerald-950 font-bold ring-2 ring-emerald-500/20";
                      } else if (isPicked) {
                        cls =
                          "bg-rose-50 border-rose-400 text-rose-900 font-semibold";
                      } else {
                        cls = "bg-slate-50 border-slate-200 text-slate-400";
                      }
                    }

                    return (
                      <button
                        key={optIdx}
                        type="button"
                        disabled={answered}
                        onClick={() => handleSelectOption(optIdx)}
                        className={`w-full text-left px-4 py-3 rounded-2xl border text-xs sm:text-sm transition-all flex items-center justify-between gap-2 ${cls}`}
                      >
                        <span>
                          <strong className="mr-2">
                            {String.fromCharCode(65 + optIdx)}.
                          </strong>
                          {opt}
                        </span>
                        {answered && isCorrect && (
                          <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                        )}
                        {answered && isPicked && !isCorrect && (
                          <XCircle className="w-4 h-4 text-rose-600 shrink-0" />
                        )}
                      </button>
                    );
                  })}
                </div>

                {currentPicked !== undefined && currentMistake.explanation && (
                  <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-xs text-amber-950">
                    <strong>💡 સમજૂતી:</strong> {currentMistake.explanation}
                  </div>
                )}

                {currentPicked !== undefined && (
                  <button
                    type="button"
                    onClick={handleNextOrFinish}
                    className="w-full h-11 rounded-2xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-sm shadow-sm transition-all"
                  >
                    {qIndex < totalMistakes - 1
                      ? "આગળનો પ્રશ્ન ➡️"
                      : "પરિણામ જુઓ 🏆"}
                  </button>
                )}
              </div>
            )}

            {/* RE-TEST SUMMARY */}
            {viewMode === "retest" && retestFinished && (
              <div className="bg-white rounded-3xl border border-emerald-200 shadow-md p-6 text-center space-y-4">
                <Trophy className="w-12 h-12 text-amber-500 mx-auto" />
                <div>
                  <h2 className="text-xl font-black text-slate-900">
                    🎯 My Mistakes Re-Test પૂર્ણ!
                  </h2>
                  <p className="text-xs text-slate-500 mt-1">
                    તમે {totalMistakes} ભૂલોમાંથી{" "}
                    <strong className="text-emerald-700">
                      {retestScore} પ્રશ્નો
                    </strong>{" "}
                    સાચા સુધાર્યા ({Math.round((retestScore / totalMistakes) * 100)}
                    %)
                    {savingScore ? " • સેવ થઈ રહ્યું છે..." : ""}
                  </p>
                </div>

                <div className="flex flex-col sm:flex-row gap-2 justify-center pt-2">
                  <button
                    type="button"
                    onClick={startRetest}
                    className="h-10 px-5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs inline-flex items-center justify-center gap-1.5"
                  >
                    <RotateCcw className="w-4 h-4" />
                    <span>ફરીથી પ્રયાસ કરો</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMode("review")}
                    className="h-10 px-5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 font-bold text-xs inline-flex items-center justify-center gap-1.5"
                  >
                    <BookOpen className="w-4 h-4" />
                    <span>બધા જવાબો જુઓ</span>
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

export default function MistakesPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-slate-50 flex items-center justify-center p-6">
          <div className="w-8 h-8 border-4 border-emerald-500 border-t-transparent rounded-full animate-spin" />
        </div>
      }
    >
      <MistakesContent />
    </Suspense>
  );
}
