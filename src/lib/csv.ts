import type {
  AllocationEntry,
  ComparisonEntry,
  CreativeRecommendationEntry,
  DecisionMetricEntry,
  EvidenceRefEntry,
  MarketingRequest,
  ObjectiveType,
  OutputRow,
  SecondaryOperator,
} from './types';

export const OUTPUT_CSV_HEADERS = [
  'case_id',
  'allocations_json',
  'unallocated_budget_usd',
  'decision_metrics_json',
  'creative_recommendations_json',
  'comparisons_json',
  'evidence_refs_json',
  'rationale',
] as const;

/**
 * RFC 4180 compliant CSV parser supporting embedded commas, escaped quotes, and multiline quoted cells.
 */
export function parseCsvRecords(text: string): Record<string, string>[] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  const cleanText = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;

  for (let i = 0; i < cleanText.length; i++) {
    const ch = cleanText[i];
    if (inQuotes) {
      if (ch === '"' && cleanText[i + 1] === '"') {
        field += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field);
        field = '';
      } else if (ch === '\n') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
      } else if (ch === '\r') {
        // Ignore CR in CRLF
      } else {
        field += ch;
      }
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  if (rows.length === 0) return [];
  const headers = rows[0].map((h) => h.trim());
  const records: Record<string, string>[] = [];
  for (let r = 1; r < rows.length; r++) {
    const cols = rows[r];
    if (cols.length === 1 && cols[0].trim() === '') continue;
    const obj: Record<string, string> = {};
    for (let c = 0; c < headers.length; c++) {
      obj[headers[c]] = cols[c] ?? '';
    }
    records.push(obj);
  }
  return records;
}

export function escapeCsvCell(value: string): string {
  const normalized = value.replace(/\r\n/g, ' ').replace(/\n/g, ' ').replace(/\r/g, ' ');
  if (
    normalized.includes(',') ||
    normalized.includes('"') ||
    normalized.includes('\n') ||
    normalized.includes('\r')
  ) {
    return `"${normalized.replace(/"/g, '""')}"`;
  }
  return normalized;
}

export function formatBudgetNumber(val: number): string {
  const rounded = Math.round(val * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

/**
 * Serializes OutputRow[] into the exact UTF-8 LF output.csv contract with compact single-line JSON cells.
 */
export function serializeOutputCsv(rows: OutputRow[]): string {
  const lines: string[] = [OUTPUT_CSV_HEADERS.join(',')];
  for (const row of rows) {
    const cells = [
      row.case_id,
      JSON.stringify(row.allocations ?? []),
      formatBudgetNumber(row.unallocated_budget_usd),
      JSON.stringify(row.decision_metrics ?? []),
      JSON.stringify(row.creative_recommendations ?? []),
      JSON.stringify(row.comparisons ?? []),
      JSON.stringify(row.evidence_refs ?? []),
      row.rationale ?? '',
    ];
    lines.push(cells.map(escapeCsvCell).join(','));
  }
  return lines.join('\n') + '\n';
}

function safeParseJsonArray<T>(raw: string | undefined): T[] {
  if (!raw || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

export function parseOutputCsv(text: string): OutputRow[] {
  const raw = parseCsvRecords(text);
  return raw.map((r) => ({
    case_id: r.case_id,
    allocations: safeParseJsonArray<AllocationEntry>(r.allocations_json),
    unallocated_budget_usd: Number(r.unallocated_budget_usd || 0),
    decision_metrics: safeParseJsonArray<DecisionMetricEntry>(r.decision_metrics_json),
    creative_recommendations: safeParseJsonArray<CreativeRecommendationEntry>(
      r.creative_recommendations_json
    ),
    comparisons: safeParseJsonArray<ComparisonEntry>(r.comparisons_json),
    evidence_refs: safeParseJsonArray<EvidenceRefEntry>(r.evidence_refs_json),
    rationale: r.rationale ?? '',
  }));
}

export function parseMarketingRequestsCsv(
  text: string,
  split: 'sample' | 'scored'
): MarketingRequest[] {
  const raw = parseCsvRecords(text);
  return raw.map((r) => ({
    case_id: r.case_id,
    campaign_id: r.campaign_id,
    question: r.question,
    as_of: r.as_of,
    decision_deadline: r.decision_deadline,
    budget_usd: Number(r.budget_usd),
    objective: (r.objective as ObjectiveType) || 'cost_per_outcome',
    success_event: r.success_event,
    outcome_value_usd: r.outcome_value_usd !== '' ? Number(r.outcome_value_usd) : null,
    incentive_cost_usd: r.incentive_cost_usd !== '' ? Number(r.incentive_cost_usd) : null,
    secondary_metric: r.secondary_metric,
    secondary_operator: (r.secondary_operator as SecondaryOperator) || '<=',
    secondary_limit_pct: Number(r.secondary_limit_pct),
    dataset_split: split,
  }));
}
