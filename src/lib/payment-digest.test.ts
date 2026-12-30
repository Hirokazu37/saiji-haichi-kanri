import { describe, expect, it } from "vitest";
import { addDays, buildPaymentDigest, formatPaymentDigest, type DigestEvent, type DigestPayment } from "./payment-digest";

const TODAY = "2026-12-28";
const ev = (id: string, venue: string, start: string, end: string, extra: Partial<DigestEvent> = {}): DigestEvent => ({
  id, venue, store_name: null, start_date: start, end_date: end, is_cash_on_spot: false, ...extra,
});
const pay = (event_id: string, planned_date: string | null, status = "予定", planned_amount: number | null = null): DigestPayment => ({
  event_id, planned_date, planned_amount, status,
});

describe("addDays", () => {
  it("月・年をまたいで計算できる", () => {
    expect(addDays("2026-12-28", -30)).toBe("2026-11-28");
    expect(addDays("2027-01-05", -15)).toBe("2026-12-21");
    expect(addDays("2026-02-28", 1)).toBe("2026-03-01");
  });
});

describe("buildPaymentDigest", () => {
  it("予定日を過ぎた「予定」の入金だけを未入金として拾う", () => {
    const events = [ev("a", "ラクア", "2026-09-17", "2026-09-23", { store_name: "緑井" }), ev("b", "阪急", "2026-12-02", "2026-12-08")];
    const d = buildPaymentDigest(events, [
      pay("a", "2026-10-27", "予定", 632830),
      pay("b", "2027-01-15"),            // まだ先
      pay("b", "2026-12-15", "入金済"),   // 入金済は対象外
    ], new Set(["a", "b"]), TODAY);
    expect(d.overdue).toEqual([{ label: "ラクア 緑井", start_date: "2026-09-17", end_date: "2026-09-23", planned_date: "2026-10-27", planned_amount: 632830 }]);
    expect(d.noPlannedDate).toEqual([]);
    expect(d.noSales).toEqual([]);
  });

  it("予定日が今日ちょうどなら、まだ超過にしない", () => {
    const d = buildPaymentDigest([ev("a", "阪急", "2026-11-01", "2026-11-07")], [pay("a", TODAY)], new Set(["a"]), TODAY);
    expect(d.overdue).toEqual([]);
  });

  it("予定日未設定は終了から30日以上で拾う。現金売上・保留・キャンセルは除く", () => {
    const events = [
      ev("old", "福屋", "2026-10-29", "2026-11-03"),
      ev("recent", "藤崎", "2026-11-28", "2026-12-02"),                       // 終了から26日 → まだ
      ev("cash", "高松駅", "2026-10-18", "2026-10-18", { is_cash_on_spot: true }),
      ev("hold", "京都駅", "2026-11-07", "2026-11-20"),
    ];
    const d = buildPaymentDigest(events, [
      pay("old", null), pay("recent", null), pay("cash", null), pay("hold", null, "保留"),
    ], new Set(["old", "recent", "cash", "hold"]), TODAY);
    expect(d.noPlannedDate.map((l) => l.label)).toEqual(["福屋"]);
  });

  it("売上未入力は終了から15日以上で拾う（現金売上の催事も含む）", () => {
    const events = [
      ev("a", "東武", "2026-10-29", "2026-11-04"),
      ev("cash", "高松駅", "2026-10-18", "2026-10-18", { is_cash_on_spot: true }),
      ev("recent", "近鉄", "2026-12-09", "2026-12-15"),   // 終了から13日 → まだ
      ev("done", "京王", "2026-09-29", "2026-10-04"),
    ];
    const d = buildPaymentDigest(events, [], new Set(["done"]), TODAY);
    expect(d.noSales.map((l) => l.label)).toEqual(["高松駅", "東武"]); // 開始日の古い順
  });
});

describe("formatPaymentDigest", () => {
  it("対象が無ければ null（送らない）", () => {
    expect(formatPaymentDigest({ overdue: [], noPlannedDate: [], noSales: [] }, "https://example.test/payments")).toBeNull();
  });

  it("区分ごとに件数・催事名・依頼文を並べる", () => {
    const text = formatPaymentDigest({
      overdue: [{ label: "ラクア 緑井", start_date: "2026-09-17", end_date: "2026-09-23", planned_date: "2026-10-27", planned_amount: 632830 }],
      noPlannedDate: [],
      noSales: [{ label: "高松駅", start_date: "2026-10-18", end_date: "2026-10-18" }],
    }, "https://example.test/payments");
    expect(text).toBe([
      "💴 入金管理の確認（週1回のお知らせ）",
      "",
      "【入金予定日を過ぎています】1件",
      "・ラクア 緑井（会期 9/17〜9/23）10/27予定 ¥632,830",
      "→ 入金があれば「入金済」に、まだなら先方への確認をお願いします。",
      "",
      "【売上が未入力（終了から15日以上）】1件",
      "・高松駅（会期 10/18）",
      "→ 日別売上の入力をお願いします。",
      "",
      "https://example.test/payments",
    ].join("\n"));
  });

  it("15件を超えた分は「ほか n 件」にまとめる", () => {
    const noSales = Array.from({ length: 18 }, (_, i) => ({ label: `会場${i + 1}`, start_date: "2026-10-01", end_date: "2026-10-07" }));
    const text = formatPaymentDigest({ overdue: [], noPlannedDate: [], noSales }, "u") as string;
    expect(text).toContain("【売上が未入力（終了から15日以上）】18件");
    expect(text).toContain("・会場15（");
    expect(text).not.toContain("・会場16（");
    expect(text).toContain("ほか 3 件");
  });
});
