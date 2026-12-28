// 매장별 일/주/월 대시보드 스냅샷 생성기.
//
// 소스:
//   - PlayMD sales-detailinfo -> 영수증 건수 / 판매수량 / 실결제액 / 카테고리(상품코드 4~5번째 글자)
//   - PlayMD taxFree_info     -> 외국인(면세) 매출, 여권 국적별 매출
//   - mAsh "삭제금지)매출시트 기입 자동화" 대시보드 -> 방문객수, 유동인구
//   - Slack "*-오픈마감보고" / "*-중간관리자" 채널 -> 마감보고 원문 + 섹션 파싱
// 지표 공식은 verish_offline/src/report/storeMetrics.ts(★Verish_Offline_Store_Master 시트와 일치 검증)와 동일하고,
// 외국인 매출만 시트 방식(즉시환급액 차감)으로 보정.
//
// 실행: (online 폴더에서) node store-daily-dashboard/refresh.ts [--full|--render-only]
//   - GitHub Actions(.github/workflows/store-daily-dashboard.yml, main 브랜치)가 매일 10시(KST) 실행
//   - 자격증명: 환경변수(Actions Secrets). 로컬에선 없으면 ../verish_offline/.env (clients.ts)
// 상태(이력)는 별도 캐시 없이 직전에 배포된 index.html을 복호화해서 이어받는다.
// 레포가 public이라 HTML은 패스코드(STORE_DASHBOARD_PASSCODE)로 gzip+AES-GCM 암호화하고,
// 마감보고의 직원 이름·근태는 stripStaff()로 제거한다.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pbkdf2Sync, randomBytes, createCipheriv, createDecipheriv } from "node:crypto";
import { gzipSync, gunzipSync } from "node:zlib";
import {
  env,
  getSalesDetailInfo,
  getTaxFreeInfo,
  getDashboardData,
  getProductMaster,
  getSalesReceipts,
  listStoreReportChannels,
  getChannelMessages,
  storeNameFromChannel,
} from "./clients.ts";
import { getMartTaxFree, iso3, MART_TF_STORES, type MartTF } from "./mart.ts";
import { aiEnabled, analyzeReport, buildDigest, mapLimit, type ReportAIResult, type DigestAIResult } from "./ai.ts";

const ITER = 150000;
function deriveKey(passcode: string, salt: Buffer, iter: number) {
  return pbkdf2Sync(passcode, salt, iter, 32, "sha256");
}
// 페이로드: gzip(JSON) -> AES-256-GCM. WebCrypto 호환을 위해 ct||tag.
function encrypt(plain: string, passcode: string) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", deriveKey(passcode, salt, ITER), iv);
  const ct = Buffer.concat([c.update(gzipSync(plain, { level: 9 })), c.final(), c.getAuthTag()]);
  return { v: 2, gz: true, iter: ITER, salt: salt.toString("base64"), iv: iv.toString("base64"), ct: ct.toString("base64") };
}
function decrypt(enc: any, passcode: string): string {
  const buf = Buffer.from(enc.ct, "base64");
  const d = createDecipheriv("aes-256-gcm", deriveKey(passcode, Buffer.from(enc.salt, "base64"), enc.iter), Buffer.from(enc.iv, "base64"));
  d.setAuthTag(buf.subarray(buf.length - 16));
  const out = Buffer.concat([d.update(buf.subarray(0, buf.length - 16)), d.final()]);
  return (enc.gz ? gunzipSync(out) : out).toString("utf8");
}

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_OUT = join(HERE, "..", "store-daily-dashboard-web", "index.html");
const TEMPLATE = join(HERE, "template.html");

// 직전 배포본에서 이력 복원(없으면 빈 상태 -> 전체 수집)
function loadPrevious(): { rows: DayRow[]; reports: Report[]; digests: Record<string, DigestAIResult>; products?: Record<string, string> } {
  if (!existsSync(WEB_OUT)) return { rows: [], reports: [], digests: {} };
  const m = readFileSync(WEB_OUT, "utf8").match(/const ENC = ({.*?});/);
  if (!m) return { rows: [], reports: [], digests: {} };
  const p = JSON.parse(decrypt(JSON.parse(m[1]), env("STORE_DASHBOARD_PASSCODE")));
  for (const [k, v] of Object.entries(p.products ?? {})) if (!CATALOG.has(k)) CATALOG.set(k, v as string);
  return { rows: p.rows ?? [], reports: p.reports ?? [], digests: p.digests ?? {} };
}

const HISTORY_START = "2026-01-01";
const REFETCH_DAYS = 7; // 매 실행 시 최근 7일은 다시 받아 환불·지연 입력 반영
const REPORT_KEEP_DAYS = 60;

// shopCode -> mAsh place / 라벨(= Slack 채널명에서 접미사를 뗀 값). daily-kpi-digest.ts STORE_MAP과 동일.
// 신규 매장은 여기 한 줄 추가.
const STORES: { code: string; label: string; mash: string | null; type: string }[] = [
  { code: "VRDSFS", label: "도산", mash: "도산", type: "로드샵" },
  { code: "VRAGFS", label: "안국", mash: "안국", type: "로드샵" },
  { code: "VRSSFS", label: "성수", mash: "성수", type: "로드샵" },
  { code: "VRESFS", label: "성수동연무장", mash: "성수2호점", type: "로드샵" },
  { code: "VRMDFS", label: "명동", mash: "명동", type: "로드샵" },
  { code: "VRNJFS", label: "신제주", mash: "신제주", type: "로드샵" },
  { code: "VRJAFS", label: "애월", mash: "애월", type: "로드샵" },
  { code: "VRHSCS", label: "스타필드-하남", mash: "하남", type: "몰" },
  { code: "VRDJCS", label: "신세계-대전", mash: "대전", type: "백화점" },
  { code: "VREBCS", label: "동부산-아울렛", mash: "동부산", type: "아울렛" },
];

// 상품코드 4~5번째 글자(VAL"BR"0035) -> 카테고리. 2026-11 실데이터 기준 전 코드 커버.
const CATEGORY_BY_SEG: Record<string, string> = {
  BR: "브라",
  PT: "팬티",
  AP: "어패럴",
  IW: "웜터치",
  LW: "웜터치",
  UW: "누드브라·패치",
  FA: "레그웨어·잡화",
  SH: "레그웨어·잡화",
  GS: "굿즈·부자재",
  AU: "굿즈·부자재",
};
const categoryOf = (productCode: string) => CATEGORY_BY_SEG[productCode.slice(3, 5)] ?? "기타";

interface DayRow {
  d: string;
  s: string; // shopCode
  ft: number | null; // 유동인구
  vis: number | null; // 방문객
  rc: number; // 영수증 건수
  qty: number;
  tag: number;
  pay: number; // 실결제(면세 즉시환급 차감 후)
  sales?: number; // 판매가 합(할인 후·환급 전) — 할인율은 이 값 기준
  tfr?: number; // 면세 즉시환급 차감액 합
  hr?: Record<string, [number, number, number]>; // 시(0~23) -> [영수증, 실결제, 수량] (POS 입력 시각 기준)
  hv?: Record<string, number>; // 시 -> 방문객(mAsh 시간대별)
  fx: number; // 외국인(면세) 실결제
  fxN: number; // 면세 영수증 수
  nat: Record<string, [number, number]>; // 국적 -> [금액, 건수]
  cat: Record<string, [number, number]>; // 카테고리 -> [실결제, 수량]
  om?: [number, number]; // 자사몰 회원이 연결된 영수증 [건수, 실결제] (PlayMD externalCustomerId)
  ob?: [number, number, number]; // 데이터마트 기준(반품 영수증 제외) [매장 구매 전 자사몰 구매 이력이 있던 연동 영수증, 그 실결제, 연동 영수증 전체]
}

// ---------- utils ----------
const iso = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (isoDate: string, n: number) => {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return iso(d);
};
const ymd = (isoDate: string) => isoDate.replaceAll("-", "");
const fromYmd = (s: string) => `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
const kstToday = () => iso(new Date(Date.now() + 9 * 3600 * 1000));
function windows(from: string, to: string, maxDays: number): [string, string][] {
  const out: [string, string][] = [];
  for (let c = from; c <= to; c = addDays(c, maxDays)) {
    const e = addDays(c, maxDays - 1);
    out.push([c, e > to ? to : e]);
  }
  return out;
}
function asArray<T>(v: T[], ctx: string): T[] {
  if (!Array.isArray(v)) throw new Error(`${ctx}: 배열 아닌 응답 -> ${JSON.stringify(v).slice(0, 200)}`);
  return v;
}
async function retry<T>(fn: () => Promise<T>, ctx: string, tries = 3): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= tries) throw e;
      console.warn(`  retry ${ctx} (${i}) — ${(e as Error).message}`);
      await new Promise((r) => setTimeout(r, 2000 * i));
    }
  }
}

// ---------- collectors ----------
// 상품명 사전(마감보고 속 줄임 상품명을 같은 상품으로 묶는 데 사용). 실행마다 누적.
const CATALOG = new Map<string, string>(); // 상품명 -> 카테고리
async function collectSales(from: string, to: string) {
  const map = new Map<string, DayRow>();
  const known = new Set(STORES.map((s) => s.code));
  const row = (d: string, s: string): DayRow => {
    const k = `${d}|${s}`;
    if (!map.has(k))
      map.set(k, { d, s, ft: null, vis: null, rc: 0, qty: 0, tag: 0, pay: 0, sales: 0, tfr: 0, fx: 0, fxN: 0, nat: {}, cat: {}, hr: {} });
    return map.get(k)!;
  };
  const receipts = new Map<string, Set<string>>();
  // 영수증별 시각(가장 이른 라인)·금액·수량 → 시간대 집계
  const rcpt = new Map<string, { k: string; t: string; pay: number; qty: number }>();

  const wins = windows(from, to, 3);
  for (const [a, b] of wins) {
    const lines = asArray(
      await retry(() => getSalesDetailInfo({ fromDate: Number(ymd(a)), toDate: Number(ymd(b)) }), `sales ${a}`),
      "getSalesDetailInfo"
    );
    for (const l of lines) {
      if (!known.has(l.shopCode)) continue;
      const d = fromYmd(l.salesDate);
      const r = row(d, l.shopCode);
      const k = `${d}|${l.shopCode}`;
      if (!receipts.has(k)) receipts.set(k, new Set());
      receipts.get(k)!.add(l.receiptNo);
      const qty = Number(l.qty);
      const pay = Number(l.totalPaymentPrice || 0);
      r.qty += qty;
      r.tag += Number(l.totalTagPrice || 0);
      r.pay += pay;
      r.sales! += Number(l.totalSalesPrice || 0);
      r.tfr! += Number(l.taxFree || 0);
      const rk = `${k}|${l.receiptNo}`;
      const rv = rcpt.get(rk) ?? { k, t: l.inputDT || "", pay: 0, qty: 0 };
      if (l.inputDT && (!rv.t || l.inputDT < rv.t)) rv.t = l.inputDT;
      rv.pay += pay; rv.qty += qty;
      rcpt.set(rk, rv);
      const c = categoryOf(l.productCode);
      if (l.productName && c !== "굿즈·부자재") CATALOG.set(l.productName.trim(), c);
      r.cat[c] ??= [0, 0];
      r.cat[c][0] += pay;
      r.cat[c][1] += qty;
    }
    process.stdout.write(`  sales ${a}~${b} (${lines.length} lines)\n`);
  }
  for (const [k, set] of receipts) map.get(k)!.rc = set.size;
  for (const v of rcpt.values()) {
    const h = String(Number(v.t.slice(11, 13)) || 0);
    const hr = map.get(v.k)!.hr!;
    hr[h] ??= [0, 0, 0];
    hr[h][0] += 1; hr[h][1] += v.pay; hr[h][2] += v.qty;
  }
  if (!process.argv.includes("--refetch-detail")) await collectTaxFree(from, to, row);
  return map;
}

// 외국인 매출 = 즉시환급(refundGubn=1)은 결제액 − 환급액, 사후환급(2)은 결제액. 환불 영수증(salesType=2)은 음수.
// 시트 "외국인 매출" 열과 일치 검증(도산 11/7·11/21·11/28, 2026-11-29).
// 입점 매장(사후환급)은 PlayMD에 면세 데이터가 없어 데이터마트에서 채운다(applyMartTF).
function applyMartTF(rows: DayRow[], data: MartTF[], from: string, to: string) {
  const at = new Map(rows.filter((r) => MART_TF_STORES.includes(r.s) && r.d >= from && r.d <= to).map((r) => [`${r.d}|${r.s}`, r]));
  for (const r of at.values()) { r.fx = 0; r.fxN = 0; r.nat = {}; }
  let n = 0;
  for (const t of data) {
    const r = at.get(`${t.d}|${t.s}`);
    if (!r) continue;
    r.fx += t.amt; r.fxN += t.n;
    const nat = iso3(t.nat);
    r.nat[nat] ??= [0, 0];
    r.nat[nat][0] += t.amt; r.nat[nat][1] += t.n;
    n += t.n;
  }
  console.log(`  mart taxfree ${from}~${to}: ${n}건 반영`);
}

async function collectTaxFree(from: string, to: string, row: (d: string, s: string) => DayRow) {
  for (const st of STORES) {
    if (MART_TF_STORES.includes(st.code)) continue;
    for (const [a, b] of windows(from, to, 4)) {
      const tf = asArray(
        await retry(() => getTaxFreeInfo({ from: ymd(a), to: ymd(b), shop: st.code }), `taxfree ${st.code} ${a}`),
        "getTaxFreeInfo"
      );
      for (const t of tf) {
        const sign = t.salesType === "2" ? -1 : 1;
        const net = Number(t.paymentAmount || 0) - (t.refundGubn === "1" ? Number(t.refundAmount || 0) : 0);
        const amt = sign * net;
        const r = row(fromYmd(t.salesDate), st.code);
        r.fx += amt;
        r.fxN += sign;
        const nation = (t.PassportInfo?.[0]?.passportNation || "UNK").trim() || "UNK";
        r.nat[nation] ??= [0, 0];
        r.nat[nation][0] += amt;
        r.nat[nation][1] += sign;
      }
    }
    process.stdout.write(`  taxfree ${st.label} done\n`);
  }
}

async function collectMash(from: string, to: string) {
  const vis = new Map<string, number>(); // `${d}|${place}`
  const ft = new Map<string, number>();
  const placesWithFt = new Set<string>();
  // mAsh는 1회 3개월 이하 권장 + 하루짜리 범위는 빈 배열 버그 → 월 단위로 쪼개되 최소 2일.
  for (const [a, b0] of windows(from, to, 31)) {
    const b = a === b0 ? addDays(b0, 1) : b0;
    const dash = await retry(
      () => getDashboardData({ dashboardUid: process.env.MASH_DASHBOARD_UID!, startDate: a, endDate: b }),
      `mash ${a}`
    );
    for (const w of Object.values(dash.widgets)) {
      if (w.name === "매장별 일평균 방문 횟수") {
        for (const r of w.data.records as any[]) vis.set(`${r.place_enter_daily}|${r.place}`, Number(r.total_count || 0));
      } else if (w.name === "일자별 유동 인구") {
        for (const r of w.data.records as any[]) {
          const k = `${r.event_source_enter_daily}|${r.place}`;
          ft.set(k, (ft.get(k) ?? 0) + Number(r.total_count || 0));
          placesWithFt.add(r.place);
        }
      }
    }
    process.stdout.write(`  mash ${a}~${b}\n`);
  }
  return { vis, ft, placesWithFt };
}

// mAsh "장 미의 대시보드"의 "시간대별 매장 방문 횟수"(일자 구분 없음) — 하루씩 조회. 단일일 조회 정상(2026-11-30 확인).
const MASH_HOURLY_UID = process.env.MASH_HOURLY_DASHBOARD_UID || "59efc7bf-96c8-4330-a59c-ae0be94f24ba";
async function collectMashHourly(from: string, to: string) {
  const out = new Map<string, Record<string, number>>(); // `${d}|${place}` -> {시: 방문}
  const days: string[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) days.push(d);
  let done = 0;
  for (const d of days) {
    try {
      const dash = await retry(() => getDashboardData({ dashboardUid: MASH_HOURLY_UID, startDate: d, endDate: d }), `mash-hourly ${d}`);
      for (const w of Object.values(dash.widgets)) {
        if (w.name !== "시간대별 매장 방문 횟수") continue;
        for (const r of w.data.records as any[]) {
          const h = String(parseInt(r.place_enter_hour, 10));
          const k = `${d}|${r.place}`;
          const m = out.get(k) ?? {};
          m[h] = (m[h] ?? 0) + Number(r.total_count || 0);
          out.set(k, m);
        }
      }
    } catch (e) {
      console.warn(`  mash-hourly ${d} 실패: ${(e as Error).message}`);
    }
    if (++done % 30 === 0) console.log(`  mash-hourly ${done}/${days.length}`);
  }
  return out;
}

// ---------- 마감보고 ----------
interface Report {
  store: string;
  date: string;
  ts: string;
  title: string;
  text: string;
  sections: Record<string, string>; // "[품절]" 같은 소제목 및 "• 매출" 같은 대제목 -> 본문
  nums: { target?: number; mtd?: number; fittings?: number; daySales?: number };
  ai?: ReportAIResult; // Claude 요약·액션(ai.ts). 한 번 만들면 재사용
}

// 레포가 public이라 직원 이름·근태가 담긴 "마감 인원 보고" 블록은 원문에서 통째로 제거한다.
function stripStaff(text: string): string {
  const out: string[] = [];
  let skip = false;
  for (const line of text.split("\n")) {
    const t = line.trim();
    if (/^[•·]/.test(t)) skip = /인원|근태/.test(t);
    // 제목 없이 다른 섹션에 "OOO, OOO 근태 이상 없음"을 쓰는 매장도 있어 줄 단위로도 제거
    if (!skip && !/근태|근무\s*인원|출근|퇴근/.test(t)) out.push(line);
  }
  return out.join("\n");
}

function parseReport(store: string, ts: string, rawText: string): Report {
  const text = stripStaff(rawText);
  const lines = text.split("\n");
  const title = lines[0].trim();
  const dm = title.match(/(\d{4}-\d{2}-\d{2})/);
  const date = dm ? dm[1] : iso(new Date(Number(ts) * 1000 + 9 * 3600 * 1000));
  const sections: Record<string, string> = {};
  let major = "";
  let cur = "";
  for (const raw of lines.slice(1)) {
    const line = raw.trim();
    const mj = line.match(/^[•·]\s*_?(.+?)_?$/);
    const sub = line.match(/^\[(.+?)\]\s*(.*)$/);
    if (mj && !line.includes(":")) {
      major = mj[1].trim();
      cur = major;
      sections[cur] ??= "";
      continue;
    }
    if (sub) {
      cur = sub[1].trim();
      sections[cur] ??= "";
      if (sub[2]) sections[cur] += sub[2] + "\n";
      continue;
    }
    if (!cur) continue;
    if (line) sections[cur] += line + "\n";
  }
  for (const k of Object.keys(sections)) sections[k] = sections[k].trim();
  const num = (re: RegExp) => {
    const m = text.match(re);
    return m ? Number(m[1].replaceAll(",", "")) : undefined;
  };
  return {
    store,
    date,
    ts,
    title,
    text,
    sections,
    nums: {
      target: num(/목표\s*매출\s*:\s*([\d,]+)/),
      mtd: num(/누계\s*매출\s*:\s*([\d,]+)/),
      fittings: num(/피팅\s*건수\s*:?\s*([\d,]+)/),
      daySales: num(/당일\s*매출\s*:\s*([\d,]+)/),
    },
  };
}

async function collectReports(sinceIso: string, existing: Report[]) {
  const byKey = new Map(existing.map((r) => [`${r.store}|${r.ts}`, r]));
  const oldest = String(Math.floor(new Date(`${sinceIso}T00:00:00+09:00`).getTime() / 1000));
  const channels = await listStoreReportChannels();
  for (const ch of channels) {
    const store = storeNameFromChannel(ch.name);
    const msgs = await retry(() => getChannelMessages(ch.id, oldest), `slack ${ch.name}`);
    let n = 0;
    for (const m of msgs) {
      const text = m.text ?? "";
      if (!text.includes("마감")) continue; // 오픈보고·잡담 제외
      const key = `${store}|${m.ts}`;
      const p = parseReport(store, m.ts, text);
      const old = byKey.get(key);
      if (old?.ai && (!old.text || old.text === p.text)) p.ai = old.ai; // 내용이 그대로면 분석 재사용
      byKey.set(key, p);
      n++;
    }
    console.log(`  slack ${ch.name}: 마감보고 ${n}건`);
  }
  const cutoff = addDays(kstToday(), -REPORT_KEEP_DAYS);
  return [...byKey.values()].filter((r) => r.date >= cutoff).sort((a, b) => (a.date + a.ts).localeCompare(b.date + b.ts));
}

// ---------- main ----------
async function main() {
  const full = process.argv.includes("--full");
  const yesterday = addDays(kstToday(), -1);
  const prev = full ? { rows: [], reports: [], digests: {} } : loadPrevious();
  let rows: DayRow[] = prev.rows;
  const lastPrev = rows.reduce((m, r) => (r.d > m ? r.d : m), "");
  await loadProductMaster();

  if (process.argv.includes("--render-only")) return render(rows, prev.reports, lastPrev, prev.digests);
  if (process.argv.includes("--refetch-detail")) {
    // 기존 이력의 매출 상세(판매가·환급·시간대 영수증·카테고리 등)와 시간대별 방문만 다시 받아 교체(방문·유동·면세·국적은 유지).
    const first = rows.reduce((m, r) => (r.d < m ? r.d : m), "9999");
    console.log(`refetch-detail ${first} ~ ${lastPrev}`);
    const sales = await collectSales(first, lastPrev);
    const hourly = await collectMashHourly(first, lastPrev);
    const placeOf = new Map(STORES.map((s) => [s.code, s.mash]));
    for (const r of rows) {
      const n = sales.get(`${r.d}|${r.s}`);
      if (n) { r.rc = n.rc; r.qty = n.qty; r.tag = n.tag; r.pay = n.pay; r.sales = n.sales; r.tfr = n.tfr; r.cat = n.cat; r.hr = n.hr; }
      const p = placeOf.get(r.s);
      if (p) r.hv = hourly.get(`${r.d}|${p}`) ?? {};
    }
    return render(rows, prev.reports, lastPrev, prev.digests);
  }
  const omFile = process.argv.indexOf("--mart-om-file");
  if (omFile > 0 || process.argv.includes("--backfill-members")) {
    // 자사몰 연동: --backfill-members = PlayMD로 전 기간 연동 건수 다시 받기, --mart-om-file = 자사몰 구매 이력(커넥터로 받은 [{d,s,n,bn,ba}] 집계 JSON) 반영
    if (process.argv.includes("--backfill-members")) {
      const om = await collectMembers(MEMBER_START, lastPrev);
      for (const r of rows) { const v = om.get(`${r.d}|${r.s}`); if (v) r.om = v; }
    }
    if (omFile > 0) applyMartOB(rows, JSON.parse(readFileSync(process.argv[omFile + 1], "utf8")));
    return render(rows, prev.reports, lastPrev, prev.digests);
  }
  const tfFile = process.argv.indexOf("--mart-tf-file");
  if (tfFile > 0 || process.argv.includes("--mart-tf")) {
    // 입점 매장 외국인 매출 전 기간 재반영: 파일(커넥터로 내려받은 JSON) 또는 BigQuery 직접 조회
    const mf = process.argv.indexOf("--mart-from"); // 이 날짜부터만 교체(그 이전 값은 유지)
    const first = mf > 0 ? process.argv[mf + 1] : rows.reduce((m, r) => (r.d < m ? r.d : m), "9999");
    const data = tfFile > 0 ? (JSON.parse(readFileSync(process.argv[tfFile + 1], "utf8")) as MartTF[]).map((t) => ({ ...t, amt: Number(t.amt), n: Number(t.n) })) : await getMartTaxFree(first, lastPrev);
    if (!data) throw new Error("마트 조회 불가(GCP 인증 없음)");
    applyMartTF(rows, data, first, lastPrev);
    return render(rows, prev.reports, lastPrev, prev.digests);
  }
  if (process.argv.includes("--ai-only")) {
    const digests = await enrichWithAI(prev.reports, prev.digests);
    return render(rows, prev.reports, lastPrev, digests);
  }

  // 최근 7일은 매번 다시 받아 환불·지연 입력 반영. 오늘(부분 적재)은 제외 — 10시 실행 기준 어제까지 확정.
  const from = rows.length ? addDays(lastPrev < yesterday ? lastPrev : yesterday, -REFETCH_DAYS + 1) : HISTORY_START;
  const to = yesterday;
  console.log(`refresh ${from} ~ ${to}${full ? " (full)" : ""}`);

  const sales = await collectSales(from, to);
  const mash = await collectMash(from, to);
  const hourly = await collectMashHourly(from, to);
  // 실패하면 직전 값을 유지(대시보드 갱신 자체는 계속)
  const prevRow = new Map(rows.filter((r) => r.d >= from).map((r) => [`${r.d}|${r.s}`, r]));
  const members = await collectMembers(from, to).catch((e) => { console.warn(`  members 실패(직전 값 유지): ${(e as Error).message}`); return null; });

  // 마트 조회가 안 되면(인증 없음·장애) 입점 매장 외국인 매출은 직전 값을 유지
  const prevTF = new Map(rows.filter((r) => r.d >= from && MART_TF_STORES.includes(r.s)).map((r) => [`${r.d}|${r.s}`, r]));
  rows = rows.filter((r) => r.d < from);
  for (let d = from; d <= to; d = addDays(d, 1)) {
    for (const st of STORES) {
      const r = sales.get(`${d}|${st.code}`) ?? {
        d, s: st.code, ft: null, vis: null, rc: 0, qty: 0, tag: 0, pay: 0, fx: 0, fxN: 0, nat: {}, cat: {},
      };
      if (st.mash) {
        r.vis = mash.vis.get(`${d}|${st.mash}`) ?? null;
        r.ft = mash.placesWithFt.has(st.mash) ? mash.ft.get(`${d}|${st.mash}`) ?? null : null;
        r.hv = hourly.get(`${d}|${st.mash}`) ?? {};
      }
      const old = prevRow.get(`${d}|${st.code}`);
      const om = members?.get(`${d}|${st.code}`) ?? old?.om;
      if (om) r.om = om;
      if (old?.ob) r.ob = old.ob; // 마트 값은 별도 반영 전까지 유지
      if (r.rc === 0 && r.pay === 0 && !r.vis) continue; // 오픈 전/휴점: 행 생략
      rows.push(r);
    }
  }
  rows.sort((a, b) => (a.d === b.d ? a.s.localeCompare(b.s) : a.d.localeCompare(b.d)));
  const martTF = await getMartTaxFree(from, to);
  if (martTF) applyMartTF(rows, martTF, from, to);
  else {
    console.warn("  mart taxfree 건너뜀(GCP 인증 없음) — 입점 매장 외국인 매출은 직전 값 유지");
    for (const r of rows) { const p = prevTF.get(`${r.d}|${r.s}`); if (p) { r.fx = p.fx; r.fxN = p.fxN; r.nat = p.nat; } }
  }

  // 원문은 최근 14일만 남기므로 그보다 조금 넓게(16일) 다시 받아 원문을 채운다.
  const reportSince = prev.reports.length ? addDays(to, -15) : addDays(kstToday(), -REPORT_KEEP_DAYS);
  const reports = await collectReports(reportSince, prev.reports);
  const digests = await enrichWithAI(reports, prev.digests);
  render(rows, reports, to, digests);
}

// 원문이 있는데 아직 분석 안 된 마감보고만 Claude로 분석하고, 새로 분석된 날짜의 전사 다이제스트를 다시 만든다.
async function enrichWithAI(reports: Report[], digests: Record<string, DigestAIResult>) {
  if (!aiEnabled()) { console.log("  ai: ANTHROPIC_API_KEY 없음 — 건너뜀"); return digests; }
  const todo = reports.filter((r) => r.text && !r.ai);
  console.log(`  ai: 마감보고 ${todo.length}건 분석`);
  await mapLimit(todo, 4, async (r) => { r.ai = (await analyzeReport(r.store, r.date, r.text)) ?? undefined; });
  const touched = new Set(todo.filter((r) => r.ai).map((r) => r.date));
  for (const r of reports) if (r.ai && !digests[r.date]) touched.add(r.date);
  const out = { ...digests };
  await mapLimit([...touched].sort(), 3, async (date) => {
    const items = reports.filter((r) => r.date === date && r.ai).map((r) => ({ store: r.store, ai: r.ai! }));
    if (!items.length) return;
    const d = await buildDigest(date, items);
    if (d) out[date] = d;
  });
  console.log(`  ai: 다이제스트 ${touched.size}일 갱신`);
  const cutoff = addDays(kstToday(), -REPORT_KEEP_DAYS);
  for (const k of Object.keys(out)) if (k < cutoff) delete out[k];
  return out;
}

// 매장 영수증 중 자사몰 회원이 연결된 건수·금액. 회원 ID는 유무만 보고 버린다.
const MEMBER_START = "2026-03-03"; // 매장 회원 연동 시작일(그 전은 연동 자체가 없어 값 없음)
async function collectMembers(from: string, to: string) {
  const out = new Map<string, [number, number]>();
  const a0 = from < MEMBER_START ? MEMBER_START : from;
  const jobs = STORES.flatMap((st) => windows(a0, to, 3).map(([a, b]) => ({ st, a, b })));
  let done = 0;
  await mapLimit(jobs, 4, async ({ st, a, b }) => {
    const list = asArray(await retry(() => getSalesReceipts({ shop: st.code, from: ymd(a), to: ymd(b) }), `members ${st.code} ${a}`), "getSalesReceipts");
    const seen = new Set<string>();
    for (let d = a; d <= b; d = addDays(d, 1)) out.set(`${d}|${st.code}`, [0, 0]);
    for (const r of list) {
      if (!String(r.externalCustomerId ?? "").trim() || seen.has(r.receiptNo)) continue;
      seen.add(r.receiptNo);
      const o = out.get(`${fromYmd(r.salesDate.replaceAll("-", "").slice(0, 8))}|${st.code}`);
      if (o) { o[0] += 1; o[1] += Number(r.paymentAmount || 0); }
    }
    if (++done % 100 === 0) console.log(`  members ${done}/${jobs.length}`);
  });
  return out;
}

interface MartOB { d: string; s: string; n: number; bn: number; ba: number }
// 파일에 있는 날짜 범위만 교체. 범위 안인데 행이 없으면 0건.
// s가 "TOTAL"인 행이 있으면 검산용 합계로 쓰고, 맞지 않으면 반영하지 않고 중단.
function applyMartOB(rows: DayRow[], input: MartOB[]) {
  const total = input.find((x) => x.s === "TOTAL");
  const data = input.filter((x) => x.s !== "TOTAL");
  if (!data.length) throw new Error("자사몰 구매이력 데이터 0건");
  if (total) for (const k of ["n", "bn", "ba"] as const) {
    const sum = data.reduce((v, x) => v + Number(x[k]), 0);
    if (sum !== Number(total[k])) throw new Error(`자사몰 구매이력 검산 불일치 ${k}: 합 ${sum} ≠ TOTAL ${total[k]}`);
  }
  const ds = data.map((x) => x.d).sort();
  const from = ds[0] > MEMBER_START ? ds[0] : MEMBER_START, to = ds[ds.length - 1];
  const m = new Map(data.map((x) => [`${x.d}|${x.s}`, x]));
  let n = 0;
  for (const r of rows) if (r.d >= from && r.d <= to) { const x = m.get(`${r.d}|${r.s}`); r.ob = [Number(x?.bn ?? 0), Number(x?.ba ?? 0), Number(x?.n ?? 0)]; n += r.ob[0]; }
  console.log(`  mart 자사몰 구매이력 ${from}~${to}: ${n}건 반영`);
}

// PlayMD 상품 마스터로 상품명 사전 보강(실패해도 판매 기록 기반 사전으로 진행)
async function loadProductMaster() {
  try {
    const list = await getProductMaster();
    if (!Array.isArray(list)) return;
    for (const p of list) {
      const c = categoryOf(p.productCode || "");
      if (p.productName && c !== "굿즈·부자재" && c !== "기타") CATALOG.set(p.productName.trim(), c);
    }
    console.log(`  product master ${list.length}개 → 사전 ${CATALOG.size}개`);
  } catch (e) {
    console.warn(`  product master 실패: ${(e as Error).message}`);
  }
}

function render(rows: DayRow[], rawReports: Report[], to: string, digests: Record<string, DigestAIResult> = {}) {
  // 원문이 있으면 항상 다시 파싱·정제(직원 정보 제거 규칙 변경 반영). 원문은 최근 14일만 싣는다(용량).
  const rawCutoff = addDays(to, -13);
  const reports = rawReports
    .map((r) => (r.text ? { ...parseReport(r.store, r.ts, r.text), ai: r.ai } : r))
    .map((r) => (r.date >= rawCutoff ? r : { ...r, text: "" }));
  const generatedAt = new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 16).replace("T", " ");
  const payload = {
    generatedAt,
    lastDate: to,
    stores: STORES.map(({ code, label, type, mash: place }) => ({
      code,
      label,
      type,
      hasVis: !!place,
      hasFt: rows.some((r) => r.s === code && r.ft != null),
    })),
    rows,
    reports,
    digests,
    products: Object.fromEntries([...CATALOG.entries()].sort()),
  };
  const enc = encrypt(JSON.stringify(payload), env("STORE_DASHBOARD_PASSCODE"));
  const tpl = readFileSync(TEMPLATE, "utf8");
  const html = tpl.replace("__ENCRYPTED_PAYLOAD__", () => JSON.stringify(enc)).replaceAll("__GENERATED_AT__", generatedAt);
  mkdirSync(dirname(WEB_OUT), { recursive: true });
  writeFileSync(WEB_OUT, html, "utf8");
  console.log(`written ${WEB_OUT} rows=${rows.length} reports=${reports.length} size=${html.length}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
