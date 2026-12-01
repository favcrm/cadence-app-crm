import { test, expect, beforeAll, afterAll, mock } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { ApiError } from "@cadence/screen-ui";

const calls = [];
let reply;
mock.module("../../src/bridge/services.ts", () => ({ serviceCall: (scope, verb, args) => { calls.push({ scope, verb, args }); return reply(verb, args); } }));
mock.module("../../src/features/crm/hostActions.ts", () => ({ parseNoteRecord: row => row }));
mock.module("../../src/bridge/route.ts", () => ({ patchRoute: async () => ({}) }));
mock.module("../../src/features/crm/locale.tsx", () => ({ useLocale: () => ({ t: value => value, formatDate: value => String(value), formatNumber: value => String(value) }) }));
let React, act, createRoot, CustomerDocuments;
beforeAll(async () => {
  GlobalRegistrator.register(); globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react"); ({ act } = React); ({ createRoot } = await import("react-dom/client"));
  ({ CustomerDocuments } = await import("../../src/features/crm/customers/Customer360.tsx"));
});
afterAll(() => GlobalRegistrator.unregister());
const quote = (id, status = "draft") => ({ kind: "quote", id, number: id, title: `Quote ${id}`, status, revision: 7, version: 2, lines: [{ description: "Original", quantity: 1 }] });
const page = (documents, next_cursor = null) => ({ documents, next_cursor, accounting: { state: "available" } });
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const button = (element, text) => [...element.querySelectorAll("button")].find(item => item.textContent === text);
async function mount(onAccessLost = () => {}) {
  const element = document.createElement("div"); document.body.append(element); const root = createRoot(element);
  await act(async () => { root.render(React.createElement(CustomerDocuments, { scope: { installId: "install", digest: "digest" }, customerId: "customer-1", canWrite: true, actions: ["quote.create", "quote.update", "quote.transition"], onAccessLost })); });
  return { element, root };
}
async function dispose(element, root) { await act(async () => root.unmount()); element.remove(); }

test("a late View cannot turn a new quote into an update", async () => {
  calls.length = 0; const detail = deferred(); const original = quote("old");
  reply = async (verb, args) => args.crm_operation === "documents.list" ? page([original]) : args.crm_operation === "documents.show" ? detail.promise : { status: "applied", record_id: "new" };
  const { element, root } = await mount();
  await act(async () => button(element, "View").click());
  await act(async () => button(element, "New quote").click());
  await act(async () => { detail.resolve({ document: original }); await detail.promise; });
  const form = element.querySelector("form");
  const title = form.querySelector("input");
  await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set.call(title, "New title"); title.dispatchEvent(new Event("input", { bubbles: true })); });
  await act(async () => form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  const write = calls.find(call => call.verb === "records.update");
  expect(write.args.crm_operation).toBe("quote.create");
  expect(write.args.crm_args.title).toBe("New title");
  expect(write.args.crm_args.quote_id).toBeUndefined();
  await dispose(element, root);
});

test("newer document selections win over late replies", async () => {
  const first = deferred(); const a = quote("a"), b = quote("b");
  reply = async (_verb, args) => args.crm_operation === "documents.list" ? page([a, b]) : args.crm_args.document_ref.id === "a" ? first.promise : { document: b };
  const { element, root } = await mount();
  const views = [...element.querySelectorAll("button")].filter(item => item.textContent === "View");
  await act(async () => views[0].click()); await act(async () => views[1].click());
  await act(async () => { first.resolve({ document: a }); await first.promise; });
  expect(element.querySelector("section.crm-sect h4").textContent).toBe("Quote b");
  await dispose(element, root);
});

test.each([["expired", "cancelled", "cancelled"], ["cancelled", "Create replacement draft", "draft"]])("%s quote exposes its supported transition", async (status, label, target) => {
  calls.length = 0; const doc = quote("q", status);
  reply = async (_verb, args) => args.crm_operation === "documents.list" ? page([doc]) : args.crm_operation === "documents.show" ? { document: doc } : { status: "applied", record_id: "q" };
  const { element, root } = await mount();
  await act(async () => button(element, "View").click());
  await act(async () => button(element, label).click());
  await act(async () => button(element, "Confirm").click());
  const write = calls.find(call => call.verb === "records.update");
  expect(write.args.crm_operation).toBe("quote.transition");
  expect(write.args.crm_args).toMatchObject({ quote_id: "q", expected_revision: 7, state: target });
  await dispose(element, root);
});

test.each([403, 404])("a %s page denial clears details and fences an in-flight View", async status => {
  const detail = deferred(); const doc = quote("private"); let denied = 0;
  reply = async (_verb, args) => {
    if (args.crm_operation === "documents.show") return detail.promise;
    if (args.crm_args.after) throw new ApiError("Denied", status);
    return page([doc], "next");
  };
  const { element, root } = await mount(() => { denied++; });
  await act(async () => button(element, "View").click());
  await act(async () => button(element, "Load more documents").click());
  expect(denied).toBe(1); expect(element.textContent).not.toContain("Quote private");
  await act(async () => { detail.resolve({ document: doc }); await detail.promise; });
  expect(element.textContent).not.toContain("Quote private");
  await dispose(element, root);
});

test("editing a draft writes its captured id and revision", async () => {
  calls.length = 0; const doc = quote("edit");
  reply = async (_verb, args) => args.crm_operation === "documents.list" ? page([doc]) : args.crm_operation === "documents.show" ? { document: doc } : { status: "applied", record_id: doc.id };
  const { element, root } = await mount();
  await act(async () => button(element, "View").click());
  await act(async () => button(element, "Edit quote").click());
  await act(async () => element.querySelector("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })));
  const write = calls.find(call => call.verb === "records.update");
  expect(write.args.crm_operation).toBe("quote.update");
  expect(write.args.crm_args).toMatchObject({ quote_id: "edit", expected_revision: 7 });
  await dispose(element, root);
});

test.each([false, true])("a missing document revalidates customer access (revoked: %s)", async revoked => {
  const doc = quote("missing"); let reads = 0, denied = 0;
  reply = async (_verb, args) => {
    if (args.crm_operation === "documents.show") throw new ApiError("Not found", 404);
    reads++;
    if (reads > 1 && revoked) throw new ApiError("Not found", 404);
    return page(reads === 1 ? [doc] : []);
  };
  const { element, root } = await mount(() => { denied++; });
  await act(async () => button(element, "View").click());
  expect(reads).toBe(2);
  expect(denied).toBe(revoked ? 1 : 0);
  expect(element.textContent).not.toContain("Quote missing");
  await dispose(element, root);
});
