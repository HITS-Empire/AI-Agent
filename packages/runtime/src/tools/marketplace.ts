import type { Tool } from "@burmalda/core";
import {
  searchAll,
  searchIndexedProducts,
  type MarketplaceAdapter,
  type MarketplaceId,
  type ProductOffer,
  type ProductQuery,
} from "@burmalda/integrations";

interface MarketplaceArgs {
  query: string;
  marketplaces?: MarketplaceId[];
  price_min?: number;
  price_max?: number;
  sort?: ProductQuery["sort"];
  limit?: number;
}

export interface MarketplaceToolOptions {
  /** Кэш результатов, чтобы не долбить площадки одинаковыми запросами. */
  cacheTtlMs?: number;
  now?: () => number;
  searchIndexed?: typeof searchIndexedProducts;
}

/**
 * Инструмент marketplace_search: параллельный поиск по доступным адаптерам.
 * Возвращает компактный JSON: модель сама отбирает и сравнивает (см. skills/marketplace-search).
 */
export function marketplaceSearchTool(
  adapters: MarketplaceAdapter[],
  options: MarketplaceToolOptions = {},
): Tool<MarketplaceArgs> {
  const ttl = options.cacheTtlMs ?? 15 * 60_000;
  const now = options.now ?? Date.now;
  const searchIndexed = options.searchIndexed ?? searchIndexedProducts;
  const cache = new Map<string, { at: number; value: string }>();
  const ids = adapters.map((a) => a.id);

  return {
    name: "marketplace_search",
    description:
      `Поиск товаров на маркетплейсах без входа в аккаунт. Доступны: ${ids.join(", ") || "нет"}. ` +
      "Возвращает карточки: площадка, название, цена в рублях, старая цена, рейтинг, отзывы, ссылка, время снятия цены, " +
      "и список недоступных площадок, для которых может вернуть ссылки из поискового индекса без подтверждённых цен и наличия.",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Короткий поисковый запрос на русском",
        },
        marketplaces: {
          type: "array",
          items: { type: "string", enum: ids },
          description: "Площадки; по умолчанию все доступные",
        },
        price_min: { type: "number", description: "Минимальная цена, ₽" },
        price_max: { type: "number", description: "Максимальная цена, ₽" },
        sort: {
          type: "string",
          enum: ["relevance", "price_asc", "price_desc", "rating"],
        },
        limit: {
          type: "number",
          description: "Карточек с каждой площадки, до 10",
        },
      },
      required: ["query"],
    },
    async execute(args, ctx) {
      const selected = adapters.filter(
        (a) => !args.marketplaces?.length || args.marketplaces.includes(a.id),
      );
      if (selected.length === 0) return "Нет доступных площадок для поиска.";
      const query: ProductQuery = {
        text: args.query,
        ...(args.price_min !== undefined ? { priceMin: args.price_min } : {}),
        ...(args.price_max !== undefined ? { priceMax: args.price_max } : {}),
        ...(args.sort ? { sort: args.sort } : {}),
        limit: Math.min(Math.max(Math.trunc(args.limit ?? 6), 1), 10),
      };
      const key = JSON.stringify([selected.map((a) => a.id), query]);
      const hit = cache.get(key);
      if (hit && now() - hit.at < ttl) return hit.value;

      const { offers, failed } = await searchAll(selected, query, ctx.signal);
      ctx.signal?.throwIfAborted();
      const indexed = await Promise.allSettled(
        failed.map(({ marketplace }) =>
          searchIndexed({
            baseUrl: process.env.SEARXNG_URL?.trim() || "http://127.0.0.1:8080",
            marketplace,
            query: query.text,
            limit: Math.min(query.limit ?? 3, 3),
            signal: ctx.signal,
          }),
        ),
      );
      ctx.signal?.throwIfAborted();
      const indexedLinks = indexed.flatMap((result) =>
        result.status === "fulfilled" ? result.value : [],
      );
      const value = JSON.stringify({
        offers: offers.map(compact),
        unavailable: failed,
        ...(indexedLinks.length > 0
          ? {
              indexed_links: indexedLinks,
              note: "Ссылки из поискового индекса. Текущие цены, наличие и соответствие бюджету нужно проверить на площадке.",
            }
          : offers.length === 0 && failed.length > 0
            ? {
                note: "Ни одна площадка не отдала результаты. Скажи владельцу, какие недоступны и почему; защиту не обходи.",
              }
            : {}),
      });
      if (offers.length > 0 || indexedLinks.length > 0)
        cache.set(key, { at: now(), value });
      return value;
    },
  };
}

function compact(offer: ProductOffer): Record<string, unknown> {
  return {
    marketplace: offer.marketplace,
    title: offer.title,
    price: offer.price,
    oldPrice: offer.oldPrice,
    rating: offer.rating,
    reviews: offer.reviews,
    url: offer.url,
    fetchedAt: offer.fetchedAt,
  };
}
