// Only these local styles can be selected by an asset_key from the database.
// Prices and ownership always come from shop_home(), never from this registry.
export type CosmeticKind = "avatar_frame" | "gif_avatar_permission" | "profile_board" | "profile_chart" | "banner_permission";
export type CosmeticAsset = {
  kind: CosmeticKind;
  label: string;
  frameClassName?: string;
  boardClassName?: string;
  chart?: "line" | "bars" | "summary";
};

export const cosmeticAssets = {
  frame_mono: { kind: "avatar_frame", label: "Контур", frameClassName: "rounded-full border-2 border-zinc-900 p-1" },
  frame_silver: { kind: "avatar_frame", label: "Серебро", frameClassName: "rounded-full border-4 border-double border-zinc-400 bg-zinc-100 p-1" },
  frame_ruby: { kind: "avatar_frame", label: "Рубин", frameClassName: "rounded-full border-4 border-rose-800 bg-rose-50 p-1" },
  banner_permission: { kind: "banner_permission", label: "Свой баннер" },
  chart_line: { kind: "profile_chart", label: "Линия прогресса", chart: "line" },
  chart_bars: { kind: "profile_chart", label: "Недельные столбцы", chart: "bars" },
  chart_summary: { kind: "profile_chart", label: "Сводка недели", chart: "summary" },
  gif_avatar_permission: { kind: "gif_avatar_permission", label: "GIF-аватар" },
  board_grid: { kind: "profile_board", label: "Клетка", boardClassName: "rounded-xl border border-zinc-300 bg-zinc-50 text-zinc-900" },
  board_paper: { kind: "profile_board", label: "Бумага", boardClassName: "rounded-xl border border-stone-300 bg-stone-100 text-stone-900" },
  board_notebook: { kind: "profile_board", label: "Тетрадь", boardClassName: "rounded-xl border border-zinc-300 bg-stone-50 text-zinc-900 [&>div]:border-b [&>div]:border-zinc-200" },
  board_graphite: { kind: "profile_board", label: "Графит", boardClassName: "rounded-xl border border-zinc-700 bg-zinc-900 text-zinc-50 [&>div]:border-b [&>div]:border-zinc-700" },
  board_aurora: { kind: "profile_board", label: "Сияние", boardClassName: "rounded-xl border border-teal-200 bg-teal-50 text-teal-950 [&>div]:border-b [&>div]:border-teal-200" },
} as const satisfies Record<string, CosmeticAsset>;

export type CosmeticAssetKey = keyof typeof cosmeticAssets;

export function getCosmeticAsset(key: string): CosmeticAsset | undefined {
  if (!Object.hasOwn(cosmeticAssets, key)) return undefined;
  return cosmeticAssets[key as CosmeticAssetKey];
}

export const cosmeticCategories: readonly { kind: CosmeticKind; label: string }[] = [
  { kind: "avatar_frame", label: "Рамки" },
  { kind: "gif_avatar_permission", label: "GIF-аватар" },
  { kind: "profile_board", label: "Доски" },
  { kind: "profile_chart", label: "Диаграммы" },
  { kind: "banner_permission", label: "Баннер" },
];
