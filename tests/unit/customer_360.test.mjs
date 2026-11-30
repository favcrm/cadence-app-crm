import { test, expect, beforeAll, afterAll, mock } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const calls = [];
let reply;
mock.module("../../src/bridge/services.ts", () => ({ serviceCall: (scope, verb, args) => { calls.push({ scope, verb, args }); return reply(verb, args); } }));
mock.module("../../src/features/crm/hostActions.ts", () => ({ parseNoteRecord: row => ({ id: row.id, revision: row.revision, customerId: row.profile.customer_id, archivedAt: row.profile.archived_at ?? null }) }));
mock.module("../../src/bridge/route.ts", () => ({ patchRoute: async () => ({}) }));
mock.module("../../src/features/crm/locale.tsx", () => ({ useLocale: () => ({ t: value => value, formatDate: value => String(value), formatNumber: value => String(value) }) }));
let React, act, createRoot, CustomerActivity;
beforeAll(async () => {
  GlobalRegistrator.register(); globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react"); ({ act } = React); ({ createRoot } = await import("react-dom/client"));
  ({ CustomerActivity } = await import("../../src/features/crm/customers/Customer360.tsx"));
});
afterAll(() => GlobalRegistrator.unregister());
const event = id => ({ event_id: id, customer_id: "customer-1", kind: "note", occurred_at: 10, actor: null, origin: "crm", summary: id });
async function mount() {
  const element = document.createElement("div"); document.body.append(element); const root = createRoot(element);
  await act(async () => { root.render(React.createElement(CustomerActivity, { scope: { installId: "install", digest: "digest" }, customerId: "customer-1", canWrite: true, actions: ["note.create"] })); });
  return { element, root };
}

test("timeline uses host pages and exposes coverage without pretending gaps are empty", async () => {
  calls.length = 0;
  reply = async (_verb, args) => args.crm_args.after ? { events: [event("older")], coverage: [{ source: "messages", state: "restricted" }], next_cursor: null } : { events: [event("newer")], coverage: [{ source: "messages", state: "restricted" }], next_cursor: "cursor-1" };
  const { element, root } = await mount();
  expect(calls[0].verb).toBe("records.show"); expect(calls[0].args).toMatchObject({ crm_operation: "timeline.list", crm_args: { customer_id: "customer-1" } });
  expect(element.textContent).toContain("restricted");
  const more = [...element.querySelectorAll("button")].find(button => button.textContent === "Load earlier activity");
  await act(async () => more.click());
  expect(calls.at(-1).args.crm_args.after).toBe("cursor-1");
  expect(element.textContent).toContain("newer"); expect(element.textContent).toContain("older");
  await act(async () => root.unmount()); element.remove();
});

test("an uncertain note retry reuses its request id and never displays a fake success", async () => {
  calls.length = 0; let attempts = 0;
  reply = async (verb) => { if (verb === "records.show") return { events: [], coverage: [], next_cursor: null }; attempts++; if (attempts === 1) throw new Error("connection lost"); return { status: "pending", action_id: "review-1" }; };
  const { element, root } = await mount();
  const input = element.querySelector("textarea");
  await act(async () => { const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set; setter.call(input, "hello"); input.dispatchEvent(new Event("input", { bubbles: true })); });
  const form = input.closest("form");
  await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(element.textContent).toContain("connection lost"); expect(element.textContent).not.toContain("Applied:");
  await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  const writes = calls.filter(call => call.verb === "records.update");
  expect(writes).toHaveLength(2); expect(writes[0].args.request_id).toBe(writes[1].args.request_id);
  expect(writes[0].args.crm_args).toEqual({ customer_id: "customer-1", body: "hello" });
  expect(element.textContent).toContain("Pending review: review-1"); expect(element.textContent).not.toContain("Applied:");
  await act(async () => root.unmount()); element.remove();
});
