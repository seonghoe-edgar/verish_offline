// BigQuery 데이터마트(Verish_Datamart) 조회.
// 백화점·아울렛 입점 매장(하남·동부산·대전)은 사후환급이라 PlayMD taxFree_info가 빈 배열을 준다.
// 마트 sl.int_tax_free__xmd는 이 영수증을 주문(order_id)과 규칙 매칭해 국적을 붙여 두므로 여기서 외국인 매출을 가져온다.
// 인증: GCP_ACCESS_TOKEN(Actions에서 google-github-actions/auth가 발급) → 없으면 로컬 gcloud 토큰(15초 제한).
import { execSync } from "node:child_process";

export const MART_TF_STORES = ["VREBCS", "VRHSCS", "VRDJCS"];
// 마트는 ISO 2자리, PlayMD 여권 국적은 3자리 → 3자리로 통일
const ISO3: Record<string, string> = {
  CN: "CHN", TW: "TWN", JP: "JPN", US: "USA", SG: "SGP", CA: "CAN", ID: "IDN", AU: "AUS", HK: "HKG", MY: "MYS", TH: "THA",
  VN: "VNM", PH: "PHL", GB: "GBR", FR: "FRA", DE: "DEU", MO: "MAC", MN: "MNG", RU: "RUS", NZ: "NZL", IN: "IND", KZ: "KAZ",
  KR: "KOR", BN: "BRN", CZ: "CZE", MM: "MMR", DK: "DNK", TR: "TUR", CH: "CHE", ZA: "ZAF", BE: "BEL", IT: "ITA", SA: "SAU",
  IL: "ISR", PT: "PRT", SE: "SWE", UA: "UKR", IQ: "IRQ", NL: "NLD", PL: "POL", SK: "SVK", BR: "BRA", NG: "NGA", MA: "MAR",
  ES: "ESP", AE: "ARE", MX: "MEX", AT: "AUT", NO: "NOR", FI: "FIN", IE: "IRL", KH: "KHM", LA: "LAO", UZ: "UZB",
};
export const iso3 = (c: string) => (c.length === 2 ? ISO3[c.toUpperCase()] ?? c : c);
export type MartTF ={ d: string; s: string; nat: string; amt: number; n: number };

function token(): string | null {
  if (process.env.GCP_ACCESS_TOKEN) return process.env.GCP_ACCESS_TOKEN.trim();
  try {
    const t = execSync("gcloud auth print-access-token", { timeout: 15000, stdio: ["ignore", "pipe", "ignore"] }).toString().trim();
    return t || null;
  } catch {
    return null;
  }
}

async function query(sql: string): Promise<Record<string, string>[] | null> {
  const tk = token();
  if (!tk) return null;
  const project = process.env.GCP_PROJECT || "verish-processed-raw";
  const headers = { Authorization: `Bearer ${tk}`, "Content-Type": "application/json" };
  const base = `https://bigquery.googleapis.com/bigquery/v2/projects/${project}`;
  let res: any = await (await fetch(`${base}/queries`, {
    method: "POST", headers,
    body: JSON.stringify({ query: sql, useLegacySql: false, location: "asia-northeast3", timeoutMs: 60000, maxResults: 20000 }),
  })).json();
  if (res.error) throw new Error(`BigQuery ${res.error.code}: ${res.error.message}`);
  const jobId = res.jobReference?.jobId;
  for (let i = 0; !res.jobComplete && i < 30; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    res = await (await fetch(`${base}/queries/${jobId}?location=asia-northeast3&maxResults=20000`, { headers })).json();
    if (res.error) throw new Error(`BigQuery ${res.error.code}: ${res.error.message}`);
  }
  if (!res.jobComplete) throw new Error("BigQuery timeout");
  const names: string[] = res.schema.fields.map((f: any) => f.name);
  return (res.rows ?? []).map((r: any) => Object.fromEntries(names.map((n, i) => [n, r.f[i].v])));
}

// 일자(주문일 KST)·매장·국적별 외국인 매출(순결제)·영수증 수. 마트는 하루 1배치라 최근일은 다음 실행에서 채워진다.
export async function getMartTaxFree(from: string, to: string): Promise<MartTF[] | null> {
  const stores = MART_TF_STORES.map((s) => `'${s}'`).join(",");
  const sql = `
WITH tf AS (
  SELECT DISTINCT channel_key, order_id, IFNULL(NULLIF(TRIM(buyer_nationality_code), ''), 'UNK') nat
  FROM \`verish-processed-raw.sl.int_tax_free__xmd\`
  WHERE channel_key IN (${stores}) AND partition_day BETWEEN DATE_SUB('${from}', INTERVAL 7 DAY) AND DATE_ADD('${to}', INTERVAL 1 DAY)),
o AS (
  SELECT order_id, ordered_date_kst d, total_net_paid_amount amt
  FROM \`verish-processed-raw.gl.f_orders\`
  WHERE channel_key IN (${stores}) AND partition_day BETWEEN DATE_SUB('${from}', INTERVAL 7 DAY) AND DATE_ADD('${to}', INTERVAL 1 DAY))
SELECT CAST(o.d AS STRING) d, tf.channel_key s, nat, CAST(ROUND(SUM(o.amt)) AS INT64) amt, COUNT(*) n
FROM tf JOIN o USING (order_id)
WHERE o.d BETWEEN '${from}' AND '${to}'
GROUP BY 1, 2, 3`;
  try {
    const rows = await query(sql);
    return rows && rows.map((r) => ({ d: r.d, s: r.s, nat: r.nat, amt: Number(r.amt), n: Number(r.n) }));
  } catch (e) {
    console.warn(`  mart taxfree 실패: ${(e as Error).message}`);
    return null;
  }
}
