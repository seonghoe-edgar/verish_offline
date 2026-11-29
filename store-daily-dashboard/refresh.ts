// 매장별 일/주/월 대시보드 스냅샷 생성기.
//
// 소스 (전부 verish_offline의 검증된 클라이언트를 그대로 재사용):
//   - PlayMD getSalesDetailInfo  -> 영수증 건수 / 판매수량 / 실결제액 / 카테고리(상품코드 4~5번째 글자)
//   - PlayMD getTaxFreeInfo      -> 외국인(면세) 매출, 여권 국적별 매출
//   - mAsh "삭제금지)매출시트 기입 자동화" 대시보드 -> 방문객수, 유동인구
//   - Slack "*-오픈마감보고" / "*-중간관리자" 채널 -> 마감보고 원문 + 섹션 파싱
// 지표 공식은 verish_offline/src/report/storeMetrics.ts(★Verish_Offline_Store_Master 시트와 100% 일치 검증)와 동일.
//
// 실행: verish_offline 폴더에서  npx tsx ../online/store-daily-dashboard/refresh.ts [--full]
//   (cwd가 verish_offline이어야 그 폴더의 .env가 로드된다 — run-refresh.ps1이 이렇게 실행)
// 레포가 public이라 결과 HTML은 패스코드(STORE_DASHBOARD_PASSCODE)로 AES-GCM 암호화해서만 커밋한다.
// 추가로 마감보고의 직원 이름·근태 블록은 stripStaff()로 제거. 평문 캐시(cache/)는 .gitignore 대상.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { pbkdf2Sync, randomBytes, createCipheriv } from "node:crypto";

function encrypt(plain: string, passcode: string) {
  const salt = randomBytes(16);
  const iv = randomBytes(12);
  const iter = 150000;
  const key = pbkdf2Sync(passcode, salt, iter, 32, "sha256");
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final(), c.getAuthTag()]); // WebCrypto: ct||tag
  return { v: 1, iter, salt: salt.toString("base64"), iv: iv.toString("base64"), ct: ct.toString("base64") };
}
function requirePasscode(): string {
  const p = process.env.STORE_DASHBOARD_PASSCODE;
  if (!p) throw new Error("STORE_DASHBOARD_PASSCODE가 verish_offline/.env에 없음");
  return p;
}
import { getSalesDetailInfo, getTaxFreeInfo } from "../../verish_offline/src/endpoints/index.js";
import { getDashboardData } from "../../verish_offline/src/mash/index.js";
import {
  listStoreReportChannels,
  getChannelMessages,
  storeNameFromChannel,
} from "../../verish_offline/src/slack/index.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const CACHE_DIR = join(HERE, "cache");
const DAILY_CACHE = join(CACHE_DIR, "daily.json");
const REPORT_CACHE = join(CACHE_DIR, "reports.json");
const WEB_OUT = join(HERE, "..", "store-daily-dashboard-web", "index.html");
const TEMPLATE = join(HERE, "template.html");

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
  pay: number; // 실결제
  fx: number; // 외국인(면세) 실결제
  fxN: number; // 면세 영수증 수
  nat: Record<string, [number, number]>; // 국적 -> [금액, 건수]
  cat: Record<string, [number, number]>; // 카테고리 -> [실결제, 수량]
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
async function collectSales(from: string, to: string) {
  const map = new Map<string, DayRow>();
  const known = new Set(STORES.map((s) => s.code));
  const row = (d: string, s: string): DayRow => {
    const k = `${d}|${s}`;
    if (!map.has(k))
      map.set(k, { d, s, ft: null, vis: null, rc: 0, qty: 0, tag: 0, pay: 0, fx: 0, fxN: 0, nat: {}, cat: {} });
    return map.get(k)!;
  };
  const receipts = new Map<string, Set<string>>();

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
      const c = categoryOf(l.productCode);
      r.cat[c] ??= [0, 0];
      r.cat[c][0] += pay;
      r.cat[c][1] += qty;
    }
    process.stdout.write(`  sales ${a}~${b} (${lines.length} lines)\n`);
  }
  for (const [k, set] of receipts) map.get(k)!.rc = set.size;
  await collectTaxFree(from, to, row);
  return map;
}

// 외국인 매출 = 즉시환급(refundGubn=1)은 결제액 − 환급액, 사후환급(2)은 결제액. 환불 영수증(salesType=2)은 음수.
// 시트 "외국인 매출" 열과 일치 검증(도산 11/7·11/21·11/28, 2026-11-29).
async function collectTaxFree(from: string, to: string, row: (d: string, s: string) => DayRow) {
  for (const st of STORES) {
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

// ---------- 마감보고 ----------
interface Report {
  store: string;
  date: string;
  ts: string;
  title: string;
  text: string;
  sections: Record<string, string>; // "[품절]" 같은 소제목 및 "• 매출" 같은 대제목 -> 본문
  nums: { target?: number; mtd?: number; fittings?: number; daySales?: number };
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
      byKey.set(`${store}|${m.ts}`, parseReport(store, m.ts, text));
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
  mkdirSync(CACHE_DIR, { recursive: true });

  const yesterday = addDays(kstToday(), -1);
  let rows: DayRow[] = !full && existsSync(DAILY_CACHE) ? JSON.parse(readFileSync(DAILY_CACHE, "utf8")) : [];
  if (process.argv.includes("--refetch-taxfree")) {
    // 캐시 전 기간의 면세(외국인·국적) 값만 다시 받아 교체(공식 변경 시 사용).
    const byKey = new Map(rows.map((r) => [`${r.d}|${r.s}`, r]));
    for (const r of rows) { r.fx = 0; r.fxN = 0; r.nat = {}; }
    const first = rows.reduce((m, r) => (r.d < m ? r.d : m), "9999");
    const last = rows.reduce((m, r) => (r.d > m ? r.d : m), "");
    const dummy: DayRow = { d: "", s: "", ft: null, vis: null, rc: 0, qty: 0, tag: 0, pay: 0, fx: 0, fxN: 0, nat: {}, cat: {} };
    await collectTaxFree(first, last, (d, s) => byKey.get(`${d}|${s}`) ?? dummy);
    writeFileSync(DAILY_CACHE, JSON.stringify(rows));
    const reports: Report[] = existsSync(REPORT_CACHE) ? JSON.parse(readFileSync(REPORT_CACHE, "utf8")) : [];
    return render(rows, reports, last);
  }
  if (process.argv.includes("--render-only")) {
    // 수집 없이 캐시로 HTML만 다시 만든다(템플릿 수정 확인용).
    const reports: Report[] = existsSync(REPORT_CACHE) ? JSON.parse(readFileSync(REPORT_CACHE, "utf8")) : [];
    return render(rows, reports, rows.reduce((m, r) => (r.d > m ? r.d : m), ""));
  }
  const lastCached = rows.reduce((m, r) => (r.d > m ? r.d : m), "");
  const from = rows.length ? addDays(lastCached < yesterday ? lastCached : yesterday, -REFETCH_DAYS + 1) : HISTORY_START;
  // 오늘(부분 적재)은 넣지 않는다 — 10시 실행 기준 어제까지 확정.
  const to = yesterday;
  console.log(`refresh ${from} ~ ${to}${full ? " (full)" : ""}`);

  const sales = await collectSales(from, to);
  const mash = await collectMash(from, to);

  rows = rows.filter((r) => r.d < from);
  for (let d = from; d <= to; d = addDays(d, 1)) {
    for (const st of STORES) {
      const r = sales.get(`${d}|${st.code}`) ?? {
        d, s: st.code, ft: null, vis: null, rc: 0, qty: 0, tag: 0, pay: 0, fx: 0, fxN: 0, nat: {}, cat: {},
      };
      if (st.mash) {
        const v = mash.vis.get(`${d}|${st.mash}`);
        r.vis = v ?? null;
        r.ft = mash.placesWithFt.has(st.mash) ? mash.ft.get(`${d}|${st.mash}`) ?? null : null;
      }
      if (r.rc === 0 && r.pay === 0 && !r.vis) continue; // 오픈 전/휴점: 행 생략
      rows.push(r);
    }
  }
  rows.sort((a, b) => (a.d === b.d ? a.s.localeCompare(b.s) : a.d.localeCompare(b.d)));
  writeFileSync(DAILY_CACHE, JSON.stringify(rows));

  const prevReports: Report[] = !full && existsSync(REPORT_CACHE) ? JSON.parse(readFileSync(REPORT_CACHE, "utf8")) : [];
  const reportSince = prevReports.length ? addDays(to, -REFETCH_DAYS) : addDays(kstToday(), -REPORT_KEEP_DAYS);
  const reports = await collectReports(reportSince, prevReports);
  writeFileSync(REPORT_CACHE, JSON.stringify(reports));
  render(rows, reports, to);
}

function render(rows: DayRow[], rawReports: Report[], to: string) {
  // 캐시에 예전 형식/직원 블록이 남아 있어도 출력 직전에 항상 다시 파싱·정제한다.
  // 페이지 용량 때문에 원문(text)은 최근 14일만 싣고, 그 이전은 파싱된 섹션만 남긴다.
  const rawCutoff = addDays(to, -13);
  const reports = rawReports
    .map((r) => parseReport(r.store, r.ts, r.text))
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
  };

  const enc = encrypt(JSON.stringify(payload), requirePasscode());
  const tpl = readFileSync(TEMPLATE, "utf8");
  const html = tpl.replace("__ENCRYPTED_PAYLOAD__", () => JSON.stringify(enc)).replaceAll("__GENERATED_AT__", generatedAt);
  mkdirSync(dirname(WEB_OUT), { recursive: true });
  writeFileSync(WEB_OUT, html, "utf8");
  if (process.argv.includes("--plain")) writeFileSync(join(CACHE_DIR, "payload.json"), JSON.stringify(payload));
  console.log(`written ${WEB_OUT} rows=${rows.length} reports=${reports.length} size=${html.length}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
