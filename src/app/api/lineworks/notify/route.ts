import { NextResponse } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { sendText, currentTarget, getAccessToken } from "@/lib/lineworks";
import { mailDeadline } from "@/lib/event-status";
import { sendPaymentDigest } from "@/lib/payment-digest-run";

export const dynamic = "force-dynamic";
export const maxDuration = 30;

// JSTの今日（YYYY-MM-DD）。Vercel(UTC)実行でも日本時間で判定する。
function todayJst(): string {
  const jst = new Date(Date.now() + 9 * 3600 * 1000);
  return jst.toISOString().slice(0, 10);
}

// JSTで月曜かどうか（週次の入金確認依頼の曜日）
function isMondayJst(): boolean {
  return new Date(Date.now() + 9 * 3600 * 1000).getUTCDay() === 1;
}

type Ev = { venue: string; store_name: string | null; start_date: string; end_date: string; dm_status: string | null; status: string };

// 実行ログ: ai_reports(kind=lineworks_notify) に「1日1行」で控える。
// 通知が届かない時に「cronが動いたか／送信に失敗したか／対象が無かっただけか」を後から切り分けるため。
// このURLは CRON_SECRET 未設定だと誰でも叩けるので、行数・件数に上限を設けて肥大化させない
// （内容はすべてサーバー側で算出した値で、呼び出し側が任意の文字列を書き込める経路は無い）。
type RunEntry = {
  at: string;                         // 実行時刻(JST)
  by: "vercel-cron" | "manual";       // 起動元（User-Agent 判定。参考情報）
  result: "sent" | "none" | "error";  // 送信した／対象なし／失敗
  due: number;
  overdue: number;
  token?: string;                     // 対象なしの日の認証ヘルスチェック結果（"ok" か "ng: 理由"）
  error?: string;
};
type RunLog = { id: string | null; runs: RunEntry[]; dropped: number };
const MAX_RUNS_PER_DAY = 20;

const nowJst = () => new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 19).replace("T", " ");

async function readRunLog(sb: SupabaseClient, today: string): Promise<RunLog> {
  try {
    const { data } = await sb
      .from("ai_reports")
      .select("id, content")
      .eq("kind", "lineworks_notify")
      .eq("title", `notify ${today}`)
      .order("created_at", { ascending: false })
      .limit(1);
    const row = data?.[0] as { id: string; content: string } | undefined;
    if (!row) return { id: null, runs: [], dropped: 0 };
    const parsed = JSON.parse(row.content) as { runs?: RunEntry[]; dropped?: number };
    return { id: row.id, runs: parsed.runs || [], dropped: parsed.dropped || 0 };
  } catch {
    return { id: null, runs: [], dropped: 0 };
  }
}

async function writeRunLog(sb: SupabaseClient, today: string, log: RunLog, entry: RunEntry) {
  try {
    // cron 本体の記録は上限間際でも残す（手動/外部からの連打で押し出されないように）
    const cap = entry.by === "vercel-cron" ? MAX_RUNS_PER_DAY * 2 : MAX_RUNS_PER_DAY;
    const runs = log.runs.length < cap ? [...log.runs, entry] : log.runs;
    const dropped = log.runs.length < cap ? log.dropped : log.dropped + 1;
    const content = JSON.stringify({ date: today, runs, dropped });
    if (log.id) await sb.from("ai_reports").update({ content }).eq("id", log.id);
    else await sb.from("ai_reports").insert({ kind: "lineworks_notify", title: `notify ${today}`, content });
  } catch { /* ログ失敗で通知自体は止めない */ }
}

export async function GET(req: Request) {
  // Cron認証: CRON_SECRET があれば Authorization: Bearer で照合（Vercel Cronが自動付与）
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return NextResponse.json({ error: "Supabase接続情報(SUPABASE_SERVICE_ROLE_KEY)が未設定です" }, { status: 500 });
  const sb = createClient(url, key, { auth: { persistSession: false } });

  const today = todayJst();
  const log = await readRunLog(sb, today);
  const by: RunEntry["by"] = (req.headers.get("user-agent") || "").includes("vercel-cron") ? "vercel-cron" : "manual";
  const record = (e: Omit<RunEntry, "at" | "by">) => writeRunLog(sb, today, log, { at: nowJst(), by, ...e });

  // 週1回（月曜朝の定期実行のときだけ）: 入金管理の確認依頼を経理担当者へ個別に送る。
  // DM投函リマインドとは独立で、結果は別の実行ログ(kind=lineworks_payment_digest)に残る。
  // 宛先(LINEWORKS_PAYMENT_USER_ID)が未設定の間は何も送らない。同じ日に2回は送らない。
  if (by === "vercel-cron" && isMondayJst()) {
    await sendPaymentDigest(sb, today, { by, once: true });
  }

  const target = currentTarget();
  if (!target) {
    const msg = "通知先(LINEWORKS_CHANNEL_ID か LINEWORKS_USER_ID)が未設定です";
    await record({ result: "error", due: 0, overdue: 0, error: msg });
    return NextResponse.json({ error: msg }, { status: 500 });
  }

  const { data, error } = await sb.from("events").select("venue, store_name, start_date, end_date, dm_status, status");
  if (error) {
    await record({ result: "error", due: 0, overdue: 0, error: error.message.slice(0, 500) });
    return NextResponse.json({ error: error.message }, { status: 500 });
  }
  const evs = (data || []) as Ev[];

  // 印刷済み(投函待ち)で会期がまだ終わっていないもの
  const mailable = (e: Ev) => e.dm_status === "印刷済み" && e.status !== "終了" && e.end_date >= today;
  const due = evs.filter((e) => mailable(e) && mailDeadline(e.start_date) === today);
  const overdue = evs.filter((e) => mailable(e) && mailDeadline(e.start_date) < today);

  if (due.length === 0 && overdue.length === 0) {
    // 送る物が無い日も、LINE WORKS の認証が生きているかだけ1日1回確かめて記録する
    // （対象が出た日に初めて「実は送れなくなっていた」と気付くのを防ぐ）。結果はログのみでレスポンスには出さない。
    let token: string | undefined;
    if (!log.runs.some((r) => r.token)) {
      try { await getAccessToken(); token = "ok"; }
      catch (e) { token = `ng: ${(e instanceof Error ? e.message : String(e)).slice(0, 400)}`; }
    }
    await record({ result: "none", due: 0, overdue: 0, token });
    return NextResponse.json({ ok: true, sent: false, message: "本日通知する対象はありません" });
  }

  const label = (e: Ev) => `${e.venue}${e.store_name ? ` ${e.store_name}` : ""}`;
  const lines: string[] = ["📮 DMハガキ 投函リマインド"];
  if (due.length) {
    lines.push("", `【本日が投函期限】${due.length}件`);
    due.forEach((e) => lines.push(`・${label(e)}（会期 ${e.start_date}〜）`));
  }
  if (overdue.length) {
    lines.push("", `【⚠ 期限超過・未投函】${overdue.length}件`);
    overdue.forEach((e) => lines.push(`・${label(e)}（会期 ${e.start_date}〜）`));
  }
  lines.push("", "投函したらアプリで「投函した」を押してください。", "https://events.yasuokakamaboko.co.jp/dm");

  try {
    await sendText(target, lines.join("\n"));
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    await record({ result: "error", due: due.length, overdue: overdue.length, error: msg.slice(0, 500) });
    return NextResponse.json({ error: msg }, { status: 500 });
  }
  await record({ result: "sent", due: due.length, overdue: overdue.length });
  return NextResponse.json({ ok: true, sent: true, due: due.length, overdue: overdue.length });
}
