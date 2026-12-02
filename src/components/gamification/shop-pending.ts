export type PendingPurchase = {
  userId: string;
  itemId: string;
  requestId: string;
  expectedPrice: number;
};

const prefix = "scholarpath:shop-pending:";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const storageError = "Не удалось подготовить покупку в браузере. Разрешите сохранение данных сайта и повторите. Coin не списаны.";

export class ShopPendingError extends Error {
  constructor(message: string) { super(message); this.name = "ShopPendingError"; }
}

export function pendingPurchasePrefix(userId: string) {
  return prefix + encodeURIComponent(userId) + ":";
}

// Храним только намерение покупки. Баланс и инвентарь всегда приходят из БД.
export function readPendingPurchases(userId: string): PendingPurchase[] {
  const records: PendingPurchase[] = [];
  const accountPrefix = pendingPurchasePrefix(userId);
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (!key?.startsWith(accountPrefix)) continue;
      const value = JSON.parse(localStorage.getItem(key) ?? "null") as PendingPurchase | null;
      if (!value || value.userId !== userId || typeof value.requestId !== "string" || !uuid.test(value.requestId) ||
        typeof value.itemId !== "string" || !value.itemId ||
        !Number.isSafeInteger(value.expectedPrice) || value.expectedPrice <= 0 ||
        key !== accountPrefix + value.requestId) {
        throw new ShopPendingError("Не удалось восстановить незавершённую покупку. Покупки приостановлены: сначала нужно проверить её результат.");
      }
      records.push(value);
    }
  } catch (error) {
    if (error instanceof ShopPendingError) throw error;
    throw new ShopPendingError("Не удалось восстановить незавершённую покупку. Разрешите сохранение данных сайта в браузере и повторите проверку.");
  }
  return records.sort((left, right) => left.requestId.localeCompare(right.requestId));
}

export function rememberPurchase(purchase: PendingPurchase) {
  const key = pendingPurchasePrefix(purchase.userId) + purchase.requestId;
  const value = JSON.stringify(purchase);
  try {
    const existing = localStorage.getItem(key);
    if (existing && existing !== value) throw new ShopPendingError(storageError);
    localStorage.setItem(key, value);
    if (localStorage.getItem(key) !== value) throw new ShopPendingError(storageError);
  } catch { throw new ShopPendingError(storageError); }
}

export function forgetPurchase(purchase: PendingPurchase) {
  // Другую попытку и ключи других аккаунтов не удаляем.
  const key = pendingPurchasePrefix(purchase.userId) + purchase.requestId;
  const existing = localStorage.getItem(key);
  if (existing === null) return;
  if (existing !== JSON.stringify(purchase)) throw new ShopPendingError("Данные незавершённой покупки изменились. Обновите страницу для проверки результата.");
  localStorage.removeItem(key);
}
