import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { StablesApiClient } from "../lib/stables-client.js";
import { createStablesMcpServer } from "../server.js";
import { MAX_COMBINATIONS } from "./compare-quotes.js";

const usdc = (amount: string) => ({ amount, currency: "USDC" });

/**
 * A preview quote with internal-looking fields mixed in, as if the API leaked
 * them. The tool must drop every one: provider and venue names, venue rates,
 * provider cost, P&L. The names are placeholders on purpose (this repo is
 * public, so it does not list the providers Stables uses).
 */
function previewQuote(destinationAmount: string, network: string) {
  return {
    quote_id: "3f0e7a52-0000-4000-8000-000000000000",
    status: "preview",
    source: { amount: "1000", currency: "USDC", network: "ethereum" },
    destination: { amount: destinationAmount, currency: "ZAR", network },
    exchange_rate: Number(destinationAmount) / 991.5,
    fees: {
      platform_fee: usdc("5.00"),
      payment_method_fee: usdc("3.50"),
      total_fee: usdc("8.50"),
      provider_cost: usdc("6.50"),
      stables_fees: { total: usdc("8.50"), conversion_fee: usdc("5.00") },
    },
    created_at: "2026-11-30T05:00:00.000Z",
    expires_at: "2026-11-30T05:05:00.000Z",
    payout_provider: "acme-payouts",
    provider: "acme-payouts",
    venue: "venue-x",
    venue_rate: "17.62",
    venue_vs_mid_bps: -140,
    market_rate: "17.80",
    cost: { venue_rate: "17.62", lines: [{ provider_id: "acme-payouts", usd_minor: "150" }] },
    pnl_usd_minor: "200",
    pnl_bps: 20,
    tenant_id: "other-tenant",
    metadata: { route: "acme-payouts" },
  };
}

const FORBIDDEN = [
  "acme-payouts",
  "venue-x",
  "venue_rate",
  "venue_vs_mid",
  "provider",
  "pnl",
  "17.62",
  "17.80",
  "market_rate",
  "other-tenant",
  "quote_id",
  "3f0e7a52",
];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("compare_quotes", () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  let client: Client;

  beforeEach(async () => {
    fetchSpy = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      if (body.destination.network === "swift") {
        return json(
          {
            statusCode: 422,
            error: "Unprocessable Entity",
            message: "No payout route for ZAR on swift",
          },
          422
        );
      }
      return json(
        previewQuote(
          body.destination.network === "mobile_money" ? "17100.00" : "17450.00",
          body.destination.network
        )
      );
    });
    vi.stubGlobal("fetch", fetchSpy);
    const server = createStablesMcpServer(
      new StablesApiClient("sti_test_unit_secret", "https://api.test.stables.money")
    );
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: "compare-quotes-test", version: "0" });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  });

  afterEach(() => vi.unstubAllGlobals());

  const call = (args: Record<string, unknown>) =>
    client.callTool({ name: "compare_quotes", arguments: args });
  const textOf = (result: Awaited<ReturnType<typeof call>>) =>
    (result.content as Array<{ text: string }>)[0].text;

  it("prices every combination as a preview, best first, with the tenant's own fees", async () => {
    const result = await call({
      sourceCurrency: "USDC",
      sourceAmount: "1000",
      destinationCurrency: "ZAR",
      destinationCountry: "ZA",
      payoutNetworks: ["bank", "mobile_money", "swift"],
    });
    expect(result.isError).toBeFalsy();

    expect(fetchSpy).toHaveBeenCalledTimes(3);
    for (const [url, init] of fetchSpy.mock.calls as Array<[string, RequestInit]>) {
      expect(url).toBe("https://api.test.stables.money/api/v1/quotes");
      expect(init.method).toBe("POST");
      const body = JSON.parse(String(init.body));
      expect(body.preview).toBe(true);
      // Indicative: the API asks no liquidity partner for a firm quote.
      expect((init.headers as Record<string, string>)["x-stables-preview-mode"]).toBe("indicative");
      expect(body.source).toEqual({ currency: "USDC", network: "ethereum", amount: "1000" });
      expect(body.destination).toMatchObject({ currency: "ZAR", country: "ZA" });
    }

    const text = textOf(result);
    expect(text).toContain("2 of 3 combinations priced");
    expect(text).toMatch(/ethereum -> bank \[best\]: send 1000 USDC, recipient gets 17450.00 ZAR/);
    expect(text).toContain("ethereum -> mobile_money: send 1000 USDC, recipient gets 17100.00 ZAR");
    expect(text).toContain("ethereum -> swift: unavailable (No payout route for ZAR on swift)");
    expect(text).toContain("platform_fee 5.00 USDC");
    expect(text).toContain("payment_method_fee 3.50 USDC");
    expect(text).toContain("nothing was stored");

    const options = JSON.parse(text.slice(text.indexOf("[\n")));
    expect(options[0]).toEqual({
      sourceNetwork: "ethereum",
      payoutNetwork: "bank",
      status: "ok",
      send: { amount: "1000", currency: "USDC" },
      receive: { amount: "17450.00", currency: "ZAR" },
      exchangeRate: 17450 / 991.5,
      totalFee: { amount: "8.50", currency: "USDC" },
      fees: [
        { name: "platform_fee", amount: "5.00", currency: "USDC" },
        { name: "payment_method_fee", amount: "3.50", currency: "USDC" },
      ],
      expiresAt: "2026-11-30T05:05:00.000Z",
    });
  });

  it("never shows a provider name, venue rate, provider cost, P&L or another tenant's data", async () => {
    const result = await call({
      sourceCurrency: "USDC",
      sourceAmount: "1000",
      destinationCurrency: "ZAR",
      destinationCountry: "ZA",
      sourceNetworks: ["ethereum", "tron"],
      payoutNetworks: ["bank", "mobile_money"],
    });
    const text = textOf(result).toLowerCase();
    for (const word of FORBIDDEN) expect(text, word).not.toContain(word.toLowerCase());
  });

  it("does not describe itself with internal terms either", async () => {
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === "compare_quotes")!;
    const surface = JSON.stringify(tool).toLowerCase();
    for (const word of ["provider", "venue", "pnl", "p&l", "margin", "spread", "cost"]) {
      expect(surface, word).not.toContain(word);
    }
    expect(tool.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  it("sends a destination amount instead of a source amount when asked", async () => {
    await call({
      sourceCurrency: "USDC",
      destinationAmount: "17000",
      destinationCurrency: "ZAR",
      destinationCountry: "ZA",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const body = JSON.parse(String((fetchSpy.mock.calls[0] as [string, RequestInit])[1].body));
    expect(body.source.amount).toBeUndefined();
    expect(body.destination).toMatchObject({ amount: "17000", network: "bank" });
    expect(body.preview).toBe(true);
  });

  it("refuses too many combinations, and both or neither amount, without calling the API", async () => {
    const tooMany = await call({
      sourceCurrency: "USDC",
      sourceAmount: "1000",
      destinationCurrency: "ZAR",
      destinationCountry: "ZA",
      sourceNetworks: ["ethereum", "tron", "polygon"],
      payoutNetworks: ["bank", "mobile_money", "swift"],
    });
    expect(tooMany.isError).toBe(true);
    expect(textOf(tooMany)).toContain(`at most ${MAX_COMBINATIONS}`);

    const both = await call({
      sourceCurrency: "USDC",
      sourceAmount: "1",
      destinationAmount: "1",
      destinationCurrency: "ZAR",
      destinationCountry: "ZA",
    });
    expect(both.isError).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
