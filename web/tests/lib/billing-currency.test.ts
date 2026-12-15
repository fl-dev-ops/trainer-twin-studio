import { describe, expect, test } from "bun:test";
import { currencyFor, PACK_PRICES } from "@/lib/billing/currency";
import { taxFor, meteroidCustomerPatch, billingDetailsInput } from "@/lib/billing/details";
import { packPrice, totalWithTax, formatMoney } from "@/lib/billing/pricing";
import { BillingError, currencyAfterSave } from "@/lib/billing/billing";

/** Billing currency (specs/billing.md rules 4, 36–37). */

const india = billingDetailsInput.parse({ legalName: "Acme India", country: "IN", line1: "1 Anna Salai", city: "Chennai", postalCode: "600002", state: "33", emails: ["a@acme.in"], phone: "+919876543210" });
const uae = billingDetailsInput.parse({ legalName: "Acme UAE", country: "AE", line1: "1 Marina", city: "Dubai", emails: ["a@acme.ae"], phone: "+971501234567" });

test("India bills in INR, every other country in USD (rule 36)", () => {
  expect(currencyFor("IN")).toBe("INR");
  for (const country of ["AE", "US", "GB", "SG", "DE"]) expect(currencyFor(country)).toBe("USD");
  expect(currencyFor(null)).toBe("USD");
});

describe("an INR minute pack is ₹2,500 tax included (rule 4)", () => {
  for (const [label, details] of [["Tamil Nadu (CGST + SGST)", india], ["another state (IGST)", { ...india, state: "29" }]] as const) {
    test(label, () => {
      const taxes = taxFor(details).lines;
      for (let packs = 1; packs <= 10; packs++) {
        const price = packPrice(packs, taxes, "INR");
        expect(price.priceCents).toBe(packs * 250_000);
        expect(price.grossCents).toBeLessThanOrEqual(packs * 250_000);
        expect(packs * 250_000 - price.grossCents).toBeLessThanOrEqual(1);
        expect(totalWithTax(price.netCents, taxes)).toBe(price.grossCents);
      }
    });
  }
  test("USD stays $25, and an unknown currency is refused", () => {
    expect(packPrice(2, [], "USD").priceCents).toBe(5_000);
    expect(PACK_PRICES.INR).toBe(250_000);
    expect(() => packPrice(1, [], "AED")).toThrow(/No minute pack price in AED/);
  });
});

test("₹ amounts read the Indian way", () => {
  expect(formatMoney(250_000, "INR")).toBe("₹2,500.00");
  expect(formatMoney(2_500_000, "INR")).toBe("₹25,000.00");
  expect(formatMoney(30_000, "USD")).toBe("$300.00");
});

test("saving details sets the Meteroid customer's currency", () => {
  expect(meteroidCustomerPatch(india, "INR").currency).toBe("INR");
  expect("currency" in meteroidCustomerPatch(india)).toBe(false);
});

describe("which currency saving details bills in (rule 37)", () => {
  const trial = { plan: "trial", paidSubscriptionId: null, currency: "USD", billingDetails: null };
  const paid = { plan: "paid", paidSubscriptionId: "sub_1", currency: "USD", billingDetails: uae as never };
  test("on Trial it follows the country", () => {
    expect(currencyAfterSave(trial, india)).toBe("INR");
    expect(currencyAfterSave({ ...trial, currency: "INR" }, uae)).toBe("USD");
  });
  test("on Paid it stays; a country that would bill in another currency is refused", () => {
    expect(currencyAfterSave(paid, { ...uae, city: "Abu Dhabi" })).toBe("USD");
    expect(() => currencyAfterSave(paid, india)).toThrow(BillingError);
    try { currencyAfterSave(paid, india); } catch (error) { expect((error as BillingError).status).toBe(409); }
    // An upgrade waiting counts as Paid.
    expect(() => currencyAfterSave({ ...paid, plan: "trial" }, india)).toThrow(/contact TrainerTwin/);
  });
  test("a Paid org already billed differently from its country (e.g. an Indian org on USD) keeps saving details", () => {
    expect(currencyAfterSave({ ...paid, billingDetails: india as never }, { ...india, city: "Madurai" })).toBe("USD");
  });
});
