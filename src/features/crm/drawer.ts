import { channel } from "../../bridge/channel";
import { onScopeRetired } from "../../bridge/scope";

export type CustomerAction =
  | { mode: "edit" | "consent" | "merge" }
  | { mode: "contact"; index: number | null }
  | { mode: "custom"; key: string | null };

export type CustomerDrawerTarget = CustomerAction & { surface: "customer"; id: string; revision: number };
export type RoutedDrawerTarget = { surface: "deal" | "task"; id: string | null } | { surface: "segment"; id: string };
type DrawerTarget = CustomerDrawerTarget | RoutedDrawerTarget;

let opener: HTMLElement | null = null;
let waitingForFocus: AbortController | null = null;
onScopeRetired(() => {
  opener = null;
  waitingForFocus?.abort();
});

export function openCrmDrawer({ surface, ...context }: DrawerTarget): Promise<unknown> {
  waitingForFocus?.abort();
  const active = document.activeElement;
  const trigger = active instanceof HTMLElement && active !== document.body ? active : null;
  opener = trigger;
  return channel.bridge.openDrawer(surface, { context }).catch((error: unknown) => {
    if (opener === trigger) opener = null;
    throw error;
  });
}

export const closeCrmDrawer = () => channel.bridge.closeDrawer();

export function restoreCrmDrawerFocus() {
  const trigger = opener;
  opener = null;
  if (!trigger) return;
  const controller = new AbortController();
  waitingForFocus = controller;
  const restore = () => {
    if (controller.signal.aborted) return;
    if (!trigger.isConnected || trigger.getClientRects().length === 0 || trigger.matches(":disabled")) {
      controller.abort();
      return;
    }
    if (document.activeElement === document.body) trigger.focus({ preventScroll: true });
    if (document.activeElement !== document.body) controller.abort();
  };
  // The shell may still be finishing its close transition when modal=false
  // arrives. It restores the iframe; the app can then restore the opener.
  window.addEventListener("focus", restore, { signal: controller.signal });
  requestAnimationFrame(restore);
}

const recordId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(id);

// Context only selects what the child reads. The verified mount and scoped
// host calls still decide what it can see or change.
export async function readCrmDrawerTarget(surface: string | undefined): Promise<DrawerTarget | null> {
  const raw = await channel.bridge.drawerContext<unknown>();
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { id, revision, mode, index, key } = raw as Record<string, unknown>;
  if ((surface === "deal" || surface === "task") && (id === null || recordId(id))) return { surface, id };
  if (surface === "segment" && recordId(id)) return { surface, id };
  if (surface !== "customer" || !recordId(id) || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 1) return null;
  if (mode === "edit" || mode === "consent" || mode === "merge") return { surface, id, revision, mode };
  if (mode === "contact" && (index === null || (typeof index === "number" && Number.isInteger(index) && index >= 0 && index < 50))) {
    return { surface, id, revision, mode, index };
  }
  if (mode === "custom" && (key === null || (typeof key === "string" && key.length > 0 && key.length <= 64))) {
    return { surface, id, revision, mode, key };
  }
  return null;
}
