import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError, Select } from "@cadence/screen-ui";
import {
  serviceCall as transportCall,
  type CustomerCallArgs,
  type QuoteLine,
} from "../../../bridge/services";
import { patchRoute } from "../../../bridge/route";
import { parseNoteRecord, type DealRecord, type HostScope } from "../hostActions";
import { useLocale } from "../locale";
import { DateTimePicker, dateDraftToEpochSeconds } from "../DateTimePicker";

export type Customer360Event = {
  event_id: string;
  customer_id: string;
  kind: string;
  occurred_at: number;
  actor: string | null;
  origin: string;
  summary: string;
  subject_ref?: { kind?: string; id?: string; revision?: number };
};
type Event = Customer360Event;
type Coverage = { source: string; state: string; earliest_at?: number };
type Page = { events: Event[]; coverage: Coverage[]; next_cursor: string | null };
type Source = {
  revision: number;
  record_origin: null | { method: string; occurred_at: number; ref?: string };
  acquisition: null | {
    channel: string;
    detail?: string;
    first_observed_at?: number;
    evidence_ref?: string;
  };
};
type Document = {
  kind: "quote" | "invoice";
  id: string;
  number: string;
  title: string;
  status: string;
  version?: number;
  revision?: number;
  currency?: string;
  total_minor?: number | null;
  due_date?: string;
  valid_through?: string;
  lines?: QuoteLine[];
  invoice_id?: string;
};
type Documents = {
  documents: Document[];
  next_cursor: string | null;
  accounting: {
    state: "available" | "restricted" | "unavailable" | "not_connected";
    accounting_contact_id?: string | null;
    link_revision?: number;
  };
};
export type ActivitySummary = {
  count: number;
  hasMore: boolean;
  latest: Customer360Event | null;
  recent: Customer360Event[];
};
export type DocumentsSummary = {
  count: number;
  hasMore: boolean;
  accountingState: Documents["accounting"]["state"];
  accountingContactId: string | null;
};

const availabilityLabels: Readonly<Record<string, string>> = {
  available: "Available",
  partial: "Partially available",
  restricted: "Restricted",
  unavailable: "Unavailable",
  not_connected: "Not connected",
};
type Receipt =
  | { status: "applied"; record_id: string; revision?: number; event_id?: string }
  | { status: "pending"; action_id: string };
type Props = { scope: HostScope; customerId: string; canWrite: boolean; actions: string[]; onAccessLost?: () => void };
const kinds = [
  "profile",
  "consent",
  "import",
  "note",
  "interaction",
  "deal",
  "task",
  "quote",
  "invoice",
  "message",
  "campaign",
];
const channels = ["unknown", "referral", "web", "paid", "event", "inbound", "other"];
type ComposerMode = "note" | "interaction" | "task";

const readableError = (error: unknown) =>
  error instanceof Error ? error.message : "Request failed";

export function isCustomerAccessLost(error: unknown, customerLevel = false): boolean {
  return error instanceof ApiError &&
    ([401, 403].includes(error.status) || (customerLevel && error.status === 404) ||
      ["unauthorized", "forbidden", "record_access_required", "record_access_unavailable"].includes(error.code ?? "") ||
      (customerLevel && error.code === "not_found"));
}

function serviceCall<T, K extends keyof CustomerCallArgs = keyof CustomerCallArgs>(
  scope: HostScope,
  verb: K,
  args: CustomerCallArgs[K],
  requestId?: string,
): Promise<T> {
  return requestId
    ? transportCall<T>(scope, "records.update", {
        crm_operation: verb,
        crm_args: args,
        request_id: requestId,
      })
    : transportCall<T>(scope, "records.show", { crm_operation: verb, crm_args: args });
}

export function useCustomer360Mutation(scope: HostScope, refresh: () => void, onAccessLost?: () => void) {
  const { t } = useLocale();
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const intent = useRef<{ material: string; requestId: string } | null>(null);
  const live = useRef(true);
  const epoch = useRef(0);
  const reset = () => {
    epoch.current++;
    intent.current = null;
    setMessage("");
    setBusy(false);
  };
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  async function run<K extends keyof CustomerCallArgs>(
    verb: K,
    args: CustomerCallArgs[K],
  ): Promise<boolean> {
    if (busy) return false;
    const current = epoch.current;
    const material = JSON.stringify([verb, args]);
    if (intent.current?.material !== material)
      intent.current = { material, requestId: crypto.randomUUID() };
    setBusy(true);
    setMessage("");
    try {
      const receipt = await serviceCall<Receipt, K>(scope, verb, args, intent.current.requestId);
      if (!live.current || current !== epoch.current) return false;
      if (receipt?.status === "pending" && typeof receipt.action_id === "string") {
        intent.current = null;
        setMessage(`${t("Pending review")}: ${receipt.action_id}`);
        return false;
      }
      if (receipt?.status !== "applied" || typeof receipt.record_id !== "string")
        throw new Error(t("The host did not return an applied receipt."));
      intent.current = null;
      setMessage(`${t("Applied")}: ${receipt.record_id}`);
      refresh();
      return true;
    } catch (error) {
      if (!live.current || current !== epoch.current) return false;
      if (onAccessLost && isCustomerAccessLost(error, true)) {
        try {
          // A write refusal can also mean a missing child record or read-only access.
          await serviceCall<Source>(scope, "source.show", { customer_id: args.customer_id });
        } catch (readError) {
          if (!live.current || current !== epoch.current) return false;
          if (isCustomerAccessLost(readError, true)) {
            intent.current = null;
            onAccessLost();
            return false;
          }
        }
        if (!live.current || current !== epoch.current) return false;
      }
      setMessage(readableError(error));
      return false;
    } finally {
      if (live.current && current === epoch.current) setBusy(false);
    }
  }
  return { busy, message, run, reset };
}

export function CustomerSource({
  scope,
  customerId,
  canWrite,
  actions,
  onAccessLost,
  compact = false,
  onLoaded,
}: Props & {
  compact?: boolean;
  onLoaded?: (info: { acquisitionChannel: string | null }) => void;
}) {
  const { t, formatDate } = useLocale();
  const [source, setSource] = useState<Source | null>(null);
  const [error, setError] = useState("");
  const [generation, setGeneration] = useState(0);
  const [editing, setEditing] = useState(false);
  const [channel, setChannel] = useState("unknown");
  const [detail, setDetail] = useState("");
  const [evidence, setEvidence] = useState("");
  const [reason, setReason] = useState("");
  const [first, setFirst] = useState("");
  const sourceTrigger = useRef<HTMLButtonElement>(null);
  const cancelSource = () => {
    if (mutation.busy) return;
    setEditing(false);
    sourceTrigger.current?.focus();
  };
  const sourceEpoch = useRef(0);
  const loseAccess = () => {
    sourceEpoch.current++;
    setSource(null);
    setEditing(false);
    setDetail("");
    setEvidence("");
    setReason("");
    onAccessLost?.();
  };
  const mutation = useCustomer360Mutation(scope, () => setGeneration((n) => n + 1), loseAccess);
  useEffect(() => {
    let live = true;
    const epoch = sourceEpoch.current;
    setSource(null);
    setError("");
    void serviceCall<Source>(scope, "source.show", { customer_id: customerId })
      .then((value) => {
        if (live && epoch === sourceEpoch.current) {
          setSource(value);
          onLoaded?.({ acquisitionChannel: value.acquisition?.channel ?? null });
        }
      })
      .catch((err) => {
        if (!live || epoch !== sourceEpoch.current) return;
        if (isCustomerAccessLost(err, true)) loseAccess();
        else setError(readableError(err));
      });
    return () => {
      live = false;
    };
  }, [scope, customerId, generation]);

  const date = (at: number) => formatDate(at * 1000, { dateStyle: "medium" });
  return (
    <section className={compact ? "crm-source-compact" : "crm-sect customer-360-source"} aria-label={t("Customer source")}>
      <div className="customer-section-heading">
        {compact ? (
          <span className="text-micro text-ink-400 font-medium">{t("Customer source")}</span>
        ) : (
          <h4>{t("Customer source")}</h4>
        )}
        {canWrite && source && actions.includes("source.set") && (
          <button
            type="button"
            className="btn btn-sm btn-ghost"
            ref={sourceTrigger}
            aria-expanded={editing}
            onClick={() => {
              setChannel(source.acquisition?.channel ?? "unknown");
              setDetail(source.acquisition?.detail ?? "");
              setEvidence(source.acquisition?.evidence_ref ?? "");
              setReason("");
              setFirst(
                source.acquisition?.first_observed_at
                  ? new Date(source.acquisition.first_observed_at * 1000).toISOString().slice(0, 10)
                  : "",
              );
              setEditing(true);
            }}
          >
            {t("Edit source")}
          </button>
        )}
      </div>
      {error ? (
        <p role="alert" className="text-micro text-fail">{error}</p>
      ) : !source ? (
        <p className="text-micro text-ink-400">{t("Loading source…")}</p>
      ) : (
        <dl className={compact ? "crm-source-kv" : "customer-360-source-grid"}>
          <div>
            <dt>{t("Record creation")}</dt>
            <dd>
              {source.record_origin
                ? `${source.record_origin.method} · ${date(source.record_origin.occurred_at)}${source.record_origin.ref ? ` · ${source.record_origin.ref}` : ""}`
                : t("Not recorded")}
            </dd>
          </div>
          <div>
            <dt>{t("First-known acquisition")}</dt>
            <dd>
              {source.acquisition
                ? [
                    t(source.acquisition.channel),
                    source.acquisition.detail,
                    source.acquisition.first_observed_at
                      ? date(source.acquisition.first_observed_at)
                      : null,
                    source.acquisition.evidence_ref,
                  ]
                    .filter(Boolean)
                    .join(" · ")
                : t("Not recorded")}
            </dd>
          </div>
        </dl>
      )}
      {editing && source && (
        <form
          className="crm-source-form"
          onKeyDown={(event) => {
            if (event.key !== "Escape" || mutation.busy) return;
            event.preventDefault();
            event.stopPropagation();
            cancelSource();
          }}
          onSubmit={async (e) => {
            e.preventDefault();
            const firstObservedAt = dateDraftToEpochSeconds(first);
            const applied = await mutation.run("source.set", {
              customer_id: customerId,
              expected_revision: source.revision,
              channel,
              ...(detail.trim() ? { detail: detail.trim() } : {}),
              ...(evidence.trim() ? { evidence_ref: evidence.trim() } : {}),
              ...(reason.trim() ? { reason: reason.trim() } : {}),
              ...(firstObservedAt !== undefined ? { first_observed_at: firstObservedAt } : {}),
            });
            if (applied) setEditing(false);
          }}
        >
          <div className="crm-field-stack">
            <span>{t("Acquisition channel")}</span>
            <Select
              full
              aria-label={t("Acquisition channel")}
              value={channel}
              onChange={setChannel}
              options={channels.map((x) => ({ value: x, label: t(x) }))}
            />
          </div>
          <label className="crm-field-stack">
            <span>{t("Details")}</span>
            <input className="field" value={detail} onChange={(e) => setDetail(e.target.value)} />
          </label>
          <label className="crm-field-stack">
            <span>{t("Evidence reference")}</span>
            <input className="field" value={evidence} onChange={(e) => setEvidence(e.target.value)} />
          </label>
          <div className="crm-field-stack">
            <span>{t("First observed date")}</span>
            <DateTimePicker
              mode="date"
              aria-label={t("First observed date")}
              value={first}
              onChange={setFirst}
            />
          </div>
          <label className="crm-field-stack">
            <span>{t("Reason for correction")}</span>
            <input className="field" value={reason} onChange={(e) => setReason(e.target.value)} />
          </label>
          <div className="crm-inline-actions">
            <button type="submit" className="btn btn-sm btn-primary" disabled={mutation.busy}>{t("Save source")}</button>
            <button type="button" className="btn btn-sm" disabled={mutation.busy} onClick={cancelSource}>
              {t("Cancel")}
            </button>
          </div>
        </form>
      )}
      {mutation.message && <p role="status" className="text-micro text-ink-400">{mutation.message}</p>}
    </section>
  );
}

export function CustomerActivity({
  scope,
  customerId,
  canWrite,
  actions,
  onAccessLost,
  deals = [],
  nextDealCursor,
  dealsLoading,
  dealsError,
  loadMoreDeals,
  focusRequest = 0,
  onSummaryLoaded,
  onTaskCreated,
}: Props & {
  deals?: DealRecord[];
  nextDealCursor?: string | null;
  dealsLoading?: boolean;
  dealsError?: string | null;
  loadMoreDeals?: () => void;
  focusRequest?: number;
  onSummaryLoaded?: (summary: ActivitySummary) => void;
  onTaskCreated?: () => void;
}) {
  const { t, formatDate } = useLocale();
  const [kind, setKind] = useState("");
  const [page, setPage] = useState<Page | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [generation, setGeneration] = useState(0);
  const [selected, setSelected] = useState<Event | null>(null);
  const [confirmArchive, setConfirmArchive] = useState<string | null>(null);

  const availableModes = useMemo<ComposerMode[]>(() => {
    const modes: ComposerMode[] = [];
    if (actions.includes("note.create")) modes.push("note");
    if (actions.includes("activity.log")) modes.push("interaction");
    if (actions.includes("task.create")) modes.push("task");
    return modes;
  }, [actions]);
  const [composerMode, setComposerMode] = useState<ComposerMode>(() => availableModes[0] ?? "note");
  useEffect(() => {
    if (availableModes.length > 0 && !availableModes.includes(composerMode)) {
      setComposerMode(availableModes[0]!);
    }
  }, [availableModes, composerMode]);

  const [note, setNote] = useState("");
  const [summary, setSummary] = useState("");
  const [interaction, setInteraction] = useState("whatsapp");
  const [direction, setDirection] = useState<"outbound" | "inbound" | "internal">("outbound");
  const [deal, setDeal] = useState<DealRecord | null>(null);
  const customerDeals = deals.filter((item) => item.customerId === customerId);
  const selectedDeal = deal?.customerId === customerId ? deal : null;
  const [task, setTask] = useState("");
  const [due, setDue] = useState("");
  const [priority, setPriority] = useState<"low" | "medium" | "high">("medium");
  const composerInputRef = useRef<HTMLInputElement | HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (focusRequest <= 0) return;
    if (availableModes.includes("interaction")) setComposerMode("interaction");
    requestAnimationFrame(() => composerInputRef.current?.focus());
  }, [focusRequest, availableModes]);

  const request = useRef(0);
  const detailRequest = useRef(0);
  const accessEpoch = useRef(0);
  const loseAccess = () => {
    accessEpoch.current++;
    request.current++;
    detailRequest.current++;
    setPage(null);
    setSelected(null);
    setConfirmArchive(null);
    setBusy(false);
    onAccessLost?.();
  };
  const mutation = useCustomer360Mutation(scope, () => setGeneration((n) => n + 1), loseAccess);

  async function archiveNote(event: Event) {
    const id = event.subject_ref?.id;
    const epoch = accessEpoch.current;
    if (!id) return;
    try {
      const result = await transportCall<{ record: unknown }>(scope, "records.show", {
        table: "notes",
        record_id: id,
      });
      if (epoch !== accessEpoch.current) return;
      const noteRec = parseNoteRecord(result.record);
      if (noteRec.id !== id || noteRec.customerId !== customerId || noteRec.archivedAt !== null)
        throw new Error(t("This note is no longer available."));
      if (
        await mutation.run("note.archive", {
          customer_id: customerId,
          note_id: id,
          expected_revision: noteRec.revision,
        })
      )
        setSelected(null);
    } catch (err) {
      if (epoch !== accessEpoch.current) return;
      if (isCustomerAccessLost(err)) loseAccess();
      else setError(readableError(err));
    }
  }

  async function load(after?: string) {
    const n = ++request.current;
    const epoch = accessEpoch.current;
    setBusy(true);
    setError("");
    try {
      const result = await serviceCall<Page>(scope, "timeline.list", {
        customer_id: customerId,
        ...(kind ? { kinds: [kind] } : {}),
        ...(after ? { after } : {}),
        limit: 30,
      });
      if (n !== request.current) return;
      setPage((old) => {
        const nextPage = after && old ? { ...result, events: [...old.events, ...result.events] } : result;
        if (!kind) {
          onSummaryLoaded?.({
            count: nextPage.events.length,
            hasMore: Boolean(nextPage.next_cursor),
            latest: nextPage.events[0] ?? null,
            recent: nextPage.events.slice(0, 4),
          });
        }
        return nextPage;
      });
    } catch (err) {
      if (epoch !== accessEpoch.current) return;
      if (isCustomerAccessLost(err, true)) {
        loseAccess();
        return;
      }
      if (n === request.current) {
        setPage(null);
        setError(readableError(err));
      }
    } finally {
      if (n === request.current) setBusy(false);
    }
  }

  useEffect(() => {
    setPage(null);
    void load();
    return () => {
      request.current++;
      accessEpoch.current++;
      detailRequest.current++;
    };
  }, [scope, customerId, kind, generation]);

  const date = (at: number) => formatDate(at * 1000, { dateStyle: "medium", timeStyle: "short" });
  const visibleComposer = canWrite && availableModes.length > 0;

  return (
    <section className="crm-activity-wrap" aria-label={t("Activity")}>
      {visibleComposer && (
        <div className="crm-composer">
          {availableModes.length > 1 && (
            <div className="crm-composer-head">
              <div className="crm-composer-tabs" role="tablist" aria-label={t("Quick capture")}>
                {availableModes.map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    role="tab"
                    aria-selected={composerMode === mode}
                    onClick={() => setComposerMode(mode)}
                  >
                    {t(mode === "note" ? "Note" : mode === "interaction" ? "Interaction" : "Follow-up")}
                  </button>
                ))}
              </div>
            </div>
          )}

          {composerMode === "note" && actions.includes("note.create") && (
            <form
              className="crm-composer-form"
              onSubmit={async (e) => {
                e.preventDefault();
                if (
                  await mutation.run("note.create", { customer_id: customerId, body: note.trim() })
                )
                  setNote("");
              }}
            >
              <label className="crm-field-stack">
                <span className="crm-sr-label">{t("Quick note")}</span>
                <textarea
                  ref={(el) => {
                    if (composerMode === "note") composerInputRef.current = el;
                  }}
                  className="field"
                  required
                  maxLength={4000}
                  placeholder={t("Write an internal note about this customer…")}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
              </label>
              <div className="crm-composer-foot">
                <button type="submit" className="btn btn-sm btn-primary" disabled={mutation.busy || !note.trim()}>
                  {t("Save note")}
                </button>
              </div>
            </form>
          )}

          {composerMode === "interaction" && actions.includes("activity.log") && (
            <form
              className="crm-composer-form"
              onSubmit={async (e) => {
                e.preventDefault();
                if (
                  await mutation.run("activity.log", {
                    customer_id: customerId,
                    kind: interaction,
                    direction,
                    summary: summary.trim(),
                    ...(selectedDeal ? { deal_id: selectedDeal.id } : {}),
                  })
                )
                  setSummary("");
              }}
            >
              <label className="crm-field-stack">
                <span>{t("Interaction summary")}</span>
                <input
                  ref={(el) => {
                    if (composerMode === "interaction") composerInputRef.current = el;
                  }}
                  className="field"
                  required
                  placeholder={t("Log a WhatsApp message, call, meeting, or email…")}
                  value={summary}
                  onChange={(e) => setSummary(e.target.value)}
                />
              </label>
              <div className="crm-composer-meta">
                <div className="crm-field-stack">
                  <span>{t("Interaction type")}</span>
                  <Select
                    full
                    aria-label={t("Interaction type")}
                    value={interaction}
                    onChange={setInteraction}
                    options={["whatsapp", "call", "meeting", "email", "other"].map((x) => ({
                      value: x,
                      label: t(x),
                    }))}
                  />
                </div>
                <div className="crm-field-stack">
                  <span>{t("Direction")}</span>
                  <Select
                    full
                    aria-label={t("Direction")}
                    value={direction}
                    onChange={(value) => setDirection(value as "outbound" | "inbound" | "internal")}
                    options={[
                      { value: "outbound", label: t("Outbound") },
                      { value: "inbound", label: t("Inbound") },
                      { value: "internal", label: t("Internal") },
                    ]}
                  />
                </div>
                {(customerDeals.length > 0 || selectedDeal || nextDealCursor) && (
                  <div className="crm-field-stack">
                    <span>{t("Deal (optional)")}</span>
                    <Select
                      full
                      aria-label={t("Deal (optional)")}
                      value={selectedDeal?.id ?? ""}
                      onChange={(value) =>
                        setDeal(
                          value
                            ? ([...(selectedDeal ? [selectedDeal] : []), ...customerDeals].find(
                                (item) => item.id === value,
                              ) ?? null)
                            : null,
                        )
                      }
                      options={[
                        { value: "", label: t("No deal") },
                        ...(selectedDeal && !customerDeals.some((item) => item.id === selectedDeal.id)
                          ? [{ value: selectedDeal.id, label: selectedDeal.title }]
                          : []),
                        ...customerDeals.map((item) => ({ value: item.id, label: item.title })),
                      ]}
                    />
                  </div>
                )}
              </div>
              {dealsError && <p role="alert" className="text-micro text-fail">{dealsError}</p>}
              <div className="crm-composer-foot">
                {nextDealCursor && loadMoreDeals && (
                  <button type="button" className="btn btn-sm btn-ghost" disabled={dealsLoading} onClick={loadMoreDeals}>
                    {t("Load more deals")}
                  </button>
                )}
                <button type="submit" className="btn btn-sm btn-primary" disabled={mutation.busy || !summary.trim()}>
                  {t("Log activity")}
                </button>
              </div>
            </form>
          )}

          {composerMode === "task" && actions.includes("task.create") && (
            <form
              className="crm-composer-form"
              onSubmit={async (e) => {
                e.preventDefault();
                const dueAtSeconds = dateDraftToEpochSeconds(due);
                if (
                  await mutation.run("task.create", {
                    customer_id: customerId,
                    title: task.trim(),
                    priority,
                    ...(dueAtSeconds !== undefined ? { due_at: dueAtSeconds } : {}),
                  })
                ) {
                  setTask("");
                  setDue("");
                  onTaskCreated?.();
                }
              }}
            >
              <label className="crm-field-stack">
                <span>{t("Follow-up")}</span>
                <input
                  ref={(el) => {
                    if (composerMode === "task") composerInputRef.current = el;
                  }}
                  className="field"
                  required
                  placeholder={t("Add a follow-up task title…")}
                  value={task}
                  onChange={(e) => setTask(e.target.value)}
                />
              </label>
              <div className="crm-composer-meta">
                <div className="crm-field-stack">
                  <span>{t("Due date")}</span>
                  <DateTimePicker
                    mode="datetime"
                    aria-label={t("Due date")}
                    value={due}
                    onChange={setDue}
                  />
                </div>
                <div className="crm-field-stack">
                  <span>{t("Priority")}</span>
                  <Select
                    full
                    aria-label={t("Priority")}
                    value={priority}
                    onChange={(value) => setPriority(value as "low" | "medium" | "high")}
                    options={[
                      { value: "low", label: t("Low") },
                      { value: "medium", label: t("Medium") },
                      { value: "high", label: t("High") },
                    ]}
                  />
                </div>
              </div>
              <div className="crm-composer-foot">
                <button type="submit" className="btn btn-sm btn-primary" disabled={mutation.busy || !task.trim()}>
                  {t("Add task")}
                </button>
              </div>
            </form>
          )}
          {mutation.message && <p role="status" className="text-micro text-ink-400">{mutation.message}</p>}
        </div>
      )}
      {!visibleComposer && mutation.message && (
        <p role="status" className="text-micro text-ink-400">{mutation.message}</p>
      )}

      <section className="crm-section-card">
        <div className="crm-section-card-head">
          <div className="crm-filter-pills" role="group" aria-label={t("Filter activity")}>
            <button
              type="button"
              className={`chip ${kind === "" ? "crm-chip-on" : ""}`}
              aria-pressed={kind === ""}
              onClick={() => setKind("")}
            >
              {t("All activity")}
            </button>
            {kinds.map((x) => (
              <button
                key={x}
                type="button"
                className={`chip ${kind === x ? "crm-chip-on" : ""}`}
                aria-pressed={kind === x}
                onClick={() => setKind(x)}
              >
                {t(x)}
              </button>
            ))}
          </div>
          <details className="crm-coverage">
            <summary>{t("History coverage")}</summary>
            <div className="crm-coverage-body">
              <p className="text-micro text-ink-400">
                {t("Available history is shown below; missing activity may not have been recorded.")}
              </p>
              {page?.coverage.map((c) => (
                <p key={c.source} className="text-micro text-ink-300">
                  <strong>{t(c.source)}</strong>: {t(availabilityLabels[c.state] ?? "Unavailable")}
                  {c.earliest_at ? ` · ${t("Earliest retained")}: ${date(c.earliest_at)}` : ""}
                </p>
              ))}
            </div>
          </details>
        </div>

        <div className="crm-section-card-body">
          {error ? (
            <p role="alert" className="text-secondary text-fail">
              {error}{" "}
              <button type="button" className="btn btn-sm" onClick={() => void load()}>
                {t("Retry")}
              </button>
            </p>
          ) : !page && busy ? (
            <p className="text-secondary text-ink-400">{t("Loading activity…")}</p>
          ) : page?.events.length ? (
            <ol className="crm-timeline-clean">
              {page.events.map((event) => (
                <li key={event.event_id}>
                  <button
                    type="button"
                    className="customer-activity-row"
                    onClick={() => {
                      const n = ++detailRequest.current;
                      const epoch = accessEpoch.current;
                      setSelected(null);
                      void serviceCall<{ event: Event }>(scope, "timeline.show", {
                        customer_id: customerId,
                        event_id: event.event_id,
                      })
                        .then((r) => {
                          if (epoch === accessEpoch.current && n === detailRequest.current) setSelected(r.event);
                        })
                        .catch((err) => {
                          if (epoch !== accessEpoch.current) return;
                          if (isCustomerAccessLost(err)) loseAccess();
                          else if (err instanceof ApiError && (err.status === 404 || err.code === "not_found")) {
                            setSelected(null);
                            setPage(null);
                            void load();
                          }
                          else if (n === detailRequest.current) setError(readableError(err));
                        });
                    }}
                  >
                    <span className="customer-activity-copy">
                      <span className="crm-item-title">
                        <span className="chip">{t(event.kind)}</span>
                        <strong>{event.summary}</strong>
                      </span>
                      <span className="text-micro text-ink-400">
                        {date(event.occurred_at)} · {event.actor ?? t("Not recorded")}
                      </span>
                    </span>
                    <span className="text-ink-500" aria-hidden="true">›</span>
                  </button>
                </li>
              ))}
            </ol>
          ) : (
            page && <p className="text-secondary text-ink-400">{t("No visible activity.")}</p>
          )}
          {page?.next_cursor && (
            <div className="crm-load-more-row">
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => void load(page.next_cursor ?? undefined)}
              >
                {t("Load earlier activity")}
              </button>
            </div>
          )}
        </div>
      </section>

      {selected && (
        <section className="crm-sect crm-section-card crm-section-card-pad" aria-label={t("Activity details")}>
          <div className="customer-section-heading">
            <h4>{t("Activity details")}</h4>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => { detailRequest.current++; setSelected(null); }}
            >
              {t("Close")}
            </button>
          </div>
          <p className="text-secondary text-ink-100">{selected.summary}</p>
          <p className="text-micro text-ink-400">
            {date(selected.occurred_at)} · {selected.actor ?? t("Not recorded")} · {selected.origin}
          </p>
          <p className="num text-micro text-ink-500">{selected.event_id}</p>
          <div className="customer-360-buttons">
            {canWrite &&
              actions.includes("note.archive") &&
              selected.kind === "note" &&
              selected.subject_ref?.id && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={mutation.busy}
                  onClick={() => setConfirmArchive(selected.event_id)}
                >
                  {t("Archive")}
                </button>
              )}
            {selected.subject_ref?.id &&
              (selected.subject_ref.kind === "deal" || selected.subject_ref.kind === "task") &&
              /^[A-Za-z0-9_-]{1,128}$/.test(selected.subject_ref.id) && (
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() =>
                    void patchRoute({
                      section: selected.subject_ref!.kind === "deal" ? "deals" : "tasks",
                      view: "list",
                      record_id: selected.subject_ref!.id!,
                      segment_id: null,
                      params: {},
                    }).catch((err) => setError(readableError(err)))
                  }
                >
                  {t("Open linked record")}
                </button>
              )}
          </div>
          {confirmArchive === selected.event_id && (
            <div className="customer-360-buttons">
              <p className="text-label text-ink-200">{t("Archive this note?")}</p>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={mutation.busy}
                onClick={() => void archiveNote(selected)}
              >
                {t("Archive")}
              </button>
              <button type="button" className="btn btn-sm" onClick={() => setConfirmArchive(null)}>
                {t("Cancel")}
              </button>
            </div>
          )}
        </section>
      )}
    </section>
  );
}

function formatMajorAmount(minor: number, currencyCode?: string): string {
  const code = currencyCode?.trim() ? currencyCode.trim().toUpperCase() : "HKD";
  const value = (minor / 100).toLocaleString(undefined, {
    minimumFractionDigits: minor % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `${code} ${value}`;
}

export function CustomerDocuments({
  scope,
  customerId,
  canWrite,
  actions,
  onAccessLost,
  onDocumentsSummary,
}: Props & {
  onAccessLost: () => void;
  onDocumentsSummary?: (summary: DocumentsSummary) => void;
}) {
  const { t, formatNumber } = useLocale();
  const [page, setPage] = useState<Documents | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [generation, setGeneration] = useState(0);
  const request = useRef(0);
  const detailRequest = useRef(0);
  const lifetime = useRef(0);
  const accessLost = useRef(false);
  const [selected, setSelected] = useState<Document | null>(null);
  const [editing, setEditing] = useState(false);
  const [editingAccounting, setEditingAccounting] = useState(false);
  const [editTarget, setEditTarget] = useState<{ id: string; revision: number } | null>(null);
  const [title, setTitle] = useState("");
  const [lines, setLines] = useState<QuoteLine[]>([{ description: "", quantity: 1 }]);
  const [unitInputs, setUnitInputs] = useState<string[]>([""]);
  const [currency, setCurrency] = useState("");
  const [valid, setValid] = useState("");
  const [evidence, setEvidence] = useState("");
  const newQuoteTrigger = useRef<HTMLButtonElement>(null);
  const editQuoteTrigger = useRef<HTMLButtonElement>(null);
  const cancelQuote = () => {
    if (mutation.busy) return;
    detailRequest.current++;
    setEditing(false);
    requestAnimationFrame(() => (editQuoteTrigger.current ?? newQuoteTrigger.current)?.focus());
  };
  const [contact, setContact] = useState("");
  const [confirmation, setConfirmation] = useState<{
    label: string;
    apply: () => Promise<boolean>;
  } | null>(null);
  function denyAccess() {
    if (accessLost.current) return;
    accessLost.current = true;
    request.current++;
    detailRequest.current++;
    setPage(null);
    setSelected(null);
    setEditing(false);
    setEditingAccounting(false);
    setEditTarget(null);
    setTitle("");
    setLines([{ description: "", quantity: 1 }]);
    setUnitInputs([""]);
    setCurrency("");
    setValid("");
    setEvidence("");
    setContact("");
    setConfirmation(null);
    setBusy(false);
    onAccessLost();
  }
  const mutation = useCustomer360Mutation(scope, () => {
    detailRequest.current++;
    setGeneration((n) => n + 1);
    setSelected(null);
    setConfirmation(null);
    setEditingAccounting(false);
  }, denyAccess);
  async function load(after?: string) {
    const n = ++request.current;
    const activeLifetime = lifetime.current;
    setBusy(true);
    setError("");
    try {
      const result = await serviceCall<Documents>(scope, "documents.list", {
        customer_id: customerId,
        ...(after ? { after } : {}),
        limit: 30,
      });
      if (n === request.current && !accessLost.current) {
        setPage((old) => {
          const nextPage = after && old ? { ...result, documents: [...old.documents, ...result.documents] } : result;
          onDocumentsSummary?.({
            count: nextPage.documents.length,
            hasMore: Boolean(nextPage.next_cursor),
            accountingState: nextPage.accounting.state,
            accountingContactId: nextPage.accounting.accounting_contact_id ?? null,
          });
          return nextPage;
        });
      }
    } catch (err) {
      if (activeLifetime === lifetime.current && isCustomerAccessLost(err, true)) {
        denyAccess();
      } else if (n === request.current && !accessLost.current) {
        setPage(null);
        setError(readableError(err));
      }
    } finally {
      if (n === request.current) setBusy(false);
    }
  }
  useEffect(() => {
    accessLost.current = false;
    setSelected(null);
    setEditing(false);
    setEditingAccounting(false);
    setEditTarget(null);
    setTitle("");
    setLines([{ description: "", quantity: 1 }]);
    setUnitInputs([""]);
    setCurrency("");
    setValid("");
    setEvidence("");
    setContact("");
    setConfirmation(null);
    return () => {
      lifetime.current++;
      request.current++;
      detailRequest.current++;
    };
  }, [scope, customerId]);
  useEffect(() => {
    setPage(null);
    void load();
    return () => {
      request.current++;
    };
  }, [scope, customerId, generation]);
  useEffect(() => {
    setContact(page?.accounting.accounting_contact_id ?? "");
  }, [page?.accounting.accounting_contact_id]);
  function start(doc?: Document) {
    detailRequest.current++;
    setConfirmation(null);
    setEditingAccounting(false);
    setEvidence("");
    setEditTarget(doc ? { id: doc.id, revision: doc.revision! } : null);
    setSelected(doc ?? null);
    setTitle(doc?.title ?? "");
    const nextLines = doc?.lines?.length ? doc.lines.map((line) => ({ ...line })) : [{ description: "", quantity: 1 }];
    setLines(nextLines);
    setUnitInputs(nextLines.map((line) => (line.unit_minor !== undefined ? String(line.unit_minor / 100) : "")));
    setCurrency(doc?.currency ?? "");
    setValid(doc?.valid_through ?? "");
    setEditing(true);
  }
  const canLinkAccounting = Boolean(
    canWrite && actions.includes("accounting.link") && page?.accounting.link_revision !== undefined,
  );
  return (
    <section className="crm-documents-wrap" aria-label={t("Documents")}>
      {page && (
        <div className="crm-accounting-bar">
          <div className="crm-accounting-meta">
            <strong>{t("Accounting")}</strong>
            <span className="chip" data-tone={page.accounting.accounting_contact_id ? "ok" : undefined}>
              {t(availabilityLabels[page.accounting.state] ?? "Unavailable")}
              {page.accounting.accounting_contact_id ? ` · ${page.accounting.accounting_contact_id}` : ""}
            </span>
            <span className="text-micro text-ink-400">
              {t("Quotes are managed in CRM. Invoices belong to Accounting.")}
            </span>
          </div>
          {canLinkAccounting && (
            <button
              type="button"
              className="btn btn-sm"
              aria-expanded={editingAccounting}
              onClick={() => {
                setEditing(false);
                setEditingAccounting((open) => !open);
              }}
            >
              {editingAccounting
                ? t("Cancel")
                : page.accounting.accounting_contact_id
                  ? t("Manage link")
                  : t("Link contact")}
            </button>
          )}
        </div>
      )}

      {canLinkAccounting && editingAccounting && page?.accounting.link_revision !== undefined && (
        <form
          className="crm-section-card crm-section-card-pad crm-inline-form"
          onSubmit={(e) => {
            e.preventDefault();
            const args = {
              customer_id: customerId,
              accounting_contact_id: contact.trim() || null,
              expected_revision: page.accounting.link_revision!,
            };
            setConfirmation({
              label: t("Change the Accounting contact link?"),
              apply: () => mutation.run("accounting.link", args),
            });
          }}
        >
          <label className="crm-field-stack">
            <span>{t("Accounting contact ID (leave blank to unlink)")}</span>
            <input className="field num" value={contact} onChange={(e) => setContact(e.target.value)} />
          </label>
          <div className="crm-inline-actions">
            <button type="submit" className="btn btn-sm btn-primary" disabled={mutation.busy}>
              {t("Save Accounting link")}
            </button>
          </div>
        </form>
      )}

      <section className="crm-section-card">
        <div className="crm-section-card-head">
          <div className="crm-section-card-title">
            <h4>{t("Documents")}</h4>
            {page && <span className="chip">{page.documents.length}</span>}
          </div>
          {canWrite && actions.includes("quote.create") && (
            <button
              ref={newQuoteTrigger}
              type="button"
              className="btn btn-sm btn-primary"
              disabled={mutation.busy}
              aria-expanded={editing && !editTarget}
              onClick={() => start()}
            >
              {t("New quote")}
            </button>
          )}
        </div>

        <div className="crm-section-card-body">
          {error ? (
            <p role="alert" className="text-secondary text-fail">
              {error}{" "}
              <button type="button" className="btn btn-sm" onClick={() => void load()}>
                {t("Retry")}
              </button>
            </p>
          ) : !page && busy ? (
            <p className="text-secondary text-ink-400">{t("Loading documents…")}</p>
          ) : page?.documents.length ? (
            <ul className="customer-contacts">
              {page.documents.map((doc) => (
                <li key={`${doc.kind}:${doc.id}`}>
                  <div>
                    <div className="crm-item-title">
                      <span className="chip num">{doc.number}</span>
                      <strong>{doc.title}</strong>
                      <span className="chip" data-tone={doc.status === "accepted" || doc.status === "paid" ? "ok" : doc.status === "declined" || doc.status === "cancelled" ? "fail" : undefined}>
                        {t(doc.status)}
                      </span>
                    </div>
                    <p className="num">
                      {t(doc.kind)}
                      {doc.currency && typeof doc.total_minor === "number"
                        ? ` · ${doc.currency} ${formatNumber(doc.total_minor / 100)}`
                        : ""}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={mutation.busy}
                    onClick={() => {
                      const n = ++detailRequest.current;
                      const activeLifetime = lifetime.current;
                      setEditing(false);
                      setEditTarget(null);
                      setSelected(null);
                      setConfirmation(null);
                      setEvidence("");
                      setError("");
                      void serviceCall<{ document: Document }>(scope, "documents.show", {
                        customer_id: customerId,
                        document_ref: { kind: doc.kind, id: doc.id },
                      })
                        .then((r) => {
                          if (n === detailRequest.current && !accessLost.current) setSelected(r.document);
                        })
                        .catch((err) => {
                          if (activeLifetime !== lifetime.current || accessLost.current) return;
                          if (isCustomerAccessLost(err)) denyAccess();
                          else if (isCustomerAccessLost(err, true)) {
                            detailRequest.current++;
                            setSelected(null);
                            setConfirmation(null);
                            void load();
                          } else if (n === detailRequest.current) setError(readableError(err));
                        });
                    }}
                  >
                    {t("View")}
                  </button>
                </li>
              ))}
            </ul>
          ) : (
            page && <p className="text-secondary text-ink-400">{t("No visible documents.")}</p>
          )}

          {page?.next_cursor && (
            <div className="crm-load-more-row">
              <button
                type="button"
                className="btn btn-sm"
                disabled={busy}
                onClick={() => void load(page.next_cursor ?? undefined)}
              >
                {t("Load more documents")}
              </button>
            </div>
          )}
        </div>
      </section>

      {editing && (
        <form
          className="crm-section-card crm-section-card-pad crm-quote-form"
          onKeyDown={(event) => {
            if (event.key !== "Escape" || mutation.busy) return;
            event.preventDefault();
            event.stopPropagation();
            cancelQuote();
          }}
          onSubmit={async (e) => {
            e.preventDefault();
            const common = {
              customer_id: customerId,
              title: title.trim(),
              lines,
              ...(currency.trim() ? { currency: currency.trim().toUpperCase() } : {}),
              ...(valid ? { valid_through: valid } : {}),
            };
            const ok = editTarget
              ? await mutation.run("quote.update", {
                  ...common,
                  quote_id: editTarget.id,
                  expected_revision: editTarget.revision,
                })
              : await mutation.run("quote.create", common);
            if (ok) setEditing(false);
          }}
        >
          <h4>{t(editTarget ? "Edit quote" : "New quote")}</h4>
          <label className="crm-field-stack">
            <span>{t("Title")}</span>
            <input className="field" required value={title} onChange={(e) => setTitle(e.target.value)} />
          </label>
          {lines.map((line, index) => (
            <fieldset key={index} className="crm-quote-line">
              <legend>
                {t("Line")} {index + 1}
              </legend>
              <label className="crm-field-stack">
                <span>{t("Description")}</span>
                <input
                  className="field"
                  required
                  value={line.description}
                  onChange={(e) =>
                    setLines((old) =>
                      old.map((x, i) => (i === index ? { ...x, description: e.target.value } : x)),
                    )
                  }
                />
              </label>
              <div className="crm-field-row">
                <label className="crm-field-stack">
                  <span>{t("Quantity")}</span>
                  <input
                    className="field"
                    required
                    type="number"
                    min="1"
                    step="1"
                    value={line.quantity}
                    onChange={(e) =>
                      setLines((old) =>
                        old.map((x, i) =>
                          i === index ? { ...x, quantity: Number(e.target.value) } : x,
                        ),
                      )
                    }
                  />
                </label>
                <label className="crm-field-stack">
                  <span>{t("Unit amount")}</span>
                  <input
                    className="field"
                    type="number"
                    min="0"
                    step="0.01"
                    value={unitInputs[index] ?? ""}
                    onChange={(e) => {
                      const value = e.target.value;
                      setUnitInputs((old) => old.map((x, i) => (i === index ? value : x)));
                      const trimmed = value.trim();
                      const num = trimmed === "" ? NaN : Number(trimmed);
                      setLines((old) =>
                        old.map((x, i) => {
                          if (i !== index) return x;
                          const { unit_minor: _, ...rest } = x;
                          if (trimmed === "" || !Number.isFinite(num) || num < 0) return rest;
                          return { ...rest, unit_minor: Math.round(num * 100) };
                        }),
                      );
                    }}
                  />
                </label>
              </div>
              {line.unit_minor !== undefined && (
                <p className="num text-micro text-ink-300">
                  {t("Line subtotal")}: {formatMajorAmount(Math.max(0, Math.trunc(line.quantity || 0)) * line.unit_minor, currency)}
                </p>
              )}
              {lines.length > 1 && (
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => {
                    setLines((old) => old.filter((_, i) => i !== index));
                    setUnitInputs((old) => old.filter((_, i) => i !== index));
                  }}
                >
                  {t("Remove line")}
                </button>
              )}
            </fieldset>
          ))}
          {lines.length < 25 && (
            <div>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  setLines((old) => [...old, { description: "", quantity: 1 }]);
                  setUnitInputs((old) => [...old, ""]);
                }}
              >
                {t("Add line")}
              </button>
            </div>
          )}
          <div className="crm-field-row">
            <label className="crm-field-stack">
              <span>{t("Currency")}</span>
              <input className="field" maxLength={3} value={currency} onChange={(e) => setCurrency(e.target.value)} />
            </label>
            <div className="crm-field-stack">
              <span>{t("Valid through")}</span>
              <DateTimePicker
                mode="date"
                aria-label={t("Valid through")}
                value={valid}
                onChange={setValid}
              />
            </div>
          </div>
          {lines.some((line) => line.unit_minor !== undefined) && (
            <p className="num text-secondary font-medium text-ink-100">
              {t("Quote total")}:{" "}
              {formatMajorAmount(
                lines.reduce((sum, line) => sum + Math.max(0, Math.trunc(line.quantity || 0)) * (line.unit_minor ?? 0), 0),
                currency,
              )}
            </p>
          )}
          <div className="crm-inline-actions">
            <button type="submit" className="btn btn-sm btn-primary" disabled={mutation.busy || !title.trim()}>{t("Save quote")}</button>
            <button type="button" className="btn btn-sm" disabled={mutation.busy} onClick={cancelQuote}>
              {t("Cancel")}
            </button>
          </div>
        </form>
      )}

      {selected && !editing && (
        <section className="crm-sect crm-section-card crm-section-card-pad">
          <div className="customer-section-heading">
            <h4>{selected.title}</h4>
            <button
              type="button"
              className="btn btn-sm btn-ghost"
              onClick={() => {
                detailRequest.current++;
                setSelected(null);
                setConfirmation(null);
              }}
            >
              {t("Close")}
            </button>
          </div>
          <p className="text-micro text-ink-400">
            {t(selected.status)} · {selected.number}
            {selected.version !== undefined ? ` · v${selected.version}` : ""}
          </p>
          {selected.lines?.map((line, index) => (
            <p key={index} className="num text-secondary text-ink-200">
              {line.description} · {line.quantity}
              {line.unit_minor !== undefined
                ? ` × ${formatMajorAmount(line.unit_minor, selected.currency)} = ${formatMajorAmount(Math.max(0, line.quantity) * line.unit_minor, selected.currency)}`
                : ""}
            </p>
          ))}
          {typeof selected.total_minor === "number" && (
            <p className="num text-secondary font-medium text-ink-100">
              {t("Total")}: {formatMajorAmount(selected.total_minor, selected.currency)}
            </p>
          )}
          {selected.valid_through && (
            <p className="text-micro text-ink-400">
              {t("Valid through")}: {selected.valid_through}
            </p>
          )}
          {selected.due_date && (
            <p className="text-micro text-ink-400">
              {t("Due date")}: {selected.due_date}
            </p>
          )}
          {selected.invoice_id && (
            <p className="text-micro text-ink-400">
              {t("Linked invoice")}: {selected.invoice_id}
            </p>
          )}
          {canWrite && selected.kind === "quote" && selected.revision !== undefined && (
            <>
              <label className="crm-field-stack">
                <span>{t("Evidence")}</span>
                <input className="field" value={evidence} onChange={(e) => setEvidence(e.target.value)} />
              </label>
              <div className="customer-360-buttons">
                {selected.status === "draft" && actions.includes("quote.update") && (
                  <button ref={editQuoteTrigger} type="button" className="btn btn-sm" onClick={() => start(selected)}>
                    {t("Edit quote")}
                  </button>
                )}
                {(selected.status === "draft"
                  ? ["shared", "cancelled"]
                  : selected.status === "shared"
                    ? ["accepted", "declined", "cancelled"]
                    : selected.status === "expired"
                      ? ["cancelled"]
                      : selected.status === "cancelled"
                        ? ["draft"]
                        : []
                ).map(
                  (state) =>
                    actions.includes("quote.transition") && (
                      <button
                        key={state}
                        type="button"
                        className="btn btn-sm"
                        disabled={mutation.busy}
                        onClick={() => {
                          const args = {
                            customer_id: customerId,
                            quote_id: selected.id,
                            expected_revision: selected.revision!,
                            state,
                            ...(evidence.trim() ? { evidence: evidence.trim() } : {}),
                          };
                          setConfirmation({
                            label: `${t("Confirm transition")}: ${t(state === "draft" ? "Create replacement draft" : state)}?`,
                            apply: () => mutation.run("quote.transition", args),
                          });
                        }}
                      >
                        {t(state === "draft" ? "Create replacement draft" : state)}
                      </button>
                    ),
                )}
                {selected.status === "accepted" &&
                  selected.version !== undefined &&
                  page?.accounting.accounting_contact_id &&
                  page.accounting.link_revision &&
                  actions.includes("invoice.draft_from_quote") && (
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      disabled={mutation.busy}
                      onClick={() => {
                        const args = {
                          customer_id: customerId,
                          quote_id: selected.id,
                          quote_version: selected.version!,
                          expected_link_revision: page.accounting.link_revision!,
                        };
                        setConfirmation({
                          label: t(
                            "Create an Accounting invoice draft from this accepted quote version?",
                          ),
                          apply: () => mutation.run("invoice.draft_from_quote", args),
                        });
                      }}
                    >
                      {t("Create invoice draft")}
                    </button>
                  )}
              </div>
            </>
          )}
        </section>
      )}

      {confirmation && (
        <div className="customer-360-buttons crm-section-card crm-section-card-pad">
          <p role="alert" className="text-label text-ink-100">{confirmation.label}</p>
          <button type="button" className="btn btn-sm btn-primary" disabled={mutation.busy} onClick={() => void confirmation.apply()}>
            {t("Confirm")}
          </button>
          <button type="button" className="btn btn-sm" onClick={() => setConfirmation(null)}>
            {t("Cancel")}
          </button>
        </div>
      )}
      {mutation.message && <p role="status" className="text-micro text-ink-400">{mutation.message}</p>}
    </section>
  );
}
