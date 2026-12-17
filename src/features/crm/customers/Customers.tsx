import { useLocale } from "../locale";
import { ApiError,Button,DataTable,Detail,EmptyState,ErrorNotice,Field,IconCheck,Loading,Notice,Resource,Select,useQuery } from "@cadence/screen-ui";
import { useEffect,useId,useRef,useState } from "react";
import FrameDrawer from "../FrameDrawer";
import ImportCsvDrawer from "./ImportCsvDrawer";
import MergeCustomerDrawer from "./MergeCustomerDrawer";
import { CustomerActivity, CustomerDocuments, CustomerSource, useCustomer360Mutation, type ActivitySummary, type DocumentsSummary } from "./Customer360";
import { DateTimePicker, dateDraftToEpochSeconds, formatDueDisplay } from "../DateTimePicker";
import WorkspaceTabs from "../WorkspaceTabs";
import { onScopeRetired,useScreenSurface } from "../../../bridge/scope";
import { patchRoute } from "../../../bridge/route";
import { openCrmDrawer,type CustomerAction,type CustomerDrawerTarget } from "../drawer";
import { readCustomerList,useListMemory } from "../listMemory";
import { hasParams,queryPatch,readQueryParams,type QueryParams } from "../../../domain/routeParams";
import { useRouteParams,useRouteParamSync } from "../useRouteParams";
import ListPager, { LIST_PAGE_SIZE } from "../ListPager";
import {
buildConsentChange,
buildCreateProvenance,
buildCustomerProfile,
changeCustomerContacts,
CONSENT_METHODS,
CONSENT_NOTE_MAX,
consentLabel,
EMPTY_CUSTOMER_FORM,
formFromProfile,
friendlyError,
isConsentChoice,
newCustomerId,
readCustomerContacts,
viewProfile,
type ConsentSetting,
type CustomerContactFields,
type CustomerFormFields,
} from "../customerProfile";
import { changeCustomerCustomFields, readCustomerCustomFields, type CustomerCustomFieldForm, type CustomerCustomFieldType } from "../customerCustomFields";
import { QueryRefresh,useCrmQuery } from "../resources";
import { isDefiniteCreateRefusal } from "../hostErrors";
import { DEAL_STAGES,hostActions,parseRecordList,TASK_PRIORITIES,type ConsentMethod,type ConsentProvenance,type DealRecord,type DealStage,type HostRecord,type HostScope,type TaskPriority,type TaskRecord } from "../hostActions";
import { canEditCustomer, type Viewer } from "../viewer";

/**
 * The CRM workspace inside the trusted shared App shell (CAD-781
 * Customers, CAD-784 Segments and Campaigns). Every section renders
 * server rows only, with a separate New page and direct detail
 * routes — no sample rows anywhere. The outlet remounts on every
 * install/context switch (the shell keys it on scope), so no search
 * text, page cursor or unsaved draft survives the boundary. The
 * nested section itself lives in the route (`crm=`), so direct links
 * and browser back keep it; switching sections clears the record
 * view in the shell. Bounded list selectors/scroll survive same-scope
 * navigation in frame memory only; the route never holds record content.
 *
 * The shell's own header row is the single Apps → App breadcrumb and
 * title; each section renders its own real heading instead of a
 * second crumb (CAD-863 release correction).
 */
function safeWebsiteHref(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

function escapeCsvCell(value: string): string {
  const formulaSafe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${formulaSafe.replaceAll("\"", "\"\"")}"`;
}

function exportCustomersCsv(records: HostRecord[]): void {
  const headers = ["id", "display_name", "email", "phone", "customer_type", "website", "tags", "consent_email", "consent_sms"];
  const lines = [
    headers.map(escapeCsvCell).join(","),
    ...records.map((rec) => {
      const profile = viewProfile(rec.profile);
      return [
        rec.id,
        profile.displayName,
        profile.email ?? "",
        profile.phone ?? "",
        profile.customerType ?? "",
        profile.website ?? "",
        profile.tags.join("; "),
        profile.consentEmail ?? "",
        profile.consentSms ?? "",
      ]
        .map(escapeCsvCell)
        .join(",");
    }),
  ];
  const blob = new Blob([`\uFEFF${lines.join("\r\n")}`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `crm-customers-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export default function Customers({
  scope,
  viewer,
  canDriveDrawer,
  view,
  recordId,
  onView,
  onSelect,
  onRecordCreated,
}: {
  scope: HostScope;
  /** CAD-813: the operator's newest chat message daemon-stamped with
   *  this scope — passed through to Campaigns untouched. */
  viewer: Viewer;
  canDriveDrawer: boolean;
  view: "list" | "new";
  recordId: string | null;
  onView: (view: "list" | "new") => void;
  onSelect: (recordId: string | null) => void;
  onRecordCreated?: (recordId: string) => void;
}) {
  const listPane = useRef<HTMLDivElement>(null);
  const lastOpenRecord = useRef<string | null>(null);
  useEffect(() => {
    if (recordId !== null) {
      lastOpenRecord.current = recordId;
    } else if (lastOpenRecord.current !== null) {
      const id = lastOpenRecord.current;
      lastOpenRecord.current = null;
      const pane = listPane.current;
      const opener = pane?.querySelector<HTMLElement>(`[data-record-id="${CSS.escape(id)}"] button.lnk`);
      (opener ?? pane?.querySelector<HTMLElement>("[data-outlet-heading]"))?.focus();
    }
  }, [recordId]);
  // Section navigation lives in the host-owned outlet submenu
  // (CrmOutlet): this pane only renders the active section body.
  return (
    <div className="app-outlet crm" data-outlet="crm">

      <div className="crm-surface">
        {view === "list" && (
          <div ref={listPane} hidden={recordId !== null}>
            <CustomerList
              scope={scope}
              viewer={viewer}
              onSelect={onSelect}
              onNew={() => onView("new")}
            />
          </div>
        )}
        {view === "list" && recordId !== null && (
          <CustomerWorkspace
            key={recordId}
            scope={scope}
            recordId={recordId}
            viewer={viewer}
            canDriveDrawer={canDriveDrawer}
            onClose={() => onSelect(null)}
          />
        )}
        {view === "new" && (
          <CustomerNew
            scope={scope}
            viewer={viewer}
            onCreated={(id) => {
              // Prefer the shell's atomic landing; the two-step fallback
              // is only for hosts without it (and keeps stale `appview=new`).
              if (onRecordCreated) onRecordCreated(id);
              else {
                onView("list");
                onSelect(id);
              }
            }}
            onCancel={() => onView("list")}
          />
        )}
      </div>
    </div>
  );
}

const NO_RECORDS: HostRecord[] = [];

function CustomerList({
  scope,
  viewer,
  onSelect,
  onNew,
}: {
  scope: HostScope;
  viewer: Viewer;
  onSelect: (recordId: string) => void;
  onNew: () => void;
}) {
  const { t, formatNumber } = useLocale();
  const canCreate = viewer.operator === true && (viewer.canCreate ?? !viewer.readOnly);
  // A declared view (customers {q}) opens the list searched; without params the list is as it was left.
  const routeParams = useRouteParams();
  const [initialList] = useState(() => hasParams(routeParams) ? null : readCustomerList(scope));
  const [initialParams] = useState(() => readQueryParams(routeParams));
  const [query, setQuery] = useState(initialList?.query ?? initialParams.q);
  const [committed, setCommitted] = useState(initialList?.committed ?? initialParams.q);
  const [tagFilter, setTagFilter] = useState(initialList?.tagFilter ?? "");
  const [cursors, setCursors] = useState<string[]>(initialList?.cursors ?? []);
  const [page, setPage] = useState(initialList?.page ?? 0);
  const cursor = page > 0 ? cursors[page - 1] : undefined;
  const criteria = {
    query: committed || undefined,
    filters: tagFilter ? [{ field: "tags", op: "has" as const, value: tagFilter }] : undefined,
    limit: LIST_PAGE_SIZE,
  };
  const queryState = useCrmQuery(scope, "records.list", { ...criteria, cursor }, parseRecordList);
  const records = queryState.data?.records ?? NO_RECORDS;
  const truncated = queryState.data?.truncated ?? false;
  const nextCursor = queryState.data?.nextCursor ?? null;
  const total = queryState.data?.total ?? null;
  const totalPages = total === null ? undefined : Math.max(1, Math.ceil(total / LIST_PAGE_SIZE));
  const { loading, error } = queryState;
  // The bridge reports unsupported filters and transient host failures as the same refusal.
  const tagFilterRefused = tagFilter !== "" && queryState.failure instanceof ApiError &&
    queryState.failure.code === "failed";
  const pagingBusy = loading || queryState.updating || query.trim() !== committed;
  const [jumping, setJumping] = useState<number | null>(null);
  const [jumpError, setJumpError] = useState<string | null>(null);
  const jumpRef = useRef(0);
  useEffect(() => () => { jumpRef.current += 1; }, []);
  const changeTagFilter = (tag: string) => {
    if (tag === tagFilter) return;
    jumpRef.current += 1;
    setJumping(null);
    setJumpError(null);
    setCursors([]);
    setPage(0);
    setTagFilter(tag);
  };
  // A cursor list can only move forward in one-page reads. Selecting a page
  // whose cursor is unknown walks the chain from the furthest known page,
  // keeping every cursor it learns so a later jump is instant. The current
  // query and cursor list stay untouched until the walk succeeds.
  const jumpTo = async (target: number) => {
    if (target === page || target < 0 || (totalPages !== undefined && target >= totalPages) || pagingBusy || jumping !== null) return;
    if (target <= cursors.length) { setPage(target); return; }
    const id = ++jumpRef.current;
    setJumpError(null);
    setJumping(target);
    try {
      const known = cursors.slice();
      let cursor: string | null = null;
      let have = 0;
      if (known.length === page) {
        cursor = nextCursor;
        have = page + 1;
      } else {
        const last = known.length;
        const lastInput = known[last - 1];
        if (lastInput === undefined) throw new Error(t("Could not load that page."));
        const receipt = await hostActions.list(scope, { ...criteria, cursor: lastInput });
        if (jumpRef.current !== id) return;
        cursor = receipt.nextCursor;
        have = last + 1;
      }
      while (have <= target) {
        if (cursor === null) throw new Error(t("Could not load that page."));
        known[have - 1] = cursor;
        if (have === target) break;
        const receipt = await hostActions.list(scope, { ...criteria, cursor });
        if (jumpRef.current !== id) return;
        cursor = receipt.nextCursor;
        have += 1;
      }
      setCursors(known);
      setPage(target);
    } catch (e) {
      if (jumpRef.current !== id) return;
      setJumpError(e instanceof Error ? e.message : t("Could not load that page."));
    } finally {
      if (jumpRef.current === id) setJumping(null);
    }
  };
  // Email consent & type narrow this page only; tags and search filter before paging.
  const [consentFilter, setConsentFilter] = useState(initialList?.consentFilter ?? "");
  const [typeFilter, setTypeFilter] = useState<"" | "person" | "organization">("");
  useRouteParamSync<QueryParams>({ q: committed }, readQueryParams, queryPatch, (next) => {
    jumpRef.current += 1; setJumping(null);
    setQuery(next.q); setCommitted(next.q); setCursors([]); setPage(0);
  });
  const listRef = useListMemory(scope, "customers", viewer.operator === true && queryState.data !== null,
    queryState.failure, { query, committed, cursors, page, consentFilter, tagFilter },
    JSON.stringify([committed, cursor, consentFilter, tagFilter]));
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [importOpen, setImportOpen] = useState(false);
  const [importBanner, setImportBanner] = useState<string | null>(null);
  const availableTags = Array.from(new Set(records.flatMap((r) => viewProfile(r.profile).tags))).sort((a, b) => a.localeCompare(b));
  const shown = records.filter((r) => {
    const prof = viewProfile(r.profile);
    if (consentFilter !== "" && prof.consentEmail !== consentFilter) return false;
    if (typeFilter !== "" && prof.customerType !== typeFilter) return false;
    return true;
  });
  // Selection never outlives the rows it named.
  useEffect(() => {
    setSelected(new Set());
  }, [records]);

  // A changed server boundary invalidates later discovered pages, not
  // the current page or its predecessors. Never derive pages from totals.
  useEffect(() => {
    if (loading || queryState.updating || error !== null || queryState.data === null) return;
    if (cursors.length > page && (!truncated || nextCursor !== cursors[page])) {
      setCursors((known) => known.slice(0, page));
    }
  }, [page, cursors, truncated, nextCursor, loading, queryState.updating, queryState.data, error]);

  // Debounced search: typing never navigates, so no customer content
  // reaches the URL, history or session storage.
  useEffect(() => {
    const timer = setTimeout(() => {
      const next = query.trim();
      // Mounting a restored search must not erase its restored page. A pending
      // query/committed difference still finishes its ordinary debounce.
      if (next !== committed) {
        jumpRef.current += 1;
        setJumping(null);
        setCursors([]);
        setPage(0);
        setCommitted(next);
      }
    }, 250);
    const unsubscribe = onScopeRetired(() => clearTimeout(timer));
    return () => { clearTimeout(timer); unsubscribe(); };
  }, [query, committed]);

  useEffect(() => {
    if (viewer.operator !== true || (queryState.failure instanceof ApiError && [401, 403].includes(queryState.failure.status))) {
      jumpRef.current += 1;
      setJumping(null);
      setQuery(""); setCommitted(""); setCursors([]); setPage(0);
      setConsentFilter(""); setTypeFilter(""); setTagFilter("");
      setSelected(new Set());
    }
  }, [viewer.operator, queryState.failure]);


  return (
    <section ref={listRef} aria-label={t("Customers list")} className="crm-list crm-list-controls">
      {!viewer.canvas && (
        <h3 tabIndex={-1} className="text-cardtitle font-medium text-ink-100" data-outlet-heading>
          {t("Customers")}
        </h3>
      )}
      <div className="crm-toolbar crm-list-toolbar">
        <div className="crm-search">
          <label className="sr-only" htmlFor="crm-customer-search">
            {t("Search customers")}
          </label>
          <input
            id="crm-customer-search"
            className="field crm-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            maxLength={120}
            autoComplete="off"
            placeholder={t("Search customers…")}
            title={t("Search by name, email or tag")}
          />
        </div>
        {(viewer.operator === true || tagFilter !== "") && (
          <div className="crm-filters" role="group" aria-label={t("Filter customers")}>
            {viewer.operator === true && (
              <>
                <Select
                  value={consentFilter}
                  onChange={setConsentFilter}
                  options={[
                    { value: "", label: t("Email consent: any") },
                    { value: "granted", label: t("Granted") },
                    { value: "unknown", label: t("Unknown") },
                    { value: "denied", label: t("Withdrawn") },
                  ]}
                  aria-label={t("Filter by email consent")}
                />
                <Select
                  value={typeFilter}
                  onChange={(value) => setTypeFilter(value as "" | "person" | "organization")}
                  options={[
                    { value: "", label: t("All types") },
                    { value: "person", label: t("Person") },
                    { value: "organization", label: t("Organization") },
                  ]}
                  aria-label={t("Customer type")}
                />
                {(availableTags.length > 0 || tagFilter !== "") && (
                  <Select
                    value={tagFilter}
                    onChange={changeTagFilter}
                    options={[
                      { value: "", label: t("All tags") },
                      ...(tagFilter !== "" && !availableTags.includes(tagFilter)
                        ? [{ value: tagFilter, label: tagFilter }]
                        : []),
                      ...availableTags.map((tag) => ({ value: tag, label: tag })),
                    ]}
                    aria-label={t("Tags")}
                  />
                )}
              </>
            )}
            {tagFilter !== "" && (
              <button type="button" className="chip crm-chip-on" onClick={() => changeTagFilter("")} aria-label={t("Clear tag filter {tag}").replace("{tag}", () => tagFilter)}>
                {t("tag")}: {tagFilter} ✕
              </button>
            )}
          </div>
        )}
        {canCreate && (
          <div className="crm-list-actions">
            {!viewer.canvas && (
              <Button variant="secondary" onClick={() => setImportOpen(true)}>
                {t("Import CSV")}
              </Button>
            )}
            <Button variant="primary" className="crm-list-create" onClick={onNew}>
              {t("New customer")}
            </Button>
          </div>
        )}
      </div>
      {importBanner && (
        <Notice>
          <span>{importBanner}</span>{" "}
          <button type="button" className="lnk" onClick={() => setImportBanner(null)}>
            {t("Dismiss")}
          </button>
        </Notice>
      )}
      {importOpen && (
        <ImportCsvDrawer
          scope={scope}
          onClose={() => setImportOpen(false)}
          onImported={(created) => {
            setImportOpen(false);
            setImportBanner(
              created === 1
                ? t("Imported 1 customer.")
                : t("Imported {count} customers.").replace("{count}", () => String(created)),
            );
            void queryState.store.refresh();
          }}
        />
      )}
      {viewer.operator === null && (
        viewer.access === "unavailable" ? (
          // CAD-1193: a completed unanswered check is unavailable, not
          // still checking — the retry re-runs the real access probe.
          <Notice state="access-unavailable" onRetry={viewer.onRetryAccess} retryLabel={t("Retry access check")}>
            {t("Access could not be confirmed — the board's access check did not answer, so customer records stay closed.")}
          </Notice>
        ) : (
          <Notice>{t("Checking whether this session may inspect customer records…")}</Notice>
        )
      )}
      {viewer.operator === false && (
        <Notice>{t("You do not have access to customer records.")}</Notice>
      )}
      {viewer.operator && !viewer.canvas && !canCreate && (
        <Notice state="read-only">{t("Creating customers is unavailable.")}</Notice>
      )}
      {viewer.operator && loading && (
        <Loading>{t("Reading customers…")}</Loading>
      )}
      {viewer.operator && error !== null && !loading && (
        <ErrorNotice onRetry={() => void queryState.store.refresh()}>
          {tagFilterRefused ? (
            <>
              {t("The board could not apply the tag filter.")}{" "}
              <button type="button" className="lnk" onClick={() => changeTagFilter("")}>
                {t("Clear tag filter")}
              </button>
            </>
          ) : error}
        </ErrorNotice>
      )}
      {viewer.operator && error === null && !loading && records.length === 0 && (
        <EmptyState
          name="customers"
          title={tagFilter ? t("No customers match the current filters") : t(committed === "" ? "No customers yet" : "No customers match this search")}
        >
          {tagFilter
            ? committed ? t("Clear the tag filter or change your search.") : t("Clear the tag filter to see all customers.")
            : committed === ""
              ? viewer.canvas ? t("No customer records yet.") : t("Create the first customer with New customer.")
              : t("Clear the search to see every record.")}
        </EmptyState>
      )}
      <span role="status"><QueryRefresh updating={queryState.updating} /></span>
      {viewer.operator && (records.length > 0 || page > 0) && (
        <>
          {selected.size > 0 && (
            <div className="crm-bulk-bar" role="status">
              <span className="text-label text-ink-200">
                {formatNumber(selected.size)} {t("selected")}
              </span>
              <div className="crm-chips">
                <Button
                  size="sm"
                  onClick={() => exportCustomersCsv(records.filter((r) => selected.has(r.id)))}
                >
                  {t("Export CSV")}
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
                  {t("Clear")}
                </Button>
              </div>
            </div>
          )}
          {shown.length === 0 && (
            <EmptyState name="customers" title={t("No customers on this page match the filters")}>
              {t("Clear a filter to see this page's rows again.")}
            </EmptyState>
          )}
          {shown.length > 0 && (
          <DataTable<HostRecord>
            label={t("Customers table — scroll horizontally to reach every column")}
            wrapClassName="crm-table-wrap"
            tableClassName="crm-table crm-customer-table"
            rowKey={(record) => record.id}
            rowProps={(record) => ({
              "data-record-id": record.id,
              className: "crm-row-open",
              onClick: (e: { target: EventTarget }) => {
                // A click on a control inside the row keeps its own meaning.
                if ((e.target as HTMLElement).closest("button, input, a")) return;
                onSelect(record.id);
              },
            })}
            columns={[
              {
                key: "select",
                header: (
                  <input
                    type="checkbox"
                    aria-label={t("Select all customers on this page")}
                    checked={shown.length > 0 && shown.every((r) => selected.has(r.id))}
                    onChange={(e) =>
                      setSelected(e.target.checked ? new Set(shown.map((r) => r.id)) : new Set())
                    }
                  />
                ),
                cell: (record) => (
                  <input
                    type="checkbox"
                    aria-label={`${t("Select")} ${viewProfile(record.profile).displayName}`}
                    checked={selected.has(record.id)}
                    onChange={(e) =>
                      setSelected((prev) => {
                        const next = new Set(prev);
                        if (e.target.checked) next.add(record.id);
                        else next.delete(record.id);
                        return next;
                      })
                    }
                  />
                ),
              },
              {
                key: "name",
                header: t("Name"),
                cellClassName: "text-ink-100 crm-cell-name",
                cell: (record) => {
                  const prof = viewProfile(record.profile);
                  return (
                    <span className="crm-name-cell">
                      <button type="button" className="lnk" title={prof.displayName} onClick={() => onSelect(record.id)}>
                        {prof.displayName}
                      </button>
                      {prof.customerType && (
                        <span className="chip crm-type-chip">
                          {t(prof.customerType === "organization" ? "Organization" : "Person")}
                        </span>
                      )}
                    </span>
                  );
                },
              },
              {
                key: "contact",
                header: t("Contact"),
                cellClassName: "num text-ink-300 crm-nowrap",
                cell: (record) => {
                  const prof = viewProfile(record.profile);
                  if (prof.email && prof.phone) {
                    return (
                      <span>
                        <span>{prof.email}</span>
                        <span className="crm-cell-sub">{prof.phone}</span>
                      </span>
                    );
                  }
                  return prof.email ?? prof.phone ?? "—";
                },
              },
              {
                key: "tags",
                header: t("Tags"),
                cell: (record) => {
                  const tags = viewProfile(record.profile).tags;
                  return tags.length > 0 ? (
                    <>
                      <span className="crm-chips crm-tags-full">
                        {tags.map((tag) => (
                          <button key={tag} type="button" className="chip" title={`${t("Filter by tag")} ${tag}`} onClick={() => changeTagFilter(tag)}>
                            {tag}
                          </button>
                        ))}
                      </span>
                      {/* Narrow frames show the count; the tags are in the record. */}
                      <span className="chip crm-tags-count" title={tags.join(", ")}>{formatNumber(tags.length)}</span>
                    </>
                  ) : (
                    "—"
                  );
                },
              },
              {
                key: "consent",
                header: t("Email consent"),
                cell: (record) => {
                  const state = viewProfile(record.profile).consentEmail;
                  return (
                    <span className={`chip ${state === "granted" ? "crm-consent-ok" : ""}`} title={t("Email consent")}>
                      {t(consentLabel(state))}
                    </span>
                  );
                },
              },
            ]}
            rows={shown}
          />
          )}
          <ListPager
            page={page}
            pageCount={totalPages ?? cursors.length + 1}
            pendingPage={jumping ?? undefined}
            summary={jumping !== null
              ? t("Loading page {page}…").replace("{page}", formatNumber(jumping + 1))
              : (shown.length === records.length
                ? t(records.length === 1 ? "{count} customer on this page" : "{count} customers on this page")
                : t("{shown} of {count} customers on this page"))
                .replace("{shown}", formatNumber(shown.length))
                .replace("{count}", formatNumber(records.length))}
            onPage={jumpTo}
            hasNext={totalPages !== undefined ? page + 1 < totalPages : truncated && nextCursor !== null}
            busy={pagingBusy || jumping !== null}
            label={t("Customer page")}
          />
          {jumpError && <p className="text-micro text-ink-500" role="alert">{jumpError}</p>}
        </>
      )}
    </section>
  );
}

const CONSENT_OPTIONS: { value: string; label: string }[] = [
  { value: "unknown", label: "Unknown" },
  { value: "granted", label: "Granted" },
  { value: "denied", label: "Denied" },
];

function CustomerForm({
  initial,
  submitLabel,
  pending,
  submitBlocked = false,
  formError,
  formId,
  hideConsent,
  consentMethod,
  onSubmit,
}: {
  initial: CustomerFormFields;
  /** Create only: optional "How was consent given?" when a channel is Granted. */
  consentMethod?: boolean;
  submitLabel: string;
  /** Set when a drawer footer owns the Save button; the form then has none. */
  formId?: string;
  /** Edit hides consent: it changes only through Record consent, with provenance. */
  hideConsent?: boolean;
  pending: boolean;
  submitBlocked?: boolean;
  formError: string | null;
  onSubmit: (fields: CustomerFormFields, provenance: ConsentProvenance | null) => void;
}) {
  const { t } = useLocale();
  const [fields, setFields] = useState<CustomerFormFields>(initial);
  const [method, setMethod] = useState<ConsentMethod | "">("");
  const [note, setNote] = useState("");
  const granted = fields.consentEmail === "granted" || fields.consentSms === "granted";
  const [fieldError, setFieldError] = useState<string | null>(null);
  const set = (patch: Partial<CustomerFormFields>) => {
    setFields((prev) => ({ ...prev, ...patch }));
    setFieldError(null);
  };
  return (
    <form
      id={formId}
      className={formId ? "grid gap-3" : "card px-4 py-4 grid gap-3"}
      onSubmit={(e) => {
        e.preventDefault();
        if (pending || submitBlocked) return;
        let provenance: ConsentProvenance | null = null;
        try {
          buildCustomerProfile(fields);
          if (consentMethod && granted) provenance = buildCreateProvenance(method, note);
        } catch (e: unknown) {
          setFieldError(e instanceof ApiError ? t(e.message) : String(e));
          return;
        }
        onSubmit(fields, provenance);
      }}
    >
      <Field label={t("Display name")} id="crm-display-name" required className="crm-field">
        {(c) => (
          <input
            {...c}
            className="field"
            value={fields.displayName}
            onChange={(e) => set({ displayName: e.target.value })}
            maxLength={120}
            autoComplete="off"
          />
        )}
      </Field>
      <div className="crm-field-row">
        <Field label={t("Customer type (optional)")} id="crm-customer-type" className="crm-field">
          {(c) => (
            <Select
              id={c.id}
              value={fields.customerType}
              onChange={(value) => {
                if (value === "" || value === "person" || value === "organization") set({ customerType: value });
              }}
              options={[
                { value: "", label: t("Not specified") },
                { value: "person", label: t("Person") },
                { value: "organization", label: t("Organization") },
              ]}
              aria-label={t("Customer type")}
              full
            />
          )}
        </Field>
        <Field label={t("Website (optional)")} id="crm-website" className="crm-field">
          {(c) => (
            <input
              {...c}
              className="field"
              type="url"
              value={fields.website}
              onChange={(e) => set({ website: e.target.value })}
              maxLength={2048}
              autoComplete="off"
              placeholder="https://example.com"
            />
          )}
        </Field>
      </div>
      <div className="crm-field-row">
        <Field label={t("Email (optional)")} id="crm-email" className="crm-field">
          {(c) => (
            <input
              {...c}
              className="field"
              type="email"
              value={fields.email}
              onChange={(e) => set({ email: e.target.value })}
              maxLength={254}
              autoComplete="off"
              placeholder={t("name@example.com")}
            />
          )}
        </Field>
        <Field label={t("Phone (optional)")} id="crm-phone" className="crm-field">
          {(c) => (
            <input
              {...c}
              className="field"
              type="tel"
              value={fields.phone}
              onChange={(e) => set({ phone: e.target.value })}
              maxLength={24}
              autoComplete="off"
            />
          )}
        </Field>
      </div>
      <Field label={t("Tags (optional)")} id="crm-tags" hint={t("Comma separated")} className="crm-field">
        {(c) => (
          <input
            {...c}
            className="field"
            value={fields.tags}
            onChange={(e) => set({ tags: e.target.value })}
            maxLength={400}
            autoComplete="off"
            placeholder={t("vip, newsletter")}
          />
        )}
      </Field>
      {!hideConsent && (
      <div className="crm-field-row">
        <Field label={t("Email consent (explicit)")} id="crm-consent-email" hint={t("No marketing until granted")} className="crm-field">
          {(c) => (
            <Select
              id={c.id}
              value={fields.consentEmail}
              onChange={(value) => isConsentChoice(value) && set({ consentEmail: value })}
              options={CONSENT_OPTIONS.map((option) => ({ ...option, label: t(option.label) }))}
              aria-label={t("Email consent")}
              full
            />
          )}
        </Field>
        <Field label={t("SMS consent (explicit)")} id="crm-consent-sms" hint={t("No marketing until granted")} className="crm-field">
          {(c) => (
            <Select
              id={c.id}
              value={fields.consentSms}
              onChange={(value) => isConsentChoice(value) && set({ consentSms: value })}
              options={CONSENT_OPTIONS.map((option) => ({ ...option, label: t(option.label) }))}
              aria-label={t("SMS consent")}
              full
            />
          )}
        </Field>
      </div>
      )}
      {!hideConsent && consentMethod && granted && (
        <div className="crm-field-row" data-testid="create-consent-method">
          <Field label={t("How was consent given? (optional)")} id="crm-create-method" className="crm-field">
            {(c) => (
              <Select
                id={c.id}
                value={method}
                onChange={(v) => { setMethod(v as ConsentMethod | ""); setFieldError(null); }}
                options={[{ value: "", label: t("Not recorded") }, ...CONSENT_METHODS.map((option) => ({ ...option, label: t(option.label) }))]}
                aria-label={t("How consent was given")}
                full
              />
            )}
          </Field>
          {(method !== "" || note !== "") && (
            <Field label={t("Note (optional)")} id="crm-create-note" className="crm-field">
              {(c) => (
                <input
                  {...c}
                  className="field"
                  value={note}
                  onChange={(e) => { setNote(e.target.value); setFieldError(null); }}
                  maxLength={CONSENT_NOTE_MAX}
                  autoComplete="off"
                />
              )}
            </Field>
          )}
        </div>
      )}
      {(fieldError ?? formError) && (
        <ErrorNotice bare>{fieldError ?? formError}</ErrorNotice>
      )}
      {formId === undefined && (
        <div>
          <Button type="submit" variant="primary" loading={pending} disabled={pending || submitBlocked}>
            {t(submitLabel)}
          </Button>
        </div>
      )}
    </form>
  );
}

const CONSENT_SETTINGS: { value: string; label: string }[] = [
  { value: "granted", label: "Granted" },
  { value: "unknown", label: "Unknown" },
  { value: "denied", label: "Withdrawn" },
];

function asSetting(value: string | null): ConsentSetting {
  return value === "granted" || value === "denied" ? value : "unknown";
}

/** Record consent: Email/SMS status, how it was given, optional note. */
function ConsentForm({
  profile,
  formId,
  formError,
  onSubmit,
}: {
  profile: unknown;
  formId: string;
  formError: string | null;
  onSubmit: (change: ReturnType<typeof buildConsentChange>) => void;
}) {
  const { t } = useLocale();
  const current = viewProfile(profile);
  const [email, setEmail] = useState<ConsentSetting>(asSetting(current.consentEmail));
  const [sms, setSms] = useState<ConsentSetting>(asSetting(current.consentSms));
  const [method, setMethod] = useState<ConsentMethod | "">("");
  const [note, setNote] = useState("");
  const [fieldError, setFieldError] = useState<string | null>(null);
  const granting =
    (email === "granted" && current.consentEmail !== "granted") ||
    (sms === "granted" && current.consentSms !== "granted");
  return (
    <form
      id={formId}
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        try {
          onSubmit(buildConsentChange(profile, { email, sms, method: granting || note.trim() !== "" ? method : "", note }));
        } catch (error: unknown) {
          setFieldError(error instanceof ApiError ? t(error.message) : String(error));
        }
      }}
    >
      <div className="crm-field-row">
        <Field label={t("Email marketing")} id="crm-rc-email" className="crm-field">
          {(c) => (
            <Select
              id={c.id}
              value={email}
              onChange={(v) => { setEmail(asSetting(v)); setMethod(""); setFieldError(null); }}
              options={CONSENT_SETTINGS.map((option) => ({ ...option, label: t(option.label) }))}
              aria-label={t("Email marketing consent")}
              full
            />
          )}
        </Field>
        <Field label={t("SMS marketing")} id="crm-rc-sms" className="crm-field">
          {(c) => (
            <Select
              id={c.id}
              value={sms}
              onChange={(v) => { setSms(asSetting(v)); setMethod(""); setFieldError(null); }}
              options={CONSENT_SETTINGS.map((option) => ({ ...option, label: t(option.label) }))}
              aria-label={t("SMS marketing consent")}
              full
            />
          )}
        </Field>
      </div>
      {(granting || note.trim() !== "") && (
        <Field label={t(granting ? "How was it given?" : "How was this recorded?")} id="crm-rc-method" hint={t("Kept in the customer's activity for audit")} className="crm-field">
          {(c) => (
            <Select
              id={c.id}
              value={method}
              onChange={(v) => { setMethod(v as ConsentMethod | ""); setFieldError(null); }}
              options={[{ value: "", label: t("Choose…") }, ...CONSENT_METHODS.map((option) => ({ ...option, label: t(option.label) }))]}
              aria-label={t(granting ? "How consent was given" : "How this was recorded")}
              full
            />
          )}
        </Field>
      )}
      <Field label={t("Note (optional)")} id="crm-rc-note" className="crm-field">
        {(c) => (
          <input
            {...c}
            className="field"
            value={note}
            onChange={(e) => { setNote(e.target.value); setFieldError(null); }}
            maxLength={CONSENT_NOTE_MAX}
            autoComplete="off"
            placeholder={t("e.g. Signed at the counter, 2 Oct")}
          />
        )}
      </Field>
      {(fieldError ?? formError) && <ErrorNotice bare>{fieldError ?? formError}</ErrorNotice>}
    </form>
  );
}

function ContactForm({
  initial,
  formId,
  formError,
  pending,
  onSubmit,
  onRemove,
}: {
  initial: CustomerContactFields;
  formId: string;
  formError: string | null;
  pending: boolean;
  onSubmit: (fields: CustomerContactFields) => void;
  onRemove?: () => void;
}) {
  const { t } = useLocale();
  const [fields, setFields] = useState(initial);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const set = (patch: Partial<CustomerContactFields>) => setFields((current) => ({ ...current, ...patch }));
  return (
    <form id={formId} className="grid gap-3" onSubmit={(event) => {
      event.preventDefault();
      if (!pending) onSubmit(fields);
    }}>
      <Field label={t("Contact name")} id="crm-contact-name" required className="crm-field">
        {(c) => <input {...c} className="field" value={fields.name} onChange={(event) => set({ name: event.target.value })} maxLength={120} autoComplete="off" />}
      </Field>
      <Field label={t("Job title (optional)")} id="crm-contact-title" className="crm-field">
        {(c) => <input {...c} className="field" value={fields.title} onChange={(event) => set({ title: event.target.value })} maxLength={120} autoComplete="off" />}
      </Field>
      <Field label={t("Email (optional)")} id="crm-contact-email" className="crm-field">
        {(c) => <input {...c} className="field" type="email" value={fields.email} onChange={(event) => set({ email: event.target.value })} maxLength={254} autoComplete="off" />}
      </Field>
      <Field label={t("Phone (optional)")} id="crm-contact-phone" className="crm-field">
        {(c) => <input {...c} className="field" type="tel" value={fields.phone} onChange={(event) => set({ phone: event.target.value })} maxLength={24} autoComplete="off" />}
      </Field>
      <p className="text-micro text-ink-500">{t("Contacts share this customer's access. Their marketing consent is not inferred.")}</p>
      {formError && <ErrorNotice bare>{formError}</ErrorNotice>}
      {onRemove && (confirmRemove ? (
        <div className="customer-remove-confirm">
          <p>{t("Remove this contact from the customer?")}</p>
          <Button type="button" size="sm" disabled={pending} onClick={onRemove}>{t("Confirm removal")}</Button>
          <Button type="button" size="sm" disabled={pending} onClick={() => setConfirmRemove(false)}>{t("Keep contact")}</Button>
        </div>
      ) : (
        <div><button type="button" className="lnk" disabled={pending} onClick={() => setConfirmRemove(true)}>{t("Remove contact")}</button></div>
      ))}
    </form>
  );
}

const CUSTOM_FIELD_TYPES: { value: CustomerCustomFieldType; label: string }[] = [
  { value: "text", label: "Text" },
  { value: "number", label: "Number" },
  { value: "boolean", label: "Yes or no" },
  { value: "date", label: "Date" },
];

function CustomFieldForm({
  initial, editing, pending, formError, onSubmit, onRemove,
}: {
  initial: CustomerCustomFieldForm;
  editing: boolean;
  pending: boolean;
  formError: string | null;
  onSubmit: (fields: CustomerCustomFieldForm) => void;
  onRemove?: () => void;
}) {
  const { t } = useLocale();
  const [fields, setFields] = useState(initial);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const set = (patch: Partial<CustomerCustomFieldForm>) => setFields((current) => ({ ...current, ...patch }));
  return (
    <form id="crm-customer-custom-field" className="grid gap-3" onSubmit={(event) => {
      event.preventDefault();
      if (!pending) onSubmit(fields);
    }}>
      <Field label={t("Field label")} id="crm-custom-label" required className="crm-field">
        {(c) => <input {...c} className="field" value={fields.label} onChange={(event) => set({ label: event.target.value })} maxLength={80} autoComplete="off" />}
      </Field>
      <Field label={t("Field key")} id="crm-custom-key" required hint={t("Stable identifier used by agents")} className="crm-field">
        {(c) => <input {...c} className="field" value={fields.key} onChange={(event) => set({ key: event.target.value })} disabled={editing} maxLength={40} autoComplete="off" placeholder="renewal_date" />}
      </Field>
      {editing ? (
        <p className="text-micro text-ink-500">{t("Type")}: {t(CUSTOM_FIELD_TYPES.find((option) => option.value === fields.type)?.label ?? "Text")}</p>
      ) : (
        <Field label={t("Type")} id="crm-custom-type" className="crm-field">
          {(c) => <Select id={c.id} aria-label={t("Type")} value={fields.type} full
            onChange={(value) => {
              if (CUSTOM_FIELD_TYPES.some((option) => option.value === value))
                set({ type: value as CustomerCustomFieldType, value: "" });
            }}
            options={CUSTOM_FIELD_TYPES.map((option) => ({ ...option, label: t(option.label) }))} />}
        </Field>
      )}
      <Field label={t("Value")} id="crm-custom-value" className="crm-field">
        {(c) => fields.type === "boolean" ? (
          <Select id={c.id} aria-label={t("Value")} value={fields.value} full
            onChange={(value) => set({ value })}
            options={[{ value: "", label: t("Choose") }, { value: "true", label: t("Yes") }, { value: "false", label: t("No") }]} />
        ) : fields.type === "date" ? (
          <DateTimePicker id={c.id} aria-label={t("Value")} mode="date" value={fields.value} onChange={(value) => set({ value })} />
        ) : (
          <input {...c} className="field" type="text"
            inputMode={fields.type === "number" ? "decimal" : undefined} value={fields.value}
            onChange={(event) => set({ value: event.target.value })} maxLength={fields.type === "text" ? 1000 : undefined} autoComplete="off" />
        )}
      </Field>
      <p className="text-micro text-ink-500">{t("Custom fields share this customer's access. Use consistent keys across your team.")}</p>
      {formError && <ErrorNotice bare>{formError}</ErrorNotice>}
      {onRemove && (confirmRemove ? (
        <div className="customer-remove-confirm">
          <p>{t("Remove this field from the customer?")}</p>
          <Button type="button" size="sm" disabled={pending} onClick={onRemove}>{t("Confirm removal")}</Button>
          <Button type="button" size="sm" disabled={pending} onClick={() => setConfirmRemove(false)}>{t("Keep field")}</Button>
        </div>
      ) : (
        <div><button type="button" className="lnk" disabled={pending} onClick={() => setConfirmRemove(true)}>{t("Remove field")}</button></div>
      ))}
    </form>
  );
}

function CustomerNew({
  scope,
  viewer,
  onCreated,
  onCancel,
}: {
  scope: HostScope;
  viewer: Viewer;
  onCreated: (recordId: string) => void;
  onCancel: () => void;
}) {
  const { t } = useLocale();
  const canCreate = viewer.operator === true && (viewer.canCreate ?? !viewer.readOnly);
  const creationPolicy = useCrmQuery(scope, "records.list", { limit: 1 }, parseRecordList);
  const hostAssignedCreateId = creationPolicy.data?.hostAssignedCreateId ?? null;
  const headRef = useRef<HTMLHeadingElement | null>(null);
  const [pending, setPending] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [creationUncertain, setCreationUncertain] = useState(false);
  // Keyboard users land on the heading when the route changes.
  useEffect(() => {
    headRef.current?.focus();
  }, []);
  return (
    <section aria-label={t("New customer")}>
      <h3 ref={headRef} className="text-cardtitle font-medium text-ink-100" tabIndex={-1} data-outlet-heading>
        {t("New customer")}
      </h3>
      <p className="text-label text-ink-400 mt-1">
        <button type="button" className="lnk" onClick={onCancel}>
          ← {t("Customers")}
        </button>
      </p>
      {!canCreate ? (
        viewer.canvas ? null : (
          <Notice className="mt-2" state="read-only">
            {t("Creating customers is unavailable.")}
          </Notice>
        )
      ) : hostAssignedCreateId === null && creationPolicy.error !== null ? (
        <ErrorNotice onRetry={() => void creationPolicy.store.refresh()}>{creationPolicy.error}</ErrorNotice>
      ) : hostAssignedCreateId === null ? (
        <Loading>{t("Checking customer creation…")}</Loading>
      ) : (
        <div className="mt-2">
          {creationUncertain && (
            <Notice>{t("Creation could not be confirmed. Check the customer list before trying again.")}</Notice>
          )}
          <CustomerForm
            initial={EMPTY_CUSTOMER_FORM}
            submitLabel="Create customer"
            consentMethod
            pending={pending}
            submitBlocked={creationUncertain}
            formError={formError}
            onSubmit={(fields, provenance) => {
              setPending(true);
              setFormError(null);
              let profile: Record<string, unknown>;
              try {
                profile = buildCustomerProfile(fields);
              } catch (e: unknown) {
                setPending(false);
                setFormError(friendlyError(e));
                return;
              }
              void hostActions
                .create(scope, hostAssignedCreateId ? null : newCustomerId(), profile, provenance ?? undefined)
                .then((record) => onCreated(record.id))
                .catch((e: unknown) => {
                  if (!isDefiniteCreateRefusal(e)) setCreationUncertain(true);
                  else setFormError(friendlyError(e));
                })
                .finally(() => setPending(false));
            }}
          />
        </div>
      )}
    </section>
  );
}

const CUSTOMER_TAB_PREFIX = "crm-customer";
const CUSTOMER_TABS = [
  { id: "overview", label: "Overview" },
  { id: "activity", label: "Activity" },
  { id: "deals", label: "Deals" },
  { id: "tasks", label: "Tasks" },
  { id: "documents", label: "Documents" },
] as const;
type CustomerTab = typeof CUSTOMER_TABS[number]["id"];

function dealStageTone(stage: DealStage): "ok" | "accent" | "fail" | "warn" | undefined {
  if (stage === "won") return "ok";
  if (stage === "proposal" || stage === "qualified") return "accent";
  if (stage === "lost") return "fail";
  if (stage === "lead") return "warn";
  return undefined;
}

function consentTone(value: string | null): "ok" | "fail" | undefined {
  if (value === "granted") return "ok";
  if (value === "denied") return "fail";
  return undefined;
}

function priorityTone(priority: string | null): "accent" | "warn" | undefined {
  if (priority === "high") return "accent";
  if (priority === "medium") return "warn";
  return undefined;
}

function customerAccessRefused(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  return [401, 403, 404, 409, 503].includes(error.status) ||
    ["unauthorized", "forbidden", "not_found", "conflict", "unavailable", "record_changed", "record_access_unavailable"].includes(error.code ?? "");
}

function CustomerWorkspace({
  scope,
  recordId,
  viewer,
  canDriveDrawer,
  onClose,
}: {
  scope: HostScope;
  recordId: string;
  viewer: Viewer;
  canDriveDrawer: boolean;
  onClose: () => void;
}) {
  const { t, formatDate, formatNumber } = useLocale();
  const customer360Actions = ["source.set", "note.create", "note.archive", "activity.log", "task.create", "task.update", "quote.create", "quote.update", "quote.transition", "accounting.link", "invoice.draft_from_quote"];
  const headingRef = useRef<HTMLHeadingElement>(null);
  const moreActionsButton = useRef<HTMLButtonElement>(null);
  const moreActionsId = useId();
  const [activeTab, setActiveTab] = useState<CustomerTab>("overview");
  const [copyMessage, setCopyMessage] = useState("");
  const [showEmptyDetails, setShowEmptyDetails] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(true);
  const [contactsOpen, setContactsOpen] = useState<boolean | null>(null);
  const [fieldsOpen, setFieldsOpen] = useState<boolean | null>(null);
  const [consentOpen, setConsentOpen] = useState(false);
  const [showAccessPanel, setShowAccessPanel] = useState(false);
  const [activityFocusTick, setActivityFocusTick] = useState(0);
  const [activitySummary, setActivitySummary] = useState<ActivitySummary | null>(null);
  const [documentsSummary, setDocumentsSummary] = useState<DocumentsSummary | null>(null);
  const [acquisitionChannel, setAcquisitionChannel] = useState<string | null>(null);
  const [showNewDealForm, setShowNewDealForm] = useState(false);
  const [showNewTaskForm, setShowNewTaskForm] = useState(false);
  const openTab = (tab: CustomerTab) => {
    setActiveTab(tab);
    headingRef.current?.ownerDocument.getElementById(`${CUSTOMER_TAB_PREFIX}-tab-${tab}`)?.focus();
  };
  useEffect(() => { headingRef.current?.focus({ preventScroll: true }); }, [recordId]);
  // The profile is private. This pane is keyed by mount and record, and
  // never imports a prior pane's cache or the host's pushed observations.
  const [recordStore] = useState(() => new Resource(
    () => hostActions.show(scope, recordId),
    { discardOnError: customerAccessRefused },
  ));
  const { data, error, inFlight } = useQuery(recordStore);
  const [accessLost, setAccessLost] = useState(false);
  const accessBlocked = useRef(false);
  const { modal } = useScreenSurface();
  const drawerWasOpen = useRef(false);
  const [drawerFailed, setDrawerFailed] = useState(false);
  const [inlineEditor, setInlineEditor] = useState<CustomerDrawerTarget | null>(null);
  useEffect(() => () => recordStore.pause(), [recordStore]);
  useEffect(() => {
    if (drawerWasOpen.current && !modal && !accessBlocked.current) void recordStore.refresh();
    drawerWasOpen.current = modal;
  }, [modal, recordStore]);
  const record = data;
  const canWrite = canEditCustomer(viewer, record);
  const [deals, setDeals] = useState<DealRecord[]>([]);
  const [nextDealCursor, setNextDealCursor] = useState<string | null>(null);
  const [dealsLoading, setDealsLoading] = useState(false);
  const [dealsError, setDealsError] = useState<string | null>(null);
  const [dealTitleDraft, setDealTitleDraft] = useState("");
  const [dealAmountDraft, setDealAmountDraft] = useState("0");
  const [dealStageDraft, setDealStageDraft] = useState<DealStage>("lead");
  const [dealNextStepDraft, setDealNextStepDraft] = useState("");
  const [dealCloseDateDraft, setDealCloseDateDraft] = useState("");
  const [dealPending, setDealPending] = useState(false);
  const [dealFormError, setDealFormError] = useState<string | null>(null);
  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [tasksError, setTasksError] = useState<string | null>(null);
  const [taskTitleDraft, setTaskTitleDraft] = useState("");
  const [taskDueDraft, setTaskDueDraft] = useState("");
  const [taskPriorityDraft, setTaskPriorityDraft] = useState<TaskPriority>("medium");
  const [taskPending, setTaskPending] = useState(false);
  const [taskFormError, setTaskFormError] = useState<string | null>(null);
  const dealsRequest = useRef(0);
  const tasksRequest = useRef(0);
  const onAccessLost = () => {
    accessBlocked.current = true;
    taskMutation.reset();
    dealsRequest.current++;
    tasksRequest.current++;
    recordStore.reset();
    setAccessLost(true);
    setDeals([]);
    setNextDealCursor(null);
    setDealsLoading(false);
    setDealsError(null);
    setTasks([]);
    setTasksError(null);
    setDealTitleDraft("");
    setTaskTitleDraft("");
    setDealAmountDraft("0");
    setDealStageDraft("lead");
    setDealNextStepDraft("");
    setDealCloseDateDraft("");
    setDealPending(false);
    setDealFormError(null);
    setTaskDueDraft("");
    setTaskPriorityDraft("medium");
    setTaskPending(false);
    setTaskFormError(null);
    setShowNewDealForm(false);
    setShowNewTaskForm(false);
    setActivitySummary(null);
    setDocumentsSummary(null);
    setAcquisitionChannel(null);
    setShowAccessPanel(false);
    setDrawerFailed(false);
    setInlineEditor(null);
    setCopyMessage("");
  };
  const loadDeals = (cursor?: string) => {
    const req = ++dealsRequest.current;
    setDealsLoading(true);
    setDealsError(null);
    if (!cursor) setNextDealCursor(null);
    void hostActions.listDeals(scope, { customerId: recordId, limit: 100, cursor })
      .then((page) => {
        if (req !== dealsRequest.current) return;
        setDeals((current) => cursor
          ? [...new Map([...current, ...page.deals].map((deal) => [deal.id, deal])).values()]
          : page.deals);
        setNextDealCursor(page.nextCursor);
      })
      .catch((err: unknown) => {
        if (req !== dealsRequest.current) return;
        if (!cursor && err instanceof ApiError && (err.status === 400 || err.status === 404)) setDeals([]);
        else setDealsError(friendlyError(err));
      })
      .finally(() => { if (req === dealsRequest.current) setDealsLoading(false); });
  };
  const refreshRelated = () => {
    if (accessBlocked.current) return;
    loadDeals();
    setTasksError(null);
    const req = ++tasksRequest.current;
    void hostActions.listTasks(scope, { customerId: recordId, limit: 100 })
      .then((res) => { if (req === tasksRequest.current) setTasks(res.tasks); })
      .catch((err: unknown) => {
        if (req !== tasksRequest.current) return;
        if (err instanceof ApiError && (err.status === 400 || err.status === 404)) setTasks([]);
        else setTasksError(friendlyError(err));
      });
  };
  const taskMutation = useCustomer360Mutation(scope, refreshRelated, onAccessLost);
  useEffect(() => {
    setDeals([]);
    setNextDealCursor(null);
    setDealsLoading(false);
    setTasks([]);
    setCopyMessage("");
    setShowEmptyDetails(false);
    setDetailsOpen(true);
    setContactsOpen(null);
    setFieldsOpen(null);
    setConsentOpen(false);
    setShowAccessPanel(false);
    setActivitySummary(null);
    setDocumentsSummary(null);
    setAcquisitionChannel(null);
    setShowNewDealForm(false);
    setShowNewTaskForm(false);
  }, [recordId, scope]);
  useEffect(() => {
    if (viewer.operator === true && data !== null) {
      refreshRelated();
    }
    return () => {
      dealsRequest.current += 1;
      tasksRequest.current += 1;
    };
  }, [recordId, scope, viewer.operator, data !== null]);

  const view = record ? viewProfile(record.profile) : null;
  const contacts = record ? readCustomerContacts(record.profile) : null;
  const customFields = record ? readCustomerCustomFields(record.profile) : null;

  const initials = view
    ? view.displayName.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase()).join("")
    : "";
  const reload = () => { accessBlocked.current = false; setAccessLost(false); void recordStore.refresh(); };
  const ready = !accessLost && error === null && viewer.operator === true && record !== null && view !== null;
  const openEditor = (action: CustomerAction) => {
    if (!canWrite || !ready || record === null) return;
    const target: CustomerDrawerTarget = { surface: "customer", id: recordId, revision: record.revision, ...action };
    if (!canDriveDrawer) {
      setInlineEditor(target);
      return;
    }
    setDrawerFailed(false);
    void openCrmDrawer(target).catch(() => setDrawerFailed(true));
  };
  const isContactsExpanded = contactsOpen ?? (view?.customerType === "organization" || (contacts?.length ?? 0) > 0);
  const isFieldsExpanded = fieldsOpen ?? Object.keys(customFields ?? {}).length > 0;
  const openDeals = deals.filter((deal) => deal.stage !== "won" && deal.stage !== "lost");
  const openTasks = tasks.filter((task) => task.status === "open");
  const pipelineByCurrency = openDeals.reduce<Record<string, number>>((acc, deal) => {
    const cur = deal.currency || "HKD";
    acc[cur] = (acc[cur] ?? 0) + deal.amountCents;
    return acc;
  }, {});
  const pipelineHeadline = openDeals.length === 0
    ? "HKD 0"
    : Object.entries(pipelineByCurrency)
        .map(([cur, cents]) => `${cur} ${(cents / 100).toLocaleString(undefined, { minimumFractionDigits: cents % 100 === 0 ? 0 : 2, maximumFractionDigits: 2 })}`)
        .join(" + ");

  const allDetailRows = view ? [
    { key: "type", term: t("Customer type"), empty: false, value: view.customerType === "" ? t("Not specified") : t(view.customerType === "person" ? "Person" : "Organization") },
    {
      key: "email",
      term: t("Email"),
      empty: !view.email,
      value: view.email ? <a className="lnk" href={`mailto:${view.email}`}>{view.email}</a> : "—",
    },
    {
      key: "phone",
      term: t("Phone"),
      empty: !view.phone,
      value: view.phone ? <a className="lnk num" href={`tel:${view.phone}`}>{view.phone}</a> : "—",
    },
    {
      key: "website",
      term: t("Website"),
      empty: !view.website,
      value: safeWebsiteHref(view.website) ? (
        <a className="lnk" href={safeWebsiteHref(view.website)!} target="_blank" rel="noopener noreferrer">
          {view.website}
        </a>
      ) : (
        view.website ?? "—"
      ),
    },
    {
      key: "tags",
      term: t("Tags"),
      empty: view.tags.length === 0,
      value: view.tags.length > 0 ? (
        <div className="crm-chips">
          {view.tags.map((tag) => <span key={tag} className="chip">{tag}</span>)}
        </div>
      ) : "—",
    },
  ] : [];
  const emptyDetailCount = allDetailRows.filter((row) => row.empty).length;
  const visibleDetailRows = showEmptyDetails ? allDetailRows : allDetailRows.filter((row) => !row.empty);

  const panels = ready && record !== null && view !== null ? {
    overview: (
      <div className="crm-overview-stack">
        <div className="crm-kpi-strip" aria-label={t("Account summary")}>
          <div className="crm-kpi-cell">
            <span className="crm-kpi-label">{t("Open pipeline")}</span>
            <strong className="crm-kpi-value num">{pipelineHeadline}</strong>
            <span className="crm-kpi-sub">
              {dealsLoading && deals.length === 0
                ? t("Loading pipeline…")
                : `${formatNumber(openDeals.length)}${nextDealCursor ? "+" : ""} ${t(openDeals.length === 1 ? "open deal" : "open deals")}`}
            </span>
          </div>
          <div className="crm-kpi-cell">
            <span className="crm-kpi-label">{t("Open tasks")}</span>
            <strong className="crm-kpi-value num">{formatNumber(openTasks.length)}</strong>
            <span className="crm-kpi-sub">
              {openTasks.length === 0
                ? t("All caught up")
                : openTasks[0]?.dueAt
                  ? `${t("Due")} ${formatDueDisplay(openTasks[0].dueAt)}`
                  : `${formatNumber(tasks.length)} ${t("total")}`}
            </span>
          </div>
          <div className="crm-kpi-cell">
            <span className="crm-kpi-label">{t("Last activity")}</span>
            <strong className="crm-kpi-value">
              {activitySummary === null
                ? "—"
                : activitySummary.latest
                  ? formatDate(activitySummary.latest.occurred_at * 1000, { dateStyle: "medium" })
                  : t("None")}
            </strong>
            <span className="crm-kpi-sub">
              {activitySummary?.latest ? t(activitySummary.latest.kind) : t("No visible activity.")}
            </span>
          </div>
          <div className="crm-kpi-cell">
            <span className="crm-kpi-label">{t("Documents")}</span>
            <strong className="crm-kpi-value num">
              {documentsSummary === null ? "—" : `${formatNumber(documentsSummary.count)}${documentsSummary.hasMore ? "+" : ""}`}
            </strong>
            <span className="crm-kpi-sub">
              {documentsSummary?.accountingContactId
                ? `${t("Accounting")}: ${documentsSummary.accountingContactId}`
                : t("Quotes & invoices")}
            </span>
          </div>
        </div>

        <section className="crm-section-card" aria-label={t("Deals")}>
          <div className="crm-section-card-head">
            <div className="crm-section-card-title">
              <h4>{t("Deals")}</h4>
              <span className="chip">{formatNumber(deals.length)}{nextDealCursor ? "+" : ""}</span>
            </div>
            <div className="crm-section-card-actions">
              {canWrite && (
                <Button size="sm" variant="ghost" onClick={() => { setShowNewDealForm(true); openTab("deals"); }}>
                  + {t("New deal")}
                </Button>
              )}
              <Button size="sm" variant="ghost" onClick={() => openTab("deals")}>{t("View all")}</Button>
            </div>
          </div>
          <div className="crm-section-card-body">
            {dealsError ? (
              <ErrorNotice onRetry={refreshRelated}>{dealsError}</ErrorNotice>
            ) : dealsLoading && deals.length === 0 ? (
              <p className="text-secondary text-ink-400">{t("Loading pipeline…")}</p>
            ) : deals.length === 0 ? (
              <p className="text-secondary text-ink-400">{t("No deals linked to this customer.")}</p>
            ) : (
              <ul className="customer-contacts">
                {deals.slice(0, 3).map((deal) => (
                  <li key={deal.id}>
                    <div>
                      <div className="crm-item-title">
                        <strong>{deal.title}</strong>
                        <span className="chip" data-tone={dealStageTone(deal.stage)}>{t(deal.stage)}</span>
                      </div>
                      <p className="num">
                        {deal.currency} {(deal.amountCents / 100).toLocaleString()}
                        {deal.ownerLabel ? ` · ${deal.ownerLabel}` : ""}
                        {deal.nextStep ? ` · ${t("Next step")}: ${deal.nextStep}` : ""}
                        {deal.expectedCloseDate ? ` · ${deal.expectedCloseDate}` : ""}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void patchRoute({ section: "deals", view: "list", record_id: deal.id, segment_id: null })}
                    >
                      {t("Open deal")}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </section>

        <div className="crm-two-up">
          <section className="crm-section-card" aria-label={t("Recent activity")}>
            <div className="crm-section-card-head">
              <div className="crm-section-card-title">
                <h4>{t("Recent activity")}</h4>
              </div>
              <Button size="sm" variant="ghost" onClick={() => openTab("activity")}>{t("View all")}</Button>
            </div>
            <div className="crm-section-card-body">
              {activitySummary === null ? (
                <p className="text-secondary text-ink-400">{t("Loading activity…")}</p>
              ) : activitySummary.recent.length === 0 ? (
                <p className="text-secondary text-ink-400">{t("No visible activity.")}</p>
              ) : (
                <ul className="customer-contacts">
                  {activitySummary.recent.map((ev) => (
                    <li key={ev.event_id}>
                      <div>
                        <div className="crm-item-title">
                          <span className="chip">{t(ev.kind)}</span>
                          <strong>{ev.summary}</strong>
                        </div>
                        <p>
                          {formatDate(ev.occurred_at * 1000, { dateStyle: "medium", timeStyle: "short" })} · {ev.actor ?? t("Not recorded")}
                        </p>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>

          <section className="crm-section-card" aria-label={t("Open tasks")}>
            <div className="crm-section-card-head">
              <div className="crm-section-card-title">
                <h4>{t("Open tasks")}</h4>
                <span className="chip">{formatNumber(openTasks.length)}</span>
              </div>
              <div className="crm-section-card-actions">
                {canWrite && (
                  <Button size="sm" variant="ghost" onClick={() => { setShowNewTaskForm(true); openTab("tasks"); }}>
                    + {t("New task")}
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={() => openTab("tasks")}>{t("View all")}</Button>
              </div>
            </div>
            <div className="crm-section-card-body">
              {tasksError ? (
                <ErrorNotice onRetry={refreshRelated}>{tasksError}</ErrorNotice>
              ) : openTasks.length === 0 ? (
                <p className="text-secondary text-ink-400">{t("All caught up")}</p>
              ) : (
                <ul className="customer-contacts">
                  {openTasks.slice(0, 4).map((task) => (
                    <li key={task.id}>
                      <div>
                        <div className="crm-item-title">
                          <strong>{task.title}</strong>
                          {task.priority && (
                            <span className="chip" data-tone={priorityTone(task.priority)}>{t(task.priority)}</span>
                          )}
                        </div>
                        <p className="num">
                          {task.dueAt ? `${t("Due")} ${formatDueDisplay(task.dueAt)}` : t("No due date")}
                          {task.assignee ? ` · ${task.assignee}` : ""}
                        </p>
                      </div>
                      {canWrite && (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={taskPending}
                          onClick={() => {
                            setTaskPending(true);
                            void taskMutation.run("task.update", { customer_id: recordId, task_id: task.id, expected_revision: task.revision, patch: { status: "done" } })
                              .finally(() => setTaskPending(false));
                          }}
                        >
                          {t("Mark done")}
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>
        </div>
      </div>
    ),
    deals: (
      <section className="crm-section-card" aria-label={t("Deals")}>
        <div className="crm-section-card-head">
          <div className="crm-section-card-title">
            <h4>{t("Deals")}</h4>
            <span className="chip">{formatNumber(deals.length)}{nextDealCursor ? "+" : ""}</span>
          </div>
          {canWrite && (
            <Button size="sm" variant={showNewDealForm ? "ghost" : "primary"} onClick={() => setShowNewDealForm((open) => !open)}>
              {showNewDealForm ? t("Cancel") : `+ ${t("New deal")}`}
            </Button>
          )}
        </div>
        {canWrite && showNewDealForm && (
          <form
            className="crm-inline-create-panel"
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = dealTitleDraft.trim();
              const parsed = Number(dealAmountDraft);
              if (!trimmed) { setDealFormError(t("Deal title is required.")); return; }
              if (!Number.isFinite(parsed) || parsed < 0) { setDealFormError(t("Enter a valid deal value.")); return; }
              setDealPending(true);
              setDealFormError(null);
              void hostActions
                .createDeal(scope, {
                  customerId: recordId,
                  title: trimmed,
                  stage: dealStageDraft,
                  amountCents: Math.round(parsed * 100),
                  ...(dealNextStepDraft.trim() ? { nextStep: dealNextStepDraft.trim() } : {}),
                  ...(dealCloseDateDraft ? { expectedCloseDate: dealCloseDateDraft } : {}),
                })
                .then(() => {
                  setDealTitleDraft("");
                  setDealAmountDraft("0");
                  setDealNextStepDraft("");
                  setDealCloseDateDraft("");
                  setShowNewDealForm(false);
                  refreshRelated();
                })
                .catch((err: unknown) => setDealFormError(friendlyError(err)))
                .finally(() => setDealPending(false));
            }}
          >
            <div className="crm-field-row-3">
              <Field label={t("Deal title")} id="crm-cust-deal-title" className="crm-field">
                {(c) => <input {...c} className="field" maxLength={200} value={dealTitleDraft} onChange={(e) => setDealTitleDraft(e.target.value)} />}
              </Field>
              <Field label={t("Stage")} id="crm-cust-deal-stage" className="crm-field">
                {(c) => (
                  <Select
                    {...c}
                    value={dealStageDraft}
                    onChange={(v) => setDealStageDraft(v as DealStage)}
                    options={DEAL_STAGES.map((s) => ({ value: s, label: t(s) }))}
                    full
                  />
                )}
              </Field>
              <Field label={t("Amount")} id="crm-cust-deal-amount" className="crm-field">
                {(c) => <input {...c} type="number" min="0" step="0.01" className="field" value={dealAmountDraft} onChange={(e) => setDealAmountDraft(e.target.value)} />}
              </Field>
            </div>
            <div className="crm-field-row">
              <Field label={t("Next step")} id="crm-cust-deal-next" className="crm-field">
                {(c) => <input {...c} className="field" maxLength={200} value={dealNextStepDraft} onChange={(e) => setDealNextStepDraft(e.target.value)} />}
              </Field>
              <Field label={t("Expected close date")} id="crm-cust-deal-close" className="crm-field">
                {(c) => (
                  <DateTimePicker
                    id={c.id}
                    aria-label={t("Expected close date")}
                    mode="date"
                    value={dealCloseDateDraft}
                    onChange={setDealCloseDateDraft}
                  />
                )}
              </Field>
            </div>
            {dealFormError && <ErrorNotice bare>{dealFormError}</ErrorNotice>}
            <div className="crm-inline-actions">
              <Button type="submit" size="sm" variant="primary" loading={dealPending} disabled={dealPending || !dealTitleDraft.trim()}>
                {t("Add deal")}
              </Button>
            </div>
          </form>
        )}
        <div className="crm-section-card-body">
          {dealsError ? <ErrorNotice onRetry={refreshRelated}>{dealsError}</ErrorNotice>
            : deals.length === 0 ? <p className="text-secondary text-ink-400">{t("No deals linked to this customer.")}</p>
            : (
              <ul className="customer-contacts" aria-label={t("Deals")}>
                {deals.map((deal) => (
                  <li key={deal.id}>
                    <div>
                      <div className="crm-item-title">
                        <strong>{deal.title}</strong>
                        <span className="chip" data-tone={dealStageTone(deal.stage)}>{t(deal.stage)}</span>
                      </div>
                      <p className="num">
                        {deal.currency} {(deal.amountCents / 100).toLocaleString()}
                        {deal.ownerLabel ? ` · ${deal.ownerLabel}` : ""}
                        {deal.nextStep ? ` · ${t("Next step")}: ${deal.nextStep}` : ""}
                        {deal.expectedCloseDate ? ` · ${deal.expectedCloseDate}` : ""}
                      </p>
                    </div>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => void patchRoute({ section: "deals", view: "list", record_id: deal.id, segment_id: null })}
                    >
                      {t("Open deal")}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
          {nextDealCursor && (
            <div className="crm-load-more-row">
              <Button size="sm" loading={dealsLoading} disabled={dealsLoading} onClick={() => loadDeals(nextDealCursor)}>{t("Load more deals")}</Button>
            </div>
          )}
        </div>
      </section>
    ),
    tasks: (
      <section className="crm-section-card" aria-label={t("Tasks")}>
        <div className="crm-section-card-head">
          <div className="crm-section-card-title">
            <h4>{t("Tasks")}</h4>
            <span className="chip">{formatNumber(openTasks.length)} {t("Open")}</span>
          </div>
          {canWrite && (
            <Button size="sm" variant={showNewTaskForm ? "ghost" : "primary"} onClick={() => setShowNewTaskForm((open) => !open)}>
              {showNewTaskForm ? t("Cancel") : `+ ${t("New task")}`}
            </Button>
          )}
        </div>
        {canWrite && showNewTaskForm && (
          <form
            className="crm-inline-create-panel"
            onSubmit={(e) => {
              e.preventDefault();
              const trimmed = taskTitleDraft.trim();
              if (!trimmed) { setTaskFormError(t("Task title is required.")); return; }
              setTaskPending(true);
              setTaskFormError(null);
              const dueAtSeconds = dateDraftToEpochSeconds(taskDueDraft);
              void taskMutation.run("task.create", {
                customer_id: recordId,
                title: trimmed,
                priority: taskPriorityDraft,
                ...(dueAtSeconds !== undefined ? { due_at: dueAtSeconds } : {}),
              })
                .then((applied) => {
                  if (applied) {
                    setTaskTitleDraft("");
                    setTaskDueDraft("");
                    setShowNewTaskForm(false);
                  }
                })
                .finally(() => setTaskPending(false));
            }}
          >
            <div className="crm-field-row-3">
              <Field label={t("Task title")} id="crm-cust-task-title" className="crm-field">
                {(c) => <input {...c} className="field" maxLength={200} value={taskTitleDraft} onChange={(e) => setTaskTitleDraft(e.target.value)} />}
              </Field>
              <Field label={t("Due date")} id="crm-cust-task-due" className="crm-field">
                {(c) => (
                  <DateTimePicker
                    id={c.id}
                    aria-label={t("Due date")}
                    mode="datetime"
                    value={taskDueDraft}
                    onChange={setTaskDueDraft}
                  />
                )}
              </Field>
              <Field label={t("Priority")} id="crm-cust-task-priority" className="crm-field">
                {(c) => (
                  <Select
                    {...c}
                    value={taskPriorityDraft}
                    onChange={(v) => setTaskPriorityDraft(v as TaskPriority)}
                    options={TASK_PRIORITIES.map((p) => ({ value: p, label: t(p === "low" ? "Low" : p === "medium" ? "Medium" : "High") }))}
                    full
                  />
                )}
              </Field>
            </div>
            {taskFormError && <ErrorNotice bare>{taskFormError}</ErrorNotice>}
            {taskMutation.message && <p role="status" className="text-micro text-ink-400">{taskMutation.message}</p>}
            <div className="crm-inline-actions">
              <Button type="submit" size="sm" variant="primary" loading={taskPending} disabled={taskPending || !taskTitleDraft.trim()}>
                {t("Add task")}
              </Button>
            </div>
          </form>
        )}
        <div className="crm-section-card-body">
          {tasksError ? <ErrorNotice onRetry={refreshRelated}>{tasksError}</ErrorNotice>
            : tasks.length === 0 ? <p className="text-secondary text-ink-400">{t("No tasks linked to this customer.")}</p>
            : (
              <ul className="customer-contacts" aria-label={t("Tasks")}>
                {tasks.map((task) => (
                  <li key={task.id}>
                    <div>
                      <div className="crm-item-title">
                        <strong>{task.title}</strong>
                        {task.priority && (
                          <span className="chip" data-tone={priorityTone(task.priority)}>{t(task.priority)}</span>
                        )}
                      </div>
                      <p className="num">
                        {task.status}
                        {task.dueAt ? ` · ${formatDueDisplay(task.dueAt)}` : ""}
                        {task.assignee ? ` · ${task.assignee}` : ""}
                      </p>
                    </div>
                    <div className="crm-chips">
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => void patchRoute({ section: "tasks", view: "list", record_id: task.id, segment_id: null })}
                      >
                        {t("Open task")}
                      </Button>
                      {canWrite && task.status === "open" && (
                        <Button
                          size="sm"
                          disabled={taskPending}
                          onClick={() => {
                            setTaskPending(true);
                            void taskMutation.run("task.update", { customer_id: recordId, task_id: task.id, expected_revision: task.revision, patch: { status: "done" } })
                              .finally(() => setTaskPending(false));
                          }}
                        >
                          {t("Mark done")}
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
        </div>
      </section>
    ),
  } : null;

  return (
    <section className="customer-workspace" aria-label={t("Customer details")}>
      <button type="button" className="lnk customer-back" onClick={onClose}>← {t("All customers")}</button>
      <header className="customer-header">
        <div className="customer-heading">
          {ready && initials && <span className="customer-avatar" aria-hidden="true">{initials}</span>}
          <div>
            <div className="customer-name-row">
              <h3 ref={headingRef} tabIndex={-1} data-outlet-heading className="customer-name font-medium text-ink-100">
                {ready && view ? view.displayName : t("Customer details")}
              </h3>
              {ready && view && view.customerType !== "" && (
                <span className="chip">{t(view.customerType === "person" ? "Person" : "Organization")}</span>
              )}
              {ready && view && view.tags.length > 0 && (
                <div className="customer-tags" aria-label={t("Tags")}>
                  {view.tags.map((tag) => (
                    <span key={tag} className="chip">{tag}</span>
                  ))}
                </div>
              )}
            </div>
            {ready && view && (
              <div className="customer-contact text-label text-ink-400">
                {view.email ? (
                  <span className="customer-email">
                    <a className="lnk" href={`mailto:${view.email}`}>{view.email}</a>
                    <button
                      type="button"
                      className="customer-copy-email"
                      aria-label={t("Copy email")}
                      title={t("Copy email")}
                      onClick={() => {
                        setCopyMessage("");
                        if (!navigator.clipboard?.writeText) {
                          setCopyMessage(t("Could not copy email."));
                          return;
                        }
                        void navigator.clipboard.writeText(view.email ?? "").then(
                          () => setCopyMessage(t("Email copied.")),
                          () => setCopyMessage(t("Could not copy email.")),
                        );
                      }}
                    >
                      {copyMessage === t("Email copied.") ? (
                        <IconCheck size={13} aria-hidden="true" />
                      ) : (
                        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <rect x="9" y="9" width="11" height="12" rx="2" />
                          <path d="M5 15V6a2 2 0 0 1 2-2h9" />
                        </svg>
                      )}
                    </button>
                    <span role="status" className="customer-copy-status text-micro text-ink-400">{copyMessage}</span>
                  </span>
                ) : canWrite ? (
                  <button type="button" className="lnk text-label" onClick={() => openEditor({ mode: "edit" })}>
                    + {t("Add email")}
                  </button>
                ) : null}
                {(view.email || canWrite) && (view.phone || canWrite) && <span className="customer-contact-sep" aria-hidden="true">·</span>}
                {view.phone ? (
                  <a className="lnk num" href={`tel:${view.phone}`}>{view.phone}</a>
                ) : canWrite ? (
                  <button type="button" className="lnk text-label" onClick={() => openEditor({ mode: "edit" })}>
                    + {t("Add phone")}
                  </button>
                ) : null}
              </div>
            )}
          </div>
        </div>
        {ready && (
          <div className="customer-actions">
            {canWrite && (
              <>
                <Button
                  size="sm"
                  variant="primary"
                  onClick={() => {
                    openTab("activity");
                    setActivityFocusTick((n) => n + 1);
                  }}
                >
                  + {t("Log activity")}
                </Button>
                <Button size="sm" onClick={() => openEditor({ mode: "edit" })}>{t("Edit")}</Button>
                <button ref={moreActionsButton} type="button" className="btn btn-sm" aria-label={t("More actions")} title={t("More actions")} popoverTarget={moreActionsId}>⋯</button>
                <div id={moreActionsId} popover="auto" className="customer-action-menu">
                  <Button size="sm" variant="ghost" onClick={(event) => {
                    event.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover();
                    moreActionsButton.current?.focus({ preventScroll: true });
                    openEditor({ mode: "consent" });
                  }}>{t("Record consent")}</Button>
                  {viewer.canMerge && (
                    <Button size="sm" variant="ghost" onClick={(event) => {
                      event.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover();
                      moreActionsButton.current?.focus({ preventScroll: true });
                      openEditor({ mode: "merge" });
                    }}>{t("Merge duplicate")}</Button>
                  )}
                  <Button size="sm" variant="ghost" onClick={(event) => {
                    event.currentTarget.closest<HTMLElement>("[popover]")?.hidePopover();
                    moreActionsButton.current?.focus({ preventScroll: true });
                    setShowAccessPanel((open) => !open);
                  }}>{t("Access & diagnostics")}</Button>
                </div>
              </>
            )}
            {!canWrite && (
              <Button size="sm" variant="ghost" onClick={() => setShowAccessPanel((open) => !open)}>
                {t("Access & diagnostics")}
              </Button>
            )}
          </div>
        )}
      </header>
      {ready && showAccessPanel && (
        <section className="crm-section-card crm-section-card-pad crm-access-panel" aria-label={t("Access")}>
          <div className="customer-section-heading">
            <h4>{t("Access & diagnostics")}</h4>
            <Button size="sm" variant="ghost" onClick={() => setShowAccessPanel(false)}>{t("Close")}</Button>
          </div>
          <p className="text-secondary text-ink-200">{t(canWrite ? "You can view and edit this customer." : "You can view this customer, but cannot edit it.")}</p>
          <p className="text-micro text-ink-400">{t("Customer sharing cannot be managed from this screen.")}</p>
          <details className="crm-diag">
            <summary>{t("Record diagnostics")}</summary>
            <p className="text-micro text-ink-500 mb-2">
              {t("Customer access is checked by the server for every request.")}
            </p>
            <p className="num text-micro text-ink-500">
              {t("Record")} <span className="num">{recordId}</span> · {t("revision")} r{record.revision} · {t("digest")}{" "}
              {record.digest.slice(0, 18)}…
            </p>
          </details>
        </section>
      )}
      {drawerFailed && <ErrorNotice>{t("Could not open this drawer.")}</ErrorNotice>}
      {accessLost ? <ErrorNotice onRetry={reload}>{t("You do not have access to customer records.")}</ErrorNotice>
        : data === null && (inFlight || (error === null && viewer.operator === true)) ? <Loading>{t("Reading the record…")}</Loading>
        : error !== null ? <ErrorNotice onRetry={reload}>{error}</ErrorNotice>
          : !ready ? <Notice>{t("You do not have access to customer records.")}</Notice>
            : (
              <>
                <span role="status"><QueryRefresh updating={inFlight} /></span>
                {!canWrite && !viewer.canvas && <Notice state="read-only">{t("You can view this customer, but cannot edit it.")}</Notice>}
                <div className="crm-account-grid">
                  <aside className="crm-account-rail" aria-label={t("Profile")}>
                    <section className="crm-rail-card" aria-label={t("Details")}>
                      <div className="crm-rail-head">
                        <button
                          type="button"
                          className="crm-rail-toggle"
                          aria-expanded={detailsOpen}
                          onClick={() => setDetailsOpen((open) => !open)}
                        >
                          <span className="crm-rail-chevron" aria-hidden="true">{detailsOpen ? "▾" : "▸"}</span>
                          {t("Details")}
                        </button>
                        {canWrite && (
                          <Button size="sm" variant="ghost" onClick={() => openEditor({ mode: "edit" })}>{t("Edit")}</Button>
                        )}
                      </div>
                      {detailsOpen && (
                        <div className="crm-rail-body">
                          <Detail
                            className="crm-detail crm-rail-detail"
                            label={t("Customer fields")}
                            items={visibleDetailRows}
                          />
                          {emptyDetailCount > 0 && (
                            <button
                              type="button"
                              className="lnk crm-empty-toggle"
                              onClick={() => setShowEmptyDetails((show) => !show)}
                            >
                              {showEmptyDetails ? t("Hide empty fields") : t("Show empty fields")}
                            </button>
                          )}
                        </div>
                      )}
                    </section>

                    <section className="crm-rail-card" aria-label={t("Contacts")}>
                      <div className="crm-rail-head">
                        <button
                          type="button"
                          className="crm-rail-toggle"
                          aria-expanded={isContactsExpanded}
                          onClick={() => setContactsOpen(!isContactsExpanded)}
                        >
                          <span className="crm-rail-chevron" aria-hidden="true">{isContactsExpanded ? "▾" : "▸"}</span>
                          {t("Contacts")}
                          {contacts !== null && <span className="chip">{contacts.length}</span>}
                        </button>
                        {canWrite && contacts !== null && contacts.length < 50 && (
                          <Button size="sm" variant="ghost" onClick={() => openEditor({ mode: "contact", index: null })}>+ {t("Add")}</Button>
                        )}
                      </div>
                      {!isContactsExpanded ? (
                        <div className="crm-rail-summary">
                          {contacts === null
                            ? t("Contacts are unavailable for this record.")
                            : contacts.length === 0
                              ? t("No contacts recorded yet.")
                              : `${formatNumber(contacts.length)} ${t("Contacts")}`}
                        </div>
                      ) : (
                        <div className="crm-rail-body">
                          {contacts === null ? (
                            <p className="text-micro text-ink-400">{t("Contacts are unavailable for this record.")}</p>
                          ) : contacts.length === 0 ? (
                            <p className="text-micro text-ink-400">{t("No contacts recorded yet.")}</p>
                          ) : (
                            <ul className="customer-contacts crm-rail-list">
                              {contacts.map((contact, index) => (
                                <li key={index}>
                                  <div>
                                    <strong>{contact.name}</strong>
                                    {contact.title && <p>{contact.title}</p>}
                                    {contact.email && (
                                      <p className="num">
                                        <a className="lnk" href={`mailto:${contact.email}`}>{contact.email}</a>
                                      </p>
                                    )}
                                    {contact.phone && (
                                      <p className="num">
                                        <a className="lnk" href={`tel:${contact.phone}`}>{contact.phone}</a>
                                      </p>
                                    )}
                                  </div>
                                  {canWrite && <Button size="sm" variant="ghost" aria-label={`${t("Edit contact")} ${contact.name}`} onClick={() => openEditor({ mode: "contact", index })}>{t("Edit")}</Button>}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )}
                    </section>

                    <section className="crm-rail-card" aria-label={t("Custom fields")}>
                      <div className="crm-rail-head">
                        <button
                          type="button"
                          className="crm-rail-toggle"
                          aria-expanded={isFieldsExpanded}
                          onClick={() => setFieldsOpen(!isFieldsExpanded)}
                        >
                          <span className="crm-rail-chevron" aria-hidden="true">{isFieldsExpanded ? "▾" : "▸"}</span>
                          {t("Custom fields")}
                          {customFields !== null && <span className="chip">{Object.keys(customFields).length}</span>}
                        </button>
                        {canWrite && customFields !== null && Object.keys(customFields).length < 64 && (
                          <Button size="sm" variant="ghost" onClick={() => openEditor({ mode: "custom", key: null })}>+ {t("Add")}</Button>
                        )}
                      </div>
                      {isFieldsExpanded && (
                        <div className="crm-rail-body">
                          {customFields === null ? (
                            <p className="text-micro text-ink-400">{t("Custom fields are unavailable for this record.")}</p>
                          ) : Object.keys(customFields).length === 0 ? (
                            <p className="text-micro text-ink-400">{t("No custom fields recorded yet.")}</p>
                          ) : (
                            <ul className="customer-contacts crm-rail-list">
                              {Object.entries(customFields).map(([key, field]) => (
                                <li key={key}>
                                  <div>
                                    <strong>{field.label}</strong>
                                    <p>{field.type === "boolean" ? t(field.value ? "Yes" : "No") : String(field.value)}</p>
                                    <p className="num">{key}</p>
                                  </div>
                                  {canWrite && <Button size="sm" variant="ghost" aria-label={`${t("Edit field")} ${field.label}`} onClick={() => openEditor({ mode: "custom", key })}>{t("Edit")}</Button>}
                                </li>
                              ))}
                            </ul>
                          )}
                        </div>
                      )}
                    </section>

                    <section className="crm-rail-card" aria-label={t("Consent & source")}>
                      <div className="crm-rail-head">
                        <button
                          type="button"
                          className="crm-rail-toggle"
                          aria-expanded={consentOpen}
                          onClick={() => setConsentOpen((open) => !open)}
                        >
                          <span className="crm-rail-chevron" aria-hidden="true">{consentOpen ? "▾" : "▸"}</span>
                          {t("Consent & source")}
                        </button>
                        {canWrite && (
                          <Button size="sm" variant="ghost" onClick={() => openEditor({ mode: "consent" })}>{t("Update")}</Button>
                        )}
                      </div>
                      {!consentOpen && view && (
                        <div className="crm-rail-summary">
                          <span className="chip" data-tone={consentTone(view.consentEmail)}>
                            {t("Email")}: {t(consentLabel(view.consentEmail))}
                          </span>
                          <span className="chip" data-tone={consentTone(view.consentSms)}>
                            {t("SMS")}: {t(consentLabel(view.consentSms))}
                          </span>
                          <span className="text-micro text-ink-400">
                            {acquisitionChannel ? t(acquisitionChannel) : t("Not recorded")}
                          </span>
                        </div>
                      )}
                      <div className="crm-rail-body" hidden={!consentOpen}>
                        {view && (
                          <dl className="customer-consent">
                            <div data-consent="email">
                              <dt>{t("Email marketing")}</dt>
                              <dd>
                                <span className="chip" data-tone={consentTone(view.consentEmail)}>{t(consentLabel(view.consentEmail))}</span>
                                <span className="text-micro text-ink-400">{t(view.consentEmail === "granted" ? "Can receive campaigns" : "No marketing until granted")}</span>
                              </dd>
                            </div>
                            <div data-consent="sms">
                              <dt>{t("SMS marketing")}</dt>
                              <dd>
                                <span className="chip" data-tone={consentTone(view.consentSms)}>{t(consentLabel(view.consentSms))}</span>
                                <span className="text-micro text-ink-400">{t(view.consentSms === null ? "Not recorded" : "Per customer choice")}</span>
                              </dd>
                            </div>
                          </dl>
                        )}
                        <CustomerSource
                          compact
                          scope={scope}
                          customerId={recordId}
                          canWrite={canWrite}
                          actions={customer360Actions}
                          onAccessLost={onAccessLost}
                          onLoaded={(info) => setAcquisitionChannel(info.acquisitionChannel)}
                        />
                      </div>
                    </section>
                  </aside>

                  <div className="crm-main-canvas">
                    <WorkspaceTabs
                      idPrefix={CUSTOMER_TAB_PREFIX}
                      label="Customer sections"
                      tabs={CUSTOMER_TABS.map((tab) => ({
                        ...tab,
                        badge:
                          tab.id === "deals" && !dealsError && (deals.length > 0 || nextDealCursor)
                            ? `${deals.length}${nextDealCursor ? "+" : ""}`
                            : tab.id === "tasks" && !tasksError && tasks.some((item) => item.status === "open")
                              ? String(tasks.filter((item) => item.status === "open").length)
                              : tab.id === "activity" && activitySummary && activitySummary.count > 0
                                ? `${activitySummary.count}${activitySummary.hasMore ? "+" : ""}`
                                : tab.id === "documents" && documentsSummary && documentsSummary.count > 0
                                  ? `${documentsSummary.count}${documentsSummary.hasMore ? "+" : ""}`
                                  : null,
                      }))}
                      active={activeTab}
                      onChange={setActiveTab}
                    >
                      {activeTab !== "activity" && activeTab !== "documents" && panels?.[activeTab]}
                      <div hidden={activeTab !== "activity"}>
                        <CustomerActivity
                          scope={scope}
                          customerId={recordId}
                          canWrite={canWrite}
                          actions={customer360Actions}
                          onAccessLost={onAccessLost}
                          deals={deals}
                          nextDealCursor={nextDealCursor}
                          dealsLoading={dealsLoading}
                          dealsError={dealsError}
                          loadMoreDeals={() => loadDeals(nextDealCursor ?? undefined)}
                          focusRequest={activityFocusTick}
                          onSummaryLoaded={setActivitySummary}
                          onTaskCreated={refreshRelated}
                        />
                      </div>
                      <div hidden={activeTab !== "documents"}>
                        <CustomerDocuments
                          scope={scope}
                          customerId={recordId}
                          canWrite={canWrite}
                          actions={customer360Actions}
                          onAccessLost={onAccessLost}
                          onDocumentsSummary={setDocumentsSummary}
                        />
                      </div>
                    </WorkspaceTabs>
                  </div>
                </div>
              </>
            )}
      {ready && canWrite && inlineEditor && (
        <CustomerDrawerScreen scope={scope} viewer={viewer} target={inlineEditor} onClose={() => {
          setInlineEditor(null);
          void recordStore.refresh();
        }} />
      )}
    </section>
  );
}

export function CustomerDrawerScreen({ scope, viewer, target, onClose }: {
  scope: HostScope;
  viewer: Viewer;
  target: CustomerDrawerTarget;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const { id, revision, mode } = target;
  const [store] = useState(() => new Resource(
    () => hostActions.show(scope, id),
    { discardOnError: customerAccessRefused },
  ));
  const { data: record, error } = useQuery(store);
  const [pending, setPending] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  useEffect(() => () => store.pause(), [store]);
  if (error !== null) return <ErrorNotice onRetry={() => { void store.refresh(); }}>{error}</ErrorNotice>;
  if (record === null) return <Loading>{t("Reading the record…")}</Loading>;
  if (!canEditCustomer(viewer, record) || (mode === "merge" && !viewer.canMerge)) {
    return <Notice state="read-only">{t("You can view this customer, but cannot edit it.")}</Notice>;
  }
  if (record.revision !== revision) return <ErrorNotice>{t("This record changed. Close the drawer and reopen it.")}</ErrorNotice>;
  if (mode === "merge") {
    return <MergeCustomerDrawer scope={scope} source={record} onClose={onClose} onMerged={(targetId) => {
      void patchRoute({ view: "list", record_id: targetId }).catch(onClose);
    }} />;
  }
  const view = viewProfile(record.profile);
  const contacts = mode === "contact" ? readCustomerContacts(record.profile) : null;
  const customFields = mode === "custom" ? readCustomerCustomFields(record.profile) : null;
  const contactIndex = mode === "contact" ? target.index : null;
  const customKey = mode === "custom" ? target.key : null;
  const save = (profile: Record<string, unknown>, provenance?: { method: ConsentMethod; note?: string }) => {
    if (pending) return;
    setPending(true);
    setFormError(null);
    void hostActions.update(scope, id, revision, profile, provenance).then(
      onClose,
      (e: unknown) => { setFormError(friendlyError(e)); setPending(false); },
    );
  };
  return (
        <FrameDrawer
          kind="customer-edit"
          label={t("Customer details")}
          title={view.displayName}
          tabs={[]}
          edit={mode === "edit"
            ? {
                formId: "crm-customer-edit",
                title: t("Edit profile"),
                pending,
                onCancel: onClose,
                body: (
                  <CustomerForm
                    key={record.revision}
                    formId="crm-customer-edit"
                    hideConsent
                    initial={formFromProfile(record.profile)}
                    submitLabel="Save changes"
                    pending={pending}
                    formError={formError}
                    onSubmit={(fields) => {
                      let profile: Record<string, unknown>;
                      try {
                        profile = buildCustomerProfile(fields);
                      } catch (e: unknown) {
                        setFormError(friendlyError(e));
                        return;
                      }
                      save(profile);
                    }}
                  />
                ),
              }
            : mode === "consent" ? {
                formId: "crm-customer-consent",
                title: t("Record consent"),
                saveLabel: t("Save consent"),
                pending,
                onCancel: onClose,
                body: (
                  <ConsentForm
                    key={record.revision}
                    formId="crm-customer-consent"
                    profile={record.profile}
                    formError={formError}
                    onSubmit={(change) => save(change.profile, change.provenance ?? undefined)}
                  />
                ),
              }
            : mode === "contact" ? {
                formId: "crm-customer-contact",
                title: t(contactIndex === null ? "Add contact" : "Edit contact"),
                saveLabel: t("Save contact"),
                pending,
                onCancel: onClose,
                body: contacts === null ? <Notice>{t("Contacts are unavailable for this record.")}</Notice> : (
                  <ContactForm
                    key={`${record.revision}-${contactIndex ?? "new"}`}
                    formId="crm-customer-contact"
                    initial={{
                      name: contactIndex === null ? "" : contacts[contactIndex]?.name ?? "",
                      title: contactIndex === null ? "" : contacts[contactIndex]?.title ?? "",
                      email: contactIndex === null ? "" : contacts[contactIndex]?.email ?? "",
                      phone: contactIndex === null ? "" : contacts[contactIndex]?.phone ?? "",
                    }}
                    pending={pending}
                    formError={formError}
                    onSubmit={(fields) => {
                      try {
                        save(changeCustomerContacts(contacts, contactIndex, fields));
                      } catch (e: unknown) {
                        setFormError(friendlyError(e, t));
                      }
                    }}
                    {...(contactIndex === null ? {} : { onRemove: () => {
                      try {
                        save(changeCustomerContacts(contacts, contactIndex, null));
                      } catch (e: unknown) {
                        setFormError(friendlyError(e, t));
                      }
                    } })}
                  />
                ),
              }
            : {
                formId: "crm-customer-custom-field",
                title: t(customKey === null ? "Add field" : "Edit field"),
                saveLabel: t("Save field"),
                pending,
                onCancel: onClose,
                body: customFields === null ? <Notice>{t("Custom fields are unavailable for this record.")}</Notice> : (
                  <CustomFieldForm
                    key={`${record.revision}-${customKey ?? "new"}`}
                    editing={customKey !== null}
                    initial={{
                      key: customKey ?? "",
                      label: customKey === null ? "" : customFields[customKey]?.label ?? "",
                      type: customKey === null ? "text" : customFields[customKey]?.type ?? "text",
                      value: customKey === null ? "" : String(customFields[customKey]?.value ?? ""),
                    }}
                    pending={pending}
                    formError={formError}
                    onSubmit={(fields) => {
                      try {
                        save(changeCustomerCustomFields(customFields, customKey, fields));
                      } catch (e: unknown) {
                        setFormError(friendlyError(e, t));
                      }
                    }}
                    {...(customKey === null ? {} : { onRemove: () => {
                      try {
                        save(changeCustomerCustomFields(customFields, customKey, null));
                      } catch (e: unknown) {
                        setFormError(friendlyError(e, t));
                      }
                    } })}
                  />
                ),
              }
          }
          onClose={onClose}
        />
  );
}
