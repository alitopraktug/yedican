import { pretty } from "@/lib/format";

/** Any JSON value. Longer texts inside an object, such as code or a file, keep their line breaks. */
export function Value({ value }: { value: unknown }) {
  const isObject = typeof value === "object" && value !== null && !Array.isArray(value);
  if (!isObject || !Object.values(value).some((v) => typeof v === "string" && v.includes("\n"))) {
    return <pre tabIndex={0}>{pretty(value)}</pre>;
  }
  return (
    <dl className="value">
      {Object.entries(value).map(([key, v]) => (
        <div key={key}>
          <dt className="mono">{key}</dt>
          <dd><pre tabIndex={0}>{typeof v === "string" ? v : pretty(v)}</pre></dd>
        </div>
      ))}
    </dl>
  );
}
