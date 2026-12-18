// 入金レコード（event_payments）が1件も無い催事に、マスター設定から自動で作成する。
//
// なぜ必要か:
//   event_payments は RLS により「編集権限 + 経理閲覧権限」の両方を持つ人しか作れない。
//   催事の登録や売上入力を、経理閲覧権限の無い催事担当者が行うと、その場の自動作成は
//   黙って失敗（または素通り）し、入金管理のカレンダーに催事が出てこなかった。
//   そこで経理閲覧権限のある人がアプリを開いたときに、足りない分をここで補う。
//
// 作り方は scripts/backfill-event-payments.mjs と split-straddling-payments.mjs に合わせる:
//   - 入金元・サイクル・入金率は resolvePaymentSource で解決
//   - 締日をまたぐ催事は computePaymentSplits で 1回目/2回目… に分ける
//   - 百貨店マスターに無い催事は、入金元・予定日・金額が空の行だけ作る（後から手で設定）

import type { SupabaseClient } from "@supabase/supabase-js";
import { computePaymentSplits, computePlannedPaymentDate, resolvePaymentSource } from "./payment-cycle";

export type EnsureEvent = {
  id: string;
  venue: string;
  store_name: string | null;
  start_date: string;
  end_date: string;
  payer_master_id: string | null;
  force_direct: boolean | null;
  is_cash_on_spot: boolean | null;
};

export type EnsureVenue = {
  id: string;
  venue_name: string;
  store_name: string | null;
  closing_day: number | null;
  pay_month_offset: number | null;
  pay_day: number | null;
  default_payer_id: string | null;
  direct_receive_rate: number | null;
  chouai_receive_rate: number | null;
};

export type EnsurePayer = {
  id: string;
  name: string;
  closing_day: number | null;
  pay_month_offset: number | null;
  pay_day: number | null;
};

export type EnsureDaily = {
  date: string;
  amount: number;
  paypay_amount: number | null;
  tax_type: "excluded" | "included";
  tax_rate: number | null;
};

export type NewPaymentRow = {
  event_id: string;
  venue_master_id: string | null;
  payer_master_id: string | null;
  planned_date: string | null;
  planned_amount: number | null;
  planned_tax_type: "excluded" | "included";
  actual_date: string | null;
  actual_amount: number | null;
  method: "transfer" | "cash";
  status: "予定" | "入金済";
  applied_rate: number | null;
  period_start_date: string | null;
  period_end_date: string | null;
  installment_no: number;
  installment_total: number;
};

const DEFAULT_TAX_RATE = 0.08;

// 総売上 = 現金分(amount) + PayPay分(paypay_amount)
const grossOf = (d: EnsureDaily) => d.amount + (d.paypay_amount ?? 0);
const excludedOf = (d: EnsureDaily) =>
  d.tax_type === "excluded" ? grossOf(d) : Math.round(grossOf(d) / (1 + (d.tax_rate ?? DEFAULT_TAX_RATE)));
const includedOf = (d: EnsureDaily) =>
  d.tax_type === "excluded" ? Math.round(grossOf(d) * (1 + (d.tax_rate ?? DEFAULT_TAX_RATE))) : grossOf(d);

/** 催事1件ぶんの入金レコード（締日またぎなら複数行）を組み立てる。DBには触らない。 */
export function buildPaymentRowsForEvent(
  event: EnsureEvent,
  venues: EnsureVenue[],
  payers: EnsurePayer[],
  daily: EnsureDaily[],
): NewPaymentRow[] {
  const vm = venues.find(
    (v) => v.venue_name === event.venue && (v.store_name ?? "") === (event.store_name ?? ""),
  ) ?? null;

  // 現金持ち帰りで売上が入っている催事: 売上総額（税込）を受領済みとして記録する
  // （催事詳細の保存時と同じ扱い）
  if (event.is_cash_on_spot && daily.length > 0) {
    const included = daily.reduce((s, d) => s + includedOf(d), 0);
    return [{
      event_id: event.id,
      venue_master_id: vm?.id ?? null,
      payer_master_id: null,
      planned_date: event.end_date,
      planned_amount: included,
      planned_tax_type: "included",
      actual_date: event.end_date,
      actual_amount: included,
      method: "cash",
      status: "入金済",
      applied_rate: 100,
      period_start_date: null,
      period_end_date: null,
      installment_no: 1,
      installment_total: 1,
    }];
  }

  const resolved = resolvePaymentSource(
    { payer_master_id: event.payer_master_id, force_direct: !!event.force_direct },
    vm,
    payers,
  );
  const rate = resolved.appliedRate;

  let splits = computePaymentSplits(event.start_date, event.end_date, resolved.cycle);
  if (splits.length === 0) {
    // 日付が不正（開始 > 終了など）でも、行だけは作って入金管理に出す
    splits = [{
      periodStart: event.start_date,
      periodEnd: event.end_date,
      closingDate: event.end_date,
      plannedDate: computePlannedPaymentDate(event.end_date, resolved.cycle),
    }];
  }
  const total = splits.length;

  return splits.map((s, i) => {
    // 分割なしなら全日分、分割ありならその期間の日別売上だけを集計
    const target = total === 1 ? daily : daily.filter((d) => d.date >= s.periodStart && d.date <= s.periodEnd);
    const sales = target.reduce((sum, d) => sum + excludedOf(d), 0);
    return {
      event_id: event.id,
      venue_master_id: resolved.venueMasterId,
      payer_master_id: resolved.payerMasterId,
      planned_date: s.plannedDate,
      planned_amount: rate != null && sales > 0 ? Math.round((sales * rate) / 100) : null,
      planned_tax_type: "excluded",
      actual_date: null,
      actual_amount: null,
      method: "transfer",
      status: "予定",
      applied_rate: rate,
      period_start_date: total > 1 ? s.periodStart : null,
      period_end_date: total > 1 ? s.periodEnd : null,
      installment_no: i + 1,
      installment_total: total,
    };
  });
}

/**
 * 自動作成する行の id を「催事ID + 回数」から決め打ちで作る。
 * 同じ催事に対して2つの画面・2人が同時に自動作成を走らせても、
 * 同じ id になるので主キー重複として弾かれ、二重登録にならない。
 */
export async function deterministicPaymentId(eventId: string, installmentNo: number): Promise<string> {
  const bytes = new TextEncoder().encode(`event-payment-auto:${eventId}:${installmentNo}`);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).slice(0, 16);
  hash[6] = (hash[6] & 0x0f) | 0x80; // version 8（RFC 9562 の独自生成）
  hash[8] = (hash[8] & 0x3f) | 0x80; // variant
  const hex = Array.from(hash, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** 対象にする催事: 終了日がこの日数以内（〜未来すべて）。それより古い催事は触らない。 */
export const ENSURE_LOOKBACK_DAYS = 183;

export function ensureCutoffDate(today: Date = new Date()): string {
  const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - ENSURE_LOOKBACK_DAYS);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export type EnsureResult = {
  /** 今回レコードを作成した催事ID */
  createdEventIds: string[];
  error?: string;
};

type EventWithPayments = EnsureEvent & { event_payments: { id: string }[] | null };

async function run(supabase: SupabaseClient): Promise<EnsureResult> {
  // 1. 直近〜未来の催事と、その入金レコードの有無
  const { data: evData, error: evErr } = await supabase
    .from("events")
    .select("id, venue, store_name, start_date, end_date, payer_master_id, force_direct, is_cash_on_spot, event_payments(id)")
    .gte("end_date", ensureCutoffDate())
    .order("start_date")
    .limit(1000);
  if (evErr) return { createdEventIds: [], error: evErr.message };

  const missing = ((evData ?? []) as unknown as EventWithPayments[]).filter(
    (e) => (e.event_payments ?? []).length === 0,
  );
  if (missing.length === 0) return { createdEventIds: [] };

  // 2. マスターと日別売上（足りない催事の分だけ）
  const venueNames = Array.from(new Set(missing.map((e) => e.venue)));
  const [vmRes, pyRes] = await Promise.all([
    supabase
      .from("venue_master")
      .select("id, venue_name, store_name, closing_day, pay_month_offset, pay_day, default_payer_id, direct_receive_rate, chouai_receive_rate")
      .in("venue_name", venueNames),
    supabase
      .from("payer_master")
      .select("id, name, closing_day, pay_month_offset, pay_day")
      .eq("is_active", true),
  ]);
  if (vmRes.error) return { createdEventIds: [], error: vmRes.error.message };
  if (pyRes.error) return { createdEventIds: [], error: pyRes.error.message };
  const venues = (vmRes.data ?? []) as EnsureVenue[];
  const payers = (pyRes.data ?? []) as EnsurePayer[];

  const dailyByEvent = new Map<string, EnsureDaily[]>();
  const CHUNK = 40; // 40催事 × 会期十数日 なら1回の取得上限(1000行)に収まる
  for (let i = 0; i < missing.length; i += CHUNK) {
    const ids = missing.slice(i, i + CHUNK).map((e) => e.id);
    const { data, error } = await supabase
      .from("event_daily_revenue")
      .select("event_id, date, amount, paypay_amount, tax_type, tax_rate")
      .in("event_id", ids)
      .limit(1000);
    if (error) return { createdEventIds: [], error: error.message };
    for (const d of (data ?? []) as (EnsureDaily & { event_id: string })[]) {
      const arr = dailyByEvent.get(d.event_id) ?? [];
      arr.push(d);
      dailyByEvent.set(d.event_id, arr);
    }
  }

  // 3. 行を組み立てて、決め打ち id で登録（重複は無視）
  const rows: (NewPaymentRow & { id: string })[] = [];
  for (const e of missing) {
    for (const r of buildPaymentRowsForEvent(e, venues, payers, dailyByEvent.get(e.id) ?? [])) {
      rows.push({ id: await deterministicPaymentId(e.id, r.installment_no), ...r });
    }
  }
  const { data: inserted, error: insErr } = await supabase
    .from("event_payments")
    .upsert(rows, { onConflict: "id", ignoreDuplicates: true })
    .select("event_id");
  if (insErr) return { createdEventIds: [], error: insErr.message };

  const createdEventIds = Array.from(new Set(((inserted ?? []) as { event_id: string }[]).map((r) => r.event_id)));
  if (createdEventIds.length > 0) {
    console.log(`[ensure-event-payments] 入金レコードが無かった催事 ${createdEventIds.length} 件に自動作成しました`);
  }
  return { createdEventIds };
}

// 同じ画面内でサイドバー・アラート・入金管理ページが同時に呼んでも1回だけ実行する。
// 直近の結果は少しの間だけ使い回し、開きっぱなしのタブでも時間がたてば再チェックする。
const REUSE_MS = 60 * 1000;
let lastRun: { promise: Promise<EnsureResult>; finishedAt: number | null } | null = null;

/**
 * 入金レコードが無い催事に自動作成する。
 * 呼び出し側で「編集権限 + 経理閲覧権限」がある場合だけ呼ぶこと（無い人が呼んでも RLS で弾かれるだけ）。
 * 失敗しても例外は投げず、error に理由を入れて返す。
 */
export function ensureEventPayments(supabase: SupabaseClient): Promise<EnsureResult> {
  const now = Date.now();
  if (lastRun && (lastRun.finishedAt == null || now - lastRun.finishedAt < REUSE_MS)) {
    return lastRun.promise;
  }
  const entry: { promise: Promise<EnsureResult>; finishedAt: number | null } = {
    finishedAt: null,
    promise: run(supabase)
      .catch((err): EnsureResult => ({ createdEventIds: [], error: String(err) }))
      .then((res) => {
        if (res.error) console.error("[ensure-event-payments] error:", res.error);
        entry.finishedAt = Date.now();
        return res;
      }),
  };
  lastRun = entry;
  return entry.promise;
}
