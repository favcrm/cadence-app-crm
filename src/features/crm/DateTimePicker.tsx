import { createPortal } from "react-dom";
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useLocale } from "./locale";

export type ParsedDateValue = {
  year: number;
  month: number;
  day: number;
  hour: number | null;
  minute: number | null;
};

export type CalendarCell = {
  year: number;
  month: number;
  day: number;
  dateKey: string;
  outside: boolean;
  isToday: boolean;
};

export type DateTimePickerProps = {
  value: string;
  onChange: (value: string) => void;
  mode?: "date" | "datetime";
  placeholder?: string;
  disabled?: boolean;
  id?: string;
  size?: "sm" | "md";
  full?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
  "aria-invalid"?: boolean;
};

const QUICK_TIMES = ["09:00", "12:00", "15:00", "18:00"] as const;

function pad2(n: number): string {
  return String(Math.trunc(n)).padStart(2, "0");
}

function isValidYmd(year: number, month: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return false;
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const check = new Date(Date.UTC(year, month - 1, day));
  return (
    check.getUTCFullYear() === year &&
    check.getUTCMonth() === month - 1 &&
    check.getUTCDate() === day
  );
}

/** Parses `"YYYY-MM-DD"` or `"YYYY-MM-DDTHH:mm"` and rejects invalid calendar dates. */
export function parseDateValue(value: string): ParsedDateValue | null {
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::\d{2})?)?$/.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (!isValidYmd(year, month, day)) return null;
  if (match[4] === undefined || match[5] === undefined) {
    return { year, month, day, hour: null, minute: null };
  }
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  if (!Number.isInteger(hour) || !Number.isInteger(minute) || hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    return null;
  }
  return { year, month, day, hour, minute };
}

/** Formats parsed parts back to `"YYYY-MM-DD"` or `"YYYY-MM-DDTHH:mm"`. */
export function formatDateValue(parts: ParsedDateValue): string {
  const datePart = `${String(parts.year).padStart(4, "0")}-${pad2(parts.month)}-${pad2(parts.day)}`;
  if (parts.hour === null || parts.minute === null) return datePart;
  return `${datePart}T${pad2(parts.hour)}:${pad2(parts.minute)}`;
}

/** Converts a date or local datetime draft into epoch seconds (`undefined` if empty/invalid). */
export function dateDraftToEpochSeconds(value: string): number | undefined {
  const parsed = parseDateValue(value);
  if (!parsed) return undefined;
  if (parsed.hour === null || parsed.minute === null) {
    return Math.floor(Date.UTC(parsed.year, parsed.month - 1, parsed.day) / 1000);
  }
  return Math.floor(new Date(parsed.year, parsed.month - 1, parsed.day, parsed.hour, parsed.minute, 0, 0).getTime() / 1000);
}

/** Converts a date or local datetime draft into a storage-safe ISO / date string (`null` if empty/invalid). */
export function dateDraftToStoredIso(value: string): string | null {
  const parsed = parseDateValue(value);
  if (!parsed) return null;
  const datePart = `${String(parsed.year).padStart(4, "0")}-${pad2(parsed.month)}-${pad2(parsed.day)}`;
  if (parsed.hour === null || parsed.minute === null) return datePart;
  const dt = new Date(parsed.year, parsed.month - 1, parsed.day, parsed.hour, parsed.minute, 0, 0);
  const offsetMinutes = -dt.getTimezoneOffset();
  const timePart = `${datePart}T${pad2(parsed.hour)}:${pad2(parsed.minute)}:00`;
  if (offsetMinutes === 0) return `${timePart}Z`;
  const sign = offsetMinutes >= 0 ? "+" : "-";
  const absOffset = Math.abs(offsetMinutes);
  return `${timePart}${sign}${pad2(Math.floor(absOffset / 60))}:${pad2(absOffset % 60)}`;
}

/** Converts a stored `due_at` string into a local draft (`YYYY-MM-DD` or `YYYY-MM-DDTHH:mm`). */
export function storedDueToDraft(stored: string | null | undefined): string {
  const s = stored?.trim();
  if (!s) return "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return parseDateValue(s) ? s : "";
  }
  if (/^\d{4}-\d{2}-\d{2}T00:00:00(?:\.0+)?Z$/i.test(s)) {
    const dateOnly = s.slice(0, 10);
    return parseDateValue(dateOnly) ? dateOnly : "";
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}$/.test(s)) {
    const normalized = s.replace(" ", "T");
    return parseDateValue(normalized) ? normalized : "";
  }
  const dt = new Date(s);
  if (Number.isNaN(dt.getTime())) return "";
  return formatDateValue({
    year: dt.getFullYear(),
    month: dt.getMonth() + 1,
    day: dt.getDate(),
    hour: dt.getHours(),
    minute: dt.getMinutes(),
  });
}

/** Formats a stored due string for table/card display (`YYYY-MM-DD` or `YYYY-MM-DD HH:mm`). */
export function formatDueDisplay(stored: string | null | undefined): string {
  const draft = storedDueToDraft(stored);
  if (!draft) return "";
  return draft.includes("T") ? draft.replace("T", " ") : draft;
}

function todayLocalParts(now = new Date()): { year: number; month: number; day: number; hour: number; minute: number; dateKey: string } {
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const day = now.getDate();
  return {
    year,
    month,
    day,
    hour: now.getHours(),
    minute: now.getMinutes(),
    dateKey: `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}`,
  };
}

/** Builds a 42-cell (6x7) Sunday-first calendar grid for `(year, month)` (`month` is 1..12). */
export function buildCalendarCells(year: number, month: number, todayDateKey = todayLocalParts().dateKey): CalendarCell[] {
  const firstDow = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const cells: CalendarCell[] = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(Date.UTC(year, month - 1, 1 - firstDow + i));
    const cellYear = d.getUTCFullYear();
    const cellMonth = d.getUTCMonth() + 1;
    const cellDay = d.getUTCDate();
    const dateKey = `${String(cellYear).padStart(4, "0")}-${pad2(cellMonth)}-${pad2(cellDay)}`;
    cells.push({
      year: cellYear,
      month: cellMonth,
      day: cellDay,
      dateKey,
      outside: cellYear !== year || cellMonth !== month,
      isToday: dateKey === todayDateKey,
    });
  }
  return cells;
}

function shiftMonth(year: number, month: number, delta: number): { year: number; month: number } {
  const d = new Date(Date.UTC(year, month - 1 + delta, 1));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1 };
}

function shiftDateKey(dateKey: string, days: number): { year: number; month: number; day: number; dateKey: string } {
  const parsed = parseDateValue(dateKey);
  const base = parsed
    ? new Date(Date.UTC(parsed.year, parsed.month - 1, parsed.day + days))
    : new Date(Date.UTC(2026, 0, 1));
  const year = base.getUTCFullYear();
  const month = base.getUTCMonth() + 1;
  const day = base.getUTCDate();
  return { year, month, day, dateKey: `${String(year).padStart(4, "0")}-${pad2(month)}-${pad2(day)}` };
}

function CalendarIcon() {
  return (
    <svg className="crm-dtp-icon" width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <rect x="2" y="3" width="12" height="11" rx="1.75" stroke="currentColor" strokeWidth="1.25" />
      <path d="M5.25 1.75V4M10.75 1.75V4M2 6.5H14" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" />
    </svg>
  );
}

function ClockIcon() {
  return (
    <svg className="crm-dtp-clock-icon" width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <circle cx="8" cy="8" r="5.75" stroke="currentColor" strokeWidth="1.25" />
      <path d="M8 4.75V8.25L10.25 9.5" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ChevronLeftIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M9.75 3.75L5.5 8L9.75 12.25" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function ChevronRightIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M6.25 3.75L10.5 8L6.25 12.25" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function CloseIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M4.25 4.25L11.75 11.75M11.75 4.25L4.25 11.75" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

export function DateTimePicker({
  value,
  onChange,
  mode = "date",
  placeholder,
  disabled = false,
  id,
  size = "md",
  full = true,
  className,
  "aria-label": ariaLabel,
  "aria-describedby": ariaDescribedBy,
  "aria-invalid": ariaInvalid,
}: DateTimePickerProps) {
  const { t, formatDate } = useLocale();
  const dialogId = useId();
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);

  const initialToday = todayLocalParts();
  const [draft, setDraft] = useState(value);
  const [viewYear, setViewYear] = useState(initialToday.year);
  const [viewMonth, setViewMonth] = useState(initialToday.month);
  const [focusedDateKey, setFocusedDateKey] = useState(initialToday.dateKey);
  const [hourText, setHourText] = useState("");
  const [minuteText, setMinuteText] = useState("");
  const [popPos, setPopPos] = useState<{ top: number; left: number; placement: "below" | "above" } | null>(null);

  const parsedCommitted = useMemo(() => parseDateValue(value), [value]);
  const parsedDraft = useMemo(() => parseDateValue(draft), [draft]);

  const syncPopoverFromValue = useCallback((srcValue: string) => {
    const today = todayLocalParts();
    const parsed = parseDateValue(srcValue);
    setDraft(parsed ? formatDateValue(parsed) : "");
    setViewYear(parsed?.year ?? today.year);
    setViewMonth(parsed?.month ?? today.month);
    setFocusedDateKey(
      parsed ? `${String(parsed.year).padStart(4, "0")}-${pad2(parsed.month)}-${pad2(parsed.day)}` : today.dateKey,
    );
    setHourText(parsed?.hour !== null && parsed?.hour !== undefined ? pad2(parsed.hour) : "");
    setMinuteText(parsed?.minute !== null && parsed?.minute !== undefined ? pad2(parsed.minute) : "");
  }, []);

  const openPopover = useCallback(() => {
    if (disabled) return;
    syncPopoverFromValue(value);
    setOpen(true);
  }, [disabled, syncPopoverFromValue, value]);

  const closePopover = useCallback((restoreFocus = false) => {
    setOpen(false);
    if (restoreFocus) {
      requestAnimationFrame(() => triggerRef.current?.focus());
    }
  }, []);

  const updatePosition = useCallback(() => {
    const trigger = triggerRef.current;
    const pop = popRef.current;
    if (!trigger || !pop || typeof window === "undefined") return;
    const triggerRect = trigger.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    const popW = popRect.width || 292;
    const popH = popRect.height || 320;
    const spaceBelow = window.innerHeight - triggerRect.bottom - 8;
    const spaceAbove = triggerRect.top - 8;
    const placeAbove = spaceBelow < popH && spaceAbove > spaceBelow;
    const rawTop = placeAbove ? triggerRect.top - popH - 4 : triggerRect.bottom + 4;
    const top = Math.max(8, Math.min(rawTop, window.innerHeight - popH - 8));
    const left = Math.max(8, Math.min(triggerRect.left, window.innerWidth - popW - 8));
    setPopPos({ top, left, placement: placeAbove ? "above" : "below" });
  }, []);

  useLayoutEffect(() => {
    if (!open) {
      setPopPos(null);
      return;
    }
    updatePosition();
    const handleReflow = () => updatePosition();
    window.addEventListener("scroll", handleReflow, true);
    window.addEventListener("resize", handleReflow);
    return () => {
      window.removeEventListener("scroll", handleReflow, true);
      window.removeEventListener("resize", handleReflow);
    };
  }, [open, updatePosition, viewMonth, viewYear, draft]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (wrapperRef.current?.contains(target) || popRef.current?.contains(target)) return;
      closePopover(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      closePopover(true);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [closePopover, open]);

  const weekdays = useMemo(() => {
    const labels: string[] = [];
    for (let dow = 0; dow < 7; dow++) {
      // 2026-12-13 is a Sunday
      labels.push(formatDate(Date.UTC(2026, 11, 13 + dow), { weekday: "narrow", timeZone: "UTC" }));
    }
    return labels;
  }, [formatDate]);

  const monthHeading = useMemo(
    () => formatDate(Date.UTC(viewYear, viewMonth - 1, 1), { month: "long", year: "numeric", timeZone: "UTC" }),
    [formatDate, viewMonth, viewYear],
  );

  const cells = useMemo(() => buildCalendarCells(viewYear, viewMonth), [viewMonth, viewYear]);

  const selectedDateKey = useMemo(() => {
    if (!parsedDraft) return "";
    return `${String(parsedDraft.year).padStart(4, "0")}-${pad2(parsedDraft.month)}-${pad2(parsedDraft.day)}`;
  }, [parsedDraft]);

  const draftTimeKey = useMemo(() => {
    if (!parsedDraft || parsedDraft.hour === null || parsedDraft.minute === null) return "";
    return `${pad2(parsedDraft.hour)}:${pad2(parsedDraft.minute)}`;
  }, [parsedDraft]);

  const pickDay = useCallback(
    (cell: Pick<CalendarCell, "year" | "month" | "day" | "dateKey">) => {
      setFocusedDateKey(cell.dateKey);
      if (cell.year !== viewYear || cell.month !== viewMonth) {
        setViewYear(cell.year);
        setViewMonth(cell.month);
      }
      if (mode === "date") {
        onChange(cell.dateKey);
        closePopover(true);
        return;
      }
      const nextHour = parsedDraft?.hour ?? null;
      const nextMinute = parsedDraft?.minute ?? null;
      setDraft(
        formatDateValue({
          year: cell.year,
          month: cell.month,
          day: cell.day,
          hour: nextHour,
          minute: nextMinute,
        }),
      );
    },
    [closePopover, mode, onChange, parsedDraft, viewMonth, viewYear],
  );

  const applyTime = useCallback(
    (hour: number, minute: number) => {
      const clampedHour = ((Math.trunc(hour) % 24) + 24) % 24;
      const clampedMinute = ((Math.trunc(minute) % 60) + 60) % 60;
      const today = todayLocalParts();
      const base = parsedDraft ?? { year: today.year, month: today.month, day: today.day, hour: null, minute: null };
      const dateKey = `${String(base.year).padStart(4, "0")}-${pad2(base.month)}-${pad2(base.day)}`;
      setViewYear(base.year);
      setViewMonth(base.month);
      setFocusedDateKey(dateKey);
      setHourText(pad2(clampedHour));
      setMinuteText(pad2(clampedMinute));
      setDraft(formatDateValue({ year: base.year, month: base.month, day: base.day, hour: clampedHour, minute: clampedMinute }));
    },
    [parsedDraft],
  );

  const clearTimeOnly = useCallback(() => {
    setHourText("");
    setMinuteText("");
    if (!parsedDraft) {
      setDraft("");
      return;
    }
    setDraft(formatDateValue({ year: parsedDraft.year, month: parsedDraft.month, day: parsedDraft.day, hour: null, minute: null }));
  }, [parsedDraft]);

  const handleDayKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, cellDateKey: string) => {
    let deltaDays: number | null = null;
    if (event.key === "ArrowRight") deltaDays = 1;
    else if (event.key === "ArrowLeft") deltaDays = -1;
    else if (event.key === "ArrowDown") deltaDays = 7;
    else if (event.key === "ArrowUp") deltaDays = -7;

    if (deltaDays !== null) {
      event.preventDefault();
      const next = shiftDateKey(cellDateKey, deltaDays);
      setFocusedDateKey(next.dateKey);
      if (next.year !== viewYear || next.month !== viewMonth) {
        setViewYear(next.year);
        setViewMonth(next.month);
      }
      requestAnimationFrame(() => {
        popRef.current?.querySelector<HTMLButtonElement>(`button[data-date="${next.dateKey}"]`)?.focus();
      });
      return;
    }
    if (event.key === "PageUp" || event.key === "PageDown") {
      event.preventDefault();
      const deltaMonths = event.key === "PageDown" ? 1 : -1;
      const moved = shiftMonth(viewYear, viewMonth, deltaMonths);
      const parsedFocus = parseDateValue(cellDateKey);
      const dayNum = Math.min(
        parsedFocus?.day ?? 1,
        new Date(Date.UTC(moved.year, moved.month, 0)).getUTCDate(),
      );
      const nextKey = `${String(moved.year).padStart(4, "0")}-${pad2(moved.month)}-${pad2(dayNum)}`;
      setViewYear(moved.year);
      setViewMonth(moved.month);
      setFocusedDateKey(nextKey);
      requestAnimationFrame(() => {
        popRef.current?.querySelector<HTMLButtonElement>(`button[data-date="${nextKey}"]`)?.focus();
      });
    }
  };

  const displayValue = useMemo(() => {
    if (!value) return "";
    if (!parsedCommitted) return value;
    const datePart = `${String(parsedCommitted.year).padStart(4, "0")}-${pad2(parsedCommitted.month)}-${pad2(parsedCommitted.day)}`;
    if (parsedCommitted.hour !== null && parsedCommitted.minute !== null) {
      return `${datePart} · ${pad2(parsedCommitted.hour)}:${pad2(parsedCommitted.minute)}`;
    }
    return datePart;
  }, [parsedCommitted, value]);

  const defaultPlaceholder = placeholder ?? t(mode === "datetime" ? "Select date & time" : "Select date");

  const pop =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={popRef}
            id={dialogId}
            role="dialog"
            aria-modal="false"
            aria-label={ariaLabel ?? defaultPlaceholder}
            className="crm-dtp-pop"
            data-placement={popPos?.placement ?? "below"}
            style={popPos ? { top: `${popPos.top}px`, left: `${popPos.left}px` } : { top: "-9999px", left: "-9999px" }}
          >
            <div className="crm-dtp-head">
              <button
                type="button"
                className="crm-dtp-nav"
                aria-label={t("Previous month")}
                onClick={() => {
                  const prev = shiftMonth(viewYear, viewMonth, -1);
                  setViewYear(prev.year);
                  setViewMonth(prev.month);
                }}
              >
                <ChevronLeftIcon />
              </button>
              <strong className="crm-dtp-month">{monthHeading}</strong>
              <button
                type="button"
                className="crm-dtp-nav"
                aria-label={t("Next month")}
                onClick={() => {
                  const next = shiftMonth(viewYear, viewMonth, 1);
                  setViewYear(next.year);
                  setViewMonth(next.month);
                }}
              >
                <ChevronRightIcon />
              </button>
            </div>

            <div className="crm-dtp-weekdays" aria-hidden="true">
              {weekdays.map((label, idx) => (
                <span key={idx}>{label}</span>
              ))}
            </div>

            <div className="crm-dtp-grid" role="grid" aria-label={monthHeading}>
              {cells.map((cell) => {
                const isSelected = cell.dateKey === selectedDateKey;
                const isFocusable = cell.dateKey === focusedDateKey || (!selectedDateKey && cell.isToday);
                return (
                  <button
                    key={cell.dateKey}
                    type="button"
                    data-date={cell.dateKey}
                    data-outside={cell.outside || undefined}
                    data-today={cell.isToday || undefined}
                    aria-selected={isSelected}
                    tabIndex={isFocusable ? 0 : -1}
                    className="crm-dtp-day num"
                    onKeyDown={(e) => handleDayKeyDown(e, cell.dateKey)}
                    onClick={() => pickDay(cell)}
                  >
                    {cell.day}
                  </button>
                );
              })}
            </div>

            {mode === "datetime" && (
              <div className="crm-dtp-time">
                <div className="crm-dtp-time-head">
                  <span className="crm-dtp-time-label">
                    <ClockIcon />
                    {t("Time")}
                  </span>
                  {draftTimeKey && (
                    <button type="button" className="crm-dtp-link" onClick={clearTimeOnly}>
                      {t("No time")}
                    </button>
                  )}
                </div>
                <div className="crm-dtp-time-inputs">
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={2}
                    placeholder="HH"
                    aria-label={t("Hour")}
                    className="crm-dtp-time-input num"
                    value={hourText}
                    onChange={(e) => {
                      const digits = e.target.value.replace(/\D/g, "").slice(0, 2);
                      setHourText(digits);
                      if (digits === "") return;
                      const h = Math.min(23, Number(digits));
                      const m = minuteText === "" ? (parsedDraft?.minute ?? 0) : Math.min(59, Number(minuteText));
                      const today = todayLocalParts();
                      const base = parsedDraft ?? { year: today.year, month: today.month, day: today.day, hour: null, minute: null };
                      setDraft(formatDateValue({ year: base.year, month: base.month, day: base.day, hour: h, minute: m }));
                      if (minuteText === "") setMinuteText(pad2(m));
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                        e.preventDefault();
                        const current = parsedDraft?.hour ?? 9;
                        const nextHour = current + (e.key === "ArrowUp" ? 1 : -1);
                        applyTime(nextHour, parsedDraft?.minute ?? 0);
                      }
                    }}
                    onBlur={() => {
                      if (hourText === "") return;
                      const h = Math.min(23, Math.max(0, Number(hourText)));
                      setHourText(pad2(h));
                    }}
                  />
                  <span className="crm-dtp-colon" aria-hidden="true">:</span>
                  <input
                    type="text"
                    inputMode="numeric"
                    maxLength={2}
                    placeholder="MM"
                    aria-label={t("Minute")}
                    className="crm-dtp-time-input num"
                    value={minuteText}
                    onChange={(e) => {
                      const digits = e.target.value.replace(/\D/g, "").slice(0, 2);
                      setMinuteText(digits);
                      if (digits === "") return;
                      const m = Math.min(59, Number(digits));
                      const h = hourText === "" ? (parsedDraft?.hour ?? 9) : Math.min(23, Number(hourText));
                      const today = todayLocalParts();
                      const base = parsedDraft ?? { year: today.year, month: today.month, day: today.day, hour: null, minute: null };
                      setDraft(formatDateValue({ year: base.year, month: base.month, day: base.day, hour: h, minute: m }));
                      if (hourText === "") setHourText(pad2(h));
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowUp" || e.key === "ArrowDown") {
                        e.preventDefault();
                        const current = parsedDraft?.minute ?? 0;
                        const nextMinute = current + (e.key === "ArrowUp" ? 5 : -5);
                        applyTime(parsedDraft?.hour ?? 9, nextMinute);
                      }
                    }}
                    onBlur={() => {
                      if (minuteText === "") return;
                      const m = Math.min(59, Math.max(0, Number(minuteText)));
                      setMinuteText(pad2(m));
                    }}
                  />
                  <div className="crm-dtp-presets">
                    {QUICK_TIMES.map((preset) => {
                      const [hStr, mStr] = preset.split(":");
                      const active = draftTimeKey === preset;
                      return (
                        <button
                          key={preset}
                          type="button"
                          className="crm-dtp-preset num"
                          aria-pressed={active}
                          onClick={() => applyTime(Number(hStr), Number(mStr))}
                        >
                          {preset}
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>
            )}

            <div className="crm-dtp-foot">
              <div className="crm-dtp-foot-left">
                {mode === "date" ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => {
                      const today = todayLocalParts();
                      onChange(today.dateKey);
                      closePopover(true);
                    }}
                  >
                    {t("Use today")}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={() => {
                      const now = todayLocalParts();
                      setViewYear(now.year);
                      setViewMonth(now.month);
                      setFocusedDateKey(now.dateKey);
                      setHourText(pad2(now.hour));
                      setMinuteText(pad2(now.minute));
                      setDraft(formatDateValue({ year: now.year, month: now.month, day: now.day, hour: now.hour, minute: now.minute }));
                    }}
                  >
                    {t("Now")}
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-sm btn-ghost"
                  onClick={() => {
                    onChange("");
                    closePopover(true);
                  }}
                >
                  {t("Clear")}
                </button>
              </div>
              {mode === "datetime" && (
                <button
                  type="button"
                  className="btn btn-sm btn-primary"
                  onClick={() => {
                    onChange(draft);
                    closePopover(true);
                  }}
                >
                  {t("Apply")}
                </button>
              )}
            </div>
          </div>,
          triggerRef.current?.closest("dialog") ?? document.body,
        )
      : null;

  return (
    <div
      ref={wrapperRef}
      className={[
        "crm-dtp",
        size === "sm" ? "crm-dtp-sm" : "",
        full ? "crm-dtp-full" : "",
        value && !disabled ? "crm-dtp-has-clear" : "",
        className ?? "",
      ]
        .filter(Boolean)
        .join(" ")}
    >
      <button
        ref={triggerRef}
        id={id}
        type="button"
        disabled={disabled}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? dialogId : undefined}
        aria-label={ariaLabel}
        aria-describedby={ariaDescribedBy}
        aria-invalid={ariaInvalid}
        className="crm-dtp-trigger"
        onClick={() => {
          if (open) closePopover(false);
          else openPopover();
        }}
      >
        <CalendarIcon />
        <span className={displayValue ? "crm-dtp-value num" : "crm-dtp-value crm-dtp-placeholder"}>
          {displayValue || defaultPlaceholder}
        </span>
      </button>
      {value && !disabled && (
        <button
          type="button"
          className="crm-dtp-clear"
          aria-label={t("Clear date")}
          onClick={() => {
            onChange("");
            if (open) setDraft("");
            closePopover(true);
          }}
        >
          <CloseIcon />
        </button>
      )}
      {pop}
    </div>
  );
}

export default DateTimePicker;
