"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { Badge, Button, Card, EmptyState, buttonStyles } from "@/components/ui";
import { cosmeticCategories, getCosmeticAsset } from "@/lib/cosmetics";
import type { CosmeticItem } from "@/lib/data/economy";
import { useShop } from "./use-shop";

export function ShopPanel({ userId, active, walletRevision, onPurchaseConfirmed }: {
  userId: string; active: boolean; walletRevision: number; onPurchaseConfirmed?: () => void;
}) {
  const shop = useShop(userId, active, walletRevision, onPurchaseConfirmed);
  const [selected, setSelected] = useState<CosmeticItem | null>(null);
  const confirmation = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (selected) confirmation.current?.focus();
  }, [selected]);

  function closeConfirmation() {
    setSelected(null);
    if (!selected) return;
    requestAnimationFrame(() => {
      const shopTab = document.getElementById("gamification-tab-shop");
      if (shopTab?.getAttribute("aria-selected") !== "true") return;
      const button = trigger.current;
      if (button?.isConnected && !button.disabled && button.getClientRects().length) button.focus();
      else shopTab.focus();
    });
  }

  return <section aria-labelledby="shop-title" className="min-w-0 space-y-6">
    <div className="flex flex-wrap items-start justify-between gap-4">
      <div className="min-w-0">
        <h2 id="shop-title" className="text-2xl font-semibold tracking-tight">Магазин</h2>
        <p className="mt-2 max-w-2xl text-sm leading-6 text-muted">Оформление профиля за coin, заработанные в дуэлях. Каждый предмет покупается один раз и остаётся у вас.</p>
      </div>
      <Button variant="secondary" disabled={shop.busy} onClick={() => { closeConfirmation(); void shop.refresh(); }}>
        {shop.busy ? "Проверяем…" : shop.pending ? "Проверить результат покупки" : "Обновить магазин"}
      </Button>
    </div>

    {shop.state && <Card className="flex flex-wrap items-center justify-between gap-4">
      <div><p className="text-sm text-muted">Ваш баланс</p><p className="mt-2 text-3xl font-semibold tabular-nums">{shop.state.wallet.coins} coin</p></div>
      <div className="text-sm leading-6"><p>В инвентаре: {shop.state.owned_item_ids.length}</p><p className="text-muted">{shop.state.is_admin ? "Администратору всё оформление доступно сразу." : "Покупка не расходует XP."}</p></div>
    </Card>}
    {shop.message && <p role="status" className="rounded-xl border border-border bg-surface-muted p-4 text-sm leading-6">{shop.message}</p>}
    {shop.error && <p role="alert" className="rounded-xl border border-border p-4 text-sm leading-6">{shop.error}</p>}
    {shop.pending && <p role="status" className="text-sm leading-6 text-muted">Проверяем незавершённую покупку. До получения результата новые покупки недоступны. Повторная проверка не спишет coin ещё раз.</p>}
    {!shop.state && !shop.error && <p role="status" className="text-sm text-muted">Загружаем товары и ваш инвентарь…</p>}

    {selected && <div ref={confirmation} tabIndex={-1} role="dialog" aria-modal="false" aria-labelledby="purchase-title"
      aria-describedby="purchase-description" className="space-y-4 rounded-xl border border-border bg-surface p-5 sm:p-6"
      onKeyDown={(event) => { if (event.key === "Escape") closeConfirmation(); }}>
      <h3 id="purchase-title" className="text-lg font-semibold">Подтвердите покупку</h3>
      <p id="purchase-description" className="text-sm leading-6">{selected.title} — <strong>{selected.price_coins} coin</strong>. Это постоянный предмет. Оформление можно будет выбрать в профиле.</p>
      <div className="flex flex-wrap gap-3">
        <Button disabled={shop.busy || !shop.ready} onClick={() => { closeConfirmation(); void shop.buy(selected); }}>Купить за {selected.price_coins} coin</Button>
        <Button variant="secondary" onClick={closeConfirmation}>Отмена</Button>
      </div>
    </div>}

    {shop.state?.items.length === 0 && <EmptyState title="Товаров пока нет" description="Когда в каталоге появится оформление, оно будет доступно здесь. Ваш баланс сохранён." />}
    {shop.state && cosmeticCategories.map((category) => {
      const items = shop.state!.items.filter((item) => item.kind === category.kind);
      if (!items.length) return null;
      return <section key={category.kind} aria-labelledby={`shop-${category.kind}`} className="space-y-4">
        <h3 id={`shop-${category.kind}`} className="text-lg font-semibold">{category.label}</h3>
        <div className="grid min-w-0 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {items.map((item) => {
            const owned = shop.state!.owned_item_ids.includes(item.id);
            const affordable = shop.state!.wallet.coins >= item.price_coins;
            const asset = getCosmeticAsset(item.asset_key);
            return <Card key={item.id} className="flex min-w-0 flex-col gap-4">
              <CosmeticPreview item={item} />
              <div className="space-y-2">
                <div className="flex flex-wrap items-center gap-2"><h4 className="break-words font-semibold">{item.title}</h4>{owned && <Badge>{shop.state!.is_admin ? "Доступно" : "Куплено"}</Badge>}</div>
                <p className="break-words text-sm leading-6 text-muted">{item.description}</p>
                {!item.is_active && <p className="text-xs leading-5 text-muted">Снят с продажи. Ваше оформление остаётся доступным.</p>}
              </div>
              <div className="mt-auto space-y-3">
                <p className="font-semibold tabular-nums">{shop.state!.is_admin ? "Доступно администратору" : `${item.price_coins} coin`}</p>
                {owned ? <Link href="/profile" className={buttonStyles("secondary") + " w-full whitespace-normal text-center"}>Применить в профиле</Link> :
                  <Button className="w-full whitespace-normal" disabled={!item.is_active || !affordable || !asset || shop.busy || !shop.ready || Boolean(selected)}
                    aria-label={`Купить ${item.title} за ${item.price_coins} coin`}
                    onClick={(event) => { trigger.current = event.currentTarget; setSelected(item); }}>
                    {!item.is_active ? "Недоступно" : !affordable ? "Недостаточно coin" : "Купить"}
                  </Button>}
              </div>
            </Card>;
          })}
        </div>
      </section>;
    })}
    <p className="text-xs leading-5 text-muted">Переход в профиль не применяет предмет автоматически. Настройки оформления сохраняются отдельно в редакторе профиля.</p>
  </section>;
}

function CosmeticPreview({ item }: { item: CosmeticItem }) {
  const asset = getCosmeticAsset(item.asset_key);
  if (!asset || asset.kind !== item.kind) return <div className="rounded-xl border border-border p-6 text-sm text-muted">Предпросмотр недоступен</div>;
  if (item.kind === "avatar_frame") return <div className="flex min-h-32 items-center justify-center rounded-lg bg-surface-muted p-5" role="img" aria-label={`Предпросмотр: ${item.title}`}>
    <div className={`flex size-20 items-center justify-center rounded-full bg-white text-xl font-semibold text-zinc-900 ${asset.frameClassName ?? ""}`}>НК</div>
  </div>;
  if (item.kind === "profile_board") return <div role="img" aria-label={`Предпросмотр: ${item.title}`} className={`min-h-32 rounded-lg border p-4 ${asset.boardClassName ?? ""}`}>
    <p className="text-sm font-semibold">Мой профиль</p>
    <div className="mt-3 grid grid-cols-2 gap-2"><div className="rounded-lg border border-current p-2 text-xs opacity-70">Предметы</div><div className="rounded-lg border border-current p-2 text-xs opacity-70">Прогресс</div></div>
  </div>;
  if (item.kind === "profile_chart") return <div role="img" aria-label={`Пример оформления: ${item.title}`} className="flex min-h-32 items-center justify-center rounded-lg border border-border bg-surface-muted p-4">
    {asset.chart === "summary" ? <div className="space-y-1 text-center"><p className="text-xs text-muted">GPA выбранной недели</p><p className="text-3xl font-semibold">—</p></div> : <svg viewBox="0 0 200 80" className="h-20 w-full max-w-52" aria-hidden="true">
      <path d="M5 70H195" stroke="currentColor" opacity=".2" />
      {asset.chart === "bars" ? [42,35,50,44,60,67,62,70].map((height,index) => <rect key={index} x={index*23+8} y={75-height} width="14" height={height} rx="2" fill="currentColor" opacity=".7" />)
        : <path d="M8 50L32 53L56 39L80 42L104 28L128 22L152 26L184 12" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />}
    </svg>}
  </div>;
  if (item.kind === "banner_permission") return <div role="img" aria-label="Собственное фото в верхнем баннере профиля" className="relative flex min-h-32 items-center justify-center rounded-lg border border-border bg-zinc-200 p-4 text-zinc-600">
    <span className="text-sm font-medium">Ваше фото</span><span className="absolute bottom-3 left-3 flex size-10 items-center justify-center rounded-full border-2 border-white bg-zinc-800 text-xs text-white">НК</span>
  </div>;
  return <div role="img" aria-label="Разрешение использовать GIF-аватар" className="flex min-h-32 items-center justify-center rounded-lg bg-surface-muted p-5">
    <span className="rounded-full border-2 border-zinc-700 px-5 py-6 font-semibold">GIF</span>
  </div>;
}
