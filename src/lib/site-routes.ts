import type { AppRole } from "@/lib/database";

export type RoutePhase = "mvp" | "after-mvp" | "after-chats";
export type RouteOwner = "kural" | "akylbek" | "koishyman";

type SiteRoute = {
  path: string;
  title: string;
  summary: string;
  phase: RoutePhase;
  owner: RouteOwner;
  section: "public" | "account" | "study" | "management" | "progress" | "community";
};

export const siteRoutes = {
  home: { path: "/", title: "ScholarPath", summary: "Вход в ScholarPath.", phase: "mvp", owner: "kural", section: "public" },
  dashboard: { path: "/dashboard", title: "Главная", summary: "Текущий GPA, прогноз и предметы, которым нужно внимание.", phase: "mvp", owner: "akylbek", section: "study" },
  setup: { path: "/setup", title: "Выбор учебного плана", summary: "Группа или самостоятельный выбор предметов.", phase: "mvp", owner: "akylbek", section: "study" },
  subjects: { path: "/subjects", title: "Мои предметы", summary: "Семестры, кредиты и собственные оценки.", phase: "mvp", owner: "akylbek", section: "study" },
  subjectDetails: { path: "/subjects/[subjectId]", title: "Предмет", summary: "Оценка, кредиты и вклад предмета в GPA.", phase: "mvp", owner: "akylbek", section: "study" },
  management: { path: "/management", title: "Управление", summary: "Просмотр каталога и форма предмета.", phase: "mvp", owner: "koishyman", section: "management" },
  login: { path: "/login", title: "Вход", summary: "Вход в учебное пространство.", phase: "mvp", owner: "akylbek", section: "account" },
  register: { path: "/register", title: "Регистрация", summary: "Создание студенческого аккаунта.", phase: "mvp", owner: "akylbek", section: "account" },
  verifyEmail: { path: "/verify-email", title: "Подтверждение email", summary: "Экран подтверждения адреса электронной почты.", phase: "mvp", owner: "akylbek", section: "account" },
  forgotPassword: { path: "/forgot-password", title: "Восстановление доступа", summary: "Запрос восстановления пароля.", phase: "mvp", owner: "akylbek", section: "account" },
  resetPassword: { path: "/reset-password", title: "Новый пароль", summary: "Экран установки нового пароля.", phase: "mvp", owner: "akylbek", section: "account" },
  logout: { path: "/logout", title: "Выход", summary: "Экран завершения сеанса.", phase: "mvp", owner: "akylbek", section: "account" },
  profile: { path: "/profile", title: "Личный кабинет", summary: "Личные и учебные данные пользователя.", phase: "mvp", owner: "akylbek", section: "study" },
  studentProfile: { path: "/students/[userId]", title: "Профиль участника", summary: "Публичный профиль и учебные достижения участника.", phase: "mvp", owner: "akylbek", section: "community" },
  universities: { path: "/management/universities", title: "Университеты", summary: "Каталог университетов и их учебных направлений.", phase: "mvp", owner: "koishyman", section: "management" },
  programs: { path: "/management/programs", title: "Направления", summary: "Направления университетов и их учебные планы.", phase: "mvp", owner: "koishyman", section: "management" },
  groups: { path: "/management/groups", title: "Учебные группы", summary: "Группы, программы и назначенные модераторы.", phase: "mvp", owner: "koishyman", section: "management" },
  semesters: { path: "/management/semesters", title: "Семестры", summary: "Семестры и структура обучения.", phase: "mvp", owner: "koishyman", section: "management" },
  studyPlans: { path: "/management/study-plans", title: "Учебные планы групп", summary: "Связь групп, семестров, предметов и кредитов.", phase: "mvp", owner: "koishyman", section: "management" },
  users: { path: "/management/users", title: "Пользователи и роли", summary: "Назначение модераторов и областей ответственности.", phase: "mvp", owner: "koishyman", section: "management" },
  history: { path: "/management/history", title: "Архив успеваемости", summary: "Результаты, кредиты и GPA за прошлые учебные годы и семестры.", phase: "mvp", owner: "koishyman", section: "management" },
  progress: { path: "/progress", title: "Прогресс", summary: "История успеваемости и личное планирование.", phase: "after-mvp", owner: "akylbek", section: "progress" },
  goals: { path: "/progress/goals", title: "Учебные цели", summary: "Личная цель по результатам обучения.", phase: "after-mvp", owner: "akylbek", section: "progress" },
  simulator: { path: "/progress/simulator", title: "Прогноз успеваемости", summary: "Ожидаемый результат по динамике настоящих недельных баллов.", phase: "after-mvp", owner: "akylbek", section: "progress" },
  chats: { path: "/chats", title: "Чаты", summary: "Общение по группе и предметам.", phase: "after-mvp", owner: "akylbek", section: "community" },
  groupChat: { path: "/chats/group", title: "Чат группы", summary: "Макет общего пространства учебной группы.", phase: "after-mvp", owner: "akylbek", section: "community" },
  subjectChat: { path: "/chats/subject", title: "Чат предмета", summary: "Макет обсуждения учебного предмета.", phase: "after-mvp", owner: "akylbek", section: "community" },
  moderation: { path: "/management/moderation", title: "Модерация", summary: "Жалобы и инструменты модерации общения.", phase: "after-mvp", owner: "koishyman", section: "management" },
  gamification: { path: "/gamification", title: "Геймификация", summary: "Рейтинги GPA, достижения и викторина для двух игроков.", phase: "mvp", owner: "kural", section: "community" },
  competitions: { path: "/competitions", title: "Соревнования", summary: "Добровольные учебные задания и правила участия.", phase: "after-chats", owner: "akylbek", section: "community" },
  challenge: { path: "/competitions/challenge", title: "Учебное задание", summary: "Условия задания и порядок проверки результата.", phase: "after-chats", owner: "akylbek", section: "community" },
  achievements: { path: "/achievements", title: "Достижения", summary: "Личные награды за проверенные учебные результаты.", phase: "after-chats", owner: "akylbek", section: "community" },
  leaderboard: { path: "/leaderboard", title: "Рейтинг", summary: "Добровольный рейтинг по проверенным учебным баллам.", phase: "after-chats", owner: "akylbek", section: "community" },
  competitionManagement: { path: "/management/competitions", title: "Управление соревнованиями", summary: "Правила, период и проверка учебных заданий.", phase: "after-chats", owner: "koishyman", section: "management" },
} as const satisfies Record<string, SiteRoute>;

export type RouteId = keyof typeof siteRoutes;

export function subjectDetailsPath(subjectId: string) {
  return siteRoutes.subjectDetails.path.replace("[subjectId]", encodeURIComponent(subjectId));
}

export function isSubjectDetailsPath(path: string) {
  const prefix = `${siteRoutes.subjects.path}/`;
  return path.startsWith(prefix) && /^[^/]+$/.test(path.slice(prefix.length));
}

export const phaseLabels: Record<RoutePhase, string> = {
  mvp: "MVP",
  "after-mvp": "После MVP",
  "after-chats": "После чатов",
};

export const workspacePrimaryRoutes = ["dashboard", "profile", "subjects", "gamification"] as const;
export const catalogRoutes = ["universities", "programs", "groups", "semesters", "studyPlans", "users", "history"] as const;

export const redirectRoutes = {
  home: "login",
  setup: "subjects",
  competitions: "gamification",
  challenge: "gamification",
  achievements: "gamification",
  leaderboard: "gamification",
} as const satisfies Partial<Record<RouteId, RouteId>>;

const staffOnlyRoutes = ["management", "universities", "programs", "groups", "semesters", "studyPlans", "moderation", "competitionManagement"] as const;

export function canOpenWorkspaceRoute(path: string, role: AppRole) {
  if (path === siteRoutes.users.path) return role === "admin";
  return role !== "student" || !staffOnlyRoutes.some((id) => siteRoutes[id].path === path);
}

export function resolveWorkspaceView(path: string, role: AppRole, profileComplete: boolean) {
  if (!canOpenWorkspaceRoute(path, role)) return "forbidden";
  const personalPage = isSubjectDetailsPath(path) || [
    siteRoutes.dashboard.path, siteRoutes.profile.path, siteRoutes.setup.path,
    siteRoutes.subjects.path, siteRoutes.progress.path, siteRoutes.goals.path, siteRoutes.simulator.path,
  ].some((route) => route === path);
  if (!personalPage) return "page";
  if (!profileComplete && path !== siteRoutes.profile.path) return "onboarding";
  return "study";
}
