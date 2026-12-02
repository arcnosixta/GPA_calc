"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  isDefiniteShopFailure, isShopPriceChanged, purchaseCosmetic, readShop, readShopAccount,
  shopErrorMessage, type CosmeticItem, type ShopState,
} from "@/lib/data/economy";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { forgetPurchase, pendingPurchasePrefix, readPendingPurchases, rememberPurchase, ShopPendingError, type PendingPurchase } from "./shop-pending";

function errorMessage(error: unknown) {
  return error instanceof ShopPendingError ? error.message : shopErrorMessage(error);
}

export function useShop(userId: string, active: boolean, walletRevision: number, onPurchaseConfirmed?: () => void) {
  const [state, setState] = useState<ShopState | null>(null);
  const [busy, setBusy] = useState(false);
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState<PendingPurchase | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const mounted = useRef(false);
  const operation = useRef<AbortController | null>(null);

  const verifyAccount = useCallback(async (signal: AbortSignal) => {
    if (await readShopAccount(signal) !== userId) {
      if (mounted.current && !signal.aborted) { setState(null); setMessage(""); }
      throw new Error("SHOP_ACCOUNT_CHANGED");
    }
  }, [userId]);

  const performPurchase = useCallback(async (intent: PendingPurchase, signal: AbortSignal) => {
    try {
      const result = await purchaseCosmetic(intent.itemId, intent.requestId, intent.expectedPrice, signal, userId);
      if (signal.aborted || !mounted.current) return;
      forgetPurchase(intent);
      setState(result.state);
      onPurchaseConfirmed?.();
      setPending(null);
      setMessage(result.status === "purchased" ? "Покупка подтверждена. Предмет добавлен в ваш инвентарь." :
        "Покупка проверена. Предмет уже есть в вашем инвентаре; повторного списания нет.");
    } catch (cause) {
      if (signal.aborted || !mounted.current) return;
      if (isDefiniteShopFailure(cause)) {
        forgetPurchase(intent);
        setPending(null);
        if (isShopPriceChanged(cause)) {
          setMessage("Цена изменилась. После обновления каталога выберите товар и подтвердите новую цену.");
        } else setError(shopErrorMessage(cause));
      } else {
        setPending(intent);
        throw cause;
      }
    }
  }, [onPurchaseConfirmed, userId]);

  // При восстановлении повторяется тот же ключ. Новый запрос не заменяет неизвестный результат.
  const refresh = useCallback(async () => {
    if (operation.current || !mounted.current) return;
    const abort = new AbortController();
    operation.current = abort;
    const timeout = setTimeout(() => abort.abort(), 20000);
    setBusy(true); setReady(false); setError("");
    try {
      await verifyAccount(abort.signal);
      const unfinished = readPendingPurchases(userId);
      for (const intent of unfinished) {
        if (abort.signal.aborted) return;
        setPending(intent);
        await performPurchase(intent, abort.signal);
      }
      if (abort.signal.aborted) return;
      const confirmed = await readShop(abort.signal);
      await verifyAccount(abort.signal);
      if (mounted.current && !abort.signal.aborted) {
        setState(confirmed); setPending(null); setReady(true);
      }
    } catch (cause) {
      if (mounted.current && !abort.signal.aborted) setError(errorMessage(cause));
    } finally {
      clearTimeout(timeout);
      if (operation.current === abort) operation.current = null;
      if (mounted.current) {
        setBusy(false);
        if (abort.signal.aborted) setError("Ответ не получен. Проверьте результат покупки ещё раз. Повторная проверка не спишет coin повторно.");
      }
    }
  }, [performPurchase, userId, verifyAccount]);

  const buy = useCallback(async (item: CosmeticItem) => {
    if (operation.current || !mounted.current || !ready) return;
    const abort = new AbortController();
    operation.current = abort;
    const timeout = setTimeout(() => abort.abort(), 20000);
    setBusy(true); setReady(false); setError(""); setMessage("");
    try {
      await verifyAccount(abort.signal);
      if (abort.signal.aborted || !mounted.current) return;
      const unfinished = readPendingPurchases(userId);
      if (unfinished.length) {
        setPending(unfinished[0]);
        throw new ShopPendingError("Сначала проверьте результат незавершённой покупки.");
      }
      const intent = { userId, itemId: item.id, requestId: crypto.randomUUID(), expectedPrice: item.price_coins };
      rememberPurchase(intent);
      setPending(intent);
      await performPurchase(intent, abort.signal);
      if (abort.signal.aborted) return;
      const confirmed = await readShop(abort.signal);
      await verifyAccount(abort.signal);
      if (mounted.current && !abort.signal.aborted) { setState(confirmed); setReady(true); }
    } catch (cause) {
      if (mounted.current && !abort.signal.aborted) setError(errorMessage(cause));
    } finally {
      clearTimeout(timeout);
      if (operation.current === abort) operation.current = null;
      if (mounted.current) {
        setBusy(false);
        if (abort.signal.aborted) setError("Ответ не получен. Проверьте результат покупки ещё раз. Повторная проверка не спишет coin повторно.");
      }
    }
  }, [performPurchase, ready, userId, verifyAccount]);

  useEffect(() => {
    mounted.current = true;
    const subscription = createBrowserSupabaseClient().auth.onAuthStateChange((_event, session) => {
      if (session?.user.id !== userId) {
        operation.current?.abort();
        setState(null); setReady(false); setMessage("");
        setError("Аккаунт изменился. Откройте магазин заново для текущего пользователя.");
      }
    }).data.subscription;
    return () => { mounted.current = false; operation.current?.abort(); subscription.unsubscribe(); };
  }, [userId]);

  useEffect(() => {
    if (!active) return;
    const timer = setTimeout(() => { void refresh(); }, 0);
    const onFocus = () => { if (!document.hidden) void refresh(); };
    const onStorage = (event: StorageEvent) => {
      if (event.key?.startsWith(pendingPurchasePrefix(userId))) void refresh();
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("storage", onStorage);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("storage", onStorage);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [active, refresh, userId, walletRevision]);

  return { state, busy, ready, pending, error, message, refresh, buy };
}
