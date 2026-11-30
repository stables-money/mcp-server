/**
 * compare_quotes: a read-only RFQ for an off-ramp.
 *
 * Prices one amount across the payout networks (bank, swift, mobile_money...)
 * and source blockchain networks the caller names, using POST /api/v1/quotes
 * with preview: true for each combination. A preview is priced exactly like a
 * real quote, with the tenant's own fees, but it is not stored and cannot be
 * used for a transfer, so this tool never creates, accepts or locks a quote.
 *
 * Tenant-safe by construction: each option is rebuilt from an allowlist of the
 * public quote fields (amounts, rate, the tenant's fee lines, expiry), so
 * nothing else in a response ever reaches the agent, whatever the API adds.
 * Errors carry the public API's own message, which never names a provider.
 *
 * Each preview is sent as indicative (x-stables-preview-mode: indicative): the
 * API asks no liquidity partner for a firm quote and stores nothing, so the
 * comparison changes nothing anywhere. A route that can only be priced with a
 * firm quote comes back unavailable, with the API's reason.
 *
 * Each combination is one API call and counts toward the tenant's API rate
 * limit like any other, so the number of combinations is capped.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  StablesApiClient,
  type CreateQuoteRequest,
  type CurrencyAmount,
  type Quote,
} from "../lib/stables-client.js";

export const LIVE_NETWORKS = [
  "arbitrum",
  "avalanche",
  "base",
  "ethereum",
  "optimism",
  "polygon",
  "solana",
  "tron",
] as const;

/** Most combinations one call prices: each is an API call against the tenant's rate limit. */
export const MAX_COMBINATIONS = 8;
/** Previews in flight at once. */
const CONCURRENCY = 2;

export interface QuoteOptionFee {
  name: string;
  amount: string;
  currency: string;
}

/** One priced (or unavailable) combination: only fields the public API documents for the tenant. */
export interface QuoteOption {
  sourceNetwork: string;
  payoutNetwork: string;
  status: "ok" | "unavailable";
  send?: CurrencyAmount;
  receive?: CurrencyAmount;
  exchangeRate?: number;
  totalFee?: CurrencyAmount;
  fees?: QuoteOptionFee[];
  expiresAt?: string;
  reason?: string;
}

export interface CompareQuotesInput {
  sourceCurrency: string;
  destinationCurrency: string;
  destinationCountry: string;
  sourceAmount?: string;
  destinationAmount?: string;
  sourceNetworks?: string[];
  payoutNetworks?: string[];
  customerId?: string;
  fundingSource?: "fund_transfer" | "prefund_balance";
}

const amountOf = (value: CurrencyAmount | undefined): CurrencyAmount | undefined =>
  value && typeof value.amount === "string" && typeof value.currency === "string"
    ? { amount: value.amount, currency: value.currency }
    : undefined;

/** The tenant's own fee lines, by the names the public API gives them. */
function feeLines(quote: Quote): QuoteOptionFee[] {
  const fees = quote.fees ?? ({} as Quote["fees"]);
  const lines: Array<[string, CurrencyAmount | undefined]> = [
    ["fx_fee", fees.fx_fee],
    ["platform_fee", fees.platform_fee],
    ["payment_method_fee", fees.payment_method_fee],
    ["network_fee", fees.network_fee],
    ["integrator_fee", fees.integrator_fee],
    ["orchestration_fee", fees.stables_fees?.orchestration_fee],
  ];
  return lines.flatMap(([name, value]) => {
    const amount = amountOf(value);
    return amount ? [{ name, ...amount }] : [];
  });
}

/** Rebuilds an option from the allowlisted public fields only. */
export function projectQuote(
  sourceNetwork: string,
  payoutNetwork: string,
  quote: Quote
): QuoteOption {
  return {
    sourceNetwork,
    payoutNetwork,
    status: "ok",
    send: amountOf(quote.source),
    receive: amountOf(quote.destination),
    ...(typeof quote.exchange_rate === "number" ? { exchangeRate: quote.exchange_rate } : {}),
    totalFee: amountOf(quote.fees?.total_fee),
    fees: feeLines(quote),
    ...(typeof quote.expires_at === "string" ? { expiresAt: quote.expires_at } : {}),
  };
}

export function combinations(input: CompareQuotesInput): Array<[string, string]> {
  const sources = [...new Set(input.sourceNetworks?.length ? input.sourceNetworks : ["ethereum"])];
  const payouts = [...new Set(input.payoutNetworks?.length ? input.payoutNetworks : ["bank"])];
  return sources.flatMap((source) => payouts.map((payout) => [source, payout] as [string, string]));
}

/** Best first: most received for a fixed send, or least sent for a fixed receive. */
function rank(options: QuoteOption[], side: "source" | "destination"): QuoteOption[] {
  const value = (o: QuoteOption) => Number(side === "source" ? o.receive?.amount : o.send?.amount);
  const ok = options.filter((o) => o.status === "ok" && Number.isFinite(value(o)));
  const rest = options.filter((o) => !ok.includes(o));
  ok.sort((a, b) => (side === "source" ? value(b) - value(a) : value(a) - value(b)));
  return [...ok, ...rest];
}

export async function compareQuotes(
  client: StablesApiClient,
  input: CompareQuotesInput
): Promise<{ side: "source" | "destination"; options: QuoteOption[] }> {
  if (Boolean(input.sourceAmount) === Boolean(input.destinationAmount)) {
    throw new Error("Provide exactly one of sourceAmount or destinationAmount");
  }
  const pairs = combinations(input);
  if (pairs.length > MAX_COMBINATIONS) {
    throw new Error(
      `That is ${pairs.length} combinations; price at most ${MAX_COMBINATIONS} at once (fewer sourceNetworks or payoutNetworks)`
    );
  }
  const side = input.sourceAmount ? "source" : "destination";

  const price = async ([sourceNetwork, payoutNetwork]: [string, string]): Promise<QuoteOption> => {
    const request: CreateQuoteRequest = {
      source: {
        currency: input.sourceCurrency,
        network: sourceNetwork,
        ...(input.sourceAmount && { amount: input.sourceAmount }),
      },
      destination: {
        currency: input.destinationCurrency,
        country: input.destinationCountry,
        network: payoutNetwork,
        ...(input.destinationAmount && { amount: input.destinationAmount }),
      },
      ...(input.fundingSource && { funding_source: input.fundingSource }),
      ...(input.customerId && { customer_id: input.customerId }),
      // Always a preview: never stored, never usable for a transfer.
      preview: true,
    };
    try {
      // Indicative: no liquidity partner is asked for a firm quote, so the comparison changes
      // nothing anywhere. A route that can only be priced firm comes back unavailable.
      return projectQuote(
        sourceNetwork,
        payoutNetwork,
        await client.createQuote(request, { indicativePreview: true })
      );
    } catch (error) {
      return {
        sourceNetwork,
        payoutNetwork,
        status: "unavailable",
        reason: error instanceof Error ? error.message : "Could not be priced",
      };
    }
  };

  const options: QuoteOption[] = [];
  for (let i = 0; i < pairs.length; i += CONCURRENCY) {
    options.push(...(await Promise.all(pairs.slice(i, i + CONCURRENCY).map(price))));
  }
  return { side, options: rank(options, side) };
}

const money = (value: CurrencyAmount | undefined) =>
  value ? `${value.amount} ${value.currency}` : "-";

export function renderComparison(result: { side: string; options: QuoteOption[] }): string {
  const priced = result.options.filter((o) => o.status === "ok");
  const lines = result.options.map((o, index) => {
    const label = `${o.sourceNetwork} -> ${o.payoutNetwork}`;
    if (o.status !== "ok") return `- ${label}: unavailable (${o.reason ?? "no reason given"})`;
    const best = index === 0 ? " [best]" : "";
    const fees = o.fees?.length
      ? ` (${o.fees.map((f) => `${f.name} ${f.amount} ${f.currency}`).join(", ")})`
      : "";
    return (
      `- ${label}${best}: send ${money(o.send)}, recipient gets ${money(o.receive)}, ` +
      `rate ${o.exchangeRate ?? "-"}, total fees ${money(o.totalFee)}${fees}`
    );
  });
  return `Quote comparison (previews: nothing was stored, and none of these can be used for a transfer)

${priced.length} of ${result.options.length} combinations priced, best first:
${lines.join("\n")}

To transfer, create a real quote with create_quote for the option chosen, immediately before create_transfer.

Options as JSON:
${JSON.stringify(result.options, null, 2)}`;
}

export function registerCompareQuotesTool(server: McpServer, client: StablesApiClient) {
  server.tool(
    "compare_quotes",
    "Compare off-ramp quotes: price one stablecoin to fiat amount across several payout networks and source blockchain networks at once, with your own fees, to see which option gives the recipient the most. " +
      "Read-only: every price is a preview, so nothing is stored and no quote is created or locked; create a real quote with create_quote before a transfer. " +
      "Each option shows what is sent, what the recipient gets, the exchange rate and your fee lines, or why it is unavailable. " +
      `Each combination is one API call against your rate limit; at most ${MAX_COMBINATIONS} per call.`,
    {
      sourceCurrency: z.string().describe("Stablecoin paid in, e.g. 'USDC'"),
      destinationCurrency: z.string().describe("Fiat paid out, e.g. 'ZAR'"),
      destinationCountry: z.string().describe("Payout country, ISO 2-letter, e.g. 'ZA'"),
      sourceAmount: z
        .string()
        .optional()
        .describe(
          "Amount sent, in major units (e.g. '1000'). Give exactly one of sourceAmount and destinationAmount"
        ),
      destinationAmount: z
        .string()
        .optional()
        .describe(
          "Exact amount the recipient must receive, in major units, instead of sourceAmount (only on routes that support it)"
        ),
      sourceNetworks: z
        .array(z.enum(LIVE_NETWORKS))
        .max(MAX_COMBINATIONS)
        .optional()
        .describe("Blockchain networks the stablecoin is sent on. Default: ['ethereum']"),
      payoutNetworks: z
        .array(z.string())
        .max(MAX_COMBINATIONS)
        .optional()
        .describe(
          "Payout networks to compare. Default: ['bank']. bank = the default domestic scheme, swift = international wire, mobile_money = a mobile money wallet, payid = PayID (AUD), or a named domestic scheme such as sepa, fps or ach"
        ),
      customerId: z
        .string()
        .optional()
        .describe(
          "The customer the transfer would be for: also prices routes that need the customer set up first. Without it, only routes that need no customer set-up"
        ),
      fundingSource: z
        .enum(["fund_transfer", "prefund_balance"])
        .optional()
        .describe(
          "Price for a transfer funded by a deposit (fund_transfer, default) or from your balance (prefund_balance). Pricing moves no money"
        ),
    },
    async (input) => {
      try {
        const result = await compareQuotes(client, input);
        return { content: [{ type: "text" as const, text: renderComparison(result) }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text" as const,
              text: `Failed to compare quotes: ${error instanceof Error ? error.message : "Unknown error"}`,
            },
          ],
          isError: true,
        };
      }
    }
  );
}
