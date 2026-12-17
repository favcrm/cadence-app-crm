import { test, expect, beforeAll, afterAll, mock } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

mock.module("../../src/features/crm/locale.tsx", () => ({
  useLocale: () => ({
    t: (value) => value,
    formatDate: (ms, options) => new Intl.DateTimeFormat("en", options).format(ms),
    formatNumber: (value) => String(value),
  }),
}));

let React, act, createRoot;
let DateTimePicker,
  parseDateValue,
  formatDateValue,
  dateDraftToEpochSeconds,
  dateDraftToStoredIso,
  storedDueToDraft,
  formatDueDisplay,
  buildCalendarCells;

beforeAll(async () => {
  GlobalRegistrator.register();
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  React = await import("react");
  ({ act } = React);
  ({ createRoot } = await import("react-dom/client"));
  ({
    DateTimePicker,
    parseDateValue,
    formatDateValue,
    dateDraftToEpochSeconds,
    dateDraftToStoredIso,
    storedDueToDraft,
    formatDueDisplay,
    buildCalendarCells,
  } = await import("../../src/features/crm/DateTimePicker.tsx"));
});

afterAll(() => GlobalRegistrator.unregister());

test("parseDateValue and formatDateValue handle date and datetime strings and reject invalid dates", () => {
  expect(parseDateValue("2026-12-20")).toEqual({ year: 2026, month: 12, day: 20, hour: null, minute: null });
  expect(parseDateValue("2026-12-20T14:30")).toEqual({ year: 2026, month: 12, day: 20, hour: 14, minute: 30 });
  expect(parseDateValue("2027-02-30")).toBeNull();
  expect(parseDateValue("2026-12-20T25:00")).toBeNull();
  expect(formatDateValue({ year: 2026, month: 12, day: 5, hour: null, minute: null })).toBe("2026-12-05");
  expect(formatDateValue({ year: 2026, month: 12, day: 5, hour: 9, minute: 5 })).toBe("2026-12-05T09:05");
});

test("dateDraftToEpochSeconds preserves UTC midnight for date-only and local time for datetime", () => {
  expect(dateDraftToEpochSeconds("")).toBeUndefined();
  expect(dateDraftToEpochSeconds("2026-12-20")).toBe(Math.floor(Date.UTC(2026, 11, 20) / 1000));
  expect(dateDraftToEpochSeconds("2026-12-20T14:30")).toBe(
    Math.floor(new Date(2026, 11, 20, 14, 30, 0, 0).getTime() / 1000),
  );
});

test("dateDraftToStoredIso, storedDueToDraft, and formatDueDisplay round-trip date and datetime", () => {
  expect(dateDraftToStoredIso("")).toBeNull();
  expect(dateDraftToStoredIso("2026-12-20")).toBe("2026-12-20");
  expect(storedDueToDraft("2026-12-20")).toBe("2026-12-20");
  expect(storedDueToDraft("2026-12-20T00:00:00Z")).toBe("2026-12-20");
  expect(formatDueDisplay("2026-12-20")).toBe("2026-12-20");

  const stored = dateDraftToStoredIso("2026-12-20T14:30");
  expect(stored).toMatch(/^2026-12-20T14:30:00(?:Z|[+-]\d{2}:\d{2})$/);
  expect(stored.slice(0, 10)).toBe("2026-12-20");
  expect(stored.length).toBeLessThanOrEqual(64);
  expect(storedDueToDraft(stored)).toBe("2026-12-20T14:30");
  expect(formatDueDisplay(stored)).toBe("2026-12-20 14:30");
});

test("buildCalendarCells produces 42 Sunday-first cells", () => {
  const cells = buildCalendarCells(2026, 12, "2026-12-17");
  expect(cells).toHaveLength(42);
  expect(cells.find((c) => c.dateKey === "2026-12-17")?.isToday).toBe(true);
  expect(cells.find((c) => c.dateKey === "2026-12-01")?.outside).toBe(false);
  expect(cells[0].outside).toBe(true); // Nov 29, 2026 (Sunday)
});

test("DateTimePicker in date mode picks a date, clears it, and stops Escape propagation", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  let parentEscapes = 0;
  host.addEventListener("keydown", (e) => {
    if (e.key === "Escape") parentEscapes++;
  });

  function Harness() {
    const [val, setVal] = React.useState("2026-12-10");
    return React.createElement(DateTimePicker, {
      mode: "date",
      "aria-label": "Close date",
      value: val,
      onChange: setVal,
    });
  }

  await act(async () => {
    root.render(React.createElement(Harness));
  });

  const trigger = host.querySelector('button[aria-label="Close date"]');
  expect(trigger.textContent).toContain("2026-12-10");

  await act(async () => trigger.click());
  const pop = document.querySelector('[role="dialog"][aria-label="Close date"]');
  expect(pop).toBeTruthy();

  await act(async () => {
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  });
  expect(document.querySelector('[role="dialog"][aria-label="Close date"]')).toBeNull();
  expect(parentEscapes).toBe(0);

  await act(async () => trigger.click());
  const dayBtn = document.querySelector('button[data-date="2026-12-22"]');
  expect(dayBtn).toBeTruthy();
  await act(async () => dayBtn.click());
  expect(trigger.textContent).toContain("2026-12-22");
  expect(document.querySelector('[role="dialog"][aria-label="Close date"]')).toBeNull();

  const clearBtn = host.querySelector('button[aria-label="Clear date"]');
  expect(clearBtn).toBeTruthy();
  await act(async () => clearBtn.click());
  expect(trigger.textContent).toContain("Select date");

  await act(async () => root.unmount());
  host.remove();
});

test("DateTimePicker in datetime mode supports day pick, time preset, and Apply", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const committed = [];

  function Harness() {
    const [val, setVal] = React.useState("2026-12-10");
    return React.createElement(DateTimePicker, {
      mode: "datetime",
      "aria-label": "Due date",
      value: val,
      onChange: (next) => {
        committed.push(next);
        setVal(next);
      },
    });
  }

  await act(async () => {
    root.render(React.createElement(Harness));
  });

  const trigger = host.querySelector('button[aria-label="Due date"]');
  await act(async () => trigger.click());

  const dayBtn = document.querySelector('button[data-date="2026-12-24"]');
  await act(async () => dayBtn.click());
  const preset = [...document.querySelectorAll(".crm-dtp-preset")].find((b) => b.textContent === "15:00");
  expect(preset).toBeTruthy();
  await act(async () => preset.click());

  const apply = [...document.querySelectorAll(".crm-dtp-foot button")].find((b) => b.textContent === "Apply");
  expect(apply).toBeTruthy();
  await act(async () => apply.click());

  expect(committed).toEqual(["2026-12-24T15:00"]);
  expect(trigger.textContent).toContain("2026-12-24 · 15:00");

  await act(async () => root.unmount());
  host.remove();
});
