import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { invalid } from "./errors";

export type RankingRow = {
  rank: number; user_id: string; display_name: string;
  group_name: string | null; university_name: string | null;
  gpa: number; graded_credits: number; graded_subjects: number; perfect_gpa: boolean;
  growth: number | null; baseline_gpa: number | null; comparison_gpa: number | null;
  comparison_credits: number; compared_subjects: number;
};
export type RankingPeriodInput = { academic_year?: string; term?: 1 | 2; week?: number };
export type RankingPeriod = { academic_year: string; term: 1 | 2; week: number; previous_week: number | null };
export type GamificationHome = {
  basis: "weekly_v1"; period: RankingPeriod; available_weeks: number[];
  me: {
    user_id: string; display_name: string; ranking_enabled: boolean;
    gpa: number | null; graded_credits: number; graded_subjects: number; perfect_gpa: boolean;
    growth: number | null; baseline_gpa: number | null; comparison_gpa: number | null;
    comparison_credits: number; compared_subjects: number;
  };
  rankings: { gpa: RankingRow[]; growth: RankingRow[] };
};
export type QuizPlayer = { id: string; name: string; score: number };
export type QuizMatch = {
  id: string; status: "waiting" | "active" | "finished" | "abandoned";
  player1: QuizPlayer; player2: QuizPlayer | null;
  round_number: number; rounds_total: 10;
  question: { prompt: string; options: string[] } | null;
  round_starts_at: string | null; round_ends_at: string | null;
  my_answered: boolean; winner_id: string | null;
  reward: { coins: number; xp: number } | null;
};
export type QuizState = {
  server_now: string; online_count: number;
  wallet: { coins: number; xp: number }; match: QuizMatch | null;
};

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function number(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value); }
function nullableNumber(value: unknown) { return value === null || number(value); }
function nonnegativeInteger(value: unknown) { return number(value) && Number.isInteger(value) && value >= 0; }
function gpa(value: unknown) { return number(value) && value >= 0 && value <= 4; }
function nullableGpa(value: unknown) { return value === null || gpa(value); }
function academicYear(value: unknown) {
  return typeof value === "string" && /^\d{4}-\d{4}$/.test(value) && Number(value.slice(5)) === Number(value.slice(0, 4)) + 1;
}
function coverage(value: Record<string, unknown>) {
  return nonnegativeInteger(value.graded_credits) && nonnegativeInteger(value.graded_subjects) &&
    nonnegativeInteger(value.comparison_credits) && nonnegativeInteger(value.compared_subjects) &&
    nullableGpa(value.baseline_gpa) && nullableGpa(value.comparison_gpa) && nullableNumber(value.growth) &&
    (value.growth === null || Math.abs(Number(value.growth)) <= 4) && typeof value.perfect_gpa === "boolean";
}
function nullableText(value: unknown) { return value === null || typeof value === "string"; }
function timestamp(value: unknown): value is string { return typeof value === "string" && Number.isFinite(Date.parse(value)); }
function nullableTimestamp(value: unknown) { return value === null || timestamp(value); }
function wallet(value: unknown): value is QuizState["wallet"] {
  return record(value) && number(value.coins) && value.coins >= 0 && number(value.xp) && value.xp >= 0;
}
function rankingRow(value: unknown): value is RankingRow {
  return record(value) && number(value.rank) && Number.isInteger(value.rank) && value.rank > 0 &&
    typeof value.user_id === "string" && typeof value.display_name === "string" &&
    nullableText(value.group_name) && nullableText(value.university_name) && gpa(value.gpa) && coverage(value);
}
function home(value: unknown): value is GamificationHome {
  if (!record(value) || value.basis !== "weekly_v1" || !record(value.period) || !record(value.me) || !record(value.rankings)) return false;
  const period = value.period;
  if (!academicYear(period.academic_year) || ![1, 2].includes(Number(period.term)) || typeof period.term !== "number" ||
    !number(period.week) || !Number.isInteger(period.week) || period.week < 1 || period.week > 15 ||
    period.previous_week !== (period.week === 1 ? null : period.week - 1)) return false;
  if (!Array.isArray(value.available_weeks) || value.available_weeks.some((week) => !Number.isInteger(week) || week < 1 || week > 15) || new Set(value.available_weeks).size !== value.available_weeks.length) return false;
  const me = value.me;
  return typeof me.user_id === "string" && typeof me.display_name === "string" && typeof me.ranking_enabled === "boolean" &&
    nullableGpa(me.gpa) && coverage(me) &&
    Array.isArray(value.rankings.gpa) && value.rankings.gpa.every(rankingRow) &&
    Array.isArray(value.rankings.growth) && value.rankings.growth.every(rankingRow);
}
function player(value: unknown): value is QuizPlayer {
  return record(value) && typeof value.id === "string" && typeof value.name === "string" &&
    number(value.score) && Number.isInteger(value.score) && value.score >= 0 && value.score <= 10;
}
function match(value: unknown): value is QuizMatch {
  if (!record(value)) return false;
  const question = value.question;
  return typeof value.id === "string" && typeof value.status === "string" && ["waiting", "active", "finished", "abandoned"].includes(value.status) &&
    player(value.player1) && (value.player2 === null || player(value.player2)) &&
    number(value.round_number) && Number.isInteger(value.round_number) && value.round_number >= 0 && value.round_number <= 10 &&
    value.rounds_total === 10 && (question === null || (record(question) && typeof question.prompt === "string" &&
      Array.isArray(question.options) && question.options.length === 4 && question.options.every((option) => typeof option === "string"))) &&
    nullableTimestamp(value.round_starts_at) && nullableTimestamp(value.round_ends_at) &&
    typeof value.my_answered === "boolean" && nullableText(value.winner_id) && (value.reward === null || wallet(value.reward));
}
function quiz(value: unknown): value is QuizState {
  return record(value) && timestamp(value.server_now) && number(value.online_count) && value.online_count >= 0 &&
    wallet(value.wallet) && (value.match === null || match(value.match));
}
function parse<T>(value: unknown, validate: (value: unknown) => value is T): T {
  if (!validate(value)) throw new Error("Unexpected gamification response");
  return value;
}

function periodArgs(period: RankingPeriodInput = {}) {
  if ((period.academic_year !== undefined && !academicYear(period.academic_year)) ||
    (period.term !== undefined && period.term !== 1 && period.term !== 2) ||
    (period.week !== undefined && (!Number.isInteger(period.week) || period.week < 1 || period.week > 15))) {
    invalid("Выберите учебный год в формате 2026-2027, полугодие и неделю от 1 до 15.");
  }
  return {
    ...(period.academic_year === undefined ? {} : { p_academic_year: period.academic_year }),
    ...(period.term === undefined ? {} : { p_term: period.term }),
    ...(period.week === undefined ? {} : { p_week: period.week }),
  };
}
function selectedHome(value: unknown, period: RankingPeriodInput | undefined) {
  const result = parse(value, home);
  if (period && Object.entries(period).some(([key, value]) => value !== undefined && result.period[key as keyof RankingPeriodInput] !== value)) {
    throw new Error("Ranking period does not match the request");
  }
  return result;
}

export async function readGamificationHome(signal?: AbortSignal, period?: RankingPeriodInput) {
  const args = periodArgs(period);
  signal?.throwIfAborted();
  let request = createBrowserSupabaseClient().rpc("weekly_gamification_home", args);
  if (signal) request = request.abortSignal(signal);
  const result = await request;
  if (result.error) throw result.error;
  signal?.throwIfAborted();
  return selectedHome(result.data, period);
}
export async function setRankingParticipation(enabled: boolean, signal?: AbortSignal, period?: RankingPeriodInput) {
  if (typeof enabled !== "boolean") invalid("Подтвердите выбор участия в недельных рейтингах.");
  const args = { p_enabled: enabled, ...periodArgs(period) };
  signal?.throwIfAborted();
  let request = createBrowserSupabaseClient().rpc("weekly_gamification_set_ranking", args);
  if (signal) request = request.abortSignal(signal);
  const result = await request;
  if (result.error) throw result.error;
  signal?.throwIfAborted();
  return selectedHome(result.data, period);
}
async function quizRequest(name: "quiz_state" | "quiz_join" | "quiz_leave", signal?: AbortSignal) {
  let request = createBrowserSupabaseClient().rpc(name);
  if (signal) request = request.abortSignal(signal);
  const result = await request;
  if (result.error) throw result.error;
  return parse(result.data, quiz);
}
export function readQuizState(signal?: AbortSignal) { return quizRequest("quiz_state", signal); }
export function joinQuiz(signal?: AbortSignal) { return quizRequest("quiz_join", signal); }
export function leaveQuiz(signal?: AbortSignal) { return quizRequest("quiz_leave", signal); }
export async function answerQuiz(matchId: string, round: number, choice: number, signal?: AbortSignal) {
  if (!Number.isInteger(round) || round < 1 || round > 10 || !Number.isInteger(choice) || choice < 0 || choice > 3) {
    invalid("Выберите один из четырёх вариантов текущего раунда.");
  }
  let request = createBrowserSupabaseClient().rpc("quiz_answer", { p_match_id: matchId, p_round: round, p_choice: choice });
  if (signal) request = request.abortSignal(signal);
  const result = await request;
  if (result.error) throw result.error;
  return parse(result.data, quiz);
}
