import { test, expect, beforeAll, afterAll, mock } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

const serviceCalls = [];
let mockHandler;

mock.module("../../src/bridge/services.ts", () => ({
  serviceCall: (scope, verb, args) => {
    serviceCalls.push({ scope, verb, args });
    return mockHandler(verb, args);
  },
  serviceSlot: async () => ({}),
  onWrite: () => () => {},
  cleanArgs: (_v, args) => args,
  CALL_FIELDS: {},
  SLOT_FIELDS: {},
  OPERATIONS: [],
  WRITE_VERBS: [],
}));

mock.module("../../src/bridge/scope.ts", () => ({
  onScopeRetired: () => () => {},
  getScreenSurface: () => ({ role: "main", readOnly: false, modal: false }),
  useScreenSurface: () => ({ role: "main", readOnly: false, modal: false }),
  getScope: () => null,
  useScope: () => null,
  subscribeScope: () => () => {},
  scopeError: () => null,
  bindBridgeScope: () => {},
  clearScope: () => {},
  assertCurrentScope: () => {},
  requireOperation: () => {},
}));

mock.module("../../src/bridge/route.ts", () => ({
  patchRoute: async () => ({}),
  currentRoute: () => ({ section: "deals", view: "list", record_id: null, segment_id: null }),
  navigateLogical: () => {},
  FrameNavigationAdapter: { href: () => "#", modifiedClicks: "prevent", navigate: () => {} },
}));

const stableRouteParams = {};
mock.module("../../src/features/crm/useRouteParams.ts", () => ({
  useRouteParams: () => stableRouteParams,
  useRouteParamSync: () => {},
}));

const identityT = (value) => value;
const stableLocale = {
  t: identityT,
  formatDate: (ms, options) => new Intl.DateTimeFormat("en", options).format(ms),
  formatNumber: (value) => String(value),
};
mock.module("../../src/features/crm/locale.tsx", () => ({
  useLocale: () => stableLocale,
  useTranslate: () => identityT,
}));

let React, act, createRoot, CustomerPickerField, Deals, Tasks;

beforeAll(async () => {
  GlobalRegistrator.register();
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  ({ act } = React);
  ({ createRoot } = await import("react-dom/client"));
  ({ default: CustomerPickerField } = await import("../../src/features/crm/CustomerPickerField.tsx"));
  ({ default: Deals } = await import("../../src/features/crm/deals/Deals.tsx"));
  ({ default: Tasks } = await import("../../src/features/crm/tasks/Tasks.tsx"));
});

afterAll(() => GlobalRegistrator.unregister());

const viewer = { operator: true, readOnly: false, canCreate: true, canvas: false };
const scope = { installId: "install-1", digest: "digest-1" };

test("CustomerPickerField renders searchable Select combobox without datalist and commits customer id", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const picked = [];

  await act(async () => {
    root.render(
      React.createElement(CustomerPickerField, {
        id: "cust-picker",
        value: "",
        onChange: (val) => picked.push(val),
        customerNames: { "cust-1": "Ada Chen", "cust-2": "Sam Rivera" },
        allowEmpty: true,
      }),
    );
  });

  expect(host.querySelector("datalist")).toBeNull();
  const trigger = host.querySelector('button[role="combobox"]');
  expect(trigger).toBeTruthy();

  await act(async () => trigger.click());
  const option = [...document.querySelectorAll('[role="option"]')].find((el) =>
    el.textContent.includes("Ada Chen"),
  );
  expect(option).toBeTruthy();
  await act(async () => option.click());

  expect(picked).toEqual(["cust-1"]);
  await act(async () => root.unmount());
  host.remove();
});

test("Deals supports Table/Board toggle and inline Kanban stage moves", async () => {
  serviceCalls.length = 0;
  const dealRow = {
    id: "deal-1",
    revision: 2,
    profile: {
      customer_id: "cust-1",
      title: "Enterprise renewal",
      stage: "lead",
      amount_cents: 250000,
      currency: "HKD",
      expected_close_date: "2026-12-30",
      owner_label: "Chris",
      next_step: "Send proposal",
    },
  };
  mockHandler = async (verb, args) => {
    if (verb === "records.list" && args.table === "deals") {
      return { records: [dealRow], next_cursor: null };
    }
    if (verb === "records.aggregate" && args.table === "deals") {
      return {
        groups: [{ stage: "lead", currency: "HKD", count: 1, sum_amount_cents: 250000 }],
      };
    }
    if (verb === "records.list" && (!args.table || args.table === "customers")) {
      return { records: [{ id: "cust-1", revision: 1, profile: { display_name: "Ada Chen" } }], next_cursor: null };
    }
    if (verb === "records.update" && args.table === "deals") {
      dealRow.revision = 3;
      dealRow.profile.stage = args.profile.stage;
      return { record: dealRow };
    }
    return { records: [] };
  };

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);

  await act(async () => {
    root.render(
      React.createElement(Deals, {
        scope,
        viewer,
        view: "list",
        recordId: null,
        onView: () => {},
        onSelect: () => {},
      }),
    );
  });

  expect(host.querySelector(".crm-table")).toBeTruthy();
  const boardBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Board");
  expect(boardBtn).toBeTruthy();

  await act(async () => boardBtn.click());
  expect(host.querySelector(".crm-kanban")).toBeTruthy();
  expect(host.querySelectorAll(".crm-kanban-col")).toHaveLength(5);

  const stageCombo = host.querySelector('button[role="combobox"][aria-label="Move stage: Enterprise renewal"]');
  expect(stageCombo).toBeTruthy();
  await act(async () => stageCombo.click());
  const proposalOpt = [...document.querySelectorAll('[role="option"]')].find((el) =>
    el.textContent.includes("Proposal"),
  );
  expect(proposalOpt).toBeTruthy();
  await act(async () => proposalOpt.click());

  const updateCall = serviceCalls.find((c) => c.verb === "records.update" && c.args.table === "deals");
  expect(updateCall).toBeTruthy();
  expect(updateCall.args).toMatchObject({
    record_id: "deal-1",
    expected_revision: 2,
    profile: { stage: "proposal" },
  });

  await act(async () => root.unmount());
  host.remove();
});

test("Tasks shows segmented due-date counts and Clear filters resets statusFilter", async () => {
  serviceCalls.length = 0;
  mockHandler = async (verb, args) => {
    if (verb === "records.list" && args.table === "tasks") {
      return {
        records: [
          {
            id: "task-1",
            revision: 1,
            profile: {
              customer_id: "cust-1",
              title: "Follow up overdue",
              status: "open",
              priority: "high",
              due_at: "2020-01-01",
            },
          },
        ],
        next_cursor: null,
      };
    }
    if (verb === "records.list" && (!args.table || args.table === "customers")) {
      return { records: [{ id: "cust-1", revision: 1, profile: { display_name: "Ada Chen" } }], next_cursor: null };
    }
    return { records: [] };
  };

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);

  await act(async () => {
    root.render(
      React.createElement(Tasks, {
        scope,
        viewer,
        view: "list",
        recordId: null,
        onView: () => {},
        onSelect: () => {},
      }),
    );
  });

  const overdueBtn = [...host.querySelectorAll(".crm-segmented-btn")].find((b) =>
    b.textContent.includes("Overdue"),
  );
  expect(overdueBtn).toBeTruthy();
  expect(overdueBtn.textContent).toContain("1");

  const todayBtn = [...host.querySelectorAll(".crm-segmented-btn")].find((b) =>
    b.textContent.includes("Today"),
  );
  await act(async () => todayBtn.click());
  expect(host.textContent).toContain("No tasks match these filters");

  const clearBtn = [...host.querySelectorAll("button")].find((b) => b.textContent === "Clear filters");
  expect(clearBtn).toBeTruthy();
  await act(async () => clearBtn.click());

  const statusTrigger = host.querySelector('button[role="combobox"][aria-label="Filter tasks by status"]');
  expect(statusTrigger.textContent).toContain("All statuses");

  await act(async () => root.unmount());
  host.remove();
});
