import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const app = join(root, "src/app");
const source = readFileSync(join(root, "src/lib/site-routes.ts"), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2020 },
}).outputText;
const { siteRoutes, workspacePrimaryRoutes, catalogRoutes, redirectRoutes, canOpenWorkspaceRoute, resolveWorkspaceView, isSubjectDetailsPath, subjectDetailsPath } = await import(
  "data:text/javascript;base64," + Buffer.from(compiled).toString("base64")
);
const routes = Object.values(siteRoutes);

function pagePaths(folder) {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return pagePaths(path);
    if (entry.name !== "page.tsx") return [];
    const segments = relative(app, folder).split(sep).filter((part) => part && !part.startsWith("("));
    return ["/" + segments.join("/")];
  });
}

test("реестр точно покрывает все созданные маршруты без повторяющихся URL", () => {
  const urls = routes.map((route) => route.path);
  assert.equal(new Set(urls).size, urls.length);
  assert.deepEqual([...urls].sort(), pagePaths(app).sort());
  assert.equal(urls.length, 34);
  for (const route of routes) {
    assert.ok(route.title && route.summary);
    assert.ok(["kural", "akylbek", "koishyman"].includes(route.owner));
    assert.match(route.path, /^\/(?:[a-z-]+(?:\/(?:[a-z-]+|\[[a-zA-Z]+\]))*)?$/);
  }
});

test("ссылка на предмет кодирует идентификатор одним сегментом URL", () => {
  assert.equal(siteRoutes.subjectDetails.path, "/subjects/[subjectId]");
  assert.equal(subjectDetailsPath("math"), "/subjects/math");
  assert.equal(subjectDetailsPath("a/b"), "/subjects/a%2Fb");
  assert.ok(isSubjectDetailsPath(subjectDetailsPath("a/b")));
  assert.ok(!isSubjectDetailsPath(siteRoutes.subjects.path));
  assert.ok(!isSubjectDetailsPath("/subjects/math/edit"));
});

test("основное меню ведёт в рабочие разделы и на один экран геймификации", () => {
  const ids = [...workspacePrimaryRoutes, ...catalogRoutes];
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.ok(siteRoutes[id] && !Object.hasOwn(redirectRoutes, id), id);
  assert.deepEqual(workspacePrimaryRoutes, ["dashboard", "profile", "subjects", "gamification"]);
  assert.deepEqual(redirectRoutes, {
    home: "login", setup: "subjects", competitions: "gamification", challenge: "gamification", achievements: "gamification", leaderboard: "gamification",
  });
});

test("архив доступен всем, каталог модератору и админу, назначение ролей админу", () => {
  for (const role of ["student", "moderator", "admin"]) {
    for (const id of [...workspacePrimaryRoutes, "history"]) assert.equal(canOpenWorkspaceRoute(siteRoutes[id].path, role), true, `${role} ${id}`);
    assert.equal(canOpenWorkspaceRoute(subjectDetailsPath("math"), role), true, role);
    for (const id of ["management", "universities", "programs", "groups", "semesters", "studyPlans", "moderation", "competitionManagement"]) {
      assert.equal(canOpenWorkspaceRoute(siteRoutes[id].path, role), role !== "student", `${role} ${id}`);
    }
    assert.equal(canOpenWorkspaceRoute(siteRoutes.users.path, role), role === "admin", role);
  }
});

test("модератор и администратор открывают управление без учебного профиля", () => {
  const catalogPages = ["management", "universities", "programs", "groups", "semesters", "studyPlans", "moderation", "competitionManagement"];
  for (const role of ["moderator", "admin"]) {
    for (const id of catalogPages) {
      assert.equal(resolveWorkspaceView(siteRoutes[id].path, role, false), "page", `${role} ${id}`);
    }
  }
});

test("страница пользователей доступна только администратору независимо от профиля", () => {
  for (const profileComplete of [false, true]) {
    assert.equal(resolveWorkspaceView(siteRoutes.users.path, "admin", profileComplete), "page");
    for (const role of ["student", "moderator"]) {
      assert.equal(resolveWorkspaceView(siteRoutes.users.path, role, profileComplete), "forbidden", role);
    }
  }
});

test("студенту запрещены служебные страницы до и после заполнения профиля", () => {
  const staffPages = ["management", "universities", "programs", "groups", "semesters", "studyPlans", "moderation", "competitionManagement"];
  for (const profileComplete of [false, true]) {
    for (const id of staffPages) {
      assert.equal(resolveWorkspaceView(siteRoutes[id].path, "student", profileComplete), "forbidden", id);
    }
  }
});

test("архив, геймификация, профили участников и чаты доступны без учебного профиля", () => {
  const sharedPages = ["history", "gamification", "studentProfile", "chats", "groupChat", "subjectChat"];
  for (const role of ["student", "moderator", "admin"]) {
    for (const profileComplete of [false, true]) {
      for (const id of sharedPages) {
        assert.equal(resolveWorkspaceView(siteRoutes[id].path, role, profileComplete), "page", `${role} ${id}`);
      }
      assert.equal(resolveWorkspaceView("/students/test-id", role, profileComplete), "page", role);
    }
  }
});

test("учебные страницы требуют заполнения профиля, личный кабинет доступен для настройки", () => {
  const personalPaths = ["dashboard", "setup", "subjects", "progress", "goals", "simulator"]
    .map((id) => siteRoutes[id].path);
  personalPaths.push(subjectDetailsPath("math"));
  for (const role of ["student", "moderator", "admin"]) {
    assert.equal(resolveWorkspaceView(siteRoutes.profile.path, role, false), "study", role);
    for (const path of personalPaths) {
      assert.equal(resolveWorkspaceView(path, role, false), "onboarding", `${role} ${path}`);
    }
  }
});

test("заполненный профиль открывает учебное содержимое для всех ролей", () => {
  const personalPaths = ["dashboard", "profile", "setup", "subjects", "progress", "goals", "simulator"]
    .map((id) => siteRoutes[id].path);
  personalPaths.push(subjectDetailsPath("math"));
  for (const role of ["student", "moderator", "admin"]) {
    for (const path of personalPaths) {
      assert.equal(resolveWorkspaceView(path, role, true), "study", `${role} ${path}`);
    }
  }
});

test("геймификация доступна сейчас, будущие чаты и соревнования сохраняют свои этапы", () => {
  const afterMvp = ["progress", "goals", "simulator", "chats", "groupChat", "subjectChat", "moderation"];
  const afterChats = ["competitions", "challenge", "achievements", "leaderboard", "competitionManagement"];
  for (const [id, route] of Object.entries(siteRoutes)) {
    const phase = afterMvp.includes(id) ? "after-mvp" : afterChats.includes(id) ? "after-chats" : "mvp";
    assert.equal(route.phase, phase, id);
  }
});

const base = process.env.SCHOLARPATH_CHECK_URL;
test("HTTP: рабочие экраны, перенаправления, ссылки аккаунта и 404", { skip: !base }, async () => {
  const known = new Set(routes.map((route) => route.path));
  const dynamic = routes.filter((route) => route.path.includes("["));
  const isDynamicPath = (path) => dynamic.some((route) => {
    const segments = path.split("/");
    const template = route.path.split("/");
    return segments.length === template.length && template.every((part, index) =>
      part.startsWith("[") ? Boolean(segments[index]) : part === segments[index]);
  });
  const linksByPage = new Map();
  await Promise.all(Object.entries(siteRoutes).map(async ([id, route]) => {
    const routePath = route.path.replace(/\[[a-zA-Z]+\]/g, "test-id");
    const response = await fetch(new URL(routePath, base), { redirect: "manual" });
    const target = redirectRoutes[id];
    if (target) {
      assert.equal(response.status, 307, route.path);
      assert.equal(new URL(response.headers.get("location"), base).pathname, siteRoutes[target].path, route.path);
      return;
    }
    assert.equal(response.status, 200, route.path);
    const html = await response.text();
    const links = new Set();
    for (const match of html.matchAll(/<a\b[^>]*\bhref="([^"]+)"/g)) {
      if (!match[1].startsWith("/") || match[1].startsWith("//")) continue;
      const path = new URL(match[1].replaceAll("&amp;", "&"), base).pathname;
      assert.ok(known.has(path) || isDynamicPath(path), routePath + " → неизвестная ссылка " + path);
      links.add(path);
    }
    linksByPage.set(id, links);
  }));
  const accountTransitions = [
    ["login", "register"], ["register", "verifyEmail"], ["verifyEmail", "login"],
    ["login", "forgotPassword"], ["forgotPassword", "resetPassword"], ["resetPassword", "login"],
  ];
  for (const [from, to] of accountTransitions) {
    assert.ok(linksByPage.get(from).has(siteRoutes[to].path), from + " → " + to);
  }
  const missing = await fetch(new URL("/page-that-does-not-exist", base));
  assert.equal(missing.status, 404);
});
