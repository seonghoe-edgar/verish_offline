// 주간 점검 자료 생성: 배포본(index.html)을 복호화해 지난주 수요일~어제(화) 7일을 직전 7일과 비교하고,
// 전체·매장별 지표 변화, 시간대 인력 신호, 데이터 이상, 마감보고 이슈(AI 액션)를 마크다운으로 출력한다.
// 매주 수요일 예약 작업이 이 출력을 읽어 Notion "오프라인 세일즈 위클리" 아래 점검 문서를 만든다.
// 실행: node store-daily-dashboard/weekly-review.ts [--from YYYY-MM-DD] [--to YYYY-MM-DD] > out.md   (기본 to = 어제 KST, 데이터 없는 날은 제외)
// 출력에는 매출 수치가 평문으로 들어가므로 파일은 스크래치/임시 폴더에만 두고 레포에 커밋하지 않는다.
import { readFileSync } from "node:fs";
import { pbkdf2Sync, createDecipheriv } from "node:crypto";
import { gunzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const envText = (() => { try { return readFileSync(join(HERE, "..", "..", "verish_offline", ".env"), "utf8"); } catch { return ""; } })();
const pass = process.env.STORE_DASHBOARD_PASSCODE || envText.match(/^STORE_DASHBOARD_PASSCODE=(.*)$/m)?.[1].trim();
if (!pass) throw new Error("STORE_DASHBOARD_PASSCODE 없음");
const html = readFileSync(join(HERE, "..", "store-daily-dashboard-web", "index.html"), "utf8");
const enc = JSON.parse(html.match(/const ENC = ({.*?});/)![1]);
const buf = Buffer.from(enc.ct, "base64");
const dc = createDecipheriv("aes-256-gcm", pbkdf2Sync(pass, Buffer.from(enc.salt, "base64"), enc.iter, 32, "sha256"), Buffer.from(enc.iv, "base64"));
dc.setAuthTag(buf.subarray(buf.length - 16));
const P = JSON.parse(gunzipSync(Buffer.concat([dc.update(buf.subarray(0, buf.length - 16)), dc.final()])).toString("utf8"));

// 템플릿과 같은 방문 센서 미운영 기간
const VIS_OFF: Record<string, [string, string | null]> = { VRMDFS: ["2026-12-01", null] };
for (const r of P.rows) { const o = VIS_OFF[r.s]; if (o && r.d >= o[0] && (!o[1] || r.d <= o[1])) { r.vis = null; r.hv = {}; r.visOff = true; } }

const addDays = (iso: string, n: number) => { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
const kstToday = () => new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
// 기본: 어제까지 7일. --from 을 주면 그날부터(지난 문서에서 빠진 날 포함). 데이터가 아직 없는 날은 빼고 다음 주로 넘긴다.
const TO_REQ = arg("--to") ?? addDays(kstToday(), -1);
const FROM = arg("--from") ?? addDays(TO_REQ, -6);
const LAST = P.rows.filter((r: any) => r.rc > 0 || r.pay > 0).reduce((m: string, r: any) => (r.d > m ? r.d : m), "");
const TO = LAST && LAST < TO_REQ ? LAST : TO_REQ;
const SPAN = Math.round((Date.parse(TO) - Date.parse(FROM)) / 864e5) + 1;
const PTO = addDays(FROM, -1), PFROM = addDays(PTO, -(SPAN - 1));
const DOWK = ["일", "월", "화", "수", "목", "금", "토"];
const md = (iso: string) => `${Number(iso.slice(5, 7))}/${Number(iso.slice(8))}(${DOWK[new Date(iso + "T00:00:00Z").getUTCDay()]})`;

const NATION: Record<string, string> = { CHN: "중국", TWN: "대만", JPN: "일본", USA: "미국", SGP: "싱가포르", CAN: "캐나다", IDN: "인도네시아", AUS: "호주", HKG: "홍콩", MYS: "말레이시아", THA: "태국", VNM: "베트남", PHL: "필리핀", GBR: "영국", FRA: "프랑스", DEU: "독일", MAC: "마카오", MNG: "몽골", RUS: "러시아", NZL: "뉴질랜드", IND: "인도", KAZ: "카자흐스탄", UNK: "미상" };

function agg(rows: any[]) {
  const a: any = { ft: 0, ftConv: 0, visFt: 0, vis: 0, rcVis: 0, rc: 0, qty: 0, pay: 0, tag: 0, sales: 0, fx: 0, nat: {}, cat: {}, days: new Set(), visDays: 0, ftDays: 0, badVis: [] as string[], visOff: 0 };
  for (const r of rows) {
    a.days.add(r.d); a.rc += r.rc; a.qty += r.qty; a.pay += r.pay; a.tag += r.tag; a.sales += r.sales ?? r.pay; a.fx += r.fx;
    if (r.visOff) a.visOff++;
    const ok = r.vis != null && r.vis > 0 && r.rc <= r.vis;
    if (ok) { a.vis += r.vis; a.rcVis += r.rc; a.visDays++; } else if (r.vis > 0) a.badVis.push(r.d);
    if (r.ft != null && r.ft > 0) { a.ft += r.ft; a.ftDays++; if (ok) { a.ftConv += r.ft; a.visFt += r.vis; } }
    for (const [k, [m]] of Object.entries(r.nat ?? {}) as any) a.nat[k] = (a.nat[k] ?? 0) + m;
    for (const [k, [m]] of Object.entries(r.cat ?? {}) as any) a.cat[k] = (a.cat[k] ?? 0) + m;
  }
  a.conv = a.vis > 0 ? a.rcVis / a.vis : null;
  a.visitConv = a.ftConv > 0 ? a.visFt / a.ftConv : null;
  a.aov = a.rc ? a.pay / a.rc : null;
  a.upt = a.rc ? a.qty / a.rc : null;
  a.fxShare = a.pay ? a.fx / a.pay : null;
  a.disc = a.tag ? 1 - a.sales / a.tag : null;
  return a;
}
const rowsOf = (code: string | null, f: string, t: string) => P.rows.filter((r: any) => r.d >= f && r.d <= t && (!code || r.s === code));

const won = (v: number | null) => v == null ? "–" : v >= 1e8 ? `${(v / 1e8).toFixed(2)}억` : `${Math.round(v / 1e4).toLocaleString()}만`;
const num = (v: number | null) => v == null ? "–" : Math.round(v).toLocaleString();
const pct = (v: number | null, d = 1) => v == null ? "–" : `${(v * 100).toFixed(d)}%`;
const rel = (a: number | null, b: number | null) => a == null || !b ? null : a / b - 1;
const sg = (v: number | null, d = 0) => v == null ? "" : `${v >= 0 ? "+" : ""}${(v * 100).toFixed(d)}%`;
const pp = (a: number | null, b: number | null) => a == null || b == null ? "" : `${a - b >= 0 ? "+" : ""}${((a - b) * 100).toFixed(1)}%p`;

function kpiRow(name: string, c: any, p: any) {
  return `| ${name} | ${won(c.pay)} (${sg(rel(c.pay, p.pay))}) | ${num(c.rc)} (${sg(rel(c.rc, p.rc))}) | ${c.visDays ? num(c.vis) : c.visOff ? "센서 미운영" : "–"} ${c.visDays && p.visDays ? `(${sg(rel(c.vis / c.visDays, p.vis / p.visDays))}/일)` : ""} | ${pct(c.conv)} ${pp(c.conv, p.conv)} | ${num(c.aov)} (${sg(rel(c.aov, p.aov))}) | ${c.upt?.toFixed(2) ?? "–"} | ${pct(c.fxShare, 0)} ${pp(c.fxShare, p.fxShare)} | ${pct(c.disc)} ${pp(c.disc, p.disc)} |`;
}

// 매출 변화 분해(대시보드 '지금 할 일'과 같은 규칙, 주 단위 임계 ±10%)
function diagnose(c: any, p: any) {
  const dPay = rel(c.pay, p.pay); if (dPay == null || Math.abs(dPay) < 0.1) return null;
  const dVis = c.visDays && p.visDays ? rel(c.vis / c.visDays, p.vis / p.visDays) : null;
  const dConv = c.conv != null && p.conv != null ? c.conv - p.conv : null;
  const dAov = rel(c.aov, p.aov);
  if (dPay > 0) return "매출 호조";
  if (dVis != null && dVis <= -0.1 && (dConv == null || dConv > -0.03)) return "유입 감소형";
  if (dConv != null && dConv <= -0.03) return "전환 하락형";
  if (dAov != null && dAov <= -0.08) return "객단가 하락형";
  return "매출 감소(복합)";
}

// 시간대: 최근 4주 피크인데 전환 낮은 시간(대시보드 시간대 탭과 같은 기준)
function hourlyFlags(code: string) {
  const rows = rowsOf(code, addDays(TO, -27), TO).filter((r: any) => r.hr && r.hv && Object.keys(r.hv).length);
  if (rows.length < 7) return [];
  const h: Record<string, { vis: number; rc: number }> = {};
  for (const r of rows) {
    const open = new Set(Object.keys(r.hv).filter((k) => r.hv[k] > 0));
    if (r.rc > (r.vis ?? 0) && r.vis) continue;
    for (const k of open) { h[k] ??= { vis: 0, rc: 0 }; h[k].vis += r.hv[k]; h[k].rc += r.hr?.[k]?.[0] ?? 0; }
  }
  const hs = Object.keys(h).filter((k) => h[k].vis > 0);
  const tv = hs.reduce((s, k) => s + h[k].vis, 0), tr = hs.reduce((s, k) => s + h[k].rc, 0);
  if (!tv || !tr) return [];
  const avg = tr / tv, share = 1 / hs.length;
  return hs.filter((k) => h[k].vis / tv >= share * 1.2 && h[k].rc / h[k].vis / avg <= 0.85).map((k) => `${k}시(방문 ${(h[k].vis / tv * 100).toFixed(0)}%, 전환지수 ${(h[k].rc / h[k].vis / avg).toFixed(2)})`);
}

const reports = P.reports.filter((r: any) => r.date >= FROM && r.date <= TO);
const out: string[] = [];
out.push(`# 매장 주간 점검 자료 ${md(FROM)}~${md(TO)} (비교: ${md(PFROM)}~${md(PTO)})`);
out.push(`데이터: 매장 데일리 대시보드(PlayMD·mAsh·면세·Slack 마감보고). 대시보드: https://verish-offline-22hq.vercel.app`);
out.push(`COVERED_TO=${TO}  (기간 ${SPAN}일, 비교 기간도 같은 길이)`);
if (TO < TO_REQ) out.push(`⚠ ${md(addDays(TO, 1))}~${md(TO_REQ)} 데이터는 아직 갱신 전이라 이번 문서에서 제외 — 다음 주 문서에 포함`);

out.push(`\n## 전체 KPI`);
out.push(`| 구분 | 매출(전주비) | 영수증 | 방문객(일평균 변화) | 구매전환 | 객단가 | UPT | 외국인 비중 | 할인율 |`);
out.push(`|---|---|---|---|---|---|---|---|---|`);
const totC = agg(rowsOf(null, FROM, TO)), totP = agg(rowsOf(null, PFROM, PTO));
out.push(kpiRow("전체", totC, totP));
for (const st of P.stores) out.push(kpiRow(st.label, agg(rowsOf(st.code, FROM, TO)), agg(rowsOf(st.code, PFROM, PTO))));

out.push(`\n## 일별 매출(전체)`);
for (let d = FROM; d <= TO; d = addDays(d, 1)) { const a = agg(rowsOf(null, d, d)); out.push(`- ${md(d)} ${won(a.pay)} · 영수증 ${num(a.rc)}`); }

out.push(`\n## 국가·카테고리(전체)`);
const natTop = (a: any) => Object.entries(a.nat).sort((x: any, y: any) => y[1] - x[1]).slice(0, 6).map(([k, v]: any) => `${NATION[k] ?? k} ${won(v)}`).join(", ");
out.push(`- 외국인 국적 상위: ${natTop(totC)} (전주: ${natTop(totP)})`);
const catLine = (a: any) => Object.entries(a.cat).sort((x: any, y: any) => y[1] - x[1]).map(([k, v]: any) => `${k} ${pct(v / a.pay, 0)}`).join(", ");
out.push(`- 카테고리 비중: ${catLine(totC)}`);
out.push(`- 전주 카테고리 비중: ${catLine(totP)}`);

out.push(`\n## 매장별 신호`);
for (const st of P.stores) {
  const c = agg(rowsOf(st.code, FROM, TO)), p = agg(rowsOf(st.code, PFROM, PTO));
  const lines: string[] = [];
  const dg = diagnose(c, p); if (dg) lines.push(`매출 진단: ${dg} (매출 ${sg(rel(c.pay, p.pay))}, 방문/일 ${c.visDays && p.visDays ? sg(rel(c.vis / c.visDays, p.vis / p.visDays)) : "–"}, 전환 ${pp(c.conv, p.conv) || "–"}, 객단가 ${sg(rel(c.aov, p.aov)) || "–"})`);
  if (c.badVis.length) lines.push(`방문 카운터 이상: ${c.badVis.map(md).join(", ")} (영수증>방문객, 전환율 계산 제외)`);
  if (c.visOff) lines.push(`방문 센서 미운영 기간(${c.visOff}일) — 방문·전환 지표 없음`);
  const hf = hourlyFlags(st.code); if (hf.length) lines.push(`시간대 인력 신호(최근 4주, 피크인데 전환 낮음): ${hf.join(", ")}`);
  const reps = reports.filter((r: any) => r.store === st.label);
  const days = new Set(rowsOf(st.code, FROM, TO).filter((r: any) => r.rc > 0).map((r: any) => r.d));
  const missing = [...days].filter((d) => !reps.some((r: any) => r.date === d));
  if (missing.length && P.reports.some((r: any) => r.store === st.label)) lines.push(`마감보고 미제출: ${missing.sort().map(md).join(", ")}`);
  const acts = reps.flatMap((r: any) => (r.ai?.actions ?? []).map((a: any) => ({ ...a, date: r.date })));
  const hi = acts.filter((a: any) => a.priority !== "low");
  for (const a of hi.slice(0, 8)) lines.push(`[${a.priority === "high" ? "긴급" : "중요"}/${a.type}/${a.owner}] ${md(a.date)} ${a.issue} → ${a.action}`);
  if (!reps.some((r: any) => r.ai) && reps.length) lines.push(`(마감보고 ${reps.length}건, AI 분석 없음 — 원문 확인 필요)`);
  out.push(`\n### ${st.label} (${st.type})`);
  out.push(lines.length ? lines.map((l) => `- ${l}`).join("\n") : "- 특이 신호 없음");
}

// 여러 매장 공통 이슈(같은 유형·상품)
out.push(`\n## 여러 매장 공통 이슈(마감보고 AI 액션 묶음)`);
const g = new Map<string, any>();
for (const r of reports) for (const a of r.ai?.actions ?? []) {
  if (a.priority === "low") continue;
  const key = `${a.type}|${a.products?.[0] ?? a.issue.slice(0, 20)}`;
  const o = g.get(key) ?? { type: a.type, prod: a.products?.[0] ?? null, owner: a.owner, stores: new Set(), n: 0, high: false, last: a };
  o.stores.add(r.store); o.n++; o.high ||= a.priority === "high"; o.last = a; g.set(key, o);
}
const common = [...g.values()].filter((o) => o.stores.size >= 2).sort((a, b) => b.stores.size - a.stores.size || b.n - a.n).slice(0, 12);
out.push(common.length ? common.map((o) => `- ${o.high ? "[긴급]" : "[중요]"} ${o.type}: ${o.prod ?? o.last.issue} — ${o.stores.size}개 매장(${[...o.stores].join(", ")}) ${o.n}건 · 담당 ${o.owner} · 최근 조치안: ${o.last.action}`).join("\n") : "- 없음");

out.push(`\n## 일자별 AI 다이제스트 헤드라인`);
for (let d = FROM; d <= TO; d = addDays(d, 1)) if (P.digests?.[d]) out.push(`- ${md(d)}: ${P.digests[d].headline}`);

console.log(out.join("\n"));
