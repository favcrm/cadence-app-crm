import { useLocale } from "../locale";
import { ApiError, Button, DataTable, EmptyState, ErrorNotice, Field, Loading, Notice, Select } from "@cadence/screen-ui";
import { useEffect, useRef, useState } from "react";
import CustomerPickerField from "../CustomerPickerField";
import { DateTimePicker } from "../DateTimePicker";
import FrameDrawer from "../FrameDrawer";
import { onScopeRetired } from "../../../bridge/scope";
import { patchRoute } from "../../../bridge/route";
import { queryPatch, readQueryParams, type QueryParams } from "../../../domain/routeParams";
import { useRouteParams, useRouteParamSync } from "../useRouteParams";
import { QueryRefresh } from "../resources";
import {
  DEAL_STAGES,
  hostActions,
  type DealRecord,
  type DealStage,
  type DealStageAggregate,
  type HostScope,
} from "../hostActions";
import { hostErrorText, isApprovalRequired } from "../hostErrors";
import type { Viewer } from "../viewer";
import "./pipeline.css";

const STAGE_LABEL: Record<DealStage, string> = {
  lead: "Lead",
  qualified: "Qualified",
  proposal: "Proposal",
  won: "Won",
  lost: "Lost",
};

function formatAmount(cents: number, currency: string): string {
  const value = (cents / 100).toLocaleString(undefined, {
    minimumFractionDigits: cents % 100 === 0 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  return `${currency || "HKD"} ${value}`;
}

export default function Deals({
  scope,
  viewer,
  view,
  recordId,
  onView,
  onSelect,
  drawerRefresh,
}: {
  scope: HostScope;
  viewer: Viewer;
  view: "list" | "new";
  recordId: string | null;
  onView: (view: "list" | "new") => void;
  onSelect: (recordId: string | null) => void;
  drawerRefresh?: number;
}) {
  const { t, formatNumber } = useLocale();
  const routeParams = useRouteParams();
  const [initialParams] = useState(() => readQueryParams(routeParams));
  const [query, setQuery] = useState(initialParams.q);
  const [committed, setCommitted] = useState(initialParams.q);
  const [stageFilter, setStageFilter] = useState<DealStage | "">("");

  useRouteParamSync<QueryParams>({ q: committed }, readQueryParams, queryPatch, (next) => {
    setQuery(next.q);
    setCommitted(next.q);
  });

  useEffect(() => {
    const timer = setTimeout(() => {
      const next = query.trim();
      if (next !== committed) setCommitted(next);
    }, 250);
    const unsub = onScopeRetired(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      unsub();
    };
  }, [query, committed]);

  const [deals, setDeals] = useState<DealRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [stageTotals, setStageTotals] = useState<DealStageAggregate[] | null>(null);
  const [customerNames, setCustomerNames] = useState<Record<string, string>>({});
  const [dealsError, setDealsError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const requestRef = useRef(0);

  const canWrite = viewer.operator === true && !viewer.canvas && (viewer.canCreate ?? !viewer.readOnly);

  useEffect(() => {
    if (viewer.operator !== true) return;
    let active = true;
    const reqId = ++requestRef.current;
    setLoading(true);
    setLoadingMore(false);
    setDealsError(null);
    setStageTotals(null);
    setNextCursor(null);
    void Promise.all([
      hostActions.listDeals(scope, {
        query: committed || undefined,
        stage: stageFilter || undefined,
        limit: 100,
      }),
      hostActions.aggregateDealsByStage(scope, committed || undefined).catch(() => null),
      hostActions.list(scope, { limit: 100 }).catch(() => null),
    ])
      .then(([listRes, aggs, custRes]) => {
        if (!active || reqId !== requestRef.current) return;
        setDeals(listRes.deals);
        setNextCursor(listRes.nextCursor);
        setStageTotals(aggs);
        if (custRes) {
          const map: Record<string, string> = {};
          for (const rec of custRes.records) {
            const profile = rec.profile as { display_name?: unknown } | null;
            if (typeof profile?.display_name === "string" && profile.display_name.trim()) {
              map[rec.id] = profile.display_name;
            }
          }
          setCustomerNames(map);
        }
      })
      .catch((err: unknown) => {
        if (!active || reqId !== requestRef.current) return;
        if (err instanceof ApiError && err.status === 404) {
          setDeals([]);
          setNextCursor(null);
          return;
        }
        setDealsError(hostErrorText(err, t("Could not load deals.")));
      })
      .finally(() => {
        if (active && reqId === requestRef.current) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [scope, viewer.operator, committed, stageFilter, reloadNonce, drawerRefresh, t]);

  const loadMoreDeals = async () => {
    if (!nextCursor || loadingMore) return;
    const reqId = requestRef.current;
    setLoadingMore(true);
    setDealsError(null);
    try {
      const page = await hostActions.listDeals(scope, {
        query: committed || undefined,
        stage: stageFilter || undefined,
        limit: 100,
        cursor: nextCursor,
      });
      if (reqId !== requestRef.current) return;
      setDeals((current) => [...new Map([...current, ...page.deals].map((item) => [item.id, item])).values()]);
      setNextCursor(page.nextCursor);
    } catch (err: unknown) {
      if (reqId === requestRef.current) setDealsError(hostErrorText(err, t("Could not load deals.")));
    } finally {
      if (reqId === requestRef.current) setLoadingMore(false);
    }
  };

  const selectedDeal = recordId !== null ? deals.find((d) => d.id === recordId) ?? null : null;

  return (
    <section aria-label={t("Deals list")} className="crm-list crm-list-controls">
      {!viewer.canvas && (
        <h3 tabIndex={-1} className="text-cardtitle font-medium text-ink-100" data-outlet-heading>
          {t("Pipeline")}
        </h3>
      )}
      <div className="crm-toolbar crm-list-toolbar">
        <div className="crm-search">
          <label className="sr-only" htmlFor="crm-deal-search">{t("Search deals")}</label>
          <input
            id="crm-deal-search"
            className="field crm-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            maxLength={120}
            autoComplete="off"
            placeholder={t("Search deals…")}
          />
        </div>
        {canWrite && (
          <div className="crm-list-actions">
            <Button variant="primary" className="crm-list-create" onClick={() => onView("new")}>
              {t("New deal")}
            </Button>
          </div>
        )}
      </div>
      <div className="crm-pipeline-stages" role="group" aria-label={t("Filter deals by stage")}>
        <button
          type="button"
          className="crm-pipeline-stage"
          aria-pressed={stageFilter === ""}
          onClick={() => setStageFilter("")}
        >
          <span>{t("All stages")}</span>
          {viewer.operator && stageTotals && <small>{formatNumber(stageTotals.reduce((sum, agg) => sum + agg.count, 0))}</small>}
        </button>
        {DEAL_STAGES.map((stage) => {
          const aggregate = viewer.operator ? stageTotals?.find((item) => item.stage === stage) : undefined;
          return (
            <button
              key={stage}
              type="button"
              className="crm-pipeline-stage"
              aria-pressed={stageFilter === stage}
              onClick={() => setStageFilter(stage)}
            >
              <span>{t(STAGE_LABEL[stage])}{aggregate && <small>{formatNumber(aggregate.count)}</small>}</span>
              {aggregate && (
                aggregate.byCurrency.length > 0
                  ? aggregate.byCurrency.map((entry) => (
                      <small key={entry.currency} className="num">{formatAmount(entry.amountCents, entry.currency)}</small>
                    ))
                  : <small className="num">{formatAmount(0, "HKD")}</small>
              )}
            </button>
          );
        })}
      </div>

      {viewer.operator === false && <Notice>{t("You do not have access to customer records.")}</Notice>}
      {viewer.operator && !viewer.canvas && !canWrite && (
        <Notice state="read-only">{t("Read-only view. Record creation and edits are unavailable.")}</Notice>
      )}
      {viewer.operator && loading && deals.length === 0 && !dealsError && (
        <Loading>{t("Loading pipeline…")}</Loading>
      )}
      {viewer.operator && dealsError && (
        <ErrorNotice onRetry={() => setReloadNonce((n) => n + 1)}>{dealsError}</ErrorNotice>
      )}
      {viewer.operator && !dealsError && deals.length === 0 && !loading && (
        <EmptyState name="deals" title={t(committed || stageFilter ? "No deals match these filters" : "No deals yet")}>
          {committed || stageFilter ? (
            <Button size="sm" onClick={() => { setQuery(""); setCommitted(""); setStageFilter(""); }}>{t("Clear filters")}</Button>
          ) : (
            <p>{t("Track revenue opportunities linked to customers across lead, qualified, proposal, won, and lost stages.")}</p>
          )}
        </EmptyState>
      )}
      {viewer.operator && deals.length > 0 && (
        <>
          <span role="status"><QueryRefresh updating={(loading && deals.length > 0) || loadingMore} /></span>
          <DataTable<DealRecord>
            label={t("Pipeline")}
            wrapClassName="crm-table-wrap"
            tableClassName="crm-table"
            rowKey={(deal) => deal.id}
            rows={deals}
            columns={[
              {
                key: "title",
                header: t("Deal"),
                cell: (deal) => (
                  <button type="button" className="lnk" onClick={() => onSelect(deal.id)}>
                    {deal.title}
                  </button>
                ),
              },
              {
                key: "customer",
                header: t("Customer"),
                cell: (deal) => (
                  <button
                    type="button"
                    className="lnk"
                    onClick={() => {
                      void patchRoute({ section: "customers", view: "list", record_id: deal.customerId, segment_id: null })
                        .catch((err: unknown) => setDealsError(hostErrorText(err, t("Could not open customer."))));
                    }}
                  >
                    {customerNames[deal.customerId] ?? deal.customerId}
                  </button>
                ),
              },
              {
                key: "stage",
                header: t("Stage"),
                cell: (deal) => <span className="chip">{t(STAGE_LABEL[deal.stage])}</span>,
              },
              {
                key: "amount",
                header: t("Value"),
                cell: (deal) => <span className="num">{formatAmount(deal.amountCents, deal.currency)}</span>,
              },
              {
                key: "owner",
                header: t("Owner"),
                cell: (deal) => deal.ownerLabel ?? "—",
              },
              {
                key: "close",
                header: t("Expected close"),
                cell: (deal) => <span className="num">{deal.expectedCloseDate ?? "—"}</span>,
              },
            ]}
          />
          {nextCursor && (
            <div className="crm-pager">
              <Button size="sm" loading={loadingMore} disabled={loadingMore} onClick={() => void loadMoreDeals()}>
                {t("Load more deals")}
              </Button>
            </div>
          )}
        </>
      )}

      {view === "new" && canWrite && (
        <DealFormDrawer
          scope={scope}
          customerNames={customerNames}
          onClose={() => onView("list")}
          onSaved={() => {
            onView("list");
            setReloadNonce((n) => n + 1);
          }}
        />
      )}
      {recordId !== null && selectedDeal !== null && (
        <DealFormDrawer
          scope={scope}
          customerNames={customerNames}
          existing={selectedDeal}
          readOnly={!canWrite}
          onClose={() => onSelect(null)}
          onSaved={() => {
            onSelect(null);
            setReloadNonce((n) => n + 1);
          }}
        />
      )}
    </section>
  );
}

export function DealDrawerScreen({ scope, viewer, recordId, onClose }: {
  scope: HostScope;
  viewer: Viewer;
  recordId: string | null;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const [retry, setRetry] = useState(0);
  const [loaded, setLoaded] = useState<{
    scope: HostScope;
    recordId: string | null;
    deal?: DealRecord;
    customerNames: Record<string, string>;
    error?: string;
  } | null>(null);
  const canWrite = viewer.operator === true && !viewer.canvas && (viewer.canCreate ?? !viewer.readOnly);

  useEffect(() => {
    if (viewer.operator !== true || (recordId === null && !canWrite)) return;
    let active = true;
    setLoaded(null);
    const load = async () => {
      if (recordId !== null) {
        const deal = await hostActions.showDeal(scope, recordId);
        return { deal, customerNames: {} };
      }
      const customers = await hostActions.list(scope, { limit: 100 });
      const customerNames: Record<string, string> = {};
      for (const rec of customers.records) {
        const profile = rec.profile as { display_name?: unknown } | null;
        if (typeof profile?.display_name === "string" && profile.display_name.trim()) {
          customerNames[rec.id] = profile.display_name;
        }
      }
      return { customerNames };
    };
    void load().then((result) => {
      if (active) setLoaded({ scope, recordId, ...result });
    }).catch((err: unknown) => {
      if (active) setLoaded({ scope, recordId, customerNames: {}, error: hostErrorText(err, t("Could not load deal.")) });
    });
    return () => { active = false; };
  }, [scope, recordId, viewer.operator, canWrite, retry, t]);

  if (viewer.access === "unavailable") {
    return <ErrorNotice onRetry={viewer.onRetryAccess}>{t("Could not verify access to customer records.")}</ErrorNotice>;
  }
  if (viewer.operator === false || (recordId === null && !canWrite && viewer.operator === true)) {
    return <Notice>{t("You do not have access to this action.")}</Notice>;
  }
  if (viewer.operator !== true || !loaded || loaded.scope !== scope || loaded.recordId !== recordId) {
    return <Loading>{t("Loading deal…")}</Loading>;
  }
  if (loaded.error) {
    return <ErrorNotice onRetry={() => setRetry((n) => n + 1)}>{loaded.error}</ErrorNotice>;
  }
  return <DealFormDrawer scope={scope} customerNames={loaded.customerNames} existing={loaded.deal} readOnly={!canWrite} onClose={onClose} onSaved={onClose} />;
}

function DealFormDrawer({
  scope,
  customerNames,
  existing,
  readOnly = false,
  onClose,
  onSaved,
}: {
  scope: HostScope;
  customerNames: Record<string, string>;
  existing?: DealRecord;
  readOnly?: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useLocale();
  const [customerId, setCustomerId] = useState(existing?.customerId ?? Object.keys(customerNames)[0] ?? "");
  const [title, setTitle] = useState(existing?.title ?? "");
  const [stage, setStage] = useState<DealStage>(existing?.stage ?? "lead");
  const [amountInput, setAmountInput] = useState(existing ? String(existing.amountCents / 100) : "0");
  const [currency, setCurrency] = useState(existing?.currency ?? "HKD");
  const [closeDate, setCloseDate] = useState(existing?.expectedCloseDate ?? "");
  const [ownerLabel, setOwnerLabel] = useState(existing?.ownerLabel ?? "");
  const [nextStep, setNextStep] = useState(existing?.nextStep ?? "");
  const [lossReason, setLossReason] = useState(existing?.lossReason ?? "");
  const [notes, setNotes] = useState(existing?.notes ?? "");
  const [pending, setPending] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const submit = async () => {
    if (pending || readOnly) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setFormError(t("Deal title is required."));
      return;
    }
    if (!existing && !customerId.trim()) {
      setFormError(t("Select a customer for this deal."));
      return;
    }
    const parsedAmount = Number(amountInput);
    if (!Number.isFinite(parsedAmount) || parsedAmount < 0) {
      setFormError(t("Enter a valid deal value."));
      return;
    }
    const amountCents = Math.round(parsedAmount * 100);
    setPending(true);
    setFormError(null);
    try {
      if (existing) {
        await hostActions.updateDeal(scope, existing.id, existing.revision, {
          title: trimmedTitle,
          stage,
          amountCents,
          currency: currency.trim() || "HKD",
          expectedCloseDate: closeDate.trim() || null,
          ownerLabel: ownerLabel.trim() || null,
          nextStep: nextStep.trim() || null,
          lossReason: stage === "lost" ? lossReason.trim() || null : null,
          notes: notes.trim() || null,
        });
      } else {
        await hostActions.createDeal(scope, {
          customerId: customerId.trim(),
          title: trimmedTitle,
          stage,
          amountCents,
          currency: currency.trim() || "HKD",
          expectedCloseDate: closeDate.trim() || null,
          ownerLabel: ownerLabel.trim() || null,
          nextStep: nextStep.trim() || null,
          lossReason: stage === "lost" ? lossReason.trim() || null : null,
          notes: notes.trim() || null,
        });
      }
      onSaved();
    } catch (err: unknown) {
      setFormError(
        isApprovalRequired(err)
          ? t("Waiting for the owner's approval — nothing has changed yet.")
          : hostErrorText(err, t("Could not save deal.")),
      );
    } finally {
      setPending(false);
    }
  };

  const panel = (
    <div className="crm-list">
      {formError && <ErrorNotice>{formError}</ErrorNotice>}
      {existing && (
        <button type="button" className="lnk" onClick={() => {
          void patchRoute({ section: "customers", view: "list", record_id: existing.customerId, segment_id: null })
            .catch((err: unknown) => setFormError(hostErrorText(err, t("Could not open customer."))));
        }}>
          {t("Open linked customer")}
        </button>
      )}
      {!existing && (
        <CustomerPickerField
          id="crm-deal-customer"
          value={customerId}
          onChange={setCustomerId}
          customerNames={customerNames}
          disabled={pending || readOnly}
        />
      )}
      <Field id="crm-deal-title" label={t("Deal title")}>
        {(c) => (
          <input
            {...c}
            className="field"
            value={title}
            maxLength={200}
            onChange={(e) => setTitle(e.target.value)}
            disabled={pending || readOnly}
          />
        )}
      </Field>
      <div className="crm-field-row flex gap-2">
        <Field id="crm-deal-stage" label={t("Stage")} className="crm-field">
          {(c) => (
            <Select
              {...c}
              full
              value={stage}
              onChange={(val) => setStage(val as DealStage)}
              options={DEAL_STAGES.map((s) => ({ value: s, label: t(STAGE_LABEL[s]) }))}
              disabled={pending || readOnly}
            />
          )}
        </Field>
        <Field id="crm-deal-currency" label={t("Currency")} className="crm-field">
          {(c) => (
            <input
              {...c}
              className="field"
              value={currency}
              maxLength={8}
              onChange={(e) => setCurrency(e.target.value.toUpperCase())}
              disabled={pending || readOnly}
            />
          )}
        </Field>
        <Field id="crm-deal-amount" label={t("Amount")} className="crm-field">
          {(c) => (
            <input
              {...c}
              type="number"
              min="0"
              step="0.01"
              className="field"
              value={amountInput}
              onChange={(e) => setAmountInput(e.target.value)}
              disabled={pending || readOnly}
            />
          )}
        </Field>
      </div>
      <div className="crm-field-row flex gap-2">
        <Field id="crm-deal-close" label={t("Expected close date")} className="crm-field">
          {(c) => (
            <DateTimePicker
              id={c.id}
              aria-label={t("Expected close date")}
              mode="date"
              value={closeDate}
              onChange={setCloseDate}
              disabled={pending || readOnly}
            />
          )}
        </Field>
        <Field id="crm-deal-owner" label={t("Owner")} className="crm-field">
          {(c) => (
            <input
              {...c}
              className="field"
              value={ownerLabel}
              maxLength={120}
              onChange={(e) => setOwnerLabel(e.target.value)}
              disabled={pending || readOnly}
            />
          )}
        </Field>
      </div>
      <Field id="crm-deal-next-step" label={t("Next step")}>
        {(c) => (
          <input
            {...c}
            className="field"
            value={nextStep}
            maxLength={200}
            onChange={(e) => setNextStep(e.target.value)}
            disabled={pending || readOnly}
          />
        )}
      </Field>
      {stage === "lost" && (
        <Field id="crm-deal-loss-reason" label={t("Loss reason")}>
          {(c) => (
            <input
              {...c}
              className="field"
              value={lossReason}
              maxLength={200}
              onChange={(e) => setLossReason(e.target.value)}
              disabled={pending || readOnly}
            />
          )}
        </Field>
      )}
      <Field id="crm-deal-notes" label={t("Notes")}>
        {(c) => (
          <textarea
            {...c}
            className="field"
            rows={3}
            maxLength={2000}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            disabled={pending || readOnly}
          />
        )}
      </Field>
    </div>
  );

  return (
    <FrameDrawer
      kind="deal"
      label={t("Deal")}
      title={existing ? existing.title : t("New deal")}
      tabs={[{ id: "deal", label: t("Deal"), panel }]}
      onClose={onClose}
      secondary={<Button onClick={onClose} disabled={pending}>{t("Close")}</Button>}
      primary={
        !readOnly ? (
          <Button variant="primary" onClick={() => void submit()} disabled={pending}>
            {t(pending ? "Saving…" : existing ? "Save deal" : "Create deal")}
          </Button>
        ) : undefined
      }
    />
  );
}
