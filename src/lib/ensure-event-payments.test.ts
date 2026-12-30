import { describe, it, expect } from "vitest";
import {
  buildCashSettlement,
  buildPaymentRowsForEvent,
  cashPendingPayment,
  deterministicPaymentId,
  ensureCutoffDate,
  type EnsureDaily,
  type EnsureEvent,
  type EnsurePayer,
  type EnsureVenue,
} from "./ensure-event-payments";

// 月末締め・翌月15日払い、直取引 80% / 帳合経由 75%
const hankyu: EnsureVenue = {
  id: "vm-hankyu",
  venue_name: "阪急",
  store_name: "うめだ本店",
  closing_day: 0,
  pay_month_offset: 1,
  pay_day: 15,
  default_payer_id: null,
  direct_receive_rate: 80,
  chouai_receive_rate: 75,
};
// 帳合先が既定になっている百貨店
const tokiwa: EnsureVenue = {
  id: "vm-tokiwa",
  venue_name: "トキハ",
  store_name: "わさだ店",
  closing_day: 0,
  pay_month_offset: 1,
  pay_day: 15,
  default_payer_id: "payer-1",
  direct_receive_rate: 80,
  chouai_receive_rate: 75,
};
const payers: EnsurePayer[] = [
  { id: "payer-1", name: "帳合A", closing_day: 20, pay_month_offset: 2, pay_day: 10 },
];
const venues = [hankyu, tokiwa];

const ev = (over: Partial<EnsureEvent>): EnsureEvent => ({
  id: "ev-1",
  venue: "阪急",
  store_name: "うめだ本店",
  start_date: "2026-10-08",
  end_date: "2026-10-13",
  payer_master_id: null,
  force_direct: false,
  is_cash_on_spot: false,
  ...over,
});
const day = (date: string, amount: number, over: Partial<EnsureDaily> = {}): EnsureDaily => ({
  date,
  amount,
  paypay_amount: null,
  tax_type: "excluded",
  tax_rate: 0.08,
  ...over,
});

describe("buildPaymentRowsForEvent", () => {
  it("直取引: 税抜売上 × 入金率で予定額、サイクルから予定日を出す", () => {
    const rows = buildPaymentRowsForEvent(ev({}), venues, payers, [day("2026-10-08", 100000), day("2026-10-09", 100000)]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event_id: "ev-1",
      venue_master_id: "vm-hankyu",
      payer_master_id: null,
      planned_date: "2026-11-15",
      planned_amount: 160000,
      planned_tax_type: "excluded",
      status: "予定",
      method: "transfer",
      applied_rate: 80,
      installment_no: 1,
      installment_total: 1,
      period_start_date: null,
      period_end_date: null,
    });
  });

  it("売上が未入力なら予定額は空のまま（行だけ作る）", () => {
    const rows = buildPaymentRowsForEvent(ev({}), venues, payers, []);
    expect(rows).toHaveLength(1);
    expect(rows[0].planned_amount).toBeNull();
    expect(rows[0].planned_date).toBe("2026-11-15");
    expect(rows[0].applied_rate).toBe(80);
  });

  it("税込で入力された売上は税抜に直し、PayPay分も売上に含める", () => {
    // (86,400 + 21,600) = 税込 108,000 → 税抜 100,000 → 80% = 80,000
    const rows = buildPaymentRowsForEvent(ev({}), venues, payers, [
      day("2026-10-08", 86400, { paypay_amount: 21600, tax_type: "included" }),
    ]);
    expect(rows[0].planned_amount).toBe(80000);
  });

  it("締日をまたぐ催事は期間ごとに分け、それぞれの期間の売上で金額を出す", () => {
    const rows = buildPaymentRowsForEvent(
      ev({ start_date: "2026-09-29", end_date: "2026-10-04" }),
      venues,
      payers,
      [day("2026-09-29", 100000), day("2026-09-30", 50000), day("2026-10-01", 200000), day("2026-10-04", 100000)],
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      installment_no: 1, installment_total: 2,
      period_start_date: "2026-09-29", period_end_date: "2026-09-30",
      planned_date: "2026-10-15", planned_amount: 120000,
    });
    expect(rows[1]).toMatchObject({
      installment_no: 2, installment_total: 2,
      period_start_date: "2026-10-01", period_end_date: "2026-10-04",
      planned_date: "2026-11-15", planned_amount: 240000,
    });
  });

  it("百貨店の既定が帳合先なら、帳合先のサイクルと帳合用の入金率を使う", () => {
    const rows = buildPaymentRowsForEvent(
      ev({ venue: "トキハ", store_name: "わさだ店", start_date: "2026-10-09", end_date: "2026-10-15" }),
      venues,
      payers,
      [day("2026-10-09", 100000)],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      venue_master_id: null,
      payer_master_id: "payer-1",
      applied_rate: 75,
      planned_amount: 75000,
      planned_date: "2026-12-10", // 10/15終了 → 10/20締め → 翌々月10日
    });
  });

  it("催事で「直取引」を指定していれば、既定の帳合先を使わない", () => {
    const rows = buildPaymentRowsForEvent(
      ev({ venue: "トキハ", store_name: "わさだ店", force_direct: true }),
      venues,
      payers,
      [day("2026-10-08", 100000)],
    );
    expect(rows[0]).toMatchObject({ venue_master_id: "vm-tokiwa", payer_master_id: null, applied_rate: 80, planned_amount: 80000 });
  });

  it("百貨店マスターに無い催事は、入金元・予定日・金額が空の行を1件だけ作る", () => {
    const rows = buildPaymentRowsForEvent(
      ev({ venue: "マスターズ陸上", store_name: "ニンジニアスタジアム", start_date: "2026-10-10", end_date: "2026-10-12" }),
      venues,
      payers,
      [day("2026-10-10", 100000)],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      venue_master_id: null,
      payer_master_id: null,
      planned_date: null,
      planned_amount: null,
      applied_rate: null,
      status: "予定",
      installment_total: 1,
    });
  });

  it("店舗名なしの催事は、店舗名なしのマスターにだけ一致する", () => {
    const rows = buildPaymentRowsForEvent(ev({ store_name: null }), venues, payers, []);
    expect(rows[0].venue_master_id).toBeNull();
  });

  it("現金持ち帰りで売上入力済みなら、税込総額を入金済みとして作る", () => {
    const rows = buildPaymentRowsForEvent(ev({ is_cash_on_spot: true }), venues, payers, [
      day("2026-10-08", 100000), // 税抜 → 税込 108,000
      day("2026-10-09", 54000, { tax_type: "included" }),
    ]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      method: "cash",
      status: "入金済",
      planned_tax_type: "included",
      planned_amount: 162000,
      actual_amount: 162000,
      planned_date: "2026-10-13",
      actual_date: "2026-10-13",
      applied_rate: 100,
    });
  });
});

describe("deterministicPaymentId", () => {
  const E = "e9ad394c-cceb-4ae1-a2f0-4233b3836575";
  it("同じ催事・同じ回なら毎回同じ UUID になる（二重登録防止の要）", async () => {
    const a = await deterministicPaymentId(E, 1);
    const b = await deterministicPaymentId(E, 1);
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });
  it("回が違う・催事が違うと別の UUID になる", async () => {
    const a = await deterministicPaymentId(E, 1);
    expect(await deterministicPaymentId(E, 2)).not.toBe(a);
    expect(await deterministicPaymentId("4853ed3a-c007-4d6e-8d0a-439ac39cd069", 1)).not.toBe(a);
  });
});

describe("ensureCutoffDate", () => {
  it("今日から183日前の日付（これより前に終わった催事は対象外）", () => {
    expect(ensureCutoffDate(new Date(2026, 11, 18))).toBe("2026-06-18");
  });
});

describe("現金売上の催事を入金済にそろえる", () => {
  const day = (date: string, amount: number, extra: Partial<EnsureDaily> = {}): EnsureDaily => ({
    date, amount, paypay_amount: 0, tax_type: "included", tax_rate: 0.08, ...extra,
  });
  const cashEvent = { end_date: "2026-11-08", is_cash_on_spot: true };

  it("売上総額（税込）を会期最終日に現金で受領した扱いにする", () => {
    expect(buildCashSettlement(cashEvent, [day("2026-11-07", 600000), day("2026-11-08", 540000)])).toEqual({
      method: "cash",
      status: "入金済",
      planned_date: "2026-11-08",
      planned_amount: 1140000,
      planned_tax_type: "included",
      actual_date: "2026-11-08",
      actual_amount: 1140000,
      applied_rate: 100,
    });
  });

  it("PayPay分と税抜入力も税込の総額に含める", () => {
    const r = buildCashSettlement(cashEvent, [
      day("2026-11-07", 100000, { paypay_amount: 20000 }),
      day("2026-11-08", 100000, { tax_type: "excluded" }),
    ]);
    expect(r?.actual_amount).toBe(120000 + 108000);
  });

  it("現金売上でない・売上未入力・合計0なら何もしない", () => {
    expect(buildCashSettlement({ end_date: "2026-11-08", is_cash_on_spot: false }, [day("2026-11-07", 1000)])).toBeNull();
    expect(buildCashSettlement(cashEvent, [])).toBeNull();
    expect(buildCashSettlement(cashEvent, [day("2026-11-07", 0)])).toBeNull();
  });

  const ev = (is_cash_on_spot: boolean, payments: { id: string; status: string }[]) => ({
    id: "e1", venue: "代々木公園", store_name: "渋谷区", start_date: "2026-11-07", end_date: "2026-11-08",
    payer_master_id: null, force_direct: false, is_cash_on_spot, event_payments: payments,
  });

  it("自動で入金済にするのは、現金売上でレコードが1件・「予定」のときだけ", () => {
    expect(cashPendingPayment(ev(true, [{ id: "p1", status: "予定" }]))).toEqual({ id: "p1", status: "予定" });
    // 現金売上でない
    expect(cashPendingPayment(ev(false, [{ id: "p1", status: "予定" }]))).toBeNull();
    // 人が付けた状態は触らない
    expect(cashPendingPayment(ev(true, [{ id: "p1", status: "入金済" }]))).toBeNull();
    expect(cashPendingPayment(ev(true, [{ id: "p1", status: "保留" }]))).toBeNull();
    expect(cashPendingPayment(ev(true, [{ id: "p1", status: "キャンセル" }]))).toBeNull();
    // 複数行・0行は対象外
    expect(cashPendingPayment(ev(true, [{ id: "p1", status: "予定" }, { id: "p2", status: "予定" }]))).toBeNull();
    expect(cashPendingPayment(ev(true, []))).toBeNull();
  });
});
