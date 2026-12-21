/**
 * What every tool may do, in one place.
 *
 * - `read` tools only read. They are labelled read-only, so MCP clients run
 *   them without asking.
 * - `write` tools change something in the account, and some move money.
 *   They are labelled destructive, so clients such as Claude ask the person
 *   to confirm each call, and an OAuth connection can only use them when the
 *   person granted "make changes" (scope `stables:write`).
 * - `admin` tools manage API keys. An agent connected through OAuth never
 *   gets them: it could otherwise mint itself credentials outside the grant.
 *   A caller authenticating with its own API key keeps them.
 *
 * Every registered tool must appear here; createStablesMcpServer refuses to
 * start otherwise, so a new tool cannot ship unlabelled.
 */

import type { ToolAnnotations } from "@modelcontextprotocol/sdk/types.js";

export type ToolAccess = "read" | "write" | "admin";

interface ToolPolicy {
  access: ToolAccess;
  title: string;
  /** Repeating the same call has no further effect (gets, updates, deletes). */
  idempotent?: boolean;
  /** Reaches beyond the Stables account: pays out to a third party, calls a URL. */
  openWorld?: boolean;
}

const read = (title: string): ToolPolicy => ({ access: "read", title, idempotent: true });
const write = (title: string, extra: Partial<ToolPolicy> = {}): ToolPolicy => ({
  access: "write",
  title,
  ...extra,
});
const admin = (title: string): ToolPolicy => ({ access: "admin", title });

/**
 * Old tool names kept for one release after a rename, mapped to the current
 * name. Each is registered as a copy of the current tool (same inputs, same
 * handler, same access) whose description says it is deprecated, so connected
 * agents keep working while they move. Delete an entry to remove the alias.
 *
 * The API renamed /virtual-accounts to /payment-routes (a route can be an
 * off-ramp, which is not a virtual account), and the tools followed.
 */
export const DEPRECATED_TOOL_ALIASES: Record<string, string> = {
  create_virtual_account: "create_payment_route",
  get_virtual_account: "get_payment_route",
  list_virtual_accounts: "list_payment_routes",
  update_virtual_account: "update_payment_route",
  set_virtual_account_status: "set_payment_route_status",
  get_virtual_account_history: "get_payment_route_history",
};

/** The deprecated names that point at a tool, given its current name. */
export function aliasesOf(toolName: string): string[] {
  return Object.entries(DEPRECATED_TOOL_ALIASES)
    .filter(([, current]) => current === toolName)
    .map(([alias]) => alias);
}

const CURRENT_TOOL_POLICY: Record<string, ToolPolicy> = {
  // Customers
  list_customers: read("List customers"),
  get_customer: read("Get customer"),
  create_customer: write("Create customer"),
  update_customer: write("Update customer", { idempotent: true }),
  update_customer_metadata: write("Update customer metadata", { idempotent: true }),
  create_customer_onboarding_link: write("Create customer onboarding link"),
  get_verification_link: write("Create verification link"),

  // Quotes and transfers
  create_quote: write("Create quote"),
  get_quote: read("Get quote"),
  validate_payment_method: read("Validate payment method"),
  create_transfer: write("Create transfer (moves money)", { openWorld: true }),
  get_transfer: read("Get transfer"),
  list_transfers: read("List transfers"),

  // Saved beneficiaries
  list_beneficiaries: read("List saved beneficiaries"),
  get_beneficiary: read("Get saved beneficiary"),
  create_beneficiary: write("Save beneficiary", { idempotent: true }),
  archive_beneficiary: write("Archive saved beneficiary", { idempotent: true }),

  // Payment routes (API: /payment-routes, formerly /virtual-accounts)
  // An off-ramp or swap route pays a third party on every deposit, without a further call.
  create_payment_route: write("Create payment route", { openWorld: true }),
  get_payment_route: read("Get payment route"),
  list_payment_routes: read("List payment routes"),
  update_payment_route: write("Update payment route", { idempotent: true }),
  set_payment_route_status: write("Turn payment route off or on", { idempotent: true }),
  update_route_destination: write("Change payment route destination", {
    idempotent: true,
    openWorld: true,
  }),
  get_payment_route_history: read("Get payment route history"),
  list_route_whitelist: read("List payment route allowed senders"),
  add_route_whitelist_account: write("Add payment route allowed sender"),
  update_route_whitelist_account: write("Update payment route allowed sender", {
    idempotent: true,
  }),
  register_route_payid: write("Register PayID on payment route"),

  // Balances
  get_balance: read("Get balance"),
  get_balance_wallet: read("Get balance wallet"),
  create_balance_wallet: write("Create balance wallet"),
  list_balance_activity: read("List balance activity"),
  list_pending_balance_deposits: read("List pending balance deposits"),
  list_whitelisted_wallets: read("List allowed wallets"),

  // Developer fee
  get_developer_fee: read("Get developer fee"),
  set_developer_fee: write("Set developer fee", { idempotent: true }),
  remove_developer_fee: write("Remove developer fee", { idempotent: true }),

  // Entitlements and compliance
  list_available_entitlements: read("List available entitlements"),
  get_entitlement_requirements_schema: read("Get entitlement requirements schema"),
  get_entitlement_requirements_submission: read("Get entitlement requirements submission"),
  send_entitlement_requirements_submission: write("Send entitlement requirements submission"),
  request_entitlements: write("Request entitlements"),
  submit_entitlement_requirements: write("Submit entitlement requirements"),
  list_rfis: read("List information requests"),
  list_customer_rfis: read("List customer information requests"),
  get_rfi: read("Get information request"),
  get_rfi_evidence_form: read("Get information request form"),
  submit_rfi_evidence: write("Submit information request evidence"),
  get_kyc_capabilities: read("Get KYC capabilities"),

  // Documents
  add_document: write("Add document"),
  list_documents: read("List documents"),
  get_document_download_url: read("Get document download link"),
  delete_document: write("Delete document", { idempotent: true }),

  // Webhooks
  create_webhook: write("Create webhook", { openWorld: true }),
  list_webhooks: read("List webhooks"),
  delete_webhook: write("Delete webhook", { idempotent: true }),
  list_webhook_deliveries: read("List webhook deliveries"),

  // API keys
  list_api_keys: read("List API keys"),
  get_api_key: read("Get API key"),
  create_api_key: admin("Create API key"),
  revoke_api_key: admin("Revoke API key"),

  // Sandbox
  simulate_route_deposit: write("Simulate payment route deposit (sandbox)"),
  simulate_transfer_deposit: write("Simulate transfer deposit (sandbox)"),
  simulate_balance_deposit: write("Simulate balance deposit (sandbox)"),
};

/** Every tool name the server answers to, deprecated aliases included. */
export const TOOL_POLICY: Record<string, ToolPolicy> = {
  ...CURRENT_TOOL_POLICY,
  ...Object.fromEntries(
    Object.entries(DEPRECATED_TOOL_ALIASES).map(([alias, current]) => {
      const policy = CURRENT_TOOL_POLICY[current];
      if (!policy)
        throw new Error(`Deprecated alias "${alias}" points at unknown tool "${current}"`);
      return [alias, { ...policy, title: `${policy.title} (deprecated name)` }];
    })
  ),
};

/**
 * MCP annotations for a tool. Reads are read-only; every write is marked
 * destructive so clients confirm it with the person, which is the
 * human-in-the-loop step money-moving tools need.
 */
export function annotationsFor(policy: ToolPolicy): ToolAnnotations {
  const readOnly = policy.access === "read";
  return {
    title: policy.title,
    readOnlyHint: readOnly,
    destructiveHint: !readOnly,
    idempotentHint: readOnly || policy.idempotent === true,
    openWorldHint: policy.openWorld === true,
  };
}

export function accessOf(toolName: string): ToolAccess | undefined {
  return TOOL_POLICY[toolName]?.access;
}

/** What a connection may call: write implies read; admin implies write. */
export interface ToolGrant {
  read: boolean;
  write: boolean;
  admin: boolean;
}

export const FULL_ACCESS: ToolGrant = { read: true, write: true, admin: true };

export function allows(grant: ToolGrant, access: ToolAccess): boolean {
  return grant[access];
}
