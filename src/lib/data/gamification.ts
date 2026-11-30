import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { invalid } from "./errors";

export type RankingRow = {
  rank: number; user_id: string; display_name: string;
  group_name: string | null; university_name: string | null;
  gpa: number; graded_credits: number; perfect_gpa: boolean;
  growth: number | null; baseline_gpa: number | null;
};
export type GamificationHome = {
  period_days: 30;
  me: {
    user_id: string; display_name: string; ranking_enabled: boolean;
    gpa: number | null; graded_credits: number; perfect_gpa: boolean;
    growth: number | null; baseline_gpa: number | null; history_started_at: string | null;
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
function nullableText(value: unknown) { return value === null || typeof value === "string"; }
function timestamp(value: unknown): value is string { return typeof value === "string" && Number.isFinite(Date.parse(value)); }
function nullableTimestamp(value: unknown) { return value === null || timestamp(value); }
function wallet(value: unknown): value is QuizState["wallet"] {
  return record(value) && number(value.coins) && value.coins >= 0 && number(value.xp) && value.xp >= 0;
}
function rankingRow(value: unknown): value is RankingRow {
  return record(value) && number(value.rank) && Number.isInteger(value.rank) && value.rank > 0 &&
    typeof value.user_id === "string" && typeof value.display_name === "string" &&
    nullableText(value.group_name) && nullableText(value.university_name) && number(value.gpa) &&
    number(value.graded_credits) && typeof value.perfect_gpa === "boolean" &&
    nullableNumber(value.growth) && nullableNumber(value.baseline_gpa);
}
function home(value: unknown): value is GamificationHome {
  if (!record(value) || value.period_days !== 30 || !record(value.me) || !record(value.rankings)) return false;
  const me = value.me;
  return typeof me.user_id === "string" && typeof me.display_name === "string" && typeof me.ranking_enabled === "boolean" &&
    nullableNumber(me.gpa) && number(me.graded_credits) && typeof me.perfect_gpa === "boolean" &&
    nullableNumber(me.growth) && nullableNumber(me.baseline_gpa) && nullableTimestamp(me.history_started_at) &&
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

export async function readGamificationHome(signal?: AbortSignal) {
  let request = createBrowserSupabaseClient().rpc("gamification_home");
  if (signal) request = request.abortSignal(signal);
  const result = await request;
  if (result.error) throw result.error;
  return parse(result.data, home);
}
export async function setRankingParticipation(enabled: boolean, signal?: AbortSignal) {
  let request = createBrowserSupabaseClient().rpc("gamification_set_ranking", { p_enabled: enabled });
  if (signal) request = request.abortSignal(signal);
  const result = await request;
  if (result.error) throw result.error;
  return parse(result.data, home);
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
