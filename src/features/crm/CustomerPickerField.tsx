import { Field } from "@cadence/screen-ui";
import { useEffect, useId, useRef, useState } from "react";
import { useLocale } from "./locale";

function formatChoice(id: string, name?: string): string {
  return name ? `${name} (${id})` : id;
}

function resolveCustomerInput(raw: string, entries: Array<[string, string]>): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const exactId = entries.find(([id]) => id === trimmed);
  if (exactId) return exactId[0];
  const exactLabel = entries.find(([id, name]) => formatChoice(id, name) === trimmed);
  if (exactLabel) return exactLabel[0];
  const suffixMatch = /\(([^()]+)\)$/.exec(trimmed);
  if (suffixMatch) {
    const candidateId = suffixMatch[1].trim();
    if (entries.some(([id]) => id === candidateId)) return candidateId;
  }
  const byName = entries.filter(([, name]) => name.toLowerCase() === trimmed.toLowerCase());
  if (byName.length === 1) return byName[0][0];
  return trimmed;
}

export default function CustomerPickerField({
  id,
  value,
  onChange,
  customerNames,
  allowEmpty = false,
  disabled = false,
}: {
  id: string;
  value: string;
  onChange: (customerId: string) => void;
  customerNames: Record<string, string>;
  allowEmpty?: boolean;
  disabled?: boolean;
}) {
  const { t } = useLocale();
  const listId = useId();
  const entries = Object.entries(customerNames);
  const lastReportedRef = useRef(value);
  const dirtyRef = useRef(false);
  const [text, setText] = useState(() => (value ? formatChoice(value, customerNames[value]) : ""));

  useEffect(() => {
    const externalValueChanged = value !== lastReportedRef.current;
    if (!externalValueChanged && dirtyRef.current) return;
    lastReportedRef.current = value;
    if (externalValueChanged) dirtyRef.current = false;
    setText(value ? formatChoice(value, customerNames[value]) : "");
  }, [value, customerNames]);

  const resolvedName = value ? customerNames[value] : undefined;

  return (
    <Field
      id={id}
      label={t("Customer")}
      hint={
        value && resolvedName
          ? `${t("Selected customer")}: ${resolvedName} (${value})`
          : allowEmpty
            ? t("Search by customer name, paste an ID, or leave blank")
            : t("Search by customer name or paste a customer ID")
      }
    >
      {(c) => (
        <>
          <input
            {...c}
            className="field"
            list={entries.length > 0 ? listId : undefined}
            value={text}
            autoComplete="off"
            placeholder={t(allowEmpty ? "Search customer (optional)…" : "Search customer by name or ID…")}
            disabled={disabled}
            onChange={(e) => {
              const next = e.target.value;
              const resolved = resolveCustomerInput(next, entries);
              dirtyRef.current = true;
              lastReportedRef.current = resolved;
              setText(next);
              onChange(resolved);
            }}
          />
          {entries.length > 0 && (
            <datalist id={listId}>
              {entries.map(([custId, name]) => (
                <option key={custId} value={formatChoice(custId, name)} />
              ))}
            </datalist>
          )}
        </>
      )}
    </Field>
  );
}
