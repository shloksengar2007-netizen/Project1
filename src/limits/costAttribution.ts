export interface RequestCostRecord {
  timestamp: string;
  teamId: string;
  model: string;
  providerUsed: string;
  tokensIn: number;
  tokensOut: number;
  latencyMs: number;
  status: number;
  costUsd: number;
  estimatedSavedUsd: number;
  cacheHit: boolean;
  routingTier: string;
}

export interface CostAggregationBucket {
  key: string;
  requests: number;
  cacheHits: number;
  tokensIn: number;
  tokensOut: number;
  costUsd: number;
  estimatedSavedUsd: number;
}

export interface CostAttributionReport {
  generatedAt: string;
  windowDays: number;
  summary: {
    totalRequests: number;
    cacheHits: number;
    tokensIn: number;
    tokensOut: number;
    totalTokens: number;
    totalCostUsd: number;
    estimatedSavedUsd: number;
  };
  byTeam: CostAggregationBucket[];
  byModel: CostAggregationBucket[];
  byProvider: CostAggregationBucket[];
  byDay: CostAggregationBucket[];
  recentRequests: RequestCostRecord[];
}

function roundUsd(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

function aggregateBy(
  records: RequestCostRecord[],
  keyFn: (r: RequestCostRecord) => string,
): CostAggregationBucket[] {
  const map = new Map<string, CostAggregationBucket>();
  for (const r of records) {
    const key = keyFn(r);
    let bucket = map.get(key);
    if (!bucket) {
      bucket = {
        key,
        requests: 0,
        cacheHits: 0,
        tokensIn: 0,
        tokensOut: 0,
        costUsd: 0,
        estimatedSavedUsd: 0,
      };
      map.set(key, bucket);
    }
    bucket.requests += 1;
    if (r.cacheHit) bucket.cacheHits += 1;
    bucket.tokensIn += r.tokensIn;
    bucket.tokensOut += r.tokensOut;
    bucket.costUsd = roundUsd(bucket.costUsd + r.costUsd);
    bucket.estimatedSavedUsd = roundUsd(
      bucket.estimatedSavedUsd + r.estimatedSavedUsd,
    );
  }
  return Array.from(map.values()).sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests);
}

export class CostAttributionLedger {
  private readonly records: RequestCostRecord[] = [];
  private readonly maxRecords: number;
  private readonly nowFn: () => Date;

  constructor(options?: { maxRecords?: number; now?: () => Date }) {
    this.maxRecords = options?.maxRecords ?? 5000;
    this.nowFn = options?.now ?? (() => new Date());
  }

  record(entry: Omit<RequestCostRecord, "timestamp"> & { timestamp?: string }): void {
    const full: RequestCostRecord = {
      ...entry,
      timestamp: entry.timestamp ?? this.nowFn().toISOString(),
    };
    this.records.push(full);
    if (this.records.length > this.maxRecords) {
      this.records.shift();
    }
  }

  getReport(options?: { teamId?: string; days?: number; recentLimit?: number }): CostAttributionReport {
    const days = Math.max(1, Math.min(365, options?.days ?? 30));
    const cutoffMs = this.nowFn().getTime() - days * 86_400_000;
    const filtered = this.records.filter((r) => {
      if (options?.teamId && r.teamId !== options.teamId) return false;
      return Date.parse(r.timestamp) >= cutoffMs;
    });

    let cacheHits = 0;
    let tokensIn = 0;
    let tokensOut = 0;
    let totalCostUsd = 0;
    let estimatedSavedUsd = 0;

    for (const r of filtered) {
      if (r.cacheHit) cacheHits += 1;
      tokensIn += r.tokensIn;
      tokensOut += r.tokensOut;
      totalCostUsd += r.costUsd;
      estimatedSavedUsd += r.estimatedSavedUsd;
    }

    const recentLimit = options?.recentLimit ?? 25;
    return {
      generatedAt: this.nowFn().toISOString(),
      windowDays: days,
      summary: {
        totalRequests: filtered.length,
        cacheHits,
        tokensIn,
        tokensOut,
        totalTokens: tokensIn + tokensOut,
        totalCostUsd: roundUsd(totalCostUsd),
        estimatedSavedUsd: roundUsd(estimatedSavedUsd),
      },
      byTeam: aggregateBy(filtered, (r) => r.teamId),
      byModel: aggregateBy(filtered, (r) => r.model),
      byProvider: aggregateBy(filtered, (r) => r.providerUsed),
      byDay: aggregateBy(filtered, (r) => r.timestamp.slice(0, 10)).sort((a, b) =>
        a.key.localeCompare(b.key),
      ),
      recentRequests: filtered.slice(-recentLimit).reverse(),
    };
  }

  toCsv(options?: { teamId?: string; days?: number }): string {
    const report = this.getReport({ ...options, recentLimit: this.maxRecords });
    const header = [
      "timestamp",
      "team_id",
      "model",
      "provider_used",
      "routing_tier",
      "tokens_in",
      "tokens_out",
      "cost_usd",
      "estimated_saved_usd",
      "cache_hit",
      "latency_ms",
      "status",
    ].join(",");

    const escapeCsv = (val: string | number | boolean) => {
      const s = String(val);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };

    const rows = report.recentRequests.map((r) =>
      [
        r.timestamp,
        r.teamId,
        r.model,
        r.providerUsed,
        r.routingTier,
        r.tokensIn,
        r.tokensOut,
        r.costUsd.toFixed(6),
        r.estimatedSavedUsd.toFixed(6),
        r.cacheHit,
        r.latencyMs,
        r.status,
      ]
        .map(escapeCsv)
        .join(","),
    );
    return [header, ...rows].join("\n") + "\n";
  }

  clear(): void {
    this.records.length = 0;
  }
}
