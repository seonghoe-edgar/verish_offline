// refresh.ts 전용 최소 API 클라이언트 — GitHub Actions에서 verish_offline 폴더 없이 돌도록 독립 구현.
// 원본 로직: verish_offline/src/{client.ts, mash/, slack/}. 자격증명은 환경변수(Actions Secrets)로,
// 로컬 실행 시 환경변수가 없으면 ../../verish_offline/.env를 읽는다.
import https from "node:https";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const LOCAL_ENV = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "verish_offline", ".env");
if (!process.env.PLAYMD_API_KEY && existsSync(LOCAL_ENV)) {
  for (const line of readFileSync(LOCAL_ENV, "utf8").split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
}
export function env(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`Missing env var: ${name}`);
  return v;
}

// ---------- PlayMD (GET + JSON body, 초당 5회 제한) ----------
let nextSlot = 0; // 호출 간격 250ms를 예약 방식으로 지켜 동시 호출에도 제한(초당 5회)을 넘지 않는다
async function playMd<T>(path: string, body: unknown): Promise<T> {
  const at = Math.max(Date.now(), nextSlot);
  nextSlot = at + 250;
  if (at > Date.now()) await new Promise((r) => setTimeout(r, at - Date.now()));
  const payload = JSON.stringify(body);
  const host = (process.env.PLAYMD_ENV ?? "production") === "test" ? "t-playmd.xmd.co.kr" : "external-api.xmd.co.kr";
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        host,
        path,
        method: "GET",
        headers: {
          "PLAYMD-API-KEY": env("PLAYMD_API_KEY"),
          "PLAYMD-TENANT": env("PLAYMD_TENANT"),
          "Content-Type": "application/json",
          "Content-Length": Buffer.byteLength(payload),
        },
        timeout: 120000,
      },
      (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          if ((res.statusCode ?? 0) >= 400) return reject(new Error(`PlayMD ${path} ${res.statusCode}: ${data.slice(0, 200)}`));
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(new Error(`PlayMD ${path} non-JSON: ${data.slice(0, 200)}`));
          }
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error(`PlayMD ${path} timeout`)));
    req.on("error", reject);
    req.end(payload);
  });
}

export interface SalesLine {
  salesDate: string;
  shopCode: string;
  receiptNo: string;
  productCode: string;
  productName: string;
  qty: string;
  totalTagPrice: string;
  totalPaymentPrice: string;
  totalSalesPrice: string; // 할인 후·면세환급 전 판매가
  taxFree: string; // 면세 즉시환급 차감액(실결제 = 판매가 − taxFree)
  inputDT: string; // "2026-11-28 11:07:00.120" POS 입력 시각
}
export interface TaxFreeInfo {
  salesType: "1" | "2";
  salesDate: string;
  refundGubn: "1" | "2";
  paymentAmount: string;
  refundAmount: string;
  PassportInfo?: { passportNation: string }[];
}
export const getSalesDetailInfo = (q: { fromDate: number; toDate: number }) =>
  playMd<SalesLine[]>("/api/open/sales-detailinfo", q);
export const getTaxFreeInfo = (q: { from: string; to: string; shop: string }) =>
  playMd<TaxFreeInfo[]>("/api/open/sales/taxFree_info", q);

// 영수증 단위 판매. externalCustomerId = 매장에서 회원 조회·적립한 자사몰(Cafe24) 회원 ID. 개인 식별값이라 집계에만 쓰고 저장하지 않는다.
export interface SalesReceipt { salesDate: string; receiptNo: string; paymentAmount: string | number; externalCustomerId: string | null; salesType: string }
export const getSalesReceipts = (q: { shop: string; from: string; to: string }) => playMd<SalesReceipt[]>("/api/open/sales", q); // 최대 3일

export const getProductMaster = () =>
  playMd<{ productCode: string; productName: string; useYN: string }[]>("/api/open/product", {});

// ---------- mAsh ----------
let mashToken: { access: string; at: number } | null = null;
async function mashAccess(): Promise<string> {
  if (mashToken && Date.now() - mashToken.at < 4 * 60 * 1000) return mashToken.access;
  const res = await fetch("https://api.mash-board.io/api/token/", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: env("MASH_EMAIL"), password: env("MASH_PASSWORD") }),
  });
  if (!res.ok) throw new Error(`mAsh login ${res.status}`);
  const j = (await res.json()) as { access: string };
  mashToken = { access: j.access, at: Date.now() };
  return j.access;
}
export async function getDashboardData(q: { dashboardUid: string; startDate: string; endDate: string }) {
  const url = `https://api.mash-board.io/dashboards/${q.dashboardUid}/data?start_date=${q.startDate}&end_date=${q.endDate}&output_type=JSON`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${await mashAccess()}` } });
  if (!res.ok) throw new Error(`mAsh data ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as { widgets: Record<string, { name: string; data: { records: unknown[] } }> };
}

// ---------- Slack ----------
async function slack<T>(method: string, params: Record<string, string | number | boolean | undefined>): Promise<T> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.set(k, String(v));
  const res = await fetch(`https://slack.com/api/${method}?${qs}`, { headers: { Authorization: `Bearer ${env("SLACK_BOT_TOKEN")}` } });
  const j = (await res.json()) as T & { ok: boolean; error?: string };
  if (!j.ok) throw new Error(`Slack ${method}: ${j.error}`);
  return j;
}
const SUFFIXES = ["오픈마감보고", "중간관리자"];
export async function listStoreReportChannels() {
  const out: { id: string; name: string }[] = [];
  let cursor: string | undefined;
  do {
    const r = await slack<{ channels: { id: string; name: string }[]; response_metadata?: { next_cursor?: string } }>(
      "conversations.list",
      { types: "public_channel,private_channel", limit: 200, exclude_archived: true, cursor }
    );
    out.push(...r.channels);
    cursor = r.response_metadata?.next_cursor || undefined;
  } while (cursor);
  return out.filter((c) => SUFFIXES.some((s) => c.name.endsWith(s)));
}
export async function getChannelMessages(channel: string, oldest?: string) {
  const out: { ts: string; text?: string }[] = [];
  let cursor: string | undefined;
  do {
    const r = await slack<{ messages: { ts: string; text?: string }[]; response_metadata?: { next_cursor?: string } }>(
      "conversations.history",
      { channel, oldest, limit: 200, cursor }
    );
    out.push(...r.messages);
    cursor = r.response_metadata?.next_cursor || undefined;
  } while (cursor);
  return out;
}
export function storeNameFromChannel(name: string) {
  const m = SUFFIXES.find((s) => name.endsWith(s));
  return m ? name.replace(new RegExp(`-?${m}$`), "") : name;
}
