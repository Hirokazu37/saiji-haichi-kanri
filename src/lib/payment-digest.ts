// 入金管理の「週次の確認依頼」メッセージを組み立てる（DB・送信には触らない純粋な処理）。
// 経理担当者に個別で送る用。入金管理アラート（usePaymentAlerts）と同じ考え方で、
//   1. 入金予定日を過ぎても「予定」のままの入金
//   2. 催事が終わって 30 日以上たつのに、入金予定日が未設定のままの入金（現金売上の催事は除く）
//   3. 催事が終わって 15 日以上たつのに、日別売上が未入力の催事
// を催事名つきで並べる。

export type DigestEvent = {
  id: string;
  venue: string;
  store_name: string | null;
  start_date: string;
  end_date: string;
  is_cash_on_spot: boolean | null;
};

export type DigestPayment = {
  event_id: string;
  planned_date: string | null;
  planned_amount: number | null;
  status: string;
};

export type DigestLine = {
  label: string;        // 会場名（店舗名つき）
  start_date: string;
  end_date: string;
  planned_date?: string | null;
  planned_amount?: number | null;
};

export type PaymentDigest = {
  overdue: DigestLine[];        // 1. 予定日超過
  noPlannedDate: DigestLine[];  // 2. 予定日未設定
  noSales: DigestLine[];        // 3. 売上未入力
};

export const NO_DATE_AFTER_DAYS = 30;
export const NO_SALES_AFTER_DAYS = 15;
const MAX_LINES = 15; // 1 区分あたりの表示上限（超えた分は「ほか n 件」）

/** YYYY-MM-DD に日数を足す（負の値で過去）。タイムゾーンに依存しないよう UTC で計算する。 */
export function addDays(ymd: string, days: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

const labelOf = (e: DigestEvent) => `${e.venue}${e.store_name ? ` ${e.store_name}` : ""}`;

export function buildPaymentDigest(
  events: DigestEvent[],
  payments: DigestPayment[],
  eventIdsWithSales: Set<string>,
  today: string,
): PaymentDigest {
  const byEvent = new Map<string, DigestPayment[]>();
  for (const p of payments) {
    const arr = byEvent.get(p.event_id) ?? [];
    arr.push(p);
    byEvent.set(p.event_id, arr);
  }
  const noDateCutoff = addDays(today, -NO_DATE_AFTER_DAYS);
  const noSalesCutoff = addDays(today, -NO_SALES_AFTER_DAYS);

  const digest: PaymentDigest = { overdue: [], noPlannedDate: [], noSales: [] };
  const sorted = [...events].sort((a, b) => a.start_date.localeCompare(b.start_date));
  for (const e of sorted) {
    const base = { label: labelOf(e), start_date: e.start_date, end_date: e.end_date };
    const pending = (byEvent.get(e.id) ?? []).filter((p) => p.status === "予定");

    for (const p of pending) {
      if (p.planned_date && p.planned_date < today) {
        digest.overdue.push({ ...base, planned_date: p.planned_date, planned_amount: p.planned_amount });
      }
    }
    // 現金売上の催事は入金が来ない（売上を入れれば入金済になる）ので、売上未入力の側にだけ出す
    if (!e.is_cash_on_spot && e.end_date <= noDateCutoff && pending.some((p) => !p.planned_date)) {
      digest.noPlannedDate.push(base);
    }
    if (e.end_date <= noSalesCutoff && !eventIdsWithSales.has(e.id)) {
      digest.noSales.push(base);
    }
  }
  digest.overdue.sort((a, b) => (a.planned_date ?? "").localeCompare(b.planned_date ?? ""));
  return digest;
}

const md = (ymd: string) => `${Number(ymd.slice(5, 7))}/${Number(ymd.slice(8, 10))}`;
const period = (l: DigestLine) => (l.start_date === l.end_date ? md(l.start_date) : `${md(l.start_date)}〜${md(l.end_date)}`);

function section(lines: string[], title: string, items: DigestLine[], render: (l: DigestLine) => string, hint: string) {
  if (items.length === 0) return;
  lines.push("", `【${title}】${items.length}件`);
  items.slice(0, MAX_LINES).forEach((l) => lines.push(`・${render(l)}`));
  if (items.length > MAX_LINES) lines.push(`　ほか ${items.length - MAX_LINES} 件`);
  lines.push(`→ ${hint}`);
}

/** 送る本文。対象が1件も無ければ null（＝送らない）。 */
export function formatPaymentDigest(digest: PaymentDigest, pageUrl: string): string | null {
  if (digest.overdue.length + digest.noPlannedDate.length + digest.noSales.length === 0) return null;
  const lines: string[] = ["💴 入金管理の確認（週1回のお知らせ）"];
  section(
    lines, "入金予定日を過ぎています", digest.overdue,
    (l) => `${l.label}（会期 ${period(l)}）${md(l.planned_date as string)}予定${l.planned_amount != null ? ` ¥${l.planned_amount.toLocaleString("ja-JP")}` : ""}`,
    "入金があれば「入金済」に、まだなら先方への確認をお願いします。",
  );
  section(
    lines, `入金予定日が未設定（終了から${NO_DATE_AFTER_DAYS}日以上）`, digest.noPlannedDate,
    (l) => `${l.label}（会期 ${period(l)}）`,
    "入金済の登録か、入金予定日の設定をお願いします。",
  );
  section(
    lines, `売上が未入力（終了から${NO_SALES_AFTER_DAYS}日以上）`, digest.noSales,
    (l) => `${l.label}（会期 ${period(l)}）`,
    "日別売上の入力をお願いします。",
  );
  lines.push("", pageUrl);
  return lines.join("\n");
}
