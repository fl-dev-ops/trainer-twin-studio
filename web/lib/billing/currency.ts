/**
 * An org's billing currency (specs/billing.md rules 36–37): India bills in INR, because Indian cards can only renew in
 * INR (any bank, any network: Razorpay refuses other currencies for them); every other country in USD, unless a region
 * is added here with its own currency. Its plan, invoices, minute packs and auto-renew all use it. Pure: no database.
 */

export const DEFAULT_CURRENCY = "USD";

/** Countries billed in their own currency (ISO country → ISO currency). Add a region here, and its pack price below. */
export const REGION_CURRENCY: Record<string, string> = { IN: "INR" };

/** A minute pack's price in each currency, tax included, in the currency's smallest unit (rule 4). */
export const PACK_PRICES: Record<string, number> = { USD: 2_500, INR: 250_000 };

export const BILLING_CURRENCIES = Object.keys(PACK_PRICES);

/** The currency a billing address bills in. */
export const currencyFor = (country: string | null | undefined) =>
  (country && Object.hasOwn(REGION_CURRENCY, country) ? REGION_CURRENCY[country] : null) ?? DEFAULT_CURRENCY;

export const isBillingCurrency = (currency: string) => Object.hasOwn(PACK_PRICES, currency);
