import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { parseMarketingRequestsCsv, parseOutputCsv } from '../lib/csv';
import type {
  AbTestRecord,
  AdLimitRecord,
  AdRecord,
  CampaignBrief,
  CaseEvidenceBundle,
  CaseScopeRecord,
  DeliveryRecord,
  MarketingRequest,
  OutcomeReportRecord,
  OutputRow,
  SecondaryReportRecord,
  VideoSegmentMetricRecord,
} from '../lib/types';

function resolveDefaultDatasetDir(): string {
  if (process.env.DATASET_DIR) return path.resolve(process.env.DATASET_DIR);
  const rootDataset = path.resolve(process.cwd(), 'dataset');
  if (fs.existsSync(path.join(rootDataset, 'marketing_requests.csv'))) {
    return rootDataset;
  }
  return path.resolve(process.cwd(), 'dataset_repo/dataset');
}

export class DatasetRepository {
  public readonly datasetDir: string;
  public readonly mediaDir: string;
  private dbs: {
    ads: DatabaseSync;
    case_scopes: DatabaseSync;
    delivery_report: DatabaseSync;
    outcome_reports: DatabaseSync;
    secondary_reports: DatabaseSync;
    ad_limits: DatabaseSync;
    ab_tests: DatabaseSync;
    video_segment_metrics: DatabaseSync;
  };

  private scoredRequests: MarketingRequest[] = [];
  private sampleRequests: MarketingRequest[] = [];
  private requestById = new Map<string, MarketingRequest>();
  private sampleGroundTruthById = new Map<string, OutputRow>();
  private briefsByCampaignId = new Map<string, CampaignBrief>();

  constructor(datasetDir = resolveDefaultDatasetDir()) {
    this.datasetDir = path.resolve(datasetDir);
    this.mediaDir = path.resolve(this.datasetDir, 'media');

    const openDb = (file: string) =>
      new DatabaseSync(path.join(this.datasetDir, file), { open: true, readOnly: true });

    this.dbs = {
      ads: openDb('ads.sqlite'),
      case_scopes: openDb('case_scopes.sqlite'),
      delivery_report: openDb('delivery_report.sqlite'),
      outcome_reports: openDb('outcome_reports.sqlite'),
      secondary_reports: openDb('secondary_reports.sqlite'),
      ad_limits: openDb('ad_limits.sqlite'),
      ab_tests: openDb('ab_tests.sqlite'),
      video_segment_metrics: openDb('video_segment_metrics.sqlite'),
    };

    this.loadCsvs();
    this.loadBriefs();
  }

  private loadCsvs(): void {
    const scoredRaw = fs.readFileSync(path.join(this.datasetDir, 'marketing_requests.csv'), 'utf8');
    const sampleRaw = fs.readFileSync(
      path.join(this.datasetDir, 'sample_marketing_requests.csv'),
      'utf8'
    );
    const sampleOutRaw = fs.readFileSync(path.join(this.datasetDir, 'sample_output.csv'), 'utf8');

    this.scoredRequests = parseMarketingRequestsCsv(scoredRaw, 'scored');
    this.sampleRequests = parseMarketingRequestsCsv(sampleRaw, 'sample');

    for (const r of this.sampleRequests) {
      this.requestById.set(r.case_id, r);
    }
    for (const r of this.scoredRequests) {
      this.requestById.set(r.case_id, r);
    }

    const gtRows = parseOutputCsv(sampleOutRaw);
    for (const row of gtRows) {
      this.sampleGroundTruthById.set(row.case_id, row);
    }
  }

  private loadBriefs(): void {
    const briefsDir = path.join(this.datasetDir, 'campaign_briefs');
    const files = fs.readdirSync(briefsDir).filter((f) => f.endsWith('.md')).sort();

    const adCountsRaw = this.dbs.ads
      .prepare('SELECT campaign_id, COUNT(*) as cnt FROM ads WHERE ad_source = ? GROUP BY campaign_id')
      .all('campaign') as Array<{ campaign_id: string; cnt: number }>;
    const adCountMap = new Map(adCountsRaw.map((r) => [r.campaign_id, Number(r.cnt)]));

    const scoredCountMap = new Map<string, number>();
    for (const r of this.scoredRequests) {
      scoredCountMap.set(r.campaign_id, (scoredCountMap.get(r.campaign_id) ?? 0) + 1);
    }
    const sampleCountMap = new Map<string, number>();
    for (const r of this.sampleRequests) {
      sampleCountMap.set(r.campaign_id, (sampleCountMap.get(r.campaign_id) ?? 0) + 1);
    }

    for (const file of files) {
      const md = fs.readFileSync(path.join(briefsDir, file), 'utf8');
      const slug = file.replace(/\.md$/, '');
      const cidMatch = md.match(/\*\*Campaign ID\*\*\s+`(campaign_\d+)`/i);
      const campaignId = cidMatch ? cidMatch[1] : slug;
      const headingMatch = md.match(/^#\s+(.+)$/m);
      const fullTitle = headingMatch ? headingMatch[1].trim() : slug;
      const [brandPart, ...restTitle] = fullTitle.split('·').map((s) => s.trim());
      const brand = brandPart || slug;
      const title = restTitle.join(' · ') || fullTitle;

      const aboutMatch = md.match(/##\s+What the campaign is about\s+([\s\S]*?)(?=\n##|\n$)/i);
      const summary = aboutMatch ? aboutMatch[1].trim().replace(/\s+/g, ' ') : '';

      const budgetMatch = md.match(/\*\*Total budget\*\*\s+([^\n]+)/i);
      const totalBudgetNote = budgetMatch ? budgetMatch[1].trim() : 'See request budget';

      this.briefsByCampaignId.set(campaignId, {
        campaign_id: campaignId,
        slug,
        brand,
        title,
        markdown: md,
        summary,
        total_budget_note: totalBudgetNote,
        request_count_scored: scoredCountMap.get(campaignId) ?? 0,
        request_count_sample: sampleCountMap.get(campaignId) ?? 0,
        ad_count: adCountMap.get(campaignId) ?? 0,
      });
    }
  }

  getCampaigns(): CampaignBrief[] {
    return [...this.briefsByCampaignId.values()].sort((a, b) => {
      const na = Number(a.campaign_id.replace(/\D/g, '')) || 0;
      const nb = Number(b.campaign_id.replace(/\D/g, '')) || 0;
      return na - nb;
    });
  }

  getCampaignBrief(campaignId: string): CampaignBrief | null {
    return this.briefsByCampaignId.get(campaignId) ?? null;
  }

  getRequests(split?: 'sample' | 'scored'): MarketingRequest[] {
    if (split === 'sample') return this.sampleRequests;
    if (split === 'scored') return this.scoredRequests;
    return [...this.sampleRequests, ...this.scoredRequests];
  }

  getRequest(caseId: string): MarketingRequest | null {
    return this.requestById.get(caseId) ?? null;
  }

  getSampleGroundTruth(caseId: string): OutputRow | null {
    return this.sampleGroundTruthById.get(caseId) ?? null;
  }

  getSummaryStats() {
    const scoredByObj: Record<string, number> = {};
    for (const r of this.scoredRequests) {
      scoredByObj[r.objective] = (scoredByObj[r.objective] ?? 0) + 1;
    }
    const adsTotal = (
      this.dbs.ads.prepare('SELECT COUNT(*) as c FROM ads').get() as { c: number }
    ).c;
    const deliveriesTotal = (
      this.dbs.delivery_report.prepare('SELECT COUNT(*) as c FROM delivery_report').get() as {
        c: number;
      }
    ).c;
    const abTestsTotal = (
      this.dbs.ab_tests
        .prepare('SELECT COUNT(DISTINCT comparison_id) as c FROM ab_tests')
        .get() as { c: number }
    ).c;

    return {
      campaigns_count: this.briefsByCampaignId.size,
      scored_requests_count: this.scoredRequests.length,
      sample_requests_count: this.sampleRequests.length,
      ads_count: Number(adsTotal),
      deliveries_count: Number(deliveriesTotal),
      ab_tests_count: Number(abTestsTotal),
      scored_by_objective: scoredByObj,
    };
  }

  /**
   * Resolves a relative media path (e.g. "media/starbucks/foo.mp4") safely within dataset_repo/dataset/media/.
   * Returns null if outside allowed root or missing.
   */
  resolveMediaFile(relativeMediaPath: string): string | null {
    if (!relativeMediaPath || relativeMediaPath.includes('\0')) return null;
    const cleaned = relativeMediaPath.replace(/^\/+/, '').replace(/^media\//, '');
    const resolved = path.resolve(this.mediaDir, cleaned);
    const prefix = this.mediaDir.endsWith(path.sep) ? this.mediaDir : this.mediaDir + path.sep;
    if (!resolved.startsWith(prefix)) return null;
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) return null;
    return resolved;
  }

  /**
   * Retrieves the full SQLite evidence bundle for a case_id using strictly parameterized SQL queries.
   */
  getCaseEvidenceBundle(caseId: string): CaseEvidenceBundle | null {
    const request = this.requestById.get(caseId);
    if (!request) return null;

    const brief = this.briefsByCampaignId.get(request.campaign_id) ?? null;

    const clientScopes = this.dbs.case_scopes
      .prepare('SELECT * FROM case_scopes WHERE case_id = ?')
      .all(caseId) as unknown as CaseScopeRecord[];

    const allCampaignAds = this.dbs.ads
      .prepare('SELECT * FROM ads WHERE campaign_id = ?')
      .all(request.campaign_id) as unknown as AdRecord[];

    const ads = allCampaignAds.filter((a) => a.ad_source === 'campaign');
    const peer_ads = allCampaignAds.filter((a) => a.ad_source === 'peer');

    const scopeIds = clientScopes.map((s) => s.scope_id);

    let deliveries: DeliveryRecord[] = [];
    if (scopeIds.length > 0) {
      const ph = scopeIds.map(() => '?').join(',');
      deliveries = this.dbs.delivery_report
        .prepare(`SELECT * FROM delivery_report WHERE scope_id IN (${ph})`)
        .all(...scopeIds) as unknown as DeliveryRecord[];
    }

    // Also pull peer ad deliveries if peer_ads exist for this campaign
    const peerAdIds = peer_ads.map((a) => a.ad_id);
    if (peerAdIds.length > 0) {
      const ph = peerAdIds.map(() => '?').join(',');
      const peerDeliveries = this.dbs.delivery_report
        .prepare(`SELECT * FROM delivery_report WHERE ad_id IN (${ph})`)
        .all(...peerAdIds) as unknown as DeliveryRecord[];
      const seenDel = new Set(deliveries.map((d) => d.delivery_id));
      const extraScopeIds = new Set<string>();
      for (const pd of peerDeliveries) {
        if (!seenDel.has(pd.delivery_id)) {
          deliveries.push(pd);
          seenDel.add(pd.delivery_id);
          if (!scopeIds.includes(pd.scope_id)) extraScopeIds.add(pd.scope_id);
        }
      }
      if (extraScopeIds.size > 0) {
        const sph = [...extraScopeIds].map(() => '?').join(',');
        const peerScopes = this.dbs.case_scopes
          .prepare(`SELECT * FROM case_scopes WHERE scope_id IN (${sph})`)
          .all(...extraScopeIds) as unknown as CaseScopeRecord[];
        clientScopes.push(...peerScopes);
      }
    }

    const deliveryIds = deliveries.map((d) => d.delivery_id);

    let outcome_reports: OutcomeReportRecord[] = [];
    let secondary_reports: SecondaryReportRecord[] = [];
    let ab_tests: AbTestRecord[] = [];
    let video_segments: VideoSegmentMetricRecord[] = [];
    let ad_limits: AdLimitRecord[] = [];

    if (deliveryIds.length > 0) {
      const ph = deliveryIds.map(() => '?').join(',');
      outcome_reports = this.dbs.outcome_reports
        .prepare(`SELECT * FROM outcome_reports WHERE delivery_id IN (${ph})`)
        .all(...deliveryIds) as unknown as OutcomeReportRecord[];

      secondary_reports = this.dbs.secondary_reports
        .prepare(`SELECT * FROM secondary_reports WHERE delivery_id IN (${ph})`)
        .all(...deliveryIds) as unknown as SecondaryReportRecord[];

      ab_tests = this.dbs.ab_tests
        .prepare(`SELECT * FROM ab_tests WHERE delivery_id IN (${ph})`)
        .all(...deliveryIds) as unknown as AbTestRecord[];

      video_segments = this.dbs.video_segment_metrics
        .prepare(`SELECT * FROM video_segment_metrics WHERE delivery_id IN (${ph})`)
        .all(...deliveryIds) as unknown as VideoSegmentMetricRecord[];
    }

    if (scopeIds.length > 0) {
      const ph = scopeIds.map(() => '?').join(',');
      ad_limits = this.dbs.ad_limits
        .prepare(`SELECT * FROM ad_limits WHERE scope_id IN (${ph})`)
        .all(...scopeIds) as unknown as AdLimitRecord[];
    }

    return {
      request,
      brief,
      scopes: clientScopes,
      ads,
      peer_ads,
      deliveries,
      outcome_reports,
      secondary_reports,
      ad_limits,
      ab_tests,
      video_segments,
      sample_ground_truth: this.sampleGroundTruthById.get(caseId) ?? null,
    };
  }
}
