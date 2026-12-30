/**
 * Supabase (PostgREST) は 1 回の問い合わせで最大 1000 行しか返さない。
 * 1000 行を超えうるテーブルを「全件」読むときは、これでページ送りして読み切る。
 *
 * ページの境目で行が抜けたり重複したりしないよう、問い合わせには必ず
 * 一意になる並び順（.order("id") など）を付けること。
 *
 * 途中で失敗した場合は、そこまでに読めた行と error を返す（例外は投げない）。
 */
export async function fetchAllRows<T>(
  query: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>,
  pageSize = 1000,
): Promise<{ data: T[]; error: { message: string } | null }> {
  const out: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await query(from, from + pageSize - 1);
    if (error) return { data: out, error };
    const rows = (data as T[] | null) ?? [];
    out.push(...rows);
    if (rows.length < pageSize) break;
  }
  return { data: out, error: null };
}
