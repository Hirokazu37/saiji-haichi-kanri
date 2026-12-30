import { NextResponse } from "next/server";
import { createClient as createServiceClient } from "@supabase/supabase-js";
import { createClient } from "@/lib/supabase/server";
import { getAccessToken, sendText, createChannel, currentTarget } from "@/lib/lineworks";
import { loadPaymentDigest, paymentDigestUserId, recentDigestLogs, sendPaymentDigest } from "@/lib/payment-digest-run";

export const dynamic = "force-dynamic";

// 管理用: LINE WORKS連携の動作確認・channelId取得。ログインユーザーのみ。
//   ?action=token                       … 認証情報が正しいか（トークン取得テスト）
//   ?action=send&text=...               … 現在の通知先へテスト送信
//   ?action=create&title=..&members=a@x,b@y … 通知用トークルームを作成し channelId を返す
//   ?action=lastnotify                  … 日次リマインド(cron)の実行ログ（直近14日）
//   ?action=paymentdigest               … 週次の入金確認依頼の文面プレビューと実行ログ（送信しない・経理閲覧権限が必要）
//   ?action=paymentdigest&send=1        … 上の文面を、設定済みの宛先へ今すぐ送る（動作確認用）
export async function GET(req: Request) {
  const sb = await createClient();
  const { data: { user } } = await sb.auth.getUser();
  if (!user) return NextResponse.json({ error: "ログインが必要です" }, { status: 401 });

  const url = new URL(req.url);
  const action = url.searchParams.get("action");
  try {
    if (action === "diag") {
      // 値そのものは出さず、設定状況だけ確認する（切り分け用）
      const cid = process.env.LINEWORKS_CLIENT_ID || "";
      const sa = process.env.LINEWORKS_SERVICE_ACCOUNT || "";
      const pk = (process.env.LINEWORKS_PRIVATE_KEY || "").replace(/\\n/g, "\n");
      return NextResponse.json({
        clientId: cid ? `${cid.slice(0, 6)}…(${cid.length}文字)` : "未設定",
        clientSecret: process.env.LINEWORKS_CLIENT_SECRET ? `設定あり(${(process.env.LINEWORKS_CLIENT_SECRET || "").length}文字)` : "未設定",
        botSecret: process.env.LINEWORKS_BOT_SECRET ? `設定あり(${(process.env.LINEWORKS_BOT_SECRET || "").length}文字)・コールバック署名検証ON` : "未設定・コールバック署名検証OFF(暫定素通し)",
        serviceAccount: sa || "未設定", // ID自体は確認のため表示（@...serviceaccount 形式か）
        serviceAccountLooksValid: /serviceaccount/i.test(sa),
        privateKey: pk ? `${pk.length}文字 / BEGIN=${pk.includes("BEGIN PRIVATE KEY")} / END=${pk.includes("END PRIVATE KEY")}` : "未設定",
        botId: process.env.LINEWORKS_BOT_ID || "未設定",
        target: process.env.LINEWORKS_CHANNEL_ID ? "channelId(グループ)" : process.env.LINEWORKS_USER_ID ? "userId(個人・内部ID)" : "未設定",
        channelIdValue: process.env.LINEWORKS_CHANNEL_ID || "(未設定)",
        userIdValue: process.env.LINEWORKS_USER_ID || "(未設定)",
      });
    }
    if (action === "dbcheck") {
      // コールバック記録に使う service role キーが有効か確認する
      const surl = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
      const skey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
      if (!surl || !skey) return NextResponse.json({ serviceKey: skey ? "設定あり" : "未設定", error: "URLかservice roleキーが未設定" });
      const svc = createServiceClient(surl, skey, { auth: { persistSession: false } });
      const probe = `dbcheck-${Date.now()}`;
      const ins = await svc.from("ai_reports").insert({ kind: "lineworks_dbcheck", title: probe, content: "probe" });
      if (ins.error) return NextResponse.json({ ok: false, serviceKey: `設定あり(${skey.length}文字)`, writable: false, error: ins.error.message });
      await svc.from("ai_reports").delete().eq("kind", "lineworks_dbcheck");
      return NextResponse.json({ ok: true, serviceKey: `設定あり(${skey.length}文字)`, writable: true, message: "service roleキーOK（コールバック記録が可能）" });
    }
    if (action === "lastcallback") {
      // 直近のコールバック受信を確認（Botにメッセージ→ここで channelId/userId を拾う）
      const { data } = await sb
        .from("ai_reports")
        .select("title, content, created_at")
        .eq("kind", "lineworks_callback")
        .order("created_at", { ascending: false })
        .limit(5);
      if (!data || data.length === 0) {
        return NextResponse.json({ ok: true, message: "まだコールバックを受信していません。Botにメッセージを送ってから再度開いてください。（届いていない＝Bot設定のMessage Eventが未ONの可能性）", records: [] });
      }
      return NextResponse.json({ ok: true, message: "直近のコールバック受信。channelId/userId をコピーして環境変数に設定してください。", records: data });
    }
    if (action === "lastnotify") {
      // 日次リマインド(cron)の実行ログ。直近14日分。「動いたか／送ったか／失敗したか」の確認用。
      const { data } = await sb
        .from("ai_reports")
        .select("title, content")
        .eq("kind", "lineworks_notify")
        .order("title", { ascending: false })
        .limit(14);
      if (!data || data.length === 0) {
        return NextResponse.json({ ok: true, message: "まだ実行ログがありません（ログ記録の導入後、最初の cron 実行＝翌朝8時以降に記録されます）。", days: [] });
      }
      const days = data.map((r) => {
        try { return JSON.parse(r.content); } catch { return { date: r.title, runs: [] }; }
      });
      return NextResponse.json({
        ok: true,
        message: "by=vercel-cron が毎朝8時頃に1件あれば cron は稼働中。result: sent=送信した / none=対象なし / error=失敗。token は対象なしの日の認証チェック結果。",
        days,
      });
    }
    if (action === "paymentdigest") {
      // 入金額が載るので、経理閲覧権限のある人だけ
      const { data: prof } = await sb.from("user_profiles").select("can_view_payments").eq("id", user.id).maybeSingle();
      if (!prof?.can_view_payments) return NextResponse.json({ error: "経理閲覧権限が必要です" }, { status: 403 });
      const surl = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
      const skey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
      if (!surl || !skey) return NextResponse.json({ error: "Supabase接続情報(SUPABASE_SERVICE_ROLE_KEY)が未設定です" }, { status: 500 });
      const svc = createServiceClient(surl, skey, { auth: { persistSession: false } });
      const today = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10); // JST
      const target = paymentDigestUserId() ? "設定あり" : "未設定（LINEWORKS_PAYMENT_USER_ID を設定するまで送信されません）";
      if (url.searchParams.get("send") === "1") {
        const run = await sendPaymentDigest(svc, today, { by: "manual", once: false });
        return NextResponse.json({ ok: run.result === "sent", target, run });
      }
      const preview = await loadPaymentDigest(svc, today);
      return NextResponse.json({
        ok: true,
        message: "送信はしていません。毎週月曜の朝8時頃に、下の text を宛先へ個別送信します（対象が無い週は送りません）。",
        target,
        counts: preview.counts,
        text: preview.text,
        logs: await recentDigestLogs(svc),
      });
    }
    if (action === "token") {
      const t = await getAccessToken();
      return NextResponse.json({ ok: true, message: "認証情報OK。トークンを取得できました。", tokenPrefix: t.slice(0, 12) + "…" });
    }
    if (action === "send") {
      const target = currentTarget();
      if (!target) return NextResponse.json({ error: "通知先(LINEWORKS_CHANNEL_ID / LINEWORKS_USER_ID)が未設定です" }, { status: 400 });
      await sendText(target, url.searchParams.get("text") || "テスト通知です（催事手配管理）。届いていれば連携成功です。");
      return NextResponse.json({ ok: true, message: "テスト送信しました。LINE WORKSを確認してください。", sentTo: target });
    }
    if (action === "create") {
      const title = url.searchParams.get("title") || "催事DMリマインド";
      const members = (url.searchParams.get("members") || "").split(",").map((s) => s.trim()).filter(Boolean);
      if (members.length === 0) return NextResponse.json({ error: "members=メールアドレスをカンマ区切りで指定してください" }, { status: 400 });
      const channelId = await createChannel(title, members);
      return NextResponse.json({ ok: true, channelId, message: `この channelId を Vercel の LINEWORKS_CHANNEL_ID に設定してください。` });
    }
    return NextResponse.json({ error: "action=token | send | create | lastnotify を指定してください" }, { status: 400 });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
  }
}
