"use client";

import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { LoaderCircle, Pencil, Plus, Sparkles, X } from "lucide-react";
import { toast } from "sonner";
import { SECTION_CARD } from "@/components/page-section";
import { Button } from "@/components/ui/button";
import { twinClient } from "@/lib/twin/client";
import type { TwinOutputs } from "@/lib/twin/trpc";
import { cn } from "@/lib/utils";

type Topic = TwinOutputs["dosDonts"]["list"][number];
type Rule = Topic["dos"][number];
type Kind = "do" | "dont";

const message = (error: unknown) => (error instanceof Error && error.message ? error.message : "That wasn't saved. Try again.");

export const dosDontsKey = (slug: string) => ["twin.dosDonts", slug];

/**
 * Do's & Don'ts (a Configure tab): per skill, its main rules, from the playbook ("Suggest from playbook") or written by
 * the studio, saved as they go (lib/twin/playbook-rules.ts). Looking never picks anything. The twin doesn't read them yet.
 */
export function TwinDosDonts({ slug }: { slug: string }) {
  const queryClient = useQueryClient();
  const list = useQuery({ queryKey: dosDontsKey(slug), queryFn: () => twinClient.dosDonts.list.query({ slug }) });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: dosDontsKey(slug) });

  if (list.isPending) {
    return (
      <p className="m-0 flex items-center gap-2 py-6 text-sm text-muted-foreground" role="status">
        <LoaderCircle className="size-4 animate-spin" aria-hidden /> Loading your Do&apos;s &amp; Don&apos;ts…
      </p>
    );
  }
  if (list.isError) {
    return (
      <div className="flex items-center gap-3 py-6 text-sm text-muted-foreground">
        Couldn&apos;t load your Do&apos;s &amp; Don&apos;ts.
        <Button variant="secondary" onClick={() => void list.refetch()}>Try again</Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-4">
      <p className="m-0 text-sm text-muted-foreground">
        The main rules of each skill, in your words. Each list is shared by every twin that uses the skill. Your twin doesn&apos;t follow these yet.
      </p>
      {list.data.length === 0 ? (
        <p className="m-0 py-6 text-sm text-muted-foreground">No skills yet: Do&apos;s &amp; Don&apos;ts are kept per skill.</p>
      ) : null}
      {list.data.map((topic) => <TopicCard key={topic.skillAgentId} slug={slug} topic={topic} onChanged={refresh} />)}
    </div>
  );
}

/** One skill: its Do's and Don'ts, and "Suggest from playbook". */
function TopicCard({ slug, topic, onChanged }: { slug: string; topic: Topic; onChanged: () => void }) {
  const [suggesting, setSuggesting] = useState(false);
  const empty = topic.dos.length === 0 && topic.donts.length === 0;
  const outdated = [...topic.dos, ...topic.donts].some((rule) => rule.inPlaybook === false);

  const suggest = async () => {
    setSuggesting(true);
    try {
      const { added } = await twinClient.dosDonts.suggest.mutate({ slug, skillAgentId: topic.skillAgentId });
      if (added) toast.success(`Added ${added} from the playbook`);
      else toast("Nothing new in the playbook");
      onChanged();
    } catch (error) {
      toast.error(message(error));
    } finally {
      setSuggesting(false);
    }
  };

  return (
    <article aria-label={topic.name} className={cn(SECTION_CARD, "flex flex-col gap-4 p-6")}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="m-0 text-sm font-semibold">{topic.name}</h3>
          {outdated ? <p className="m-0 mt-1 text-xs text-caution">The playbook changed since some of these were picked. Check the ones marked below.</p> : null}
        </div>
        <Button variant="secondary" loading={suggesting} onClick={() => void suggest()}>
          <Sparkles aria-hidden /> Suggest from playbook
        </Button>
      </div>
      {empty && !suggesting ? <p className="m-0 text-sm text-muted-foreground">No rules yet. Suggest them from the playbook, or add your own.</p> : null}
      {suggesting ? <p className="m-0 text-sm text-muted-foreground" role="status">Reading the playbook…</p> : null}
      <RuleList slug={slug} topic={topic} kind="do" rules={topic.dos} onChanged={onChanged} />
      <RuleList slug={slug} topic={topic} kind="dont" rules={topic.donts} onChanged={onChanged} />
    </article>
  );
}

/** One kind's lines in a skill, with "Add". */
function RuleList({ slug, topic, kind, rules, onChanged }: { slug: string; topic: Topic; kind: Kind; rules: Rule[]; onChanged: () => void }) {
  const [adding, setAdding] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const label = kind === "do" ? "Do" : "Don't";

  const add = async () => {
    const text = adding?.trim();
    if (!text) return;
    setSaving(true);
    try {
      await twinClient.dosDonts.add.mutate({ slug, skillAgentId: topic.skillAgentId, kind, text });
      setAdding(null);
      onChanged();
    } catch (error) {
      toast.error(message(error));
    } finally {
      setSaving(false);
    }
  };

  return (
    <section aria-label={`${topic.name}: ${label}`} className="flex flex-col gap-2">
      <p className={cn("m-0 text-xs font-semibold tracking-wide uppercase", kind === "do" ? "text-success" : "text-caution")}>
        {kind === "do" ? "✓ Do" : "✕ Don't"}
      </p>
      {rules.length ? (
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0">
          {rules.map((rule) => <RuleLine key={rule.id} rule={rule} onChanged={onChanged} />)}
        </ul>
      ) : null}
      {adding === null ? (
        <button type="button" onClick={() => setAdding("")} className="flex items-center gap-1 self-start text-xs font-medium text-muted-foreground underline-offset-2 hover:underline">
          <Plus className="size-3.5" aria-hidden /> Add a {label}
        </button>
      ) : (
        <form
          className="flex items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void add();
          }}
        >
          <input
            autoFocus
            value={adding}
            maxLength={500}
            onChange={(event) => setAdding(event.target.value)}
            placeholder={kind === "do" ? "I always…" : "I never…"}
            aria-label={`New ${label}`}
            className="h-9 min-w-0 flex-1 rounded-lg border bg-background px-3 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          />
          <Button type="button" variant="ghost" onClick={() => setAdding(null)}>Cancel</Button>
          <Button type="submit" variant="default" loading={saving} disabled={!adding.trim()}>Add</Button>
        </form>
      )}
    </section>
  );
}

/** One line: its words, where it came from, and edit / remove (with Undo). */
function RuleLine({ rule, onChanged }: { rule: Rule; onChanged: () => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  const [showOriginal, setShowOriginal] = useState(false);
  const [saving, setSaving] = useState(false);

  const save = async () => {
    const text = editing?.trim();
    if (!text) return;
    setSaving(true);
    try {
      await twinClient.dosDonts.edit.mutate({ id: rule.id, text });
      setEditing(null);
      onChanged();
    } catch (error) {
      toast.error(message(error));
    } finally {
      setSaving(false);
    }
  };

  const remove = async () => {
    try {
      await twinClient.dosDonts.remove.mutate({ id: rule.id });
      onChanged();
      toast("Removed", {
        action: {
          label: "Undo",
          onClick: () => void twinClient.dosDonts.remove.mutate({ id: rule.id, restore: true }).then(onChanged, (error: unknown) => toast.error(message(error))),
        },
      });
    } catch (error) {
      toast.error(message(error));
    }
  };

  if (editing !== null) {
    return (
      <li>
        <form
          className="flex items-start gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <textarea
            autoFocus
            rows={2}
            value={editing}
            maxLength={500}
            onChange={(event) => setEditing(event.target.value)}
            aria-label="Edit this rule"
            className="min-w-0 flex-1 resize-none rounded-lg border bg-background px-3 py-2 text-sm outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          />
          <Button type="button" variant="ghost" onClick={() => setEditing(null)}>Cancel</Button>
          <Button type="submit" variant="default" loading={saving} disabled={!editing.trim()}>
            Save
          </Button>
        </form>
      </li>
    );
  }

  const tags = [
    rule.source === "edited" ? `Edited${rule.editedBy ? ` by ${rule.editedBy}` : ""}` : null,
    rule.source === "added" ? `Added${rule.editedBy ? ` by ${rule.editedBy}` : ""}` : null,
  ].filter(Boolean);
  return (
    <li className="group flex items-start gap-2 rounded-lg px-2 py-1.5 hover:bg-muted/50">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm">{rule.text}</span>
        {tags.length || rule.originalText || rule.inPlaybook === false ? (
          <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
            {tags.map((tag) => <span key={tag}>{tag}</span>)}
            {rule.inPlaybook === false ? <span className="text-caution">No longer in the playbook</span> : null}
            {rule.originalText ? (
              <button type="button" className="underline-offset-2 hover:underline" aria-expanded={showOriginal} onClick={() => setShowOriginal((open) => !open)}>
                {showOriginal ? "Hide the playbook's words" : "From your playbook"}
              </button>
            ) : null}
          </span>
        ) : null}
        {showOriginal && rule.originalText ? <span className="text-xs text-muted-foreground italic">Playbook: “{rule.originalText}”</span> : null}
      </div>
      <Button variant="ghost" iconOnly aria-label={`Edit: ${rule.text}`} onClick={() => setEditing(rule.text)}>
        <Pencil />
      </Button>
      <Button variant="ghost" iconOnly aria-label={`Remove: ${rule.text}`} onClick={() => void remove()}>
        <X />
      </Button>
    </li>
  );
}
