// 入金管理の「週次の確認依頼」を LINE WORKS で経理担当者へ個別に送る（サーバー専用）。
// 本文の組み立ては payment-digest.ts。ここは DB の読み込み・送信・実行ログだけを受け持つ。
//
// 宛先: 環境変数 LINEWORKS_PAYMENT_USER_ID（経理担当者の LINE WORKS ID）。未設定の間は送らない。
// 実行ログ: ai_reports(kind=lineworks_payment_digest) に 1 日 1 行。同じ日に 2 回は送らない。
import type { SupabaseClient } from "@supabase/supabase-js";
import { fetchAllRows } from "@/lib/supabase/fetch-all";
import { sendText } from "@/lib/lineworks";
import {
  addDays, buildPaymentDigest, formatPaymentDigest,
  type DigestEvent, type DigestPayment, type PaymentDigest,
} from "@/lib/payment-digest";

const PAYMENTS_URL = "https://events.yasuokakamaboko.co.jp/payments";
const WINDOW_DAYS = 183; // 開始日がこの日数以内の催事だけを見る（入金管理アラートと同じ半年）
const LOG_KIND = "lineworks_payment_digest";

export const paymentDigestUserId = () => (process.env.LINEWORKS_PAYMENT_USER_ID || "").trim();

export type DigestCounts = { overdue: number; noPlannedDate: number; noSales: number };
export type DigestPreview = { text: string | null; counts: DigestCounts };

const countsOf = (d: PaymentDigest): DigestCounts => ({
  overdue: d.overdue.length, noPlannedDate: d.noPlannedDate.length, noSales: d.noSales.length,
});

/** 現在のデータから本文を組み立てる（送らない）。text が null なら対象なし。 */
export async function loadPaymentDigest(sb: SupabaseClient, today: string): Promise<DigestPreview> {
  const since = addDays(today, -WINDOW_DAYS);
  const [evRes, payRes, dailyRes] = await Promise.all([
    fetchAllRows<DigestEvent>((from, to) =>
      sb.from("events")
        .select("id, venue, store_name, start_date, end_date, is_cash_on_spot")
        .gte("start_date", since)
        .lte("start_date", today)
        .order("start_date").order("id")
        .range(from, to)),
    fetchAllRows<DigestPayment>((from, to) =>
      sb.from("event_payments")
        .select("event_id, planned_date, planned_amount, status")
        .order("id")
        .range(from, to)),
    fetchAllRows<{ event_id: string }>((from, to) =>
      sb.from("event_daily_revenue")
        .select("event_id")
        .gte("date", since)
        .order("id")
        .range(from, to)),
  ]);
  const err = evRes.error || payRes.error || dailyRes.error;
  if (err) throw new Error(`データの取得に失敗: ${err.message}`);

  const eventIds = new Set(evRes.data.map((e) => e.id));
  const digest = buildPaymentDigest(
    evRes.data,
    payRes.data.filter((p) => eventIds.has(p.event_id)),
    new Set(dailyRes.data.map((d) => d.event_id)),
    today,
  );
  return { text: formatPaymentDigest(digest, PAYMENTS_URL), counts: countsOf(digest) };
}

export type DigestRun = {
  at: string;                              // 実行時刻(JST)
  by: "vercel-cron" | "manual";
  result: "sent" | "none" | "no-target" | "already" | "error";
  counts?: DigestCounts;
  error?: string;
};

const nowJst = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 19).replace("T", " ");

async function readLog(sb: SupabaseClient, today: string): Promise<{ id: string | null; runs: DigestRun[] }> {
  try {
    const { data } = await sb.from("ai_reports").select("id, content")
      .eq("kind", LOG_KIND).eq("title", `digest ${today}`)
      .order("created_at", { ascending: false }).limit(1);
    const row = data?.[0] as { id: string; content: string } | undefined;
    if (!row) return { id: null, runs: [] };
    return { id: row.id, runs: (JSON.parse(row.content) as { runs?: DigestRun[] }).runs || [] };
  } catch {
    return { id: null, runs: [] };
  }
}

async function writeLog(sb: SupabaseClient, today: string, log: { id: string | null; runs: DigestRun[] }, run: DigestRun) {
  try {
    const content = JSON.stringify({ date: today, runs: [...log.runs, run].slice(-20) });
    if (log.id) await sb.from("ai_reports").update({ content }).eq("id", log.id);
    else await sb.from("ai_reports").insert({ kind: LOG_KIND, title: `digest ${today}`, content });
  } catch { /* ログ失敗で送信結果は変えない */ }
}

/**
 * 確認依頼を送る。例外は投げず、結果を返す（実行ログにも残す）。
 * once=true（定期実行）のときは、同じ日にすでに送っていれば送らない。
 */
export async function sendPaymentDigest(
  sb: SupabaseClient,
  today: string,
  opts: { by: DigestRun["by"]; once: boolean },
): Promise<DigestRun> {
  const log = await readLog(sb, today);
  const finish = async (r: Omit<DigestRun, "at" | "by">): Promise<DigestRun> => {
    const run: DigestRun = { at: nowJst(), by: opts.by, ...r };
    await writeLog(sb, today, log, run);
    return run;
  };
  if (opts.once && log.runs.some((r) => r.result === "sent")) {
    return { at: nowJst(), by: opts.by, result: "already" }; // 連打されてもログを増やさない
  }
  const userId = paymentDigestUserId();
  if (!userId) return finish({ result: "no-target", error: "宛先(LINEWORKS_PAYMENT_USER_ID)が未設定です" });
  try {
    const { text, counts } = await loadPaymentDigest(sb, today);
    if (!text) return finish({ result: "none", counts });
    await sendText({ userId }, text);
    return finish({ result: "sent", counts });
  } catch (e) {
    return finish({ result: "error", error: (e instanceof Error ? e.message : String(e)).slice(0, 500) });
  }
}

/** 直近の実行ログ（新しい日付順）。 */
export async function recentDigestLogs(sb: SupabaseClient, days = 8): Promise<unknown[]> {
  const { data } = await sb.from("ai_reports").select("title, content")
    .eq("kind", LOG_KIND).order("title", { ascending: false }).limit(days);
  return (data ?? []).map((r) => {
    try { return JSON.parse((r as { content: string }).content); } catch { return { date: (r as { title: string }).title, runs: [] }; }
  });
}
