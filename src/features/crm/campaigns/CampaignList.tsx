import { useLocale } from "../locale";
import { Button, DataTable, EmptyState, ErrorNotice, Loading, Notice } from "@cadence/screen-ui";
import { useEffect,useState } from "react";
import {
type AudienceScope
} from "../audienceClient";
import {
campaignTitle,
parseContentList,
parseProposalList,
} from "../campaignGrammar";
import { QueryRefresh,useCrmQuery } from "../resources";
import { useListMemory } from "../listMemory";
import { queryPatch,readQueryParams,type QueryParams } from "../../../domain/routeParams";
import { useRouteParams,useRouteParamSync } from "../useRouteParams";
import ListPager, { LIST_PAGE_SIZE } from "../ListPager";
import "../crm-campaign.css";
import { campaignStatus,latestSend } from "../campaign/sendStatus";
import {
parseSendList,
sendClient,
type SendListEntry
} from "../sendClient";
import type { Viewer } from "../viewer";



export default function CampaignList({
  scope,
  viewer,
  onSelect,
  onNew,
}: {
  scope: AudienceScope;
  viewer: Viewer;
  onSelect: (campaignId: string) => void;
  onNew: () => void;
}) {
  const { t, formatNumber } = useLocale();
  const canWrite = viewer.operator === true && !viewer.readOnly;
  const queryState = useCrmQuery(scope, "content.list", {}, parseContentList);
  const proposalState = useCrmQuery(scope, "proposals.list", {}, parseProposalList);
  const campaigns = queryState.data ?? [];
  const pendingDrafts = proposalState.data?.filter(row => row.state === "pending") ?? [];
  const { loading, error } = queryState;
  const routeParams = useRouteParams();
  const listRef = useListMemory(scope, "campaigns", viewer.operator === true && queryState.data !== null, queryState.failure);
  // null = unknown (loading or the read failed): no status is shown then.
  const [sends, setSends] = useState<SendListEntry[] | null>(null);
  const [statusFilter, setStatusFilter] = useState<"all" | "draft" | "sent">("all");
  // A declared view (campaigns {q}) opens the list searched.
  const [query, setQuery] = useState(() => readQueryParams(routeParams).q);
  const [page, setPage] = useState(0);
  useRouteParamSync<QueryParams>({ q: query.trim() }, readQueryParams, queryPatch, (next) => { setQuery(next.q); setPage(0); }, 400);
  const search = query.trim().toLocaleLowerCase();

  const reloadToken = scope.installId;
  // Pending-only assistant drafts share the same real proposal resource as
  // the workspace; send summaries stay fresh and are never display-cached.

  // Latest send per campaign — the same operator read the detail
  // page polls; its failure never blocks the content list.
  useEffect(() => {
    if (!viewer.operator) return;
    const controller = new AbortController();
    sendClient
      .sendList(scope)
      .then((value) => {
        if (!controller.signal.aborted) setSends(parseSendList(value));
      })
      .catch(() => {
        if (!controller.signal.aborted) setSends(null);
      });
    return () => controller.abort();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reloadToken]);

  const sendsOf = (campaignId: string): SendListEntry[] | null =>
    sends === null ? null : sends.filter((row) => row.campaignId === campaignId);

  const filtered = campaigns.filter((campaign) => {
    if (!`${campaignTitle(campaign)} ${campaign.subject} ${campaign.campaignId}`.toLocaleLowerCase().includes(search)) {
      return false;
    }
    if (sends !== null && statusFilter !== "all") {
      const status = campaignStatus(sendsOf(campaign.campaignId));
      if (statusFilter === "draft") return status?.key === "draft";
      return status !== null && status.key !== "draft";
    }
    return true;
  });
  const pageCount = Math.max(1, Math.ceil(filtered.length / LIST_PAGE_SIZE));
  const currentPage = Math.min(page, pageCount - 1);
  const shown = filtered.slice(currentPage * LIST_PAGE_SIZE, (currentPage + 1) * LIST_PAGE_SIZE);

  return (
    <section ref={listRef} aria-label={t("Campaigns list")} className="crm-list crm-list-controls crm-campaign-list">
      {!viewer.canvas && (
        <h3 className="text-cardtitle font-medium text-ink-100" data-outlet-heading>
          {t("Campaigns")}
        </h3>
      )}
      <div className="crm-toolbar crm-list-toolbar">
        <div className="crm-search">
          <label className="sr-only" htmlFor="crm-campaign-search">{t("Search campaigns")}</label>
          <input
            id="crm-campaign-search"
            className="field crm-search-input"
            value={query}
            onChange={(event) => { setQuery(event.target.value); setPage(0); }}
            maxLength={120}
            autoComplete="off"
            placeholder={t("Search campaigns…")}
            title={t("Search by campaign name, subject or ID")}
          />
        </div>
        {canWrite && (
          <Button variant="primary" className="crm-list-create" onClick={onNew}>
            {t("New campaign")}
          </Button>
        )}
      </div>
      {viewer.operator && campaigns.length > 0 && sends !== null && (
        <div className="crm-segmented" role="group" aria-label={t("Filter campaigns by status")}>
          {([
            { id: "all", label: "All statuses" },
            { id: "draft", label: "Draft" },
            { id: "sent", label: "Sent" },
          ] as const).map((item) => (
            <button
              key={item.id}
              type="button"
              className="crm-segmented-btn"
              aria-pressed={statusFilter === item.id}
              onClick={() => { setStatusFilter(item.id); setPage(0); }}
            >
              {t(item.label)}
            </button>
          ))}
        </div>
      )}
      {viewer.operator === null && (
        viewer.access === "unavailable" ? (
          <Notice state="access-unavailable" onRetry={viewer.onRetryAccess} retryLabel={t("Retry access check")}>
            {t("Access could not be confirmed — the board's access check did not answer, so campaigns stay closed.")}
          </Notice>
        ) : (
          <Notice>{t("Checking whether this session may inspect campaigns…")}</Notice>
        )
      )}
      {viewer.operator === false && (
        <Notice>{t("Sign in as the operator to inspect campaigns.")}</Notice>
      )}
      {viewer.operator && viewer.readOnly && !viewer.canvas && (
        <Notice state="read-only">{t("Read-only view. Campaign creation and edits are unavailable.")}</Notice>
      )}
      {viewer.operator && loading && (
        <Loading>{t("Reading campaigns…")}</Loading>
      )}
      {viewer.operator && error !== null && !loading && (
        <ErrorNotice onRetry={() => { void queryState.store.refresh(); void proposalState.store.refresh(); }} retryLabel={t("Retry")}>{t(error)}</ErrorNotice>
      )}
      {viewer.operator && error === null && !loading && campaigns.length === 0 && (
        <EmptyState name="campaigns" title={t("No campaigns yet")}>
          {viewer.canvas ? t("No campaigns yet.") : t("Create the first campaign with New campaign.")}
        </EmptyState>
      )}
      <span role="status"><QueryRefresh updating={queryState.updating} /></span>
      {viewer.operator && shown.length > 0 && (
        <DataTable
          label={t("Campaigns table — scroll horizontally to reach every column")}
          wrapClassName="crm-table-wrap"
          tableClassName="crm-table"
          rowKey={(campaign) => campaign.campaignId}
          rowProps={(campaign) => ({
            className: "crm-row-open",
            onClick: (e: { target: EventTarget }) => {
              if ((e.target as HTMLElement).closest("button, input, a")) return;
              onSelect(campaign.campaignId);
            },
          })}
          rows={shown}
          columns={[
            {
              key: "campaign",
              header: t("Campaign"),
              cellClassName: "text-ink-100",
              cell: (campaign) => (
                <>
                  <button
                    type="button"
                    className="lnk crm-campaign-name"
                    title={campaign.campaignId}
                    onClick={() => onSelect(campaign.campaignId)}
                  >
                    {campaignTitle(campaign)}
                  </button>
                  {campaign.name !== null && campaign.name !== campaign.subject && (
                    <span className="crm-campaign-subject text-micro text-ink-500">{campaign.subject}</span>
                  )}
                </>
              ),
            },
            {
              key: "status",
              header: t("Status"),
              cell: (campaign) => {
                const status = campaignStatus(sendsOf(campaign.campaignId));
                if (status === null) return <span className="text-ink-500">—</span>;
                return (
                  <span
                    className={`chip${status.chip === null ? "" : " crm-send-chip"}`}
                    data-state={status.chip ?? undefined}
                    data-campaign-status={status.key}
                  >
                    {t(status.label)}
                  </span>
                );
              },
            },
            {
              key: "latest",
              header: t("Latest send"),
              cellClassName: "num text-ink-300",
              cell: (campaign) => {
                const rows = sendsOf(campaign.campaignId);
                const send = rows === null ? null : latestSend(rows);
                if (send === null) return <span className="text-ink-500">—</span>;
                return (
                  <span title={t("Accepted by the mail server — not proof of inbox delivery")}>
                    {formatNumber(send.counts.accepted)} {t("accepted")}
                  </span>
                );
              },
            },
          ]}
        />
      )}
      {viewer.operator && !loading && error === null && campaigns.length > 0 && (
        <>
          {filtered.length === 0 && <p role="status" className="text-label text-ink-400">{t("No saved campaigns match this search")}</p>}
          <ListPager
            page={currentPage}
            pageCount={pageCount}
            summary={t(pageCount > 1 ? "{shown} of {count} campaigns" : filtered.length === 1 ? "{count} campaign" : "{count} campaigns").replace("{shown}", formatNumber(shown.length)).replace("{count}", formatNumber(filtered.length))}
            onPage={setPage}
            hasNext={currentPage + 1 < pageCount}
            busy={queryState.updating}
            label={t("Campaign page")}
          />
        </>
      )}
      {(() => {
        // Campaigns that exist only as a pending assistant draft — no
        // saved content yet. Opening one shows the proposal and its
        // Visual/HTML/Text preview before Apply (source_revision 0
        // creates revision 1); the missing saved-content 404 is the
        // expected pending-only state, not an error.
        const savedIds = new Set(campaigns.map((row) => row.campaignId));
        const draftOnly = pendingDrafts.filter((row) => !savedIds.has(row.campaignId) && `${row.subject} ${row.campaignId}`.toLocaleLowerCase().includes(search));
        if (!viewer.operator || error !== null || draftOnly.length === 0) {
          return null;
        }
        return (
          <section className="crm-pending-drafts" aria-label={t("Assistant drafts awaiting review")} data-pending-drafts>
            <h4 className="text-cardtitle font-medium text-ink-100">
              {t("Assistant drafts awaiting review")}
            </h4>
            <p className="text-secondary text-ink-400">
              {t("The assistant drafted these emails from your chat. Nothing is saved until you open one and Apply.")}
            </p>
            <ul className="crm-pending-rows">
              {draftOnly.map((proposal) => (
                <li key={proposal.proposalId}>
                  <span className="text-ink-100 flex-1">
                    {proposal.subject !== "" ? proposal.subject : <em>{t("Untitled draft")}</em>}
                    <span className="num text-micro text-ink-500"> · {proposal.campaignId}</span>
                  </span>
                  <button
                    type="button"
                    className="lnk"
                    onClick={() => onSelect(proposal.campaignId)}
                  >
                    {t("Review draft")}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        );
      })()}
    </section>
  );
}

/* ------------------------------------------------------------------ */
/* Audience: exactly one base mode plus a saved exclusion list.        */
/* ------------------------------------------------------------------ */
