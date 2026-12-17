import { useLocale } from "../locale";
import { ApiError, Button, DataTable, EmptyState, ErrorNotice, Field, Loading, Notice, Select } from "@cadence/screen-ui";
import { useEffect, useRef, useState } from "react";
import CustomerPickerField from "../CustomerPickerField";
import { DateTimePicker, dateDraftToStoredIso, formatDueDisplay, storedDueToDraft } from "../DateTimePicker";
import FrameDrawer from "../FrameDrawer";
import { patchRoute } from "../../../bridge/route";
import { onScopeRetired } from "../../../bridge/scope";
import { serviceCall } from "../../../bridge/services";
import { queryPatch, readQueryParams, type QueryParams } from "../../../domain/routeParams";
import { useRouteParams, useRouteParamSync } from "../useRouteParams";
import { QueryRefresh } from "../resources";
import {
  TASK_PRIORITIES,
  TASK_STATUSES,
  hostActions,
  assertRecordId,
  assertScope,
  parseTaskRecord,
  type HostScope,
  type TaskRecord,
  type TaskStatus,
} from "../hostActions";
import { hostErrorText, isApprovalRequired } from "../hostErrors";
import type { Viewer } from "../viewer";

const STATUS_LABEL: Record<TaskStatus, string> = {
  open: "Open",
  done: "Done",
  cancelled: "Cancelled",
};

const PRIORITY_LABEL: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
};

type DueFilter = "all" | "overdue" | "today" | "upcoming";

function todayDateKey(): string {
  return new Date().toISOString().slice(0, 10);
}

function isOverdue(task: TaskRecord): boolean {
  if (task.status !== "open" || !task.dueAt) return false;
  return task.dueAt.slice(0, 10) < todayDateKey();
}

function matchesDueFilter(task: TaskRecord, filter: DueFilter): boolean {
  if (filter === "all") return true;
  if (!task.dueAt) return false;
  const due = task.dueAt.slice(0, 10);
  const today = todayDateKey();
  if (filter === "overdue") return task.status === "open" && due < today;
  if (filter === "today") return due === today;
  return due > today;
}

export default function Tasks({
  scope,
  viewer,
  view,
  recordId,
  onView,
  onSelect,
  drawerRefresh,
}: {
  scope: HostScope;
  viewer: Viewer;
  view: "list" | "new";
  recordId: string | null;
  onView: (view: "list" | "new") => void;
  onSelect: (recordId: string | null) => void;
  drawerRefresh?: number;
}) {
  const { t, formatNumber } = useLocale();
  const routeParams = useRouteParams();
  const [initialParams] = useState(() => readQueryParams(routeParams));
  const [query, setQuery] = useState(initialParams.q);
  const [committed, setCommitted] = useState(initialParams.q);
  const [statusFilter, setStatusFilter] = useState<TaskStatus | "">("open");
  const [dueFilter, setDueFilter] = useState<DueFilter>("all");

  useRouteParamSync<QueryParams>({ q: committed }, readQueryParams, queryPatch, (next) => {
    setQuery(next.q);
    setCommitted(next.q);
  });

  useEffect(() => {
    const timer = setTimeout(() => {
      const next = query.trim();
      if (next !== committed) setCommitted(next);
    }, 250);
    const unsub = onScopeRetired(() => clearTimeout(timer));
    return () => {
      clearTimeout(timer);
      unsub();
    };
  }, [query, committed]);

  const [tasks, setTasks] = useState<TaskRecord[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [customerNames, setCustomerNames] = useState<Record<string, string>>({});
  const [tasksError, setTasksError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);
  const requestRef = useRef(0);

  const canWrite = viewer.operator === true && !viewer.canvas && (viewer.canCreate ?? !viewer.readOnly);

  useEffect(() => {
    if (viewer.operator !== true) return;
    let active = true;
    const reqId = ++requestRef.current;
    setLoading(true);
    setLoadingMore(false);
    setTasksError(null);
    setNextCursor(null);
    void Promise.all([
      hostActions.listTasks(scope, {
        query: committed || undefined,
        status: statusFilter || undefined,
        limit: 100,
      }),
      hostActions.list(scope, { limit: 100 }).catch(() => null),
    ])
      .then(([res, custRes]) => {
        if (!active || reqId !== requestRef.current) return;
        setTasks(res.tasks);
        setNextCursor(res.nextCursor);
        if (custRes) {
          const map: Record<string, string> = {};
          for (const rec of custRes.records) {
            const profile = rec.profile as { display_name?: unknown } | null;
            if (typeof profile?.display_name === "string" && profile.display_name.trim()) {
              map[rec.id] = profile.display_name;
            }
          }
          setCustomerNames(map);
        }
      })
      .catch((err: unknown) => {
        if (!active || reqId !== requestRef.current) return;
        if (err instanceof ApiError && err.status === 404) {
          setTasks([]);
          setNextCursor(null);
          return;
        }
        setTasksError(hostErrorText(err, t("Could not load tasks.")));
      })
      .finally(() => {
        if (active && reqId === requestRef.current) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [scope, viewer.operator, committed, statusFilter, reloadNonce, drawerRefresh, t]);

  const loadMoreTasks = async () => {
    if (!nextCursor || loadingMore) return;
    const reqId = requestRef.current;
    setLoadingMore(true);
    setTasksError(null);
    try {
      const page = await hostActions.listTasks(scope, {
        query: committed || undefined,
        status: statusFilter || undefined,
        limit: 100,
        cursor: nextCursor,
      });
      if (reqId !== requestRef.current) return;
      setTasks((current) => [...new Map([...current, ...page.tasks].map((item) => [item.id, item])).values()]);
      setNextCursor(page.nextCursor);
    } catch (err: unknown) {
      if (reqId === requestRef.current) setTasksError(hostErrorText(err, t("Could not load tasks.")));
    } finally {
      if (reqId === requestRef.current) setLoadingMore(false);
    }
  };

  const markDone = async (task: TaskRecord) => {
    if (!canWrite || busyId !== null) return;
    setBusyId(task.id);
    setTasksError(null);
    try {
      await hostActions.updateTask(scope, task.id, task.revision, { status: "done" });
      setReloadNonce((n) => n + 1);
    } catch (err: unknown) {
      setTasksError(hostErrorText(err, t("Could not update task.")));
    } finally {
      setBusyId(null);
    }
  };

  const selectedTask = recordId !== null ? tasks.find((item) => item.id === recordId) ?? null : null;
  const dueCounts = {
    all: tasks.length,
    overdue: tasks.filter((item) => matchesDueFilter(item, "overdue")).length,
    today: tasks.filter((item) => matchesDueFilter(item, "today")).length,
    upcoming: tasks.filter((item) => matchesDueFilter(item, "upcoming")).length,
  };
  const visibleTasks = [...tasks]
    .filter((task) => matchesDueFilter(task, dueFilter))
    .sort((a, b) => {
      if (a.status === "open" && b.status !== "open") return -1;
      if (a.status !== "open" && b.status === "open") return 1;
      const aDue = a.dueAt ? a.dueAt.slice(0, 10) : "9999-12-31";
      const bDue = b.dueAt ? b.dueAt.slice(0, 10) : "9999-12-31";
      return aDue.localeCompare(bDue);
    });

  return (
    <section aria-label={t("Tasks list")} className="crm-list crm-list-controls">
      {!viewer.canvas && (
        <h3 tabIndex={-1} className="text-cardtitle font-medium text-ink-100" data-outlet-heading>
          {t("Tasks")}
        </h3>
      )}
      <div className="crm-toolbar crm-list-toolbar">
        <div className="crm-search">
          <label className="sr-only" htmlFor="crm-task-search">{t("Search tasks")}</label>
          <input
            id="crm-task-search"
            className="field crm-search-input"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            maxLength={120}
            autoComplete="off"
            placeholder={t("Search tasks…")}
          />
        </div>
        <div className="crm-filters">
          <Select
            value={statusFilter}
            onChange={(val) => setStatusFilter(val as TaskStatus | "")}
            options={[
              { value: "", label: t("All statuses") },
              ...TASK_STATUSES.map((status) => ({ value: status, label: t(STATUS_LABEL[status]) })),
            ]}
            aria-label={t("Filter tasks by status")}
          />
        </div>
        {canWrite && (
          <div className="crm-list-actions">
            <Button variant="primary" className="crm-list-create" onClick={() => onView("new")}>
              {t("New task")}
            </Button>
          </div>
        )}
      </div>
      <div className="crm-segmented" role="group" aria-label={t("Filter tasks by due date")}>
        {([
          { id: "all", label: "All due dates" },
          { id: "overdue", label: "Overdue" },
          { id: "today", label: "Today" },
          { id: "upcoming", label: "Upcoming" },
        ] as const).map((item) => {
          const count = dueCounts[item.id];
          return (
            <button
              key={item.id}
              type="button"
              className="crm-segmented-btn"
              aria-pressed={dueFilter === item.id}
              onClick={() => setDueFilter(item.id)}
            >
              <span>{t(item.label)}</span>
              <span
                className="crm-seg-count num"
                data-tone={item.id === "overdue" && count > 0 ? "warn" : undefined}
              >
                {formatNumber(count)}
              </span>
            </button>
          );
        })}
      </div>

      {viewer.operator === false && <Notice>{t("You do not have access to customer records.")}</Notice>}
      {viewer.operator && !viewer.canvas && !canWrite && (
        <Notice state="read-only">{t("Read-only view. Record creation and edits are unavailable.")}</Notice>
      )}
      {viewer.operator && loading && tasks.length === 0 && !tasksError && (
        <Loading>{t("Loading tasks…")}</Loading>
      )}
      {viewer.operator && tasksError && (
        <ErrorNotice onRetry={() => setReloadNonce((n) => n + 1)}>{tasksError}</ErrorNotice>
      )}
      {viewer.operator && !tasksError && visibleTasks.length === 0 && !loading && (
        <EmptyState name="tasks" title={t(dueFilter !== "all" || committed ? "No tasks match these filters" : "No tasks found")}>
          {dueFilter !== "all" || committed ? (
            <Button size="sm" onClick={() => { setQuery(""); setCommitted(""); setDueFilter("all"); setStatusFilter(""); }}>
              {t("Clear filters")}
            </Button>
          ) : (
            <span>
              {t("Keep customer follow-ups, callbacks, and closing steps organized here.")}
              <span className="crm-inline-actions" style={{ justifyContent: "center", marginTop: "0.5rem" }}>
                {statusFilter !== "" && (
                  <Button size="sm" onClick={() => setStatusFilter("")}>
                    {t("All statuses")}
                  </Button>
                )}
                {canWrite && (
                  <Button size="sm" variant="primary" onClick={() => onView("new")}>
                    {t("New task")}
                  </Button>
                )}
              </span>
            </span>
          )}
        </EmptyState>
      )}
      {viewer.operator && visibleTasks.length > 0 && (
        <>
          <span role="status"><QueryRefresh updating={(loading && tasks.length > 0) || loadingMore} /></span>
          <DataTable<TaskRecord>
            label={t("Tasks")}
            wrapClassName="crm-table-wrap"
            tableClassName="crm-table"
            rowKey={(task) => task.id}
            rowProps={(task) => ({
              className: "crm-row-open",
              onClick: (e: { target: EventTarget }) => {
                if ((e.target as HTMLElement).closest("button, input, a")) return;
                onSelect(task.id);
              },
            })}
            rows={visibleTasks}
            columns={[
              {
                key: "title",
                header: t("Task"),
                cell: (task) => (
                  <button type="button" className="lnk" onClick={() => onSelect(task.id)}>
                    {task.title}
                  </button>
                ),
              },
              {
                key: "customer",
                header: t("Customer"),
                cell: (task) =>
                  task.customerId ? (
                    <button
                      type="button"
                      className="lnk"
                      onClick={() => {
                        void patchRoute({ section: "customers", view: "list", record_id: task.customerId!, segment_id: null })
                          .catch((err: unknown) => setTasksError(hostErrorText(err, t("Could not open customer."))));
                      }}
                    >
                      {customerNames[task.customerId] ?? task.customerId}
                    </button>
                  ) : (
                    "—"
                  ),
              },
              {
                key: "status",
                header: t("Status"),
                cell: (task) => (
                  <div className="crm-chips">
                    <span className="chip" data-tone={task.status === "done" ? "ok" : undefined}>
                      {t(STATUS_LABEL[task.status])}
                    </span>
                    {isOverdue(task) && <span className="chip" data-tone="warn">{t("Overdue")}</span>}
                  </div>
                ),
              },
              {
                key: "priority",
                header: t("Priority"),
                cell: (task) => (
                  task.priority ? (
                    <span className="chip" data-tone={task.priority === "high" ? "warn" : undefined}>
                      {t(PRIORITY_LABEL[task.priority] ?? task.priority)}
                    </span>
                  ) : "—"
                ),
              },
              {
                key: "assignee",
                header: t("Assignee"),
                cell: (task) => task.assignee ?? "—",
              },
              {
                key: "due",
                header: t("Due date"),
                cell: (task) => <span className="num">{task.dueAt ? formatDueDisplay(task.dueAt) : "—"}</span>,
              },
              ...(canWrite
                ? [
                    {
                      key: "action",
                      header: t("Action"),
                      cell: (task: TaskRecord) =>
                        task.status === "open" ? (
                          <Button
                            size="sm"
                            disabled={busyId !== null}
                            onClick={() => void markDone(task)}
                          >
                            {busyId === task.id ? t("Saving…") : t("Mark done")}
                          </Button>
                        ) : (
                          "—"
                        ),
                    },
                  ]
                : []),
            ]}
          />
        </>
      )}
      {viewer.operator && !tasksError && nextCursor && (
        <div className="crm-pager">
          <Button size="sm" loading={loadingMore} disabled={loadingMore} onClick={() => void loadMoreTasks()}>
            {t("Load more tasks")}
          </Button>
        </div>
      )}

      {view === "new" && canWrite && (
        <TaskFormDrawer
          scope={scope}
          customerNames={customerNames}
          onClose={() => onView("list")}
          onSaved={() => {
            onView("list");
            setReloadNonce((n) => n + 1);
          }}
        />
      )}
      {recordId !== null && selectedTask !== null && (
        <TaskFormDrawer
          scope={scope}
          customerNames={customerNames}
          existing={selectedTask}
          readOnly={!canWrite}
          onClose={() => onSelect(null)}
          onSaved={() => {
            onSelect(null);
            setReloadNonce((n) => n + 1);
          }}
        />
      )}
    </section>
  );
}

export function TaskDrawerScreen({ scope, viewer, recordId, onClose }: {
  scope: HostScope;
  viewer: Viewer;
  recordId: string | null;
  onClose: () => void;
}) {
  const { t } = useLocale();
  const [retry, setRetry] = useState(0);
  const [loaded, setLoaded] = useState<{
    scope: HostScope;
    recordId: string | null;
    task?: TaskRecord;
    customerNames: Record<string, string>;
    error?: string;
  } | null>(null);
  const canWrite = viewer.operator === true && !viewer.canvas && (viewer.canCreate ?? !viewer.readOnly);

  useEffect(() => {
    if (viewer.operator !== true || (recordId === null && !canWrite)) return;
    let active = true;
    setLoaded(null);
    const load = async () => {
      if (recordId !== null) {
        assertScope(scope);
        assertRecordId(recordId);
        const result = await serviceCall<{ record?: unknown }>(scope, "records.show", { table: "tasks", record_id: recordId });
        return { task: parseTaskRecord(result?.record), customerNames: {} };
      }
      const customers = await hostActions.list(scope, { limit: 100 });
      const customerNames: Record<string, string> = {};
      for (const rec of customers.records) {
        const profile = rec.profile as { display_name?: unknown } | null;
        if (typeof profile?.display_name === "string" && profile.display_name.trim()) {
          customerNames[rec.id] = profile.display_name;
        }
      }
      return { customerNames };
    };
    void load().then((result) => {
      if (active) setLoaded({ scope, recordId, ...result });
    }).catch((err: unknown) => {
      if (active) setLoaded({ scope, recordId, customerNames: {}, error: hostErrorText(err, t("Could not load task.")) });
    });
    return () => { active = false; };
  }, [scope, recordId, viewer.operator, canWrite, retry, t]);

  if (viewer.access === "unavailable") {
    return <ErrorNotice onRetry={viewer.onRetryAccess}>{t("Could not verify access to customer records.")}</ErrorNotice>;
  }
  if (viewer.operator === false || (recordId === null && !canWrite && viewer.operator === true)) {
    return <Notice>{t("You do not have access to this action.")}</Notice>;
  }
  if (viewer.operator !== true || !loaded || loaded.scope !== scope || loaded.recordId !== recordId) {
    return <Loading>{t("Loading task…")}</Loading>;
  }
  if (loaded.error) {
    return <ErrorNotice onRetry={() => setRetry((n) => n + 1)}>{loaded.error}</ErrorNotice>;
  }
  return <TaskFormDrawer scope={scope} customerNames={loaded.customerNames} existing={loaded.task} readOnly={!canWrite} onClose={onClose} onSaved={onClose} />;
}

function TaskFormDrawer({
  scope,
  customerNames,
  existing,
  readOnly = false,
  onClose,
  onSaved,
}: {
  scope: HostScope;
  customerNames: Record<string, string>;
  existing?: TaskRecord;
  readOnly?: boolean;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t } = useLocale();
  const [customerId, setCustomerId] = useState(existing?.customerId ?? "");
  const [title, setTitle] = useState(existing?.title ?? "");
  const [status, setStatus] = useState<TaskStatus>(existing?.status ?? "open");
  const [priority, setPriority] = useState(existing?.priority ?? "");
  const [dueAt, setDueAt] = useState(storedDueToDraft(existing?.dueAt));
  const [assignee, setAssignee] = useState(existing?.assignee ?? "");
  const [notes, setNotes] = useState(existing?.notes ?? "");
  const [pending, setPending] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const submit = async () => {
    if (pending || readOnly) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setFormError(t("Task title is required."));
      return;
    }
    setPending(true);
    setFormError(null);
    try {
      if (existing) {
        await hostActions.updateTask(scope, existing.id, existing.revision, {
          title: trimmedTitle,
          status,
          priority: priority.trim() || null,
          dueAt: dateDraftToStoredIso(dueAt),
          assignee: assignee.trim() || null,
          notes: notes.trim() || null,
        });
      } else {
        await hostActions.createTask(scope, {
          customerId: customerId.trim() || null,
          title: trimmedTitle,
          status,
          priority: priority.trim() || null,
          dueAt: dateDraftToStoredIso(dueAt),
          assignee: assignee.trim() || null,
          notes: notes.trim() || null,
        });
      }
      onSaved();
    } catch (err: unknown) {
      setFormError(
        isApprovalRequired(err)
          ? t("Waiting for the owner's approval — nothing has changed yet.")
          : hostErrorText(err, t("Could not save task.")),
      );
    } finally {
      setPending(false);
    }
  };

  const panel = (
    <div className="crm-list">
      {formError && <ErrorNotice>{formError}</ErrorNotice>}
      {existing?.customerId && (
        <button
          type="button"
          className="lnk"
          onClick={() => {
            void patchRoute({ section: "customers", view: "list", record_id: existing.customerId!, segment_id: null })
              .catch((err: unknown) => setFormError(hostErrorText(err, t("Could not open customer."))));
          }}
        >
          {t("Open linked customer")}
        </button>
      )}
      {!existing && (
        <CustomerPickerField
          id="crm-task-customer"
          value={customerId}
          onChange={setCustomerId}
          customerNames={customerNames}
          allowEmpty
          disabled={pending || readOnly}
        />
      )}
      <Field id="crm-task-title" label={t("Task title")}>
        {(c) => (
          <input
            {...c}
            className="field"
            value={title}
            maxLength={200}
            onChange={(e) => setTitle(e.target.value)}
            disabled={pending || readOnly}
          />
        )}
      </Field>
      <div className="crm-field-row flex gap-2">
        <Field id="crm-task-status" label={t("Status")} className="crm-field">
          {(c) => (
            <Select
              {...c}
              full
              value={status}
              onChange={(val) => setStatus(val as TaskStatus)}
              options={TASK_STATUSES.map((s) => ({ value: s, label: t(STATUS_LABEL[s]) }))}
              disabled={pending || readOnly}
            />
          )}
        </Field>
        <Field id="crm-task-priority" label={t("Priority")} className="crm-field">
          {(c) => (
            <Select
              {...c}
              full
              value={priority}
              onChange={setPriority}
              options={[
                { value: "", label: t("No priority") },
                ...TASK_PRIORITIES.map((p) => ({ value: p, label: t(PRIORITY_LABEL[p]) })),
              ]}
              disabled={pending || readOnly}
            />
          )}
        </Field>
        <Field id="crm-task-due" label={t("Due date")} className="crm-field">
          {(c) => (
            <DateTimePicker
              id={c.id}
              aria-label={t("Due date")}
              mode="datetime"
              value={dueAt}
              onChange={setDueAt}
              disabled={pending || readOnly}
            />
          )}
        </Field>
      </div>
      <Field id="crm-task-assignee" label={t("Assignee")}>
        {(c) => (
          <input
            {...c}
            className="field"
            value={assignee}
            maxLength={120}
            onChange={(e) => setAssignee(e.target.value)}
            disabled={pending || readOnly}
          />
        )}
      </Field>
      <Field id="crm-task-notes" label={t("Notes")}>
        {(c) => (
          <textarea
            {...c}
            className="field"
            rows={3}
            maxLength={2000}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
            disabled={pending || readOnly}
          />
        )}
      </Field>
    </div>
  );

  return (
    <FrameDrawer
      kind="task"
      label={t("Task")}
      title={existing ? existing.title : t("New task")}
      tabs={[{ id: "task", label: t("Task"), panel }]}
      onClose={onClose}
      secondary={<Button onClick={onClose} disabled={pending}>{t("Close")}</Button>}
      primary={
        !readOnly ? (
          <Button variant="primary" onClick={() => void submit()} disabled={pending}>
            {t(pending ? "Saving…" : existing ? "Save task" : "Create task")}
          </Button>
        ) : undefined
      }
    />
  );
}
