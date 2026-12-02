import { ApiError } from "@cadence/screen-ui";
import { fixtureCall, inertHtml, fixtureDigest as digest, fixtureInstallId as installId, fixtureActions } from "./fixture-state";
import "./shell";
import type { Route } from "../../src/bridge/scope";

const sections = ["customers", "deals", "tasks", "segments", "campaigns"] as const;
const unavailable = () => new ApiError("Unavailable offline. No live data was changed, sent or approved.", 503, { code: "unavailable" });

// CRM-19 canvas mode: ?canvas=<px> mounts the screen alone in a frame of that
// width (the chat canvas is ~420-830px), ?readonly=1 narrows the offered
// actions to reads like the member mount, ?lang=zh-TW and ?theme=light|dark
// pick the presentation. All synthetic; nothing here is a host authority.
const options = new URLSearchParams(location.search);
const canvas = /^\d{3,4}$/.test(options.get("canvas") ?? "") ? Number(options.get("canvas")) : null;
const presentationLocale = (options.get("lang") ?? options.get("locale")) === "zh-TW" ? "zh-TW" : "en";
// ?surface=canvas also tells the frame it is the read-only chat canvas (the host's
// `surface` message, app-kit 0.7.0) and narrows the actions the way the host does.
const asCanvasSurface = options.get("surface") === "canvas";
const readOnlyMount = asCanvasSurface || options.get("readonly") === "1";
// Hosted members retain record writes for authorized records, but not
// the owner preview commands or the shell drawer callback.
const hostedMember = options.get("member") === "1";
const offeredActions = readOnlyMount
  ? fixtureActions.filter(verb => !verb.startsWith("screen.preview.") &&
      (/\.(list|show|render|aggregate)$/.test(verb) || verb === "audience.preview" || verb.startsWith("screen.")))
  : hostedMember ? fixtureActions.filter(verb => verb !== "screen.preview.show" && verb !== "screen.preview.clear") : fixtureActions;
if (canvas !== null) {
  document.documentElement.dataset.canvas = "";
  document.documentElement.style.setProperty("--canvas-width", `${canvas}px`);
}

const frame = document.querySelector<HTMLIFrameElement>("#crm-frame")!;
const status = document.querySelector<HTMLElement>("#preview-status")!;
const panel = document.querySelector<HTMLDialogElement>("#preview-drawer")!;
const previews = new Map<string, { node: HTMLIFrameElement; anchor: { x: number; y: number; w: number; h: number } }>();

// Each fixture frame proves its own bridge nonce. The deployed host also
// vets an inherited parent action token; this preview has no live rights.
interface Conn {
  nonce: string;
  frame: HTMLIFrameElement;
  port: MessagePort | null;
}
let route: Route = { section: "customers", view: "list", record_id: null, segment_id: null, params: {} };

function randomNonce(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => b.toString(16).padStart(2, "0")).join("");
}

function sendProjection(conn: Conn) {
  conn.port?.postMessage({
    v: 2, op: "screen", tag: "crm", install_id: installId, digest,
    installation: { install_id: installId, name: "crm", title: "CRM fixtures", version: "development", digest, summary: "Local browser-memory fixtures" },
    actions: offeredActions, route, presentation_locale: presentationLocale,
  });
}

function syncChrome() {
  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-section]")) button.setAttribute("aria-pressed", String(button.dataset.section === route.section));
  window.dispatchEvent(new CustomEvent("preview-route", { detail: route.section }));
}

function pushAll() {
  sendProjection(primary);
  syncChrome();
}

const primary: Conn = { nonce: randomNonce(), frame, port: null };
let drawer: (Conn & { surface: string; context: unknown }) | null = null;
const frameSrc = (nonce: string) => `./frame.html?nonce=${nonce}${options.has("theme") ? `&theme=${encodeURIComponent(options.get("theme")!)}` : ""}`;

function sendSurface(conn: Conn) {
  conn.port?.postMessage(conn === drawer
    ? { v: 1, op: "surface", role: "drawer", modal: false, surface: drawer.surface }
    : asCanvasSurface
      ? { v: 1, op: "surface", role: "canvas", modal: false, readOnly: true }
      : { v: 1, op: "surface", role: "primary", modal: drawer !== null, ...(readOnlyMount ? { readOnly: true } : {}) });
}

function closeDrawer() {
  if (!drawer) return;
  drawer.port?.close();
  drawer.frame.remove();
  drawer = null;
  panel.close();
  sendSurface(primary);
}

function openDrawer(surface: string, context: unknown) {
  if (drawer !== null) throw new ApiError("A local drawer is already open.", 409);
  const child = document.createElement("iframe");
  const nonce = randomNonce();
  child.title = "CRM drawer — local fixtures";
  child.src = frameSrc(nonce);
  drawer = { frame: child, nonce, port: null, surface, context };
  panel.append(child);
  panel.showModal();
  sendSurface(primary);
}

document.querySelector("#preview-drawer-close")!.addEventListener("click", closeDrawer);
panel.addEventListener("cancel", (event) => { event.preventDefault(); closeDrawer(); });
panel.addEventListener("click", (event) => {
  if (event.target === panel && event.clientX < panel.getBoundingClientRect().left) closeDrawer();
});

function positionPreviews() {
  const outer = frame.getBoundingClientRect();
  for (const { node, anchor } of previews.values()) {
    node.hidden = frame.getClientRects().length === 0;
    Object.assign(node.style, { position: "fixed", left: `${outer.left + anchor.x}px`, top: `${outer.top + anchor.y}px`, width: `${anchor.w}px`, height: `${anchor.h}px`, minHeight: "0", border: "0", background: "white", zIndex: "1" });
    node.style.clipPath = `inset(${Math.max(0, -anchor.y)}px ${Math.max(0, anchor.x + anchor.w - outer.width)}px ${Math.max(0, anchor.y + anchor.h - outer.height)}px ${Math.max(0, -anchor.x)}px)`;
  }
}
function clearPreviews() {
  for (const { node } of previews.values()) node.remove();
  previews.clear();
}
function showPreview(args: Record<string, unknown>) {
  const anchor = args.anchor as { x: number; y: number; w: number; h: number };
  const source = args.source;
  if (typeof args.preview_id !== "string" || "document" in args || !source || typeof source !== "object" || Array.isArray(source) || !("revision" in source) || !anchor || ![anchor.x, anchor.y, anchor.w, anchor.h].every(v => Number.isFinite(v) && Math.abs(v) <= 16384) || anchor.w < 0 || anchor.h < 0) throw new Error("Invalid fixture preview source or geometry.");
  const { render } = fixtureCall("content.render", source as Record<string, unknown>) as { render: { html: string } };
  let preview = previews.get(args.preview_id);
  if (!preview) {
    const node = document.createElement("iframe");
    node.title = "Synthetic email — inert preview";
    node.setAttribute("sandbox", "");
    document.body.append(node);
    preview = { node, anchor };
    previews.set(args.preview_id, preview);
  }
  // No scripts, forms, external resources or live links gain authority here.
  const documentText = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><meta name="viewport" content="width=device-width, initial-scale=1">${inertHtml(render.html)}`;
  if (preview.node.srcdoc !== documentText) preview.node.srcdoc = documentText;
  preview.anchor = anchor;
  positionPreviews();
}
window.addEventListener("scroll", positionPreviews);
window.addEventListener("resize", positionPreviews);
window.addEventListener("preview-layout", positionPreviews);
const frameResize = new ResizeObserver(positionPreviews);
frameResize.observe(frame);

// A view's params ride on the route as `p.<name>=<text>`: names `[a-z_]{1,24}`, values 1-200 characters, at most 6.
const readParams = (search: URLSearchParams): Record<string, string> => Object.fromEntries([...search].filter(([k, v]) => k.startsWith("p.") && /^[a-z_]{1,24}$/.test(k.slice(2)) && v.length >= 1 && v.length <= 200).slice(0, 6).map(([k, v]) => [k.slice(2), v]));
function readRoute(): Route {
  const query = new URLSearchParams(location.search);
  const section = query.get("section");
  const record = query.get("record");
  const segment = query.get("segment");
  return { section: sections.includes(section as Route["section"]) ? section as Route["section"] : "customers", view: query.get("view") === "new" ? "new" : "list", record_id: record && /^[A-Za-z0-9_-]{1,128}$/.test(record) ? record : null, segment_id: segment && /^[A-Za-z0-9_-]{1,128}$/.test(segment) ? segment : null, params: readParams(query) };
}
route = readRoute();
syncChrome();

function navigate(patch: Partial<Route>, replace = false) {
  clearPreviews();
  route = { ...route, ...patch };
  const url = new URL(location.href);
  url.searchParams.set("section", route.section);
  if (route.view === "new") url.searchParams.set("view", "new");
  else url.searchParams.delete("view");
  if (route.segment_id) url.searchParams.set("segment", route.segment_id);
  else url.searchParams.delete("segment");
  if (route.record_id) url.searchParams.set("record", route.record_id);
  else url.searchParams.delete("record");
  for (const key of [...url.searchParams.keys()]) if (key.startsWith("p.")) url.searchParams.delete(key);
  for (const [name, value] of Object.entries(route.params ?? {})) url.searchParams.set(`p.${name}`, value);
  history[replace ? "replaceState" : "pushState"](null, "", url);
  pushAll();
}

function reply(conn: Conn, request: { op: string; id: string }, data: unknown) {
  conn.port?.postMessage(request.op === "slot"
    ? { v: 2, op: "slot-state", id: request.id, state: "done", data }
    : { v: 2, op: "reply", id: request.id, ok: true, data });
}

function handle(conn: Conn, request: Record<string, unknown>) {
  if (request?.v === 1 && request.op === "ready") {
    sendSurface(conn);
    sendProjection(conn);
    status.textContent = readOnlyMount ? "Local fixture data · read-only" : "Local fixture data · editing enabled";
    return;
  }
  if (request?.v === 2 && request.op === "leave") return;
  if (request?.v !== 2 || !["call", "slot"].includes(request.op as string) || typeof request.id !== "string") return;
  const call = request as { op: "call" | "slot"; id: string; verb: string; args: Record<string, unknown> };
  try {
    if (call.op !== "call") throw unavailable();
    if (call.verb === "screen.drawer.open" && conn === primary && !readOnlyMount && !hostedMember) {
      const surface = call.args.surface;
      if (typeof surface !== "string" || !["customer", "deal", "task", "segment"].includes(surface)) throw new ApiError("Invalid local drawer.", 400);
      openDrawer(surface, call.args.context ?? null);
      reply(conn, call, { mode: "drawer", surface });
      return;
    }
    if (call.verb === "screen.drawer.context" && drawer && conn === drawer) {
      reply(conn, call, { context: drawer.context });
      return;
    }
    if (call.verb === "screen.drawer.close" && drawer && (conn === drawer || conn === primary)) {
      reply(conn, call, { mode: "outlet" });
      closeDrawer();
      return;
    }
    if (!offeredActions.includes(call.verb)) throw unavailable();
    if (call.verb === "screen.route.patch") {
      const patch = call.args;
      if ((patch.section !== undefined && !sections.includes(patch.section as Route["section"])) || (patch.view !== undefined && !["list", "new"].includes(patch.view as string)) || ["record_id", "segment_id"].some(key => patch[key] !== undefined && patch[key] !== null && (typeof patch[key] !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(patch[key] as string)))) throw new ApiError("Invalid local route.", 400);
      const params = patch.params;
      if (params !== undefined && (typeof params !== "object" || params === null || Array.isArray(params) || Object.keys(params).length > 6 || Object.entries(params).some(([k, v]) => !/^[a-z_]{1,24}$/.test(k) || typeof v !== "string" || v.length < 1 || v.length > 200))) throw new ApiError("Invalid local route.", 400);
      navigate({ ...(patch.section ? { section: patch.section as Route["section"] } : {}), ...(patch.view ? { view: patch.view as Route["view"] } : {}), ...(patch.record_id !== undefined ? { record_id: patch.record_id as string | null } : {}), ...(patch.params !== undefined ? { params: patch.params as Record<string, string> } : {}), ...(patch.segment_id !== undefined ? { segment_id: patch.segment_id as string | null } : {}) }, patch.replace === true);
      reply(conn, call, {});
    } else if (call.verb === "screen.preview.show") {
      showPreview(call.args);
      reply(conn, call, {});
    } else if (call.verb === "screen.preview.clear") {
      const id = call.args.preview_id;
      if (typeof id === "string") {
        previews.get(id)?.node.remove();
        previews.delete(id);
      }
      reply(conn, call, {});
    } else reply(conn, call, fixtureCall(call.verb, call.args));
  } catch (error) {
    const refusal = { code: error instanceof ApiError ? error.code ?? "invalid_body" : "invalid_body", text: error instanceof Error ? error.message : "Local fixture action refused." };
    conn.port?.postMessage(call.op === "slot" ? { v: 2, op: "slot-state", id: call.id, state: "refused", refusal } : { v: 2, op: "reply", id: call.id, ok: false, refusal });
  }
}

window.addEventListener("message", event => {
  if (event.origin !== location.origin) return;
  const message = event.data;
  if (!message || message.v !== 1 || message.op !== "init" || message.tag !== "crm" || typeof message.bridge_nonce !== "string" || message.generation !== 1 || event.ports.length !== 1) return;
  const conn = [primary, drawer].find(candidate => candidate?.frame.contentWindow === event.source && candidate?.nonce === message.bridge_nonce);
  if (!conn) return;
  const connection = event.ports[0];
  conn.port?.close();
  conn.port = connection;
  connection.onmessage = e => {
    try { handle(conn, e.data); }
    catch {
      // A malformed message retires the frame's bridge.
      conn.port?.close();
      conn.port = null;
    }
  };
  connection.start();
});

for (const button of document.querySelectorAll<HTMLButtonElement>("[data-section]")) button.addEventListener("click", () => navigate({ section: button.dataset.section as Route["section"], view: "list", record_id: null, segment_id: null, params: {} }));
window.addEventListener("popstate", () => {
  clearPreviews();
  route = readRoute();
  pushAll();
});
window.addEventListener("pagehide", () => { primary.port?.close(); drawer?.port?.close(); });
frame.src = frameSrc(primary.nonce);
if (import.meta.hot) import.meta.hot.dispose(() => { frameResize.disconnect(); closeDrawer(); primary.port?.close(); });
