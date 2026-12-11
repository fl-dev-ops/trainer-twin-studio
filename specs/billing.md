# Billing: plans, invoices, minute packs, receipts and pausing

> **A rule spec.** It says how billing *must* work; the code follows it, and a difference is a bug in the code.
> [Credits](credits.md) (spending), [Payments](payments.md) (phase 1 Razorpay purchases, off) and
> [People](people.md) (who gets which email) must agree with it. Agreed 11 Nov 2026 (`plans/billing-phase-2.md`);
> phase 3 (Razorpay collects the money, `plans/billing-phase-3.md`) adds online payment: rules 27–35.
> **Auto-renew, agreed 4 Dec 2026** (`plans/subscription-autorenew.md`; lab results in
> `plans/subscription-autorenew-lab.md`): rules 36–52, and changes to rules 2, 4, 7, 15 and 20 marked *auto-renew*.

## Who uses it

| Actor | What they do here |
| --- | --- |
| Org admin / team (studio) | Fill in billing details; pay invoices (Pay now); buy minute packs on a paid plan; see and download invoices and receipts. *Auto-renew:* turn auto-renew on or off and change its card. |
| Learner | Nothing: never sees billing. A paused org stops their calls. |
| TrainerTwin staff | In Meteroid: make an org's plan and subscription (the upgrade), mark payments made outside Razorpay, give free credits, cancel a paid plan, keep the company's details and the LUT ARN. |
| Meteroid | Issues every invoice, renews the Paid plan monthly, grants a pack's credits when its invoice is paid, tells the app by webhook. |
| Razorpay | Collects payments (payment links, phase 3). *Auto-renew:* keeps the card for auto-renew and charges it on each renewal day, retries failed charges, lets the customer change the card. Never issues invoices or emails customers. |

## Words used here

| Term | Meaning (code name) |
| --- | --- |
| Billed org | An org linked to a Meteroid customer (`OrgBilling`). Orgs without one have no billing at all. |
| Plan | `trial` or `paid` (`OrgBilling.plan`). Trial: the Meteroid "Credits" subscription only (it meters credits; $0). Paid: also a Meteroid subscription on the "Paid" plan (`OrgBilling.paidSubscriptionId`). |
| Billing details | Legal name, address, tax number and billing emails (`OrgBilling.billingDetails`), copied to the Meteroid customer. |
| Invoice | A Meteroid invoice above $0, with the app's copy (`BillingInvoice`). Kinds: `upgrade` (the first invoice of a Paid subscription the org hasn't paid yet), `renewal` (every later Paid invoice), `pack` (a minute pack), `other` (anything staff made by hand). |
| Due date | The invoice's due date in Meteroid (2 days after it's issued for the Paid plan). An invoice is **overdue** from 00:00 UTC the day after its due date. |
| Paused | `OrgBilling.pausedAt` is set: a Paid renewal is overdue. |
| Receipt | The app's PDF saying an invoice was paid (rule 22). |
| Billing currency | *Auto-renew:* the currency an org is billed in, from its billing country (rule 36): INR in India, USD elsewhere unless a region has its own. Its plan, invoices, packs and auto-renew all use it. |
| Auto-renew | *Auto-renew:* a Razorpay subscription that charges the org's saved card on each renewal day, for the same amount and currency as its Meteroid plan (`BillingAutoRenew`). |
| Auto charge | *Auto-renew:* one payment Razorpay took for auto-renew (`BillingAutoCharge`), and the renewal invoice it settled, if any. |

## Rules

### Plans and prices

1. **Every billed org starts on Trial**, existing ones too: Trial is the "Credits" subscription every billed org already
   has, so nothing changes in Meteroid. Trial costs nothing, never expires and includes no credits.
2. **Paid plans are per org, made in Meteroid.** Trial is the one plan every org has. A paid plan is made by staff in
   Meteroid for one org (a `CUSTOM` plan, e.g. "Olga – $300/month", tax included, with its own payment terms), and
   only that org is ever on it: no org sees another org's plan or price. Plans include no credits. All invoices are in
   **USD** (*auto-renew:* in the org's billing currency, rule 36). Choosing and switching between plans in the app is
   future work (issue #19).
3. **Credits come only from minute packs and grants** (staff, the 30-credit trial grant). A plan never adds credits.
4. **Minute pack: 100 credits, tax included: $25 for USD orgs, ₹2,500 for INR orgs** (*auto-renew:* the org's
   billing currency, rule 36). One purchase is 1 to 10 packs; the invoice total is the pack price × packs, or one
   cent / paisa less when GST rounding can't land on it exactly (CGST and SGST are rounded separately), never more. Its credits expire 365 days after the pack's invoice is issued.

### Who and what

5. **Admin and team** see the Billing page (`/billing`) and do everything in it. Learners never see billing (403).
6. **Billing details come first.** Buying packs is refused (400) until the org has billing details, and staff move an
   org to a paid plan only once they're saved (they go on its invoices).
7. **Billing details rules** (any other field is refused too): legal name (1–200 characters); country (ISO code); street and city; postal code
   (required in India as the PIN code; optional elsewhere, since some countries, e.g. the UAE, have none);
   **state when the country is India** (one of India's GST states, with its code); for India an optional GSTIN (15
   characters, the GST format, its first two digits equal to the state's code), elsewhere an optional tax number (up
   to 50 characters), shown on invoices as "TRN" for the UAE and "Tax ID" elsewhere; 1 to 5 billing emails; a phone number with its country code (`+` then 8 to 15 digits: Razorpay
   needs it for card payments in USD). Anything else is refused (400) with the field's problem. *Auto-renew:* the country
   also sets the billing currency (rule 36).
8. **Saving billing details** updates the Meteroid customer first (name, address, tax number, billing emails and tax),
   then the app's copy. When Meteroid can't be reached, nothing is saved and the person is told to try again (502);
   when it refuses, nothing is saved and they're told to contact TrainerTwin (502). Meteroid prints no state, so the state and its code go on the address's second line.
9. **Tax follows the billing address** (SAC 998314 on every invoice; prices include the tax):

   | Billing address | Tax on the invoice |
   | --- | --- |
   | India, Tamil Nadu (33) | CGST 9% + SGST 9% |
   | India, any other state | IGST 18% |
   | Outside India | None, with the declaration "Export of services without payment of tax under LUT" and "LUT ARN: …" |

   An invoice uses the tax that applies when Meteroid issues it. The LUT ARN is kept in Meteroid (the invoicing
   entity's legal footer), with the company's other details; an export invoice must not be issued before the year's
   LUT is filed (our CA, 11 Nov 2026).

### Upgrading

10. **Staff upgrade an org in Meteroid:** they create the org's subscription on its own plan (rule 2), never charged
    automatically. Meteroid issues the first (`upgrade`) invoice; the app takes any live subscription other than the
    Trial ("Credits") one as the org's paid subscription, and its first invoice as the upgrade. The org stays on Trial,
    shown as "upgrade waiting for payment", until that invoice is paid. There is no upgrade button in the app; a Trial
    org's Billing page says to contact TrainerTwin.
11. **Upgrade paid:** the org is on Paid from then on. Its plan renews as its Meteroid subscription says.
12. **Upgrade not paid by its due date:** when it becomes overdue the app voids the invoice and cancels the
    subscription, and the org stays on Trial ("upgrade cancelled" email). Staff can subscribe it again any time. If the
    invoice was paid in the meantime, nothing is cancelled.

### Renewals and pausing

13. **Renewal:** Meteroid issues the invoice on the renewal day; the app emails it at once.
14. **Reminder:** on the day before the due date (from 00:00 UTC to the end of that day), if it's still unpaid, one
    "due tomorrow" email. Never on another day.
15. **Pause:** when a renewal of the org's **current** Paid subscription becomes overdue unpaid, the org is paused (one "plan paused" email, and a banner across
    the studio). Only renewals pause; an unpaid upgrade, pack or `other` invoice never does. *Auto-renew:* while
   auto-renew is still retrying the card, it waits (rule 45).
16. **A paused org** can't start voice calls (admin, team or learner: refused with 403 and a message saying why and
    what to do), can't give credits to learners, and so can't add new learners either (they come with starting
    credits, [People](people.md) rule 9; refused with 403; someone who already had their starting credits in this org
    gets none and can be added). Calls already running continue to their limit. Nothing
    else stops: pages, reports, billing, adding admin or team members. Pausing never removes credits.
17. **Unpause:** when the overdue renewal is paid and the org has no other overdue renewal of its current
    subscription, it is unpaused at once; the receipt email says whether the plan is active or still paused.
18. **Plan ended:** when staff cancel the Paid subscription in Meteroid (it's cancelled or ends), the org goes back to
    Trial and is unpaused. Customers ask TrainerTwin to cancel; there's no cancel button.

### Minute packs

19. **Buying packs** is for Paid orgs that aren't paused (Trial: refused, "available on the Paid plan"; paused:
    refused, "pay the overdue invoice first"). The app asks Meteroid for a pack invoice (Meteroid's top-up, sent as an
    invoice); Meteroid adds the credits as soon as the invoice is marked paid, and the phase 1 "credits added" email
    goes to the admin (phase 1's people email, from the usual sender). An unpaid pack invoice adds nothing and never
    pauses; it can still be paid later.

### Invoices, receipts and emails

20. **Marking paid:** a Razorpay payment (card, or bank transfer through Razorpay) marks its invoice paid
    automatically (rules 29–31). A payment made outside Razorpay is marked paid by staff in Meteroid. The app never
    prints bank details: an invoice without a payment link says to reply to the email for one. *Auto-renew:* an auto-renew
    charge marks its renewal invoice paid too (rule 41).
21. **Emails** come only from the app, from `billing@trainertwin.com` (reply-to `support@trainertwin.com`), to the
    org's billing emails (the org admin when there are none). Meteroid's own customer emails are off in every tenant.

    | Event | Email | Attached |
    | --- | --- | --- |
    | Invoice issued (any kind) | "Your TrainerTwin invoice INV-… : $… due …", with Pay now (rule 28) | The invoice PDF |
    | Due tomorrow (renewal only) | "Reminder: invoice … is due tomorrow" | The invoice PDF |
    | Paused (renewal only) | "Your TrainerTwin plan is paused" | The invoice PDF |
    | Upgrade cancelled | "Your upgrade was cancelled" | — |
    | Invoice paid (any kind) | "Payment received for INV-…", and what it did (Paid plan active, plan active again, credits added) | Receipt PDF and the invoice PDF |

    Each email goes out **once** per invoice and event (Resend idempotency key `billing-<event>-<invoice id>`, and the
    app's record of it), even when Meteroid sends a webhook again or a workflow step retries.

    *Auto-renew* (rules 39–48) keeps it to the fewest emails: one a month when the card is charged (the paid email,
    with the receipt and invoice), at most two when it fails and isn't fixed ("payment didn't go through", then
    "plan paused"). **No email ever names the card** (no network, no digits); the Billing page shows it.

    | Event | Email |
    | --- | --- |
    | Card saved | "Auto-renew is on": each renewal's amount and the next renewal day |
    | Renewal charged | "Your TrainerTwin plan has renewed: payment of $… received", receipt and invoice attached (no issued email before it) |
    | Charge declined | "Action needed: your TrainerTwin renewal payment didn't go through": the amount, the last day to pay before the plan pauses ("Pay by"), **Update card** |
    | Still unpaid at that day, or retries used up and overdue | "Plan paused", saying the payment couldn't be collected, with Pay now |
    | Back to Pay now before it's due (turned off, stopped, retries used up) | The invoice email, now with Pay now (key `billing-issued-<id>-paynow`) |
    | Turned off | "Auto-renew is off" |
    | Stopped by the bank or an expired card | "Auto-renew has stopped", **Set up auto-renew** |
    | A charge that paid nothing (rule 43) | Staff only: "Refund needed", to devops@foreverlearning.in, once per charge |
22. **The PDFs** are drawn by the app (`web/lib/billing/documents.ts`) in one layout (Stripe's), from Meteroid's
    invoice: its number, dates, lines, tax and the customer as it was when issued. Meteroid's own PDF isn't used (it
    can't be restyled and never shows a payment).
    - **Invoice** (the tax invoice): number, date of issue, date due, place of supply (state and code, or "outside
      India (export of services)"); the seller (name, address, GSTIN, email: Meteroid's invoicing entity, the one
      place the company's details are kept and edited) and the customer (name, address with state, GSTIN or tax ID,
      email); the amount due; Pay online while it's unpaid (rule 28); each line with SAC 998314 (and its period);
      taxable value, CGST/SGST or IGST, total; the export mention when exempt; "computer generated, needs no
      signature".
    - **Receipt** "RCPT-<invoice number>": the same header and lines, "amount paid on <date>", and a payment history
      (method, reference, date, amount). Downloadable from the Billing page (`/billing`) once paid.
    Each is kept as first sent (S3): later emails and downloads send that same copy, so an issued invoice never
    changes, even if the company's details later do.
23. **Invoices above $0 only:** a $0 invoice (the Credits subscription's monthly one) is never stored, shown or emailed.

### Keeping in step with Meteroid

24. **Webhooks** (signed, as in phase 1): `invoice.finalized` starts the invoice-issued workflow; `invoice.paid`
    starts the invoice-paid workflow; `invoice.voided` marks the copy void (no more reminders); `subscription.cancelled`
    and `subscription.ended` for the org's Paid subscription apply rule 18. Each workflow starts once per invoice and
    event. A customer that isn't an org is acknowledged and ignored.
25. **Daily check** (cron): for every billed org, reads Meteroid's recent invoices and repairs anything a lost
    webhook or a failed workflow left behind: a missing invoice copy (and its email), a payment not handled, a void,
    an overdue renewal not paused (or its email not sent), an overdue upgrade not cancelled (or not finished), an org
    paused with nothing overdue (unpaused), the Paid subscription ended in Meteroid (rule 18), a workflow that died
    before its email (claimed over 10 minutes ago). Reminders are best effort: a missed one isn't sent later.
26. **Meteroid down:** the Billing page (`/billing`) shows the app's copy; saving details, upgrading and buying packs fail with
    a message to try again (502) and change nothing. Starting a call reads only the app's copy, so calls never wait on
    Meteroid. Pausing and unpausing ask Meteroid first whether the invoice was paid, so they wait until it's back
    (the workflow step retries; the daily check catches up).

### Paying online (Razorpay, phase 3)

27. **One payment link per invoice.** Razorpay is always on: every unpaid invoice above $0, of any kind, gets one Razorpay payment link: its exact total and currency (USD), no partial payments, no expiry, the
    customer's billing name, first billing email and phone. Razorpay sends nothing itself (no email, SMS or reminders).
    The link is made once (its Razorpay reference is the invoice id: a retry finds it instead of making another),
    when the invoice is first handled: the invoice-issued workflow, an upgrade, a pack. An invoice whose org has no
    phone saved gets no link (bank transfer only) until it has one.
28. **Pay now** appears wherever the invoice does: the invoice, reminder and paused emails (a button), the invoice PDF
    ("Pay online" and the link), and the Billing page (`/billing`) (a button on each unpaid invoice and in the upgrade and paused
    notices). "Buy" takes the person straight to the payment page; after paying they come back
    to the Billing page (`/billing`), which shows the payment within seconds.
29. **A payment** (Razorpay's signed `payment_link.paid` webhook) counts only when the link is the invoice's and the
    amount and currency equal the invoice total. Then, once per Razorpay payment: the payment is recorded; the Meteroid
    invoice is marked paid with the Razorpay payment id as its reference, unless Meteroid already shows it paid; and
    rules 11, 17, 19 and 21 follow as for any paid invoice.
30. **Wrong amount, wrong currency or an unknown link:** nothing changes; it's logged for staff; Razorpay is answered
    200 so it stops retrying.
31. **Paid twice** (a card payment after a bank transfer was marked, or two payments): the invoice is marked paid once;
    the extra payment is recorded as a duplicate and logged for staff to refund by hand.
32. **A link closes** when its invoice is voided (an upgrade cancelled, staff) or paid another way: the app cancels it
    in Razorpay so it can't be paid again.
33. **Missed webhooks:** the daily check asks Razorpay about the link of every unpaid invoice and settles any paid one
    the same way (rule 29), and makes the links rule 27 is missing.
34. **Fee report:** every Razorpay payment is kept with its amount and currency, the INR it converted to, Razorpay's
    fee and the GST on that fee, the method and whether it was international.
    `web/scripts/billing-fee-report.ts --month YYYY-MM` writes them as a CSV for the accountant, with Razorpay's
    settlement id and date once settled. Refunds are done by hand in Razorpay and as a credit note in Meteroid.
35. **Phase 1 credit purchases** (a Razorpay link or invoice tied to a `CreditPurchase`) keep working through the same
    webhook, unchanged.

### Auto-renew (agreed 4 Dec 2026)

Built on the lab results in `plans/subscription-autorenew-lab.md`. Razorpay keeps the card and charges it; Meteroid
still issues every invoice; the app matches the two and sends every email.

#### Currency

36. **Billing currency comes from the billing country:** India → **INR**; every other country → **USD**, unless
    TrainerTwin has added that country's own currency (a short list kept in the app; none at first). Indian cards can
    only renew in INR (any bank, any network); international cards renew in USD or a local currency.
37. **One currency per org:** saving billing details sets the Meteroid customer's currency. Staff make the org's plan
    in that currency; packs use the minute price Meteroid has for it. The app refuses (409) to adopt a subscription,
    request a pack or turn on auto-renew when the customer's, the plan's or the Razorpay plan's currency differ, and
    logs it for staff. A country change that would change the currency is refused while the org is on Paid ("contact
    TrainerTwin to change your billing currency").

#### Turning it on and off

38. **Who and when:** admin or team of a **Paid** org that isn't paused, with billing details saved, whose plan is
    monthly or longer. Trial orgs: "available on the Paid plan". Auto-renew is optional; without it everything works
    as today (Pay now).
39. **Turn on:** the app makes (once per org and price) a Razorpay plan with the same amount, currency and period as
    the org's Meteroid plan, and a Razorpay subscription for it: first charge on the org's **next renewal day**,
    1,200 charges at most, Razorpay's customer emails and SMS off. Razorpay's checkout saves the card with a small
    refundable check. When Razorpay confirms it, the Billing page shows "Auto-renew on · card ending 4242 · next
    charge <amount> on <date>", and one "Auto-renew is on" email goes out. A started but unfinished checkout changes
    nothing and can be restarted.
40. **Turn off:** cancels the Razorpay subscription at once (nothing more is charged); the plan continues and its
    renewals go back to Pay now. One "Auto-renew is off" email. It can be turned on again (a new card check).

#### Each renewal

41. **A charge settles one invoice:** a Razorpay auto-renew payment that is captured counts only for the org whose
    subscription it is. It settles that org's **oldest unpaid renewal of its current Paid subscription** with
    **exactly the same total and currency**. Then, once per Razorpay payment: the charge is recorded (its payment id is
    unique) **before** the Meteroid invoice is marked paid with that payment id as the reference, and rules 11, 17
    and 21 follow as for any paid invoice (rule 29). Meteroid accepts the same payment twice, so our record is the
    only guard.
42. **A charge before its invoice** (Razorpay charges at 00:00 India time, which can be before Meteroid issues the
    invoice) is kept as **unapplied** and settles the invoice as soon as it is recorded (webhook, workflow or daily
    check).
43. **A charge that matches nothing** (another amount or currency, e.g. after a staff price change; or nothing unpaid
    after a day) settles nothing, is recorded as `mismatch`, and staff get one "Refund needed" email (devops@foreverlearning.in,
    with the Razorpay payment) to refund it by hand (as rule 31). The customer isn't emailed.
44. **No double payment:** while auto-renew is on and can still pay a renewal (before its charge day, or while
    Razorpay is retrying), that invoice gets **no payment link**, and **no issued email** (there's nothing to do);
    the PDF and the Billing page show no Pay now. No "due tomorrow" reminder for it. The paid email ("Your plan has
    renewed", receipt and invoice attached) is the month's only email. If it goes back to Pay now before it's due, its
    invoice email goes then, with Pay now.

#### When a charge fails

45. **Retries:** when Razorpay can't charge the card, one "Your renewal payment didn't go through" email with the
    last day to pay before the plan pauses and **Update card**, and a banner. Razorpay retries once a day for 3 days; updating the card retries at once. The org is **not paused**
    meanwhile, even past the invoice's due date, for at most **4 days past it**. Then the renewal is paid as before:
    it gets its payment link, the org is paused and the "plan paused" email (saying the payment couldn't be collected)
    can be paid (Razorpay may not allow a card
    change while it retries, seen in test mode on 5 Dec 2026, so the customer is never left unable to pay). A retry that
    still succeeds after it was paid another way is a duplicate to refund (rule 43).
46. **Retries used up** (Razorpay halts the subscription): the invoice falls back to today's flow: it gets its payment
    link (rule 27), and the org is paused at once if it's past due (rules 15–17), with the "plan paused" email.
    Auto-renew shows "stopped: update your card"; updating the card makes it charge the **next** renewal again (this
    one is paid with Pay now).
47. **Change card:** any time, through Razorpay's checkout. The Billing page shows the new card's network and last
    four digits. The app never stores card numbers.
48. **Stopped from outside** (the bank or the cardholder cancels the card's mandate, or the card expires and
    Razorpay cancels): one "Auto-renew has stopped" email with a button to set it up again; renewals go back to Pay now.

#### Keeping the two in step

49. **Plan ended** (rule 18): the app cancels the org's Razorpay subscription at once.
50. **Price change:** staff change the org's Meteroid plan. The org's Razorpay subscription moves to a new Razorpay
    plan at the end of its current cycle (staff script; Indian cards allow no other time). Until then a charge that
    no longer matches is a `mismatch` (rule 43) and that renewal is paid with Pay now. Before its first charge Razorpay
    allows no change at all: staff ask the customer to turn auto-renew off and on again (it then uses the new price).
51. **Webhooks** (Razorpay's signed webhook, as rule 29): subscription authenticated, activated, charged, pending,
    halted, cancelled, completed, updated, paused, resumed. Each changes the org's auto-renew state once; repeats
    change nothing.
52. **Daily check** (rule 25) also, for every org with auto-renew: reads the Razorpay subscription and its recent
    payments, records missed charges and settles them (rules 41–43), repairs the shown state and card, and cancels
    Razorpay subscriptions whose Meteroid subscription ended. A charge settled late never sends a second email.

## Checks (must always hold; `web/scripts/check-billing.ts`)

- Every `paid` org has a paid subscription id; every `trial` org with a paid subscription id has an unpaid `upgrade`
  invoice of it (one subscribed in the last hour may not have its copy yet).
- Every paused org is `paid` and has an overdue unpaid `renewal`.
- No `paid` org that isn't paused has a renewal of its current subscription unpaid since before yesterday (the 00:15 UTC
  daily check has had its chance).
- Every `BillingInvoice` belongs to a billed org and has a total above 0.
- Every Razorpay payment that settled an invoice is recorded once, and that invoice is paid; every unpaid invoice above
  $0 older than an hour whose org has a phone has a payment link.
- Every paid invoice has had its "paid" email; every invoice that isn't void its "issued" email, or had it skipped
  because auto-renew pays it (allowing an hour for a running workflow; the daily check sends any a dead workflow left).

- Auto-renew: every org's plan, Meteroid customer and active Razorpay plan share one currency; every
  `applied` auto charge settled exactly one paid invoice, and no invoice was settled by two; no unpaid renewal with
  auto-renew active has a payment link before its subscription halted; no Razorpay subscription is active for an org
  whose Paid subscription ended; no `unapplied` charge is older than a day.

Run in the test suites, in every release rehearsal, and after every release.
