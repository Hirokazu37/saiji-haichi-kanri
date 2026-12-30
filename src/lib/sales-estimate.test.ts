import { describe, expect, it } from "vitest";
import { estimateSalesFromPayments } from "./sales-estimate";

describe("estimateSalesFromPayments", () => {
  it("入金額 ÷ 掛率 で税込売上の目安を出す（1,000円単位）", () => {
    const r = estimateSalesFromPayments([{ actual_amount: 2725060, applied_rate: 80, status: "入金済" }]);
    expect(r).toEqual({ paid: 2725060, estimatedIncluded: 3406000, partial: false });
  });

  it("入金済が無ければ null", () => {
    expect(estimateSalesFromPayments([])).toBeNull();
    expect(estimateSalesFromPayments([{ actual_amount: null, applied_rate: 80, status: "予定" }])).toBeNull();
    expect(estimateSalesFromPayments([{ actual_amount: 0, applied_rate: 80, status: "入金済" }])).toBeNull();
  });

  it("未入金の回が残っていれば partial（目安は入金済の分だけ）", () => {
    const r = estimateSalesFromPayments([
      { actual_amount: 1812191, applied_rate: 82, status: "入金済" },
      { actual_amount: null, applied_rate: 82, status: "予定" },
    ]);
    expect(r).toEqual({ paid: 1812191, estimatedIncluded: 2210000, partial: true });
  });

  it("複数回の入金は合算する", () => {
    const r = estimateSalesFromPayments([
      { actual_amount: 800000, applied_rate: 80, status: "入金済" },
      { actual_amount: 400000, applied_rate: 80, status: "入金済" },
    ]);
    expect(r).toEqual({ paid: 1200000, estimatedIncluded: 1500000, partial: false });
  });

  it("掛率が無い・不自然（50未満/100超）なら入金額だけ返し、目安は出さない", () => {
    expect(estimateSalesFromPayments([{ actual_amount: 500000, applied_rate: null, status: "入金済" }]))
      .toEqual({ paid: 500000, estimatedIncluded: null, partial: false });
    expect(estimateSalesFromPayments([{ actual_amount: 746841, applied_rate: 10, status: "入金済" }]))
      .toEqual({ paid: 746841, estimatedIncluded: null, partial: false });
    // 1 行でも掛率が不明なら全体の目安を出さない
    expect(estimateSalesFromPayments([
      { actual_amount: 800000, applied_rate: 80, status: "入金済" },
      { actual_amount: 400000, applied_rate: null, status: "入金済" },
    ])).toEqual({ paid: 1200000, estimatedIncluded: null, partial: false });
  });

  it("キャンセルは無視する", () => {
    const r = estimateSalesFromPayments([
      { actual_amount: 820000, applied_rate: 82, status: "入金済" },
      { actual_amount: 100000, applied_rate: 82, status: "キャンセル" },
    ]);
    expect(r).toEqual({ paid: 820000, estimatedIncluded: 1000000, partial: false });
  });
});
