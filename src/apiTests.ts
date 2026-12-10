// Response assertions ("tests") for the HTTP API client: declarative rules
// checked after every send and by the collection runner. No scripting —
// each rule is source + operator + expected value.

import { extractValue } from "./apiStore";
import type { ApiResponse } from "./apiClient";

export type TestOp =
  | "eq"
  | "neq"
  | "contains"
  | "not_contains"
  | "lt"
  | "gt"
  | "exists"
  | "not_exists"
  | "matches";

export interface TestRule {
  enabled: boolean;
  /** `status`, `time`, `size`, `body`, `header:Name` or a JSONPath (`$.id`). */
  source: string;
  op: TestOp;
  expected: string;
}

export interface TestResult {
  label: string;
  ok: boolean;
  /** What the response had (shortened). */
  actual: string;
}

export const TEST_OPS: { id: TestOp; label: string; needsValue: boolean }[] = [
  { id: "eq", label: "equals", needsValue: true },
  { id: "neq", label: "not equal", needsValue: true },
  { id: "contains", label: "contains", needsValue: true },
  { id: "not_contains", label: "doesn't contain", needsValue: true },
  { id: "lt", label: "less than", needsValue: true },
  { id: "gt", label: "greater than", needsValue: true },
  { id: "exists", label: "exists", needsValue: false },
  { id: "not_exists", label: "doesn't exist", needsValue: false },
  { id: "matches", label: "matches regex", needsValue: true },
];

export const newTest = (): TestRule => ({ enabled: true, source: "status", op: "eq", expected: "200" });

/** The value a rule's source points at, or undefined when it isn't there. */
export function testActual(source: string, r: ApiResponse): string | undefined {
  const s = source.trim();
  switch (s.toLowerCase()) {
    case "status":
      return String(r.status);
    case "time":
      return String(r.time_ms);
    case "size":
      return String(r.size);
    case "body":
      return r.body_text ?? undefined;
  }
  return extractValue(s, r.body_text, r.headers);
}

const num = (s: string) => (s.trim() !== "" && !Number.isNaN(Number(s)) ? Number(s) : null);

function short(s: string | undefined): string {
  if (s === undefined) return "(missing)";
  return s.length > 80 ? `${s.slice(0, 80)}…` : s;
}

/** Check one rule. `status equals 2xx` matches any 2xx status. */
export function checkTest(t: TestRule, r: ApiResponse): TestResult {
  const op = TEST_OPS.find((o) => o.id === t.op) ?? TEST_OPS[0];
  const label = `${t.source.trim()} ${op.label}${op.needsValue ? ` ${t.expected}` : ""}`;
  const a = testActual(t.source, r);
  const e = t.expected.trim();
  let ok = false;
  try {
    switch (t.op) {
      case "exists":
        ok = a !== undefined && a !== "null";
        break;
      case "not_exists":
        ok = a === undefined || a === "null";
        break;
      case "eq":
      case "neq": {
        let same: boolean;
        if (a === undefined) same = false;
        else if (/^[1-5]xx$/i.test(e) && t.source.trim().toLowerCase() === "status") same = a[0] === e[0];
        else if (num(a) !== null && num(e) !== null) same = num(a) === num(e);
        else same = a === t.expected || a === e;
        ok = t.op === "eq" ? same : !same && a !== undefined;
        break;
      }
      case "contains":
        ok = a !== undefined && a.includes(t.expected);
        break;
      case "not_contains":
        ok = a !== undefined && !a.includes(t.expected);
        break;
      case "lt":
      case "gt": {
        const x = a === undefined ? null : num(a);
        const y = num(e);
        ok = x !== null && y !== null && (t.op === "lt" ? x < y : x > y);
        break;
      }
      case "matches":
        ok = a !== undefined && new RegExp(t.expected).test(a);
        break;
    }
  } catch (err) {
    return { label, ok: false, actual: `bad rule: ${(err as Error).message}` };
  }
  return { label, ok, actual: short(a) };
}

export function runTests(rules: TestRule[] | undefined, r: ApiResponse): TestResult[] {
  return (rules ?? []).filter((t) => t.enabled && t.source.trim()).map((t) => checkTest(t, r));
}
