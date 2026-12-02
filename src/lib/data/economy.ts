import type { SupabaseClient } from "@supabase/supabase-js";
import type { Database, Json } from "@/lib/database.types";
import { getCosmeticAsset, type CosmeticKind } from "@/lib/cosmetics";
import { createBrowserSupabaseClient } from "@/lib/supabase/client";
import { dataErrorMessage, SessionExpiredError } from "./errors";
import { readAccount } from "./profile";

export type { CosmeticKind } from "@/lib/cosmetics";
export type CosmeticItem = {
  id: string; kind: CosmeticKind; title: string; description: string;
  price_coins: number; asset_key: string; is_active: boolean;
};
export type ShopState = {
  is_admin?: boolean;
  wallet: { coins: number; xp: number };
  items: CosmeticItem[];
  owned_item_ids: string[];
};
export type PurchaseResult = {
  status: "purchased" | "already_owned" | "replayed";
  receipt: { id: string; item_id: string; price_coins: number; purchased_at: string };
  state: ShopState;
};

// The shared generated file is owned by Kural. This local RPC contract can be
// removed once he regenerates Database from the applied shop migration.
type EconomyDatabase = Database & {
  public: Database["public"] & {
    Functions: Database["public"]["Functions"] & {
      shop_home: { Args: Record<string, never>; Returns: Json };
      shop_purchase: { Args: { p_item_id: string; p_request_id: string; p_expected_price_coins: number }; Returns: Json };
    };
  };
};
function shopClient() {
  return createBrowserSupabaseClient() as SupabaseClient<EconomyDatabase>;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
function item(value: unknown): value is CosmeticItem {
  if (!record(value) || typeof value.asset_key !== "string") return false;
  const asset = getCosmeticAsset(value.asset_key);
  return typeof value.id === "string" && value.id.length > 0 &&
    typeof value.title === "string" && typeof value.description === "string" &&
    integer(value.price_coins) && value.price_coins > 0 && typeof value.is_active === "boolean" &&
    asset !== undefined && asset.kind === value.kind;
}
export function parseShopState(value: unknown): ShopState {
  if (!record(value) || !record(value.wallet) || !integer(value.wallet.coins) || !integer(value.wallet.xp) ||
    (value.is_admin !== undefined && typeof value.is_admin !== "boolean") ||
    !Array.isArray(value.items) || !value.items.every(item) ||
    !Array.isArray(value.owned_item_ids) || !value.owned_item_ids.every((id) => typeof id === "string")) {
    throw new Error("SHOP_INVALID_RESPONSE");
  }
  const ids = value.items.map((entry) => entry.id);
  const owned = value.owned_item_ids;
  if (new Set(ids).size !== ids.length || new Set(owned).size !== owned.length ||
    owned.some((id) => !ids.includes(id)) ||
    value.items.some((entry) => !entry.is_active && !owned.includes(entry.id))) {
    throw new Error("SHOP_INVALID_RESPONSE");
  }
  return value as ShopState;
}
function parsePurchase(value: unknown, itemId: string): PurchaseResult {
  if (!record(value) || typeof value.status !== "string" || !["purchased", "already_owned", "replayed"].includes(value.status) ||
    !record(value.receipt) || typeof value.receipt.id !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value.receipt.id) || value.receipt.item_id !== itemId ||
    !integer(value.receipt.price_coins) || value.receipt.price_coins < 1 ||
    typeof value.receipt.purchased_at !== "string" || !Number.isFinite(Date.parse(value.receipt.purchased_at))) {
    throw new Error("SHOP_INVALID_RESPONSE");
  }
  const state = parseShopState(value.state);
  if (!state.owned_item_ids.includes(itemId)) throw new Error("SHOP_INVALID_RESPONSE");
  return { status: value.status, receipt: value.receipt, state } as PurchaseResult;
}

export async function readShopAccount(signal?: AbortSignal) {
  const account = await readAccount(signal);
  if (!account) throw new SessionExpiredError();
  return account.user.id;
}
async function verifiedAccessToken(client: ReturnType<typeof shopClient>, expectedUserId: string) {
  const session = await client.auth.getSession();
  if (session.error) throw session.error;
  const accessToken = session.data.session?.access_token;
  if (!accessToken) throw new SessionExpiredError();
  const verified = await client.auth.getUser(accessToken);
  if (verified.error) throw verified.error;
  if (verified.data.user?.id !== expectedUserId) throw new Error("SHOP_ACCOUNT_CHANGED");
  return accessToken;
}
export async function readShop(signal?: AbortSignal, expectedUserId?: string): Promise<ShopState> {
  const client = shopClient();
  const accessToken = expectedUserId ? await verifiedAccessToken(client, expectedUserId) : undefined;
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  let request = client.rpc("shop_home");
  if (accessToken) request = request.setHeader("Authorization", `Bearer ${accessToken}`);
  if (signal) request = request.abortSignal(signal);
  const result = await request;
  if (result.error) throw result.error;
  return parseShopState(result.data);
}
export async function purchaseCosmetic(itemId: string, requestId: string, expectedPrice: number, signal?: AbortSignal, expectedUserId?: string): Promise<PurchaseResult> {
  if (!itemId.trim() || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(requestId) || !integer(expectedPrice) || expectedPrice < 1) {
    throw new Error("SHOP_INVALID_REQUEST");
  }
  const client = shopClient();
  let accessToken: string | undefined;
  if (expectedUserId) {
    // Pin this request to the verified session, even if another tab signs in
    // with a different account while the network request is being prepared.
    accessToken = await verifiedAccessToken(client, expectedUserId);
  }
  if (signal?.aborted) throw new DOMException("Aborted", "AbortError");
  let request = client.rpc("shop_purchase", {
    p_item_id: itemId, p_request_id: requestId, p_expected_price_coins: expectedPrice,
  });
  if (accessToken) request = request.setHeader("Authorization", `Bearer ${accessToken}`);
  if (signal) request = request.abortSignal(signal);
  const result = await request;
  if (result.error) throw result.error;
  return parsePurchase(result.data, itemId);
}

function errorMessage(error: unknown) {
  return record(error) && typeof error.message === "string" ? error.message : "";
}
export function isShopPriceChanged(error: unknown) { return errorMessage(error) === "SHOP_PRICE_CHANGED"; }
export function isDefiniteShopFailure(error: unknown) {
  // Network/timeout/invalid JSON may hide a committed purchase. Keep its key.
  return ["SHOP_PRICE_CHANGED", "SHOP_INSUFFICIENT_COINS", "SHOP_ITEM_UNAVAILABLE", "SHOP_ITEM_NOT_FOUND",
    "SHOP_REQUEST_CONFLICT", "SHOP_INVALID_REQUEST"].includes(errorMessage(error));
}
export function shopErrorMessage(error: unknown): string {
  const messages: Record<string, string> = {
    SHOP_PRICE_CHANGED: "Цена изменилась. Проверьте новую цену и подтвердите покупку ещё раз.",
    SHOP_INSUFFICIENT_COINS: "Недостаточно coin. Их можно заработать в онлайн-дуэли.",
    SHOP_ITEM_UNAVAILABLE: "Товар снят с продажи. Уже купленные предметы остаются у вас.",
    SHOP_ITEM_NOT_FOUND: "Товар не найден. Обновите магазин.",
    SHOP_REQUEST_CONFLICT: "Этот запрос относится к другой покупке. Обновите магазин.",
    SHOP_INVALID_REQUEST: "Не удалось проверить параметры покупки. Обновите магазин.",
    SHOP_ACCOUNT_CHANGED: "Аккаунт изменился. Обновите страницу перед покупкой.",
    SHOP_INVALID_RESPONSE: "Не удалось подтвердить ответ магазина. Повторите проверку покупки.",
  };
  const message = errorMessage(error);
  if (messages[message]) return messages[message];
  if (record(error) && ["PGRST202", "42883"].includes(String(error.code))) return "Магазин ещё не подключён к этой базе данных. Попробуйте позже.";
  return dataErrorMessage(error);
}
