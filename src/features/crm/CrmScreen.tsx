import { EmptyState,ErrorNotice,Loading,NavigationProvider } from "@cadence/screen-ui";
import { useEffect,useRef,useState } from "react";
import type { ScreenSurfaceSnapshot } from "@cadence/app-kit";
import { channel, type CrmSection } from "../../bridge/channel";
import { useOwnerRefused } from "../../bridge/ownerGate";
import { FrameNavigationAdapter,patchRoute } from "../../bridge/route";
import { readRecordParam } from "../../domain/routeParams";
import { scopeError,useScope,useScreenSurface,type ScopeSnapshot } from "../../bridge/scope";
import Campaigns from "./campaigns/CrmCampaigns";
import "./crm-layout.css";
import "./crm-campaign.css";
import "./crm-drawer.css";
import Customers, { CustomerDrawerScreen } from "./customers/Customers";
import Deals, { DealDrawerScreen } from "./deals/Deals";
import Segments, { SegmentDrawer } from "./segments/Segments";
import Tasks, { TaskDrawerScreen } from "./tasks/Tasks";
import { closeCrmDrawer,openCrmDrawer,readCrmDrawerTarget,restoreCrmDrawerFocus,type RoutedDrawerTarget } from "./drawer";
import { CrmLocaleProvider, useTranslate } from "./locale";
// Waiting longer than this for the first verified host push means the host
// is unreachable; the screen says so explicitly instead of spinning forever.
const HOST_PUSH_TIMEOUT_MS = 15000;
/** A member is refused an owner-only section's reads: one calm state in place of it, nothing partial, no retry. */
function OwnerOnly({ section }: { section: "segments" | "campaigns" }) {
  const t = useTranslate();
  return <EmptyState name="owner-only" title={section === "segments" ? t("Only workspace owners can view segments.") : t("Only workspace owners can view campaigns.")}>{t("Ask a workspace owner if you need this.")}</EmptyState>;
}
export default function CrmScreen() {
  const snapshot = useScope();
  const surface = useScreenSurface();
  const ownerRefused = useOwnerRefused();
  const [unreachable, setUnreachable] = useState(false);
  useEffect(() => {
    if (snapshot) return;
    const timer = setTimeout(() => setUnreachable(true), HOST_PUSH_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [snapshot]);
  if (!snapshot) {
    if (scopeError()) return <ErrorNotice>{scopeError()}</ErrorNotice>;
    return unreachable
      ? <ErrorNotice>The Cadence host is unreachable. Reopen this app once the host is available.</ErrorNotice>
      : <Loading>Waiting for the verified CRM mount…</Loading>;
  }
  const { scope } = snapshot;
  const canvas = surface.role === "canvas";
  const drawer = surface.role === "drawer";
  const section = snapshot.route.section;
  const gated = !drawer && (section === "segments" || section === "campaigns") && ownerRefused.has(section) ? section : null;
  return <CrmLocaleProvider locale={snapshot.presentationLocale}><NavigationProvider adapter={FrameNavigationAdapter}>
    <main className={canvas ? "app-outlet crm crm-canvas" : "app-outlet crm"} data-crm-drawer={drawer || undefined}
      data-state={gated ? "owner-only" : undefined} key={`${scope.installId}:${snapshot.digest}`}>
      {drawer ? <CrmDrawerOutlet snapshot={snapshot} name={surface.name} /> : <CrmWorkspace snapshot={snapshot} surface={surface} gated={gated} />}
    </main>
  </NavigationProvider></CrmLocaleProvider>;
}

// Hosted CRM member receipts retain records.create, but the host removes
// the owner-only preview commands and does not admit shell drawers.
const hasOwnerMount = (actions: readonly string[]) => actions.includes("screen.preview.show");

function screenViewer(actions: string[], section: CrmSection, readOnly: boolean, canvas = false) {
  const prefix = section === "segments" ? "segments" : section === "campaigns" ? "content" : "records";
  const viewer = {
    operator: actions.includes(`${prefix}.list`),
    canvas,
    readOnly: readOnly || !actions.includes(
      section === "segments" ? "segments.save" : section === "campaigns" ? "content.save" : "records.create",
    ),
    canCreate: !readOnly && actions.includes("records.create"),
    canUpdate: !readOnly && actions.includes("records.update"),
    canMerge: !readOnly && hasOwnerMount(actions) && actions.includes("records.merge"),
  };
  return viewer;
}

function CrmDrawerOutlet({ snapshot, name }: { snapshot: ScopeSnapshot; name: string | undefined }) {
  const t = useTranslate();
  const [target, setTarget] = useState<Awaited<ReturnType<typeof readCrmDrawerTarget>> | undefined>(undefined);
  const [closeFailed, setCloseFailed] = useState(false);
  useEffect(() => {
    let live = true;
    void readCrmDrawerTarget(name).then((next) => { if (live) setTarget(next); }, () => { if (live) setTarget(null); });
    return () => { live = false; };
  }, [name]);
  const close = () => { void closeCrmDrawer().catch(() => setCloseFailed(true)); };
  if (closeFailed) return <ErrorNotice onRetry={close}>{t("Could not close this drawer.")}</ErrorNotice>;
  if (target === undefined) return <Loading>{t("Opening details…")}</Loading>;
  if (target === null) return <ErrorNotice>{t("Could not open this drawer.")}</ErrorNotice>;

  const { scope, actions } = snapshot;
  switch (target.surface) {
    case "customer":
      return <CustomerDrawerScreen scope={scope} viewer={screenViewer(actions, "customers", false)} target={target} onClose={close} />;
    case "deal":
      return <DealDrawerScreen scope={scope} viewer={screenViewer(actions, "deals", false)} recordId={target.id} onClose={close} />;
    case "task":
      return <TaskDrawerScreen scope={scope} viewer={screenViewer(actions, "tasks", false)} recordId={target.id} onClose={close} />;
    case "segment": {
      const viewer = screenViewer(actions, "segments", false);
      return <SegmentDrawer scope={scope} viewer={viewer} segmentId={target.id} canWrite={viewer.operator && !viewer.readOnly}
        onClose={close} onOpen={(id) => { void patchRoute({ view: "list", record_id: id }).catch(() => undefined); }} />;
    }
  }
}

function CrmWorkspace({ snapshot, surface, gated }: { snapshot: ScopeSnapshot; surface: ScreenSurfaceSnapshot; gated: "segments" | "campaigns" | null }) {
  const t = useTranslate();
  const { scope, route: current, actions } = snapshot;
  const canvas = surface.role === "canvas";
  const viewer = screenViewer(actions, current.section, canvas || surface.readOnly, canvas);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const detail = current.record_id === null ? null : `${current.section}:${current.record_id}`;
  useEffect(() => { setDismissed(null); }, [detail]);
  const named = current.record_id === null && current.view === "list" ? readRecordParam(current.params) : null;
  useEffect(() => {
    if (named !== null) void patchRoute({ view: "list", record_id: named, params: {} }).catch(() => undefined);
  }, [named, current.section]);

  const canDriveDrawer = !canvas && !surface.readOnly && hasOwnerMount(actions);
  const shellOwnsDrawer = canDriveDrawer && gated === null && viewer.operator && !viewer.readOnly &&
    (current.section === "deals" || current.section === "tasks" || current.section === "segments");
  const routed: RoutedDrawerTarget | null = !shellOwnsDrawer ? null
    : current.section === "segments" ? current.record_id === null ? null : { surface: "segment", id: current.record_id }
    : current.view === "new" || current.record_id !== null
      ? { surface: current.section === "deals" ? "deal" : "task", id: current.view === "new" ? null : current.record_id }
      : null;
  const routeKey = JSON.stringify([current.section, current.view, current.record_id]);
  const requested = useRef<string | null>(null);
  const previous = useRef({ routeKey, modal: false });
  const [drawerRefresh, setDrawerRefresh] = useState(0);
  const [drawerError, setDrawerError] = useState<string | null>(null);
  const [retryDrawer, setRetryDrawer] = useState(0);
  const surfaceName = routed?.surface;
  const id = routed?.id;
  useEffect(() => {
    const before = previous.current;
    previous.current = { routeKey, modal: surface.modal };
    const failed = () => setDrawerError(routeKey);
    if (before.modal && !surface.modal) {
      restoreCrmDrawerFocus();
      channel.bridge.notifyWritten();
      setDrawerRefresh((count) => count + 1);
      if (requested.current === routeKey && surfaceName !== undefined) {
        void patchRoute({ view: "list", record_id: null, replace: true }).catch(failed);
        return;
      }
      requested.current = null;
    }
    if (surface.modal) {
      // Back/Forward and a drawer action such as Use in campaign may move
      // the workspace while its current child is still mounted.
      if (before.routeKey !== routeKey || (requested.current !== null && requested.current !== routeKey)) {
        void closeCrmDrawer().catch(failed);
      }
      return;
    }
    if (surfaceName === undefined) { requested.current = null; return; }
    if (requested.current === routeKey) return;
    requested.current = routeKey;
    setDrawerError(null);
    const target = surfaceName === "segment" && typeof id === "string" ? { surface: surfaceName, id } as const
      : surfaceName !== "segment" ? { surface: surfaceName, id: id ?? null } : null;
    if (target !== null) void openCrmDrawer(target).catch(failed);
  }, [routeKey, surface.modal, surfaceName, id, retryDrawer]);
  const props = {
    scope, viewer, view: shellOwnsDrawer && current.section !== "segments" ? "list" as const : current.view,
    recordId: shellOwnsDrawer || (detail !== null && detail === dismissed) ? null : current.record_id,
    onView: (view: "list" | "new") => { void patchRoute({ view, record_id: null }).catch(() => undefined); },
    onSelect: (id: string | null) => {
      setDismissed(id === null ? detail : null);
      void patchRoute({ view: "list", record_id: id }).catch(() => undefined);
    },
  };
  const onRecordCreated = (id: string) => { void patchRoute({ view: "list", record_id: id, segment_id: null }).catch(() => undefined); };
  // Scope retirement destroys drafts and caches; section navigation doesn't
  // retire the bridge or the persistent host chat.
  return <>
    {drawerError === routeKey && <ErrorNotice onRetry={() => {
      requested.current = null;
      setDrawerError(null);
      setRetryDrawer((value) => value + 1);
    }}>{t("Could not open this drawer.")}</ErrorNotice>}
    {gated ? (
      <OwnerOnly section={gated} />
    ) : current.section === "customers" ? (
      <Customers {...props} canDriveDrawer={canDriveDrawer} onRecordCreated={onRecordCreated} />
    ) : current.section === "deals" ? (
      <Deals {...props} drawerRefresh={drawerRefresh} />
    ) : current.section === "tasks" ? (
      <Tasks {...props} drawerRefresh={drawerRefresh} />
    ) : current.section === "segments" ? (
      <Segments {...props} onRecordCreated={onRecordCreated} />
    ) : (
      <Campaigns {...props} />
    )}
  </>;
}
