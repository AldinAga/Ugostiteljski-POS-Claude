import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';

export const COGS_MARGIN_GROUP_BY = ['product', 'cash-session', 'location', 'period'] as const;
export type CogsMarginGroupBy = (typeof COGS_MARGIN_GROUP_BY)[number];

export type MarginCostStatus =
  | 'costed'
  | 'estimated'
  | 'no_recipe'
  | 'ingredient_without_cost'
  | 'no_warehouse'
  | 'legacy'
  | 'pending';

/** One (group, status) aggregate as the SQL returns it; money columns are decimal strings. */
export interface MarginAggRow {
  group_key: string;
  group_label: string;
  status: MarginCostStatus;
  items: string | number;
  revenue_minor: string;
  revenue_known_minor: string | null;
  cogs_known_minor: string | null;
  /** Revenue and count of items reversed by a full-bill storno; they are not part of revenue_minor. */
  refunded_revenue_minor?: string;
  refunded_items?: string | number;
}

export interface CogsMarginRow {
  groupKey: string;
  groupLabel: string;
  revenueMinor: string;
  /** Revenue of the items whose cost is known; margin and margin % are computed over this part. */
  revenueWithCostMinor: string;
  cogsNetMinor: string | null;
  marginMinor: string | null;
  marginPctBps: number | null;
  costStatus: MarginCostStatus;
  estimatedShareBps: number;
}

export interface CogsMarginReport {
  groupBy: CogsMarginGroupBy;
  currency: string;
  from: string | null;
  to: string | null;
  rows: CogsMarginRow[];
  coverage: {
    items: number;
    revenueMinor: string;
    byStatus: Record<string, { items: number; revenueMinor: string }>;
  };
  coverageWarning: {
    itemsWithoutCost: number;
    revenueWithoutCostShareBps: number;
    /** Refund documents smaller than their bill: no items, so no cost was reversed for them. */
    partialRefunds?: { documents: number; amountMinor: string };
  } | null;
  /**
   * Cost of goods reversed by a full-bill storno and written off (not restocked). Informative only:
   * this cost is ALREADY inside cogsNetMinor and marginMinor; do not subtract it again.
   */
  refundWriteOffMinor?: string;
  /** Storno'd items: excluded from revenueMinor, so a refunded bill is not a 100% margin. */
  refunded: { items: number; revenueMinor: string };
}

const STATUSES: MarginCostStatus[] = [
  'costed',
  'estimated',
  'no_recipe',
  'ingredient_without_cost',
  'no_warehouse',
  'pending',
  'legacy',
];
const KNOWN: ReadonlySet<string> = new Set(['costed', 'estimated']);

/** Half-up integer division for non-negative divisors; the numerator may be negative. */
function divRoundHalfUp(n: bigint, d: bigint): bigint {
  if (d === 0n) return 0n;
  const q = n / d;
  const r = n % d;
  if (r === 0n) return q;
  const twice = (r < 0n ? -r : r) * 2n;
  if (twice < d) return q;
  return n < 0n ? q - 1n : q + 1n;
}

/**
 * Pure aggregation of the per-(group, status) SQL rows into the report. Kept separate from the SQL
 * so the rules (unknown is null, never 0; the margin only describes the part with a known cost; the
 * row status is the most revenue-heavy gap) are testable without a database.
 */
export function buildCogsMarginReport(
  aggs: MarginAggRow[],
  meta: { groupBy: CogsMarginGroupBy; currency: string; from?: string; to?: string }
): CogsMarginReport {
  const groups = new Map<string, MarginAggRow[]>();
  for (const a of aggs) {
    const list = groups.get(a.group_key) ?? [];
    list.push(a);
    groups.set(a.group_key, list);
  }

  const rows: CogsMarginRow[] = [];
  const byStatus: Record<string, { items: number; revenue: bigint }> = {};
  let totalItems = 0;
  let totalRevenue = 0n;
  let itemsWithoutCost = 0;
  let revenueWithoutCost = 0n;

  let refundedItems = 0;
  let refundedRevenue = 0n;
  for (const a of aggs) {
    refundedItems += Number(a.refunded_items ?? 0);
    refundedRevenue += BigInt(a.refunded_revenue_minor ?? '0');
  }

  for (const [groupKey, list] of groups) {
    let revenue = 0n;
    let revenueKnown = 0n;
    let cogsKnown = 0n;
    let hasKnown = false;
    let estimatedRevenue = 0n;
    let gapStatus: MarginCostStatus | null = null;
    let gapRevenue = -1n;
    let hasEstimated = false;

    for (const a of list) {
      const rev = BigInt(a.revenue_minor);
      const items = Number(a.items);
      revenue += rev;
      totalItems += items;
      totalRevenue += rev;
      const slot = (byStatus[a.status] ??= { items: 0, revenue: 0n });
      slot.items += items;
      slot.revenue += rev;

      if (KNOWN.has(a.status) && a.cogs_known_minor !== null) {
        hasKnown = true;
        revenueKnown += BigInt(a.revenue_known_minor ?? '0');
        cogsKnown += BigInt(a.cogs_known_minor);
        if (a.status === 'estimated') {
          hasEstimated = true;
          estimatedRevenue += BigInt(a.revenue_known_minor ?? '0');
        }
      } else {
        itemsWithoutCost += items;
        revenueWithoutCost += rev;
        if (rev > gapRevenue) {
          gapRevenue = rev;
          gapStatus = a.status;
        }
      }
    }

    const costStatus: MarginCostStatus = gapStatus ?? (hasEstimated ? 'estimated' : 'costed');
    const margin = hasKnown ? revenueKnown - cogsKnown : null;
    rows.push({
      groupKey,
      groupLabel: list[0]!.group_label,
      revenueMinor: revenue.toString(),
      revenueWithCostMinor: revenueKnown.toString(),
      cogsNetMinor: hasKnown ? cogsKnown.toString() : null,
      marginMinor: margin === null ? null : margin.toString(),
      marginPctBps:
        margin === null || revenueKnown === 0n
          ? null
          : Number(divRoundHalfUp(margin * 10000n, revenueKnown)),
      costStatus,
      estimatedShareBps:
        revenueKnown === 0n ? 0 : Number(divRoundHalfUp(estimatedRevenue * 10000n, revenueKnown)),
    });
  }

  rows.sort(
    (a, b) => a.groupLabel.localeCompare(b.groupLabel) || a.groupKey.localeCompare(b.groupKey)
  );

  const coverageByStatus: Record<string, { items: number; revenueMinor: string }> = {};
  for (const s of STATUSES) {
    const v = byStatus[s];
    coverageByStatus[s] = { items: v?.items ?? 0, revenueMinor: (v?.revenue ?? 0n).toString() };
  }

  return {
    groupBy: meta.groupBy,
    currency: meta.currency,
    from: meta.from ?? null,
    to: meta.to ?? null,
    rows,
    refunded: { items: refundedItems, revenueMinor: refundedRevenue.toString() },
    coverage: {
      items: totalItems,
      revenueMinor: totalRevenue.toString(),
      byStatus: coverageByStatus,
    },
    coverageWarning:
      itemsWithoutCost === 0
        ? null
        : {
            itemsWithoutCost,
            revenueWithoutCostShareBps:
              totalRevenue === 0n
                ? 0
                : Number(divRoundHalfUp(revenueWithoutCost * 10000n, totalRevenue)),
          },
  };
}

@Injectable()
export class CogsMarginService {
  constructor(@Inject('DRIZZLE_DB') private db: any) {}

  /**
   * Margin from the immutable COGS snapshot (order_item_cogs), not from today's recipe. Revenue is
   * every non-voided item of a closed bill in range; an item with no sale snapshot is `legacy`
   * (sold before the snapshot existed) and never gets a cost. An item with a full-bill reversal leaves
   * revenue; a restocked one also leaves cost (netted), a written_off one keeps its cost (a loss).
   * Every table is read under the caller's tenant.
   */
  async report(filters: {
    tenantId: string;
    locationId: string;
    groupBy: CogsMarginGroupBy;
    from?: string;
    to?: string;
  }): Promise<CogsMarginReport> {
    const { tenantId, locationId, groupBy, from, to } = filters;

    // Whitelisted fragments: the groupBy value never reaches the SQL text.
    const keyExpr = {
      product: sql`coalesce(oi.product_id::text, 'name:' || oi.product_name)`,
      location: sql`o.location_id::text`,
      period: sql`o.business_date`,
      'cash-session': sql`coalesce(s.cash_session_id::text, 'none')`,
    }[groupBy];
    const labelExpr = {
      product: sql`max(oi.product_name)`,
      location: sql`max(loc.name)`,
      period: sql`max(o.business_date)`,
      'cash-session': sql`case when max(s.cash_session_id::text) is null then 'Bez smene' else max(s.cash_session_id::text) end`,
    }[groupBy];

    const dateFrom = from ? sql`and o.business_date >= ${from}` : sql``;
    const dateTo = to ? sql`and o.business_date <= ${to}` : sql``;

    const currencies = await this.db.execute(sql`
      select distinct o.currency from orders o
      where o.tenant_id = ${tenantId} and o.location_id = ${locationId} and o.status = 'closed'
        and o.receipt_kind <> 'training'
        ${dateFrom} ${dateTo}
    `);
    const found = (currencies.rows as Array<{ currency: string }>).map((r) => r.currency);
    if (found.length > 1) {
      throw new BadRequestException('Izveštaj ne meša valute: u opsegu postoji više od jedne.');
    }

    const result = await this.db.execute(sql`
      select
        ${keyExpr} as group_key,
        ${labelExpr} as group_label,
        coalesce(s.cost_status, 'legacy') as status,
        count(*) as items,
        coalesce(sum(oi.line_total_minor) filter (where rv.order_item_id is null), 0)::text as revenue_minor,
        (sum(oi.line_total_minor) filter (where s.cogs_minor is not null and rv.order_item_id is null))::text as revenue_known_minor,
        (sum(s.cogs_minor + case when rv.disposition = 'restocked' then rv.cogs_minor else 0 end)
          filter (where s.cogs_minor is not null))::text as cogs_known_minor,
        coalesce(sum(oi.line_total_minor) filter (where rv.order_item_id is not null), 0)::text as refunded_revenue_minor,
        (count(*) filter (where rv.order_item_id is not null))::int as refunded_items
      from order_items oi
      join orders o on o.id = oi.order_id
      join locations loc on loc.id = o.location_id and loc.tenant_id = o.tenant_id
      left join order_item_cogs s
        on s.order_item_id = oi.id and s.tenant_id = o.tenant_id and s.kind = 'sale'
      left join (
        select order_item_id, sum(cogs_minor) as cogs_minor, max(disposition) as disposition
        from order_item_cogs
        where tenant_id = ${tenantId} and kind = 'reversal'
        group by order_item_id
      ) rv on rv.order_item_id = oi.id
      where o.tenant_id = ${tenantId}
        and o.location_id = ${locationId}
        and o.status = 'closed'
        and o.receipt_kind <> 'training'
        and oi.status <> 'voided'
        ${dateFrom} ${dateTo}
      group by 1, 3
    `);

    const report = buildCogsMarginReport(result.rows as MarginAggRow[], {
      groupBy,
      currency: found[0] ?? 'RSD',
      from,
      to,
    });

    // A refund document smaller than its bill carries no item list, so no cost is reversed for it.
    // It is counted here instead of being silently ignored (spec 3.2).
    const partial = await this.db.execute(sql`
      select count(*)::int as documents, coalesce(sum(f.total_amount_minor), 0)::text as amount_minor
      from fiscal_documents f
      join orders o on o.id = f.order_id and o.tenant_id = f.tenant_id
      where f.tenant_id = ${tenantId}
        and f.location_id = ${locationId}
        and f.transaction_type = 'Refund'
        and f.status = 'succeeded'
        ${dateFrom} ${dateTo}
        and not exists (
          select 1 from order_item_cogs r
          where r.tenant_id = ${tenantId} and r.order_id = o.id and r.kind = 'reversal'
        )
    `);
    const p = (partial.rows as Array<{ documents: number; amount_minor: string }>)[0];
    const partialDocs = Number(p?.documents ?? 0);
    if (partialDocs > 0) {
      report.coverageWarning = {
        itemsWithoutCost: report.coverageWarning?.itemsWithoutCost ?? 0,
        revenueWithoutCostShareBps: report.coverageWarning?.revenueWithoutCostShareBps ?? 0,
        partialRefunds: { documents: partialDocs, amountMinor: p!.amount_minor },
      };
    }

    // Cost of goods that was reversed but written off, not restocked: a real loss, shown apart.
    const writeOff = await this.db.execute(sql`
      select coalesce(-sum(r.cogs_minor), 0)::text as amount_minor
      from order_item_cogs r
      join orders o on o.id = r.order_id and o.tenant_id = r.tenant_id
      where r.tenant_id = ${tenantId}
        and r.location_id = ${locationId}
        and r.kind = 'reversal'
        and r.disposition = 'written_off'
        ${dateFrom} ${dateTo}
    `);
    report.refundWriteOffMinor = String(
      (writeOff.rows as Array<{ amount_minor: string }>)[0]?.amount_minor ?? '0'
    );
    return report;
  }
}
