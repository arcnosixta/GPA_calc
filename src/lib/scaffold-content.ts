import type { RouteId } from "@/lib/site-routes";

type ScaffoldContent = {
  panelTitle: string;
  paragraphs: string[];
  empty: { title: string; description: string };
  links: RouteId[];
};

export const scaffoldContent = {
  chats: {
    panelTitle: "Учебные сообщества",
    paragraphs: ["Общение по группам и предметам находится в разработке."],
    empty: { title: "Чаты пока недоступны", description: "После подключения здесь появятся каналы вашей группы и предметов." },
    links: ["groupChat", "subjectChat", "profile"],
  },
  groupChat: {
    panelTitle: "Чат группы",
    paragraphs: ["Отправка сообщений пока не подключена."],
    empty: { title: "Чат группы в разработке", description: "Здесь появится общение участников вашей учебной группы." },
    links: ["chats", "subjectChat", "profile"],
  },
  subjectChat: {
    panelTitle: "Чат предмета",
    paragraphs: ["Обсуждения предметов пока не подключены."],
    empty: { title: "Чат предмета в разработке", description: "Здесь появятся вопросы и сообщения участников предмета." },
    links: ["chats", "groupChat", "subjects"],
  },
  moderation: {
    panelTitle: "Жалобы и модерация",
    paragraphs: ["Рассмотрение обращений будет доступно после подключения учебных чатов."],
    empty: { title: "Модерация чатов в разработке", description: "Здесь появятся обращения участников назначенных групп." },
    links: ["chats", "groups", "competitionManagement", "management"],
  },
  competitionManagement: {
    panelTitle: "Управление соревнованиями",
    paragraphs: ["Создание и публикация соревнований пока не подключены."],
    empty: { title: "Раздел в разработке", description: "Доступные учебные задания и рейтинги находятся в разделе геймификации." },
    links: ["gamification", "moderation", "management"],
  },
} satisfies Record<string, ScaffoldContent>;

export type WorkspaceScaffoldId = keyof typeof scaffoldContent;
