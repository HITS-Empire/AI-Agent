import { test } from "node:test";
import assert from "node:assert/strict";
import { ToolRegistry } from "@burmalda/core";
import {
  MarketplaceBlockedError,
  searchIndexedProducts,
  type MarketplaceAdapter,
} from "@burmalda/integrations";
import { marketplaceSearchTool } from "./marketplace";

const ctx = {
  sessionId: "s",
  taskId: "t",
  workspaceRoot: "/",
  requestApproval: async () => true,
};

test("marketplace_search: сводит площадки, недоступную помечает, кэширует", async () => {
  let calls = 0;
  const ym: MarketplaceAdapter = {
    id: "yandex_market",
    async search(query) {
      calls++;
      assert.equal(query.priceMax, 3000);
      assert.equal(query.limit, 6);
      return [
        {
          marketplace: "yandex_market",
          externalId: "1",
          title: "Наушники",
          url: "https://market.yandex.ru/card/x/1",
          price: 1990,
          oldPrice: 2990,
          rating: 4.8,
          reviews: 120,
          seller: "shop:1",
          fetchedAt: "2026-11-24T10:00:00.000Z",
        },
      ];
    },
  };
  const wb: MarketplaceAdapter = {
    id: "wildberries",
    async search() {
      throw new MarketplaceBlockedError("wildberries", "captcha");
    },
  };
  const tools = new ToolRegistry();
  tools.register(
    marketplaceSearchTool([ym, wb], {
      searchIndexed: (options) =>
        searchIndexedProducts({
          ...options,
          async search({ query }) {
            assert.equal(query, "site:wildberries.ru наушники");
            return [
              {
                title: "Товар",
                url: "https://www.wildberries.ru/catalog/42/detail.aspx?ref=search",
                snippet: "999 ₽",
              },
              {
                title: "Дубликат",
                url: "https://www.wildberries.ru/catalog/42/detail.aspx",
                snippet: "",
              },
              {
                title: "Каталог",
                url: "https://www.wildberries.ru/catalog",
                snippet: "",
              },
              {
                title: "Другой домен",
                url: "https://other.example/catalog/42/detail.aspx",
                snippet: "",
              },
            ];
          },
        }),
    }),
  );

  const args = JSON.stringify({ query: "наушники", price_max: 3000 });
  const first = await tools.call("marketplace_search", args, ctx);
  assert.ok(first.ok);
  const parsed = JSON.parse(first.content) as {
    offers: Array<Record<string, unknown>>;
    unavailable: Array<{ marketplace: string; error: string }>;
    indexed_links: Array<Record<string, unknown>>;
  };
  assert.equal(parsed.offers[0]!.price, 1990);
  assert.equal(parsed.offers[0]!.seller, undefined);
  assert.equal(parsed.unavailable[0]!.marketplace, "wildberries");
  assert.match(parsed.unavailable[0]!.error, /captcha/);
  assert.deepEqual(parsed.indexed_links, [
    {
      marketplace: "wildberries",
      title: "Товар",
      url: "https://www.wildberries.ru/catalog/42/detail.aspx",
    },
  ]);

  await tools.call("marketplace_search", args, ctx);
  assert.equal(calls, 1);

  const onlyYm = await tools.call(
    "marketplace_search",
    JSON.stringify({
      query: "наушники",
      price_max: 3000,
      marketplaces: ["yandex_market"],
    }),
    ctx,
  );
  assert.equal(JSON.parse(onlyYm.content).unavailable.length, 0);
});

test("marketplace_search: все площадки на капче — понятный результат и без кэша", async () => {
  let calls = 0;
  const ym: MarketplaceAdapter = {
    id: "yandex_market",
    async search() {
      calls++;
      throw new MarketplaceBlockedError("yandex_market", "captcha");
    },
  };
  const tools = new ToolRegistry();
  tools.register(
    marketplaceSearchTool([ym], {
      async searchIndexed() {
        throw new Error("Индекс недоступен");
      },
    }),
  );
  const args = JSON.stringify({ query: "наушники" });
  const out = JSON.parse(
    (await tools.call("marketplace_search", args, ctx)).content,
  );
  assert.deepEqual(out.offers, []);
  assert.match(out.unavailable[0].error, /captcha/);
  assert.match(out.note, /не обходи/);
  await tools.call("marketplace_search", args, ctx);
  assert.equal(calls, 2);
});
