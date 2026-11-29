// 마감보고 → 핵심 요약·본사 조치 사항 추출 (Claude API, 구조화 출력).
// - 매장 보고 1건당 1회 호출, 결과는 report.ai에 저장돼 다음 실행부터 재사용(새 보고만 호출).
// - 일자별로 전 매장 결과를 묶어 "오늘의 본사 액션" 다이제스트 1회 호출.
// - 반복성 추출 작업이라 조직 지침에 따라 Sonnet 사용. 거절(refusal) 시 서버 측 fallback("default") 사용.
// - ANTHROPIC_API_KEY가 없거나 호출이 실패하면 조용히 건너뛰고 다음 실행에서 다시 시도한다.
import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";

const MODEL = "claude-sonnet-5-5";
const OWNERS = ["MD·재고", "VMD·진열", "운영·인력", "마케팅·프로모션", "CS·품질", "시설·안전", "상품기획", "기타"] as const;
const TYPES = ["품절·재고", "불량·품질", "고객VOC", "운영", "시설·안전", "상품요청", "프로모션", "기타"] as const;
const PRIORITY = ["high", "medium", "low"] as const;

const ReportAI = z.object({
  summary: z.string().describe("이 매장 하루를 1~2문장으로. 수치보다 '무슨 일이 있었고 왜 중요한지'"),
  highlights: z.array(z.string()).describe("본사가 알아야 할 주요 동향 최대 4개(판매·고객·글로벌·상권). 각 1문장"),
  actions: z
    .array(
      z.object({
        issue: z.string().describe("보고에 적힌 문제/기회 요약(1문장, 근거 포함)"),
        action: z.string().describe("본사가 취할 구체 조치(동사로 시작, 1문장)"),
        owner: z.enum(OWNERS),
        type: z.enum(TYPES),
        priority: z.enum(PRIORITY),
        products: z.array(z.string()).describe("관련 상품명(컬러/사이즈 포함 가능), 없으면 빈 배열"),
      })
    )
    .describe("본사 조치가 필요한 항목만, 최대 5개. 없으면 빈 배열"),
});
export type ReportAIResult = z.infer<typeof ReportAI>;

const DigestAI = z.object({
  headline: z.string().describe("오늘 전 매장 상황 한 줄 요약"),
  actions: z
    .array(
      z.object({
        title: z.string().describe("짧은 제목(15자 내외)"),
        action: z.string().describe("본사 조치(동사로 시작, 1~2문장, 대상 상품/매장 명시)"),
        owner: z.enum(OWNERS),
        priority: z.enum(PRIORITY),
        stores: z.array(z.string()).describe("해당 매장 라벨 목록"),
      })
    )
    .describe("여러 매장에 공통인 이슈는 하나로 합쳐서, 우선순위 순 최대 6개"),
});
export type DigestAIResult = z.infer<typeof DigestAI>;

const REPORT_SYSTEM = `너는 오프라인 란제리·이너웨어 브랜드(베리시) 본사의 리테일 운영 분석가다.
매장 직원이 쓴 마감보고를 읽고, 본사(MD·VMD·운영·마케팅·CS·상품기획)가 무엇을 봐야 하고 무엇을 해야 하는지 정리한다.

원칙:
- 보고서에 적힌 내용만 근거로 쓴다. 숫자·상품명·사실을 지어내지 않는다.
- 단순 매출 수치, 판매 랭킹, 평이한 긍정 VOC는 액션이 아니다(필요하면 highlights에만).
- 액션은 본사가 실제로 실행할 수 있는 것: 재고 보충/RT, 재입고 일정 공유, 진열 변경, 응대 가이드 배포, 불량 상품 회수·품질 확인, 시설 수리, 인력 조정, 프로모션 안내물, 상품 기획 검토 등.
- priority 기준: high = 안전 문제, 매출 손실이 즉시 발생하는 품절(구매 불발·대체 구매 명시), 불량/하자, 반복 민원. medium = 개선하면 전환·객단가가 오를 기회, 진열·응대 이슈. low = 참고성 요청·장기 검토.
- 직원 이름 등 개인정보는 쓰지 않는다.
- 모든 출력은 한국어, 간결하게.`;

const DIGEST_SYSTEM = `너는 베리시 본사 리테일 운영 분석가다. 같은 날 여러 매장 마감보고에서 뽑은 요약과 액션 목록을 받아,
본사가 오늘 처리할 액션을 우선순위 순으로 최대 6개로 정리한다.
- 여러 매장에서 같은 상품 품절/같은 유형 이슈가 나오면 하나로 합치고 stores에 모두 적는다(공통 이슈일수록 우선).
- 입력에 없는 사실을 지어내지 않는다. 한국어로 간결하게.`;

let client: Anthropic | null = null;
function getClient() {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  client ??= new Anthropic();
  return client;
}

async function call<T>(system: string, user: string, format: ReturnType<typeof betaZodOutputFormat>): Promise<T | null> {
  const c = getClient();
  if (!c) return null;
  try {
    const res = await c.beta.messages.parse({
      model: MODEL,
      max_tokens: 4000,
      system,
      messages: [{ role: "user", content: user }],
      output_config: { format, effort: "low" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    if (res.stop_reason === "refusal") {
      console.warn(`  ai: refusal (${res.stop_details?.category ?? "unknown"})`);
      return null;
    }
    return (res.parsed_output as T) ?? null;
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) console.warn("  ai: rate limited");
    else if (e instanceof Anthropic.APIError) console.warn(`  ai: API error ${e.status}: ${e.message}`);
    else console.warn(`  ai: ${(e as Error).message}`);
    return null;
  }
}

export function aiEnabled() {
  return !!process.env.ANTHROPIC_API_KEY;
}

export function analyzeReport(store: string, date: string, text: string) {
  return call<ReportAIResult>(REPORT_SYSTEM, `매장: ${store}\n날짜: ${date}\n\n<마감보고>\n${text}\n</마감보고>`, betaZodOutputFormat(ReportAI));
}

export function buildDigest(date: string, items: { store: string; ai: ReportAIResult }[]) {
  const body = items
    .map(({ store, ai }) =>
      `## ${store}\n요약: ${ai.summary}\n` +
      ai.actions.map((a) => `- [${a.priority}/${a.type}/${a.owner}] ${a.issue} → ${a.action}${a.products.length ? ` (상품: ${a.products.join(", ")})` : ""}`).join("\n")
    )
    .join("\n\n");
  return call<DigestAIResult>(DIGEST_SYSTEM, `날짜: ${date}\n\n${body}`, betaZodOutputFormat(DigestAI));
}

// 동시 호출 수 제한
export async function mapLimit<T, R>(items: T[], limit: number, fn: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]);
      }
    })
  );
  return out;
}
