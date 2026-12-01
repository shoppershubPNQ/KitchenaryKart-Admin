/**
 * Coupon validation — single source of truth shared by:
 *   - the storefront's /api/coupons/validate (read-only preview)
 *   - the backend /api/public/checkout (authoritative, applies discount)
 *
 * Security note: the storefront NEVER computes the discount itself. It
 * calls validate to SHOW the customer a preview, but the binding
 * discount is recomputed here at checkout time before the Razorpay
 * amount is set. A tampered client can't fake a discount.
 *
 * The web repo has a byte-identical copy at web/lib/coupon.ts. Keep
 * them in sync — the logic must match exactly so the preview equals
 * the charged amount.
 */
import { prisma } from '@/lib/db';

export interface CouponValidationResult {
  valid: boolean;
  /** ₹ amount to subtract from the subtotal. 0 when invalid. */
  discountAmount: number;
  /** Customer-facing message — success confirmation or failure reason. */
  message: string;
  coupon: {
    id: number;
    code: string;
    discountType: 'percent' | 'fixed';
    discountValue: number;
  } | null;
}

function fail(message: string): CouponValidationResult {
  return { valid: false, discountAmount: 0, message, coupon: null };
}

/**
 * Round to whole rupees (messages only).
 */
function roundRupees(n: number): number {
  return Math.round(n);
}

/**
 * The discount itself keeps its paise: rounding 10% of ₹1,457.30 (₹145.73) up to
 * ₹146 made every summary and invoice read "Discount (10.02%)" (owner 2026-10-09).
 * The amount charged is still whole rupees — checkout rounds the payable total and
 * the invoice shows the paise as Round Off.
 */
function roundPaise(n: number): number {
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

/**
 * Coupons never discount SPARE PARTS (owner 2026-12-01: "sirf bade products pe
 * lagna chahiye, spare parts pe nahi"). A cart line is a spare part when its
 * listing (the parent product, for a size SKU) is in the SPARE PARTS category
 * or its name starts with "Spare"/"Spares" (waffle plates, fryer baskets etc.
 * sit in HOT EQUIPMENT but are named "Spares for …").
 */
export async function spareSkus(skus: string[]): Promise<Set<string>> {
  const list = [...new Set(skus.filter(Boolean))];
  if (!list.length) return new Set();
  const isSpare = (p: { category: string | null; name: string }) =>
    /spare/i.test(p.category ?? '') || /^\s*spares?\b/i.test(p.name);
  const [products, variants] = await Promise.all([
    prisma.product.findMany({ where: { sku: { in: list } }, select: { sku: true, category: true, name: true } }),
    prisma.productVariant.findMany({
      where: { skuSuffix: { in: list } },
      select: { skuSuffix: true, product: { select: { category: true, name: true } } },
    }),
  ]);
  const out = new Set<string>();
  for (const p of products) if (isSpare(p)) out.add(p.sku);
  for (const v of variants) if (v.skuSuffix && isSpare(v.product)) out.add(v.skuSuffix);
  return out;
}

export async function validateCoupon(opts: {
  code: string;
  subtotal: number;
  customerPhone?: string | null;
  /** Cart lines. When given, spare-part lines are left out of the amount the
   *  coupon works on (discount, minimum order). Checkout always passes them. */
  items?: Array<{ sku: string; lineTotal: number }>;
}): Promise<CouponValidationResult> {
  const code = (opts.code || '').trim().toUpperCase();
  const cartSubtotal = Number(opts.subtotal) || 0;

  if (!code) return fail('Please enter a coupon code.');
  if (cartSubtotal <= 0) return fail('Your cart is empty.');

  // The amount the coupon works on: the cart minus its spare-part lines.
  let subtotal = cartSubtotal;
  let spareExcluded = false;
  if (opts.items?.length) {
    const spares = await spareSkus(opts.items.map((i) => i.sku));
    if (spares.size) {
      const eligible = opts.items
        .filter((i) => !spares.has(i.sku))
        .reduce((s, i) => s + (Number(i.lineTotal) || 0), 0);
      subtotal = Math.min(cartSubtotal, roundPaise(eligible));
      spareExcluded = true;
      if (subtotal <= 0) return fail('Coupon codes do not apply to spare parts.');
    }
  }

  const coupon = await prisma.coupon.findUnique({ where: { code } });
  if (!coupon) return fail('This coupon code is not valid.');
  if (!coupon.isActive) return fail('This coupon is no longer active.');

  const now = new Date();
  if (coupon.startsAt && now < coupon.startsAt) {
    return fail('This coupon is not active yet.');
  }
  if (coupon.expiresAt && now > coupon.expiresAt) {
    return fail('This coupon has expired.');
  }

  const minOrder = coupon.minOrderValue ? Number(coupon.minOrderValue) : 0;
  if (minOrder > 0 && subtotal < minOrder) {
    return fail(
      `Add ₹${roundRupees(minOrder - subtotal).toLocaleString('en-IN')} more to use this coupon (min order ₹${roundRupees(minOrder).toLocaleString('en-IN')}${spareExcluded ? ', spare parts not counted' : ''}).`,
    );
  }

  // Global usage cap.
  if (coupon.usageLimit != null && coupon.usageCount >= coupon.usageLimit) {
    return fail('This coupon has reached its usage limit.');
  }

  // Per-customer cap (matched on phone). Only enforced when we know
  // the phone AND the coupon sets a per-customer limit.
  if (coupon.perCustomerLimit != null && opts.customerPhone) {
    const phone = opts.customerPhone.replace(/\D/g, '');
    if (phone) {
      const usedByCustomer = await prisma.couponRedemption.count({
        where: {
          couponId: coupon.id,
          customerPhone: { contains: phone.slice(-10) },
        },
      });
      if (usedByCustomer >= coupon.perCustomerLimit) {
        return fail('You have already used this coupon.');
      }
    }
  }

  // Compute the discount.
  let discount: number;
  if (coupon.discountType === 'percent') {
    discount = (subtotal * Number(coupon.discountValue)) / 100;
    if (coupon.maxDiscountAmount != null) {
      discount = Math.min(discount, Number(coupon.maxDiscountAmount));
    }
  } else {
    discount = Number(coupon.discountValue);
  }

  // Never discount more than the subtotal (free items, not negative totals).
  discount = roundPaise(Math.min(discount, subtotal));

  if (discount <= 0) return fail('This coupon gives no discount on your cart.');

  const label =
    coupon.discountType === 'percent'
      ? `${Number(coupon.discountValue)}% off`
      : `₹${roundRupees(Number(coupon.discountValue)).toLocaleString('en-IN')} off`;

  return {
    valid: true,
    discountAmount: discount,
    message: `Coupon applied — ${label} (−₹${discount.toLocaleString('en-IN')})${spareExcluded ? ' · not applicable on spare parts' : ''}`,
    coupon: {
      id: coupon.id,
      code: coupon.code,
      discountType: coupon.discountType as 'percent' | 'fixed',
      discountValue: Number(coupon.discountValue),
    },
  };
}
