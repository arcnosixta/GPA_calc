// Local HTTP adapter only; every goal operation executes migrated PostgreSQL under RLS.
import { users } from "../profile/browser-fixture.mjs";

const goalRpcArgs = {
  save_study_goal: ["p_kind", "p_student_subject_id", "p_academic_year", "p_semester", "p_target_gpa", "p_expected_id", "p_expected_updated_at"],
  delete_study_goal: ["p_goal_id", "p_expected_updated_at"],
};
const extendedTables = ["academic_years", "weekly_gradebooks", "weekly_assessments", "subject_goals", "semester_goals"];

export async function attachStudyGoalsTransport(browserContext, { api, base, queryAsUser, flags = {}, calls = [] }) {
  await browserContext.route(api + "/rest/v1/**", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const name = url.pathname.split("/").at(-1);
    if (!extendedTables.includes(name) && !Object.hasOwn(goalRpcArgs, name)) return route.continue();
    if (request.method() === "OPTIONS") return route.continue();
    const headers = { "Access-Control-Allow-Origin": base };
    const respond = (value, status = 200) => route.fulfill({ status, contentType: "application/json", headers, body: JSON.stringify(value) });
    try {
      const token = request.headers().authorization?.replace(/^Bearer /, "");
      const user = JSON.parse(Buffer.from(token.split(".")[1], "base64url")).sub;
      if (!users.includes(user)) return respond({ code: "42501", message: "Fixture session required" }, 401);
      const body = request.postDataJSON();
      calls.push({ user, name, body, method: request.method() });
      if (Object.hasOwn(goalRpcArgs, name)) {
        if (flags.failWrite) return respond({ code: "NETWORK", message: "Fixture network failure before write" }, 503);
        const args = goalRpcArgs[name].map((key) => body[key]);
        const result = (await queryAsUser(user,
          `select public.${name}(${args.map((_, index) => `$${index + 1}`).join(",")}) as result`, args)).rows[0].result;
        if (flags.delayed) {
          const delayed = flags.delayed; flags.delayed = null;
          delayed.started();
          await delayed.release;
        }
        if (flags.loseResponse) { flags.loseResponse = false; return respond({ code: "NETWORK", message: "Fixture lost committed response" }, 503); }
        return respond(result);
      }
      if (request.method() !== "GET") return respond({ code: "42501", message: "Only SQL RPC writes are exposed in this fixture" }, 403);
      // to_jsonb matches PostgREST's numeric/date serialization, with real RLS.
      const rows = (await queryAsUser(user, `select to_jsonb(entry) as value from public.${name} entry`)).rows.map(({ value }) => value);
      let selected = rows.filter((row) => [...url.searchParams].every(([key, value]) => {
        if (value.startsWith("eq.")) return String(row[key]) === value.slice(3);
        if (value.startsWith("in.(")) return value.slice(4, -1).split(",").includes(String(row[key]));
        if (value === "is.null") return row[key] === null;
        return true;
      }));
      selected.sort((left, right) => String(left.id ?? left.student_subject_id).localeCompare(String(right.id ?? right.student_subject_id)) || (left.week_number ?? 0) - (right.week_number ?? 0));
      const offset = Number(url.searchParams.get("offset") ?? 0), limit = Number(url.searchParams.get("limit") ?? selected.length);
      selected = selected.slice(offset, offset + limit);
      return respond(request.headers().accept?.includes("vnd.pgrst.object") ? selected[0] ?? null : selected);
    } catch (error) {
      if (request.isNavigationRequest() || request.failure()?.errorText === "net::ERR_ABORTED") return;
      try { await respond({ code: error.code ?? "FIXTURE", message: error.message }, error.code === "40001" ? 409 : 400); }
      catch { /* Navigation cancels the old owner/context request. */ }
    }
  });
}
