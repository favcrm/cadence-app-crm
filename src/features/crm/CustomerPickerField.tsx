import { Field, Select } from "@cadence/screen-ui";
import { useLocale } from "./locale";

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
  const entries = Object.entries(customerNames).sort((a, b) => a[1].localeCompare(b[1]));
  const options = [
    ...(allowEmpty ? [{ value: "", label: t("No linked customer") }] : []),
    ...(value && !customerNames[value] ? [{ value, label: value }] : []),
    ...entries.map(([custId, name]) => ({
      value: custId,
      label: name,
      hint: custId,
    })),
  ];
  const resolvedName = value ? customerNames[value] : undefined;

  return (
    <Field
      id={id}
      label={t("Customer")}
      hint={value && resolvedName ? `${resolvedName} · ${value}` : undefined}
      className="crm-field"
    >
      {(c) => (
        <Select
          id={c.id}
          full
          searchable
          aria-label={t("Customer")}
          placeholder={t(allowEmpty ? "Select customer (optional)…" : "Select customer…")}
          value={value}
          onChange={onChange}
          options={options}
          disabled={disabled}
        />
      )}
    </Field>
  );
}
