/**
 * 入金額から売上の「目安」を逆算する。
 *
 * 百貨店などからの入金は おおむね「税抜売上 × 掛率 × 1.08」＝「税込売上 × 掛率」なので、
 *   税込売上の目安 = 入金額 ÷ 掛率
 * で逆算できる。ただし手数料・経費の差し引きや、まとめ振込、掛率の登録違いなどで
 * 実際の売上とは数％〜それ以上ずれることがある（過去データでは 4 割強が 5% 超のずれ）。
 * あくまで目安であり、売上実績として集計には使わないこと。
 */

/** 逆算した概算を events.revenue に入れた催事の目印（備考 notes に書く）。売上分析で「概算」と表示する */
export const ESTIMATE_NOTE_TAG = "【売上概算】";

export type EstimatePayment = {
  actual_amount: number | null;
  applied_rate: number | null;
  status: string;
};

export type SalesEstimate = {
  /** 入金済の合計 */
  paid: number;
  /** 税込売上の目安（1,000 円単位に丸め）。掛率が無い・不自然な場合は null */
  estimatedIncluded: number | null;
  /** まだ入金されていない回が残っている（＝目安は入金済の分だけ） */
  partial: boolean;
};

// 掛率は「当社の取り分(%)」で入っている前提。10 や 20 のような値は先方の歩率を
// 入れてしまっている可能性が高く、逆算すると桁違いの数字になるので目安を出さない。
const MIN_RATE = 50;
const MAX_RATE = 100;

export function estimateSalesFromPayments(payments: EstimatePayment[]): SalesEstimate | null {
  const paidRows = payments.filter((p) => p.status === "入金済" && (p.actual_amount ?? 0) > 0);
  if (paidRows.length === 0) return null;

  let paid = 0;
  let est: number | null = 0;
  for (const p of paidRows) {
    const amount = p.actual_amount as number;
    paid += amount;
    const rate = p.applied_rate;
    if (est == null || rate == null || rate < MIN_RATE || rate > MAX_RATE) {
      est = null;
    } else {
      est += amount / (rate / 100);
    }
  }
  return {
    paid,
    estimatedIncluded: est == null ? null : Math.round(est / 1000) * 1000,
    partial: payments.some((p) => p.status === "予定" || p.status === "保留"),
  };
}
