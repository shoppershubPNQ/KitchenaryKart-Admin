import { NextRequest } from 'next/server';
import { prisma } from '@/lib/db';
import { withAuth } from '@/lib/auth';
import { handleError, ok } from '@/lib/api';

export const GET = withAuth(async (req) => {
  try {
    const url = new URL(req.url);
    const period = (url.searchParams.get('period') || 'month') as 'week' | 'month' | 'year';
    // Whitelisted — these values are interpolated directly into SQL so they MUST come from a fixed set.
    const trunc: 'day' | 'month' = period === 'year' ? 'month' : 'day';
    const intervalDays = period === 'week' ? 14 : period === 'month' ? 60 : 365;

    const sql = `
      SELECT
        DATE_TRUNC('${trunc}', created_at) AS date,
        -- Export orders (shipping_method 'Export…'): the international courier freight is passed to the courier, not a
        -- sale (owner 2026-12-05, Kuwait) — same rule as the dashboard's EXPORT_FREIGHT_WHERE.
        COALESCE(SUM(total_amount - CASE WHEN shipping_method LIKE 'Export%' THEN shipping_cost ELSE 0 END), 0)::float AS revenue,
        COUNT(*)::bigint AS orders
      FROM orders
      WHERE created_at >= NOW() - INTERVAL '${intervalDays} days'
        -- Same rule as PAID_WHERE on the dashboard: only money actually
        -- received. Without it cancelled and never-paid checkouts were
        -- charted as sales (two cancelled ₹1.96L test orders made the
        -- 28 Jul spike; ₹6.4L of the last 60 days was never paid).
        AND payment_status = 'completed'
        AND order_status <> 'cancelled'
        AND replacement_of_id IS NULL -- free replacements are not sales
      GROUP BY DATE_TRUNC('${trunc}', created_at)
      ORDER BY date
    `;
    const rows = await prisma.$queryRawUnsafe<Array<{ date: Date; revenue: number; orders: bigint }>>(sql);

    return ok({
      period,
      data: rows.map(r => ({
        date: r.date,
        revenue: Number(r.revenue || 0),
        orders: Number(r.orders),
      })),
    });
  } catch (e) {
    return handleError(e);
  }
});
