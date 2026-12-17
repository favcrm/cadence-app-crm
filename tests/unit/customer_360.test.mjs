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
async function mount(props = {}) {
  const element = document.createElement("div"); document.body.append(element); const root = createRoot(element);
  const defaults = { scope: { installId: "install", digest: "digest" }, customerId: "customer-1", canWrite: true, actions: ["note.create"], ...props };
  const render = (changes) => act(async () => { root.render(React.createElement(CustomerActivity, { ...defaults, ...changes })); });
  await render();
  return { element, root, render };
}

test("timeline uses host pages and exposes coverage without pretending gaps are empty", async () => {
  calls.length = 0;
  reply = async (_verb, args) => args.crm_args.after ? { events: [event("older")], coverage: [{ source: "messages", state: "restricted" }], next_cursor: null } : { events: [event("newer")], coverage: [{ source: "messages", state: "restricted" }], next_cursor: "cursor-1" };
  const { element, root } = await mount();
  expect(calls[0].verb).toBe("records.show"); expect(calls[0].args).toMatchObject({ crm_operation: "timeline.list", crm_args: { customer_id: "customer-1" } });
  expect(element.textContent).toContain("messages: Restricted");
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

test.each([false, true])("write refusal preserves a draft unless a fresh read confirms lost access: %s", async revoked => {
  const { ApiError } = await import("@cadence/screen-ui");
  let lost = 0;
  reply = async (_verb, args) => {
    if (args.crm_operation === "note.create") throw new ApiError("Editing access required", 403, { code: "record_write_denied" });
    if (args.crm_operation === "source.show") {
      if (revoked) throw new ApiError("Customer not found", 404, { code: "not_found" });
      return { revision: 1, record_origin: null, acquisition: null };
    }
    return { events: [], coverage: [], next_cursor: null };
  };
  const { element, root } = await mount({ onAccessLost: () => lost++ });
  const input = element.querySelector("textarea");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, "Draft to retain");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => input.form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(lost).toBe(revoked ? 1 : 0);
  if (!revoked) {
    expect(input.value).toBe("Draft to retain");
    expect(element.textContent).toContain("Editing access required");
  }
  await act(async () => root.unmount()); element.remove();
});

test("customer-level denial clears retained history and fences a pending detail", async () => {
  const { ApiError } = await import("@cadence/screen-ui");
  let resolveDetail, lost = 0;
  reply = async (_verb, args) => {
    if (args.crm_operation === "timeline.show") return new Promise(resolve => { resolveDetail = resolve; });
    if (args.crm_args.after) throw new ApiError("not found", 404, { code: "not_found" });
    return { events: [event("private")], coverage: [], next_cursor: "next" };
  };
  const { element, root } = await mount({ onAccessLost: () => lost++ });
  await act(async () => [...element.querySelectorAll("button")].find(b => b.textContent.includes("private")).click());
  await act(async () => [...element.querySelectorAll("button")].find(b => b.textContent === "Load earlier activity").click());
  expect(lost).toBe(1); expect(element.textContent).not.toContain("private");
  await act(async () => resolveDetail({ event: event("private") }));
  expect(element.textContent).not.toContain("private");
  await act(async () => root.unmount()); element.remove();
});

test("activity keeps an explicitly selected customer deal through a list refresh", async () => {
  calls.length = 0;
  reply = async (_verb, args) => args.crm_operation === "activity.log"
    ? { status: "applied", record_id: "activity-1" }
    : { events: [], coverage: [], next_cursor: null };
  const { element, root, render } = await mount({ actions: ["activity.log"], deals: [
    { id: "deal-1", title: "Customer deal", customerId: "customer-1" },
    { id: "deal-2", title: "Other deal", customerId: "customer-2" },
  ] });
  expect(element.textContent).not.toContain("Other deal");
  const dealTrigger = element.querySelector('button[role="combobox"][aria-label="Deal (optional)"]');
  expect(dealTrigger).toBeTruthy();
  const input = element.querySelector('input[required]');
  await act(async () => {
    dealTrigger.click();
  });
  const dealOption = [...document.querySelectorAll('[role="option"]')].find(o => o.textContent.includes("Customer deal"));
  expect(dealOption).toBeTruthy();
  await act(async () => {
    dealOption.click();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(input, "Called");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await render({ deals: [] });
  expect(dealTrigger.textContent).toContain("Customer deal");
  await act(async () => input.closest("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  expect(calls.find(call => call.args.crm_operation === "activity.log").args.crm_args).toMatchObject({ customer_id: "customer-1", deal_id: "deal-1" });
  await act(async () => root.unmount()); element.remove();
});
