import { describe, expect, test } from "bun:test";
import { BILLING_CURRENCIES, currencyFor, isBillingCurrency, PACK_PRICES, REGION_CURRENCY } from "@/lib/billing/currency";
import { billingDetailsInput, countries, taxFor } from "@/lib/billing/details";
import { packPrice, totalWithTax } from "@/lib/billing/pricing";

describe("rules 36–37: billing currency has one supported regional exception", () => {
  test.each(countries().map(({ code }) => code))("%s follows the country-to-currency contract", (country) => {
    expect(currencyFor(country)).toBe(country === "IN" ? "INR" : "USD");
  });
  test.each([null, undefined, "", "ZZ", "in", "IND", " IN "])("missing or unrecognized country %j defaults to USD", (country) => {
    expect(currencyFor(country)).toBe("USD");
  });
  test.each(["__proto__", "constructor", "toString"])("rule 36: inherited object key %s is not a regional currency", (country) => {
    expect(currencyFor(country)).toBe("USD");
  });
  test("the regional map, pack prices and allowed currencies agree", () => {
    expect(REGION_CURRENCY).toEqual({ IN: "INR" });
    expect(PACK_PRICES).toEqual({ INR: 250_000, USD: 2_500 });
    expect([...BILLING_CURRENCIES].sort()).toEqual(["INR", "USD"]);
    for (const currency of ["USD", "INR"]) expect(isBillingCurrency(currency)).toBe(true);
    for (const currency of ["AED", "EUR", "GBP", "usd", "inr", "", "XYZ", " USD "]) {
      expect(isBillingCurrency(currency)).toBe(false);
      expect(() => packPrice(1, [], currency)).toThrow(`No minute pack price in ${currency}`);
    }
  });
  test("normalizing a billing country happens before selecting its currency", () => {
    const details = billingDetailsInput.parse({ legalName: "India Ltd", country: " in ", state: "33", line1: "1 Road", city: "Chennai", postalCode: "600001", emails: ["a@example.com"], phone: "+919876543210" });
    expect(currencyFor(details.country)).toBe("INR");
  });
});

for (const currency of ["USD", "INR"] as const) {
  for (const address of [{ country: "IN", state: "33" }, { country: "IN", state: "29" }, { country: "AE" }]) {
    const tax = taxFor(address);
    describe(`rule 4: ${currency}, ${tax.kind}`, () => {
      test.each(Array.from({ length: 10 }, (_, i) => i + 1))("%s packs round into the inclusive price without overcharging", (packs) => {
        const price = packPrice(packs, tax.lines, currency);
        const cap = packs * (currency === "INR" ? 250_000 : 2_500);
        expect(price.credits).toBe(packs * 100);
        expect(price.priceCents).toBe(cap);
        expect(price.grossCents).toBeLessThanOrEqual(cap);
        expect(cap - price.grossCents).toBeLessThanOrEqual(1);
        expect(price.taxCents).toBe(price.grossCents - price.netCents);
        expect(totalWithTax(price.netCents, tax.lines)).toBe(price.grossCents);
        expect(totalWithTax(price.netCents + 1, tax.lines)).toBeGreaterThan(cap);
        expect(price.unitPrice).toMatch(/^\d+\.\d{8}$/);
        expect(Math.round(Number(price.unitPrice) * price.credits * 100)).toBe(price.netCents);
      });
    });
  }
}
