"use client";

import { useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { PageSection, SECTION_CARD, SectionRow } from "@/components/page-section";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { api } from "@/lib/api";

/**
 * Auto-renew on the Billing page (specs/billing.md rules 38–48): turn it on (Razorpay's page saves the card), see which
 * card is charged and when, change the card (Razorpay's checkout), turn it off. Razorpay's answer arrives by webhook;
 * while its page is open this asks Razorpay every few seconds, so the page updates without a reload.
 */

type AutoRenew = { status: "created" | "on" | "retrying" | "stopped" | "paused"; card: string | null; amount: string; nextChargeAt: string | null; checkoutUrl: string | null } | null;

const QUERY = ["billing.overview"];
/** Asking Razorpay while its page is open: not too often (Razorpay limits the rate of calls). */
const POLL_MS = 10_000;
const POLL_FOR_MS = 3 * 60_000;
const day = (iso: string) => new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
const message = (error: unknown) => (error instanceof Error ? error.message : "Something went wrong. Try again.");

type RazorpayCheckout = new (options: Record<string, unknown>) => { open: () => void };

/** Razorpay's checkout script, loaded once, when the card is changed. */
function loadCheckout(): Promise<RazorpayCheckout> {
  const existing = (window as unknown as { Razorpay?: RazorpayCheckout }).Razorpay;
  if (existing) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://checkout.razorpay.com/v1/checkout.js";
    script.onload = () => resolve((window as unknown as { Razorpay: RazorpayCheckout }).Razorpay);
    script.onerror = () => reject(new Error("Razorpay's checkout couldn't load. Try again."));
    document.head.appendChild(script);
  });
}

export function AutoRenewSection({ autoRenew, available, blocked }: { autoRenew: AutoRenew; available: boolean; blocked: string | null }) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [confirmOff, setConfirmOff] = useState(false);
  const [pollUntil, setPollUntil] = useState(0);
  const refresh = () => queryClient.invalidateQueries({ queryKey: QUERY });
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);
  /** Polling for a card being saved (turn on), rather than a card change. */
  const waitingForCard = useRef(false);

  // While Razorpay's page is open (or a change is on its way): ask Razorpay, then re-read the page.
  useEffect(() => {
    if (!pollUntil) return;
    timer.current = setInterval(() => {
      // Done when time's up, or (turning on) once the card is saved.
      const current = (queryClient.getQueryData(QUERY) as { autoRenew?: AutoRenew } | undefined)?.autoRenew;
      if (Date.now() > pollUntil || (waitingForCard.current && current && current.status !== "created")) {
        setPollUntil(0);
        return;
      }
      void api.billing.autoRenewRefresh.mutate().then(refresh);
    }, POLL_MS);
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pollUntil]);

  /**
   * Turning on (or finishing it): Razorpay's checkout on this page saves the card; its payment carries this
   * auto-renew's id, so the card shows at once. Razorpay's own page (new tab) only when checkout can't open.
   */
  async function turnOn() {
    setBusy(true);
    try {
      const checkout = await api.billing.autoRenewOn.mutate();
      await refresh();
      const Razorpay = checkout.keyId ? await loadCheckout().catch(() => null) : null;
      if (!Razorpay || !checkout.keyId) {
        window.open(checkout.checkoutUrl, "_blank", "noopener");
        waitingForCard.current = true;
        setPollUntil(Date.now() + POLL_FOR_MS);
        setBusy(false);
        return;
      }
      new Razorpay({
        key: checkout.keyId,
        subscription_id: checkout.subscriptionId,
        notes: checkout.notes,
        name: "TrainerTwin",
        description: "Save your card for auto-renew",
        handler: (response: { razorpay_payment_id?: string }) => {
          if (!response.razorpay_payment_id) return;
          void api.billing.autoRenewCardChanged.mutate({ paymentId: response.razorpay_payment_id })
            .then(() => toast.success("Auto-renew is on."), () => { waitingForCard.current = true; setPollUntil(Date.now() + POLL_FOR_MS); })
            .then(refresh)
            .finally(() => setBusy(false));
        },
        modal: { ondismiss: () => setBusy(false) },
      }).open();
    } catch (error) {
      toast.error(message(error));
      setBusy(false);
    }
  }

  async function turnOff() {
    setBusy(true);
    try {
      await api.billing.autoRenewOff.mutate();
      setConfirmOff(false);
      toast.success("Auto-renew is off. Your plan continues; we'll email each invoice.");
      await refresh();
    } catch (error) {
      toast.error(message(error));
    } finally {
      setBusy(false);
    }
  }

  async function changeCard() {
    setBusy(true);
    try {
      const [{ keyId, subscriptionId, notes }, Razorpay] = await Promise.all([api.billing.autoRenewCardChange.mutate(), loadCheckout()]);
      new Razorpay({
        key: keyId,
        subscription_id: subscriptionId,
        subscription_card_change: 1,
        notes,
        name: "TrainerTwin",
        description: "Change the card for auto-renew",
        handler: (response: { razorpay_payment_id?: string }) => {
          if (!response.razorpay_payment_id) return;
          void api.billing.autoRenewCardChanged.mutate({ paymentId: response.razorpay_payment_id })
            .then(() => toast.success("Card changed."), (error: unknown) => toast.error(message(error)))
            .then(() => { waitingForCard.current = false; setPollUntil(Date.now() + 60_000); })
            .then(refresh);
        },
        modal: { ondismiss: () => setBusy(false) },
      }).open();
    } catch (error) {
      toast.error(message(error));
    } finally {
      setBusy(false);
    }
  }

  if (!available) return null;
  const off = !autoRenew;
  const status = autoRenew?.status;
  const detail = off
    ? blocked ?? "Off: we email each invoice for you to pay. Turn it on to charge your card automatically on each renewal."
    : status === "created"
      ? "Finish saving your card with Razorpay to turn it on."
      : `Charges your ${autoRenew.card ?? "saved card"} ${autoRenew.amount} on each renewal${autoRenew.nextChargeAt && status !== "stopped" ? ` · next ${day(autoRenew.nextChargeAt)}` : ""}.`;

  return (
    <PageSection title="Auto-renew">
      <div className={SECTION_CARD}>
        <SectionRow
            title={(
              <span className="flex items-center gap-2">
                Auto-renew
                {off ? <Badge variant="outline">Off</Badge>
                  : status === "created" ? <Badge variant="outline">Waiting for your card</Badge>
                  : status === "retrying" ? <Badge variant="destructive">Card declined</Badge>
                  : status === "stopped" ? <Badge variant="destructive">Stopped</Badge>
                  : status === "paused" ? <Badge variant="outline">Paused</Badge>
                  : <Badge variant="secondary">On</Badge>}
              </span>
            )}
            detail={detail}
          >
            {off ? <Button variant="default" loading={busy} disabled={Boolean(blocked)} onClick={() => void turnOn()}>Turn on auto-renew</Button> : null}
            {status === "created" ? (
              <>
                <Button variant="ghost" disabled={busy} onClick={() => setConfirmOff(true)}>Cancel</Button>
                <Button variant="default" loading={busy} onClick={() => void turnOn()}>Save card</Button>
              </>
            ) : null}
            {!off && status !== "created" ? (
              <>
                <Button variant="ghost" disabled={busy} onClick={() => setConfirmOff(true)}>Turn off</Button>
                <Button variant={status === "retrying" || status === "stopped" ? "default" : "secondary"} loading={busy} onClick={() => void changeCard()}>
                  {status === "retrying" || status === "stopped" ? "Update card" : "Change card"}
                </Button>
              </>
            ) : null}
        </SectionRow>
        {status === "retrying" ? (
          <div className="border-t border-(--border) p-5">
            <Alert variant="destructive">
              <AlertTitle>We couldn&apos;t charge your card</AlertTitle>
              <AlertDescription>We&apos;ll try again each day for 3 days. Update your card to pay now. Your plan keeps working meanwhile.</AlertDescription>
            </Alert>
          </div>
        ) : null}
        {status === "stopped" ? (
          <div className="border-t border-(--border) p-5">
            <Alert variant="destructive">
              <AlertTitle>Auto-renew stopped</AlertTitle>
              <AlertDescription>Your card was declined after 3 tries. Pay this renewal&apos;s invoice below, and update your card so the next one is charged.</AlertDescription>
            </Alert>
          </div>
        ) : null}
      </div>
      <Dialog open={confirmOff} onOpenChange={setConfirmOff}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{status === "created" ? "Cancel setting up auto-renew?" : "Turn off auto-renew?"}</DialogTitle>
            <DialogDescription>
              {status === "created" ? "Your card won't be saved." : "Your card won't be charged any more. Your plan continues: we'll email each invoice for you to pay."}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setConfirmOff(false)}>Keep it</Button>
            <Button variant="default" loading={busy} onClick={() => void turnOff()}>{status === "created" ? "Cancel set-up" : "Turn off"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageSection>
  );
}
