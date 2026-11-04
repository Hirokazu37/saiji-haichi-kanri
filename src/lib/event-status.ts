// 催事の日付・期限・ステータスに関する純粋関数。
// 画面コンポーネントから切り出してユニットテスト可能にしたもの。
import { getJapaneseHolidays } from "./holidays";

/** YYYY-MM-DD 同士の日数差（to - from）。負なら from が後。 */
export function diffDays(fromYmd: string, toYmd: string): number {
  const a = new Date(fromYmd + "T00:00:00").getTime();
  const b = new Date(toYmd + "T00:00:00").getTime();
  return Math.round((b - a) / 86400000);
}

/** YYYY-MM-DD に n 日加算（n は負も可）。 */
export function addDays(ymd: string, n: number): string {
  const d = new Date(ymd + "T00:00:00");
  d.setDate(d.getDate() + n);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${dd}`;
}

/** DMの投函期限：会期開始の何「配達日」前までに投函するか（既定5配達日前）。
 *  はがき（普通郵便）は土日祝に配達されないため、暦日ではなく配達日で数える。
 *  祝日のない週は従来の「7日前」と同じ日になり、連休を挟む週だけ自動で前倒しになる。
 *  配達日数の前提（宇和島発）: 中国・四国・関西1日／その他2日／北海道・沖縄3日。
 *  5配達日前なら最も遠い地域でも会期の2配達日前までに届く。 */
export const DM_MAIL_LEAD_DELIVERY_DAYS = 5;

const holidayCache = new Map<number, Map<string, string>>();

/** 普通郵便の配達がある日か（土日・祝日・1/2 は配達なし）。 */
export function isDeliveryDay(ymd: string): boolean {
  const dow = new Date(ymd + "T00:00:00").getDay();
  if (dow === 0 || dow === 6) return false;
  if (ymd.slice(5) === "01-02") return false; // 年始の配達休止日
  const year = Number(ymd.slice(0, 4));
  let holidays = holidayCache.get(year);
  if (!holidays) {
    holidays = getJapaneseHolidays(year);
    holidayCache.set(year, holidays);
  }
  return !holidays.has(ymd);
}

/** 投函期限の日付（会期開始の lead 配達日前。必ず平日になる）。 */
export function mailDeadline(startDate: string, lead = DM_MAIL_LEAD_DELIVERY_DAYS): string {
  let d = startDate;
  for (let n = lead; n > 0; ) {
    d = addDays(d, -1);
    if (isDeliveryDay(d)) n--;
  }
  return d;
}

/** 投函期限まであと何日（暦日。負＝超過）。 */
export function daysToMailDeadline(today: string, startDate: string, lead = DM_MAIL_LEAD_DELIVERY_DAYS): number {
  return diffDays(today, mailDeadline(startDate, lead));
}

/** 投函待ち：印刷済みだが未投函で、会期がまだ終わっていない（end_date≧今日）。 */
export function isAwaitingMail(dmStatus: string | null, endDate: string, today: string): boolean {
  return dmStatus === "印刷済み" && endDate >= today;
}

/** 終了済み（履歴側に回す）：ステータスが「終了」か、会期末が今日より前。 */
export function isPastEvent(status: string, endDate: string, today: string): boolean {
  return status === "終了" || endDate < today;
}

/** 出店申込書の「要対応」：未提出かつ終了でなく、会期開始まで0〜14日。 */
export function isApplicationUrgent(p: {
  submitted: boolean;
  status: string;
  startDate: string;
  endDate: string;
  today: string;
}): boolean {
  if (p.submitted || p.status === "終了") return false;
  if (p.endDate < p.today) return false;
  const ds = diffDays(p.today, p.startDate);
  return ds >= 0 && ds <= 14;
}
