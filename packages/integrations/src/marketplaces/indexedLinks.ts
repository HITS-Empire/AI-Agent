import { searchWeb, type SearchHit } from "../search/searxng";
import type { MarketplaceId } from "./types";

const stores = {
  yandex_market: {
    host: "market.yandex.ru",
    product: /^\/(?:card\/[^/]+|product--[^/]+)\/(\d+)\/?$/,
  },
  ozon: {
    host: "www.ozon.ru",
    product: /^\/product\/(?:[^/]+-)?(\d+)\/?$/,
  },
  wildberries: {
    host: "www.wildberries.ru",
    product: /^\/catalog\/(\d+)\/detail\.aspx$/,
  },
} satisfies Record<MarketplaceId, { host: string; product: RegExp }>;

/** Ищет ссылки на карточки в поисковом индексе, цены и наличие нужно сверять на площадке */
export async function searchIndexedProducts(options: {
  baseUrl: string;
  marketplace: MarketplaceId;
  query: string;
  limit: number;
  signal?: AbortSignal;
  search?: (options: Parameters<typeof searchWeb>[0]) => Promise<SearchHit[]>;
}): Promise<Array<{ marketplace: MarketplaceId; title: string; url: string }>> {
  const {
    baseUrl,
    marketplace,
    query,
    limit,
    signal,
    search = searchWeb,
  } = options;
  const { host, product } = stores[marketplace];
  const domain = host.replace(/^www\./, "");
  const hits = await search({
    baseUrl,
    query: `site:${domain} ${query}`,
    limit: limit * 5,
    signal,
  });
  const seen = new Set<string>();
  const links: Array<{
    marketplace: MarketplaceId;
    title: string;
    url: string;
  }> = [];
  for (const hit of hits) {
    const url = URL.parse(hit.url);
    if (
      !url ||
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password
    )
      continue;
    if (url.hostname !== host && url.hostname !== domain) continue;
    const id = product.exec(url.pathname)?.[1];
    if (!id || seen.has(id)) continue;
    seen.add(id);
    links.push({
      marketplace,
      title: hit.title.slice(0, 200),
      url: `${url.origin}${url.pathname}`,
    });
    if (links.length === limit) break;
  }
  return links;
}
