# 매장 일/주/월 대시보드

★Verish_Offline_Store_Master 시트의 매장 탭(일자별 방문자·영수증·매출·국가별 매출)을 대체/보완하는 웹 대시보드.
매장별로 일/주/월 단위 지표, 체크 포인트, 마감보고를 한 화면에서 본다.

## 구성

| 파일 | 역할 |
|---|---|
| `refresh.ts` | 데이터 수집 + gzip·AES-GCM 암호화 HTML 생성. 이력은 직전 배포본(index.html)을 복호화해 이어받음(별도 캐시 없음) |
| `clients.ts` | PlayMD/mAsh/Slack 최소 클라이언트(verish_offline 없이 단독 실행용) |
| `template.html` | 화면(패스코드 게이트 + 대시보드). `__ENCRYPTED_PAYLOAD__` 자리에 암호문이 들어감 |
| `run-refresh.ps1` | (예비) 로컬 수동 갱신+push. 자동 갱신은 GitHub Actions가 담당 |
| `../store-daily-dashboard-web/index.html` | 배포 파일(AES-GCM 암호화). Vercel이 이 폴더를 서빙 |

## 지표 정의 (시트·storeMetrics.ts와 동일)

- 유동인구: mAsh "일자별 유동 인구"(place별 라인 합산). 센서 없는 매장은 "센서 없음"
- 방문객: mAsh "매장별 일평균 방문 횟수"
- 유입전환율 = 방문객 ÷ 유동인구 (둘 다 있는 날만)
- 영수증 건수 = PlayMD 고유 receiptNo 수 / 구매전환율 = 영수증 ÷ 방문객(방문객 있는 날만)
- 매출 = `totalPaymentPrice` 합(실결제) / 객단가 = 매출 ÷ 영수증 / UPT = 수량 ÷ 영수증 (쇼핑백 등 포함, 시트와 동일)
- 할인율 = 1 − 판매가(`totalSalesPrice`, 할인 후·면세환급 전) ÷ 정상가. 실결제에는 면세 즉시환급(`taxFree`)이 차감돼 있어 실결제 기준으로 보면 외국인 비중이 높은 매장의 할인율이 부풀려짐(2026-11-30 변경). 면세환급액은 별도 표시
- 국가별 = 면세 영수증(getTaxFreeInfo) 여권 국적. 내국인·비면세 = 실결제 − 면세 매출
- 입점 매장(하남·동부산·대전)은 사후환급이라 PlayMD taxFree_info가 비어 있음 → 데이터마트 `sl.int_tax_free__xmd`(국적, 주문 규칙 매칭) × `gl.f_orders`(순결제)로 채움(`mart.ts`). 마트 국적 2자리 코드는 3자리로 변환. Actions에서는 `GCP_SA_KEY` 시크릿이 있어야 조회되고, 없으면 직전 값 유지. 전 기간 재반영: `--mart-tf`(BigQuery 직접) 또는 `--mart-tf-file 파일.json`(커넥터로 내려받은 d,s,nat,amt,n)
- 카테고리 = 상품코드 4~5번째 글자(BR 브라, PT 팬티, AP 어패럴, IW/LW 웜터치, UW 누드브라·패치, FA/SH 레그웨어·잡화, GS/AU 굿즈·부자재)

## 시간대 탭 (인원 배치 진단)

- 시간대별 방문: mAsh "장 미의 대시보드"(59efc7bf…)의 "시간대별 매장 방문 횟수"를 하루씩 조회(`row.hv`)
- 시간대별 영수증: PlayMD 라인의 `inputDT`(영수증별 가장 이른 시각) 시 단위(`row.hr` = [영수증, 실결제, 수량])
- 진단: 방문 비중이 평균의 1.2배 이상인데 전환 지수(시간대 전환율÷평균) ≤ 0.85 → 인력 부족 의심, 피크+마감보고 혼잡 언급 → 보강 검토, 방문 비중 ≤ 평균의 0.5배 → 휴게·교대 적합
- 결제는 입장보다 늦어 "결제 −1시간 보정" 토글 제공. 카운터 꺼진 시간의 결제·카운터 장애일은 전환율에서 제외
- 근무 인원 데이터가 없어 인원 배치는 추정 신호. 근무표가 생기면 시간대별 인원당 방문/매출을 추가할 것

## 지금 할 일 (요약 탭 맨 위)

- 매출 변화를 유입(방문)·전환·객단가로 분해해 유형(유입 감소형/전환 하락형/객단가 하락형)·권장 액션·담당·근거 탭 버튼을 한 줄로 보여줌
- 임계값: 일 ±20%, 주·월 ±10% / 전환 −3%p / 객단가 −8%. 시간대 인력 신호(최근 4주)·카운터 이상·마감보고 우선 조치(high)도 합류
- mAsh 미적재일(전 매장 방문 0)은 "데이터 미적재" 한 줄로 묶고, 첫 화면 기본일은 방문 데이터까지 들어온 최신일

## 마감보고 탭 (이슈 보드)

- 상단 KPI: 보고 수·미제출·품절 상품 수·품절로 인한 구매 불발·불량·안전·고객 문의
- 우선 조치 카드(다매장 반복 품절 → 재고 RT·재입고 공유 등), 품절 순위, 미충족 수요, 제품 피드백, 운영 VOC
- 매장별 약칭 상품명은 PlayMD 상품 마스터(`products`)와 매칭해 같은 상품으로 집계
- 매장별 원문은 접힌 상태(한 줄 요약+이슈 칩). `ANTHROPIC_API_KEY`가 있으면 보고별 AI 요약·주간 다이제스트 추가(claude-sonnet-5-5, 원문이 바뀐 보고만 재분석)

## 체크 포인트 규칙

- 일: 4주 동요일 평균 대비 매출·방문객·구매전환·유입전환 ±25%, 객단가 ±15% (DAILY_ACTION_DIGEST와 같은 임계값)
- 주/월: 전주/전월 동기간 대비 ±15%(객단가 ±10%)
- 데이터 이상: 방문 있는데 매출 0 / 매출 있는데 방문 카운터 0 / 데이터 없음
- 마감보고: 미제출일, [안전](긴급), [불량/하자](주의), [품절](확인, 주·월은 반복 품목), [미진열]·고객 VOC(참고), 월 목표 페이스(마감보고의 목표·누계 매출)

## 실행 (로컬)

```powershell
cd C:\Users\DEEPDIVE\Desktop\projects\online
node store-daily-dashboard\refresh.ts                  # 증분(최근 7일 + 마감보고 16일 재수집)
node store-daily-dashboard\refresh.ts --full           # 2026-01-01부터 전체 재수집(30분+)
node store-daily-dashboard\refresh.ts --render-only    # 수집 없이 템플릿만 다시 렌더
node store-daily-dashboard\refresh.ts --refetch-detail # 전 기간 매출 상세(판매가·환급·시간대)·시간대 방문만 재수집(~30분)
node store-daily-dashboard\refresh.ts --ai-only        # 마감보고 AI 분석만 실행
```

Node 24(타입 스트리핑)로 바로 실행. 로컬 자격증명은 `verish_offline/.env`에서 읽는다.
패스코드 `STORE_DASHBOARD_PASSCODE`(레포가 public이라 필수). 바꾸면 .env와 GitHub Secret 둘 다 바꿔야 하고,
직전 배포본을 새 패스코드로 못 열므로 바꾼 직후 1회는 `--full` 필요. 마감보고의 직원 이름·근태 줄은 제거해서 올린다.

## 자동 갱신 (GitHub Actions — PC 꺼져 있어도 실행)

- 워크플로: **main 브랜치** `.github/workflows/store-daily-dashboard.yml` (예약 실행은 기본 브랜치에서만 동작해서 main에 둠)
- 매일 00:30 UTC = 09:30 KST 예약(GitHub 예약은 수~수십 분 늦게 시작될 수 있음) → `online-folder-snapshot` 체크아웃 → refresh → index.html만 commit/push → Vercel 자동 재배포
- 수동 실행: GitHub → Actions → "Store daily dashboard" → Run workflow
- 필요한 Repository secrets(Settings → Secrets and variables → Actions): `PLAYMD_API_KEY`, `PLAYMD_TENANT`, `MASH_EMAIL`, `MASH_PASSWORD`, `MASH_DASHBOARD_UID`, `SLACK_BOT_TOKEN`, `STORE_DASHBOARD_PASSCODE`, `ANTHROPIC_API_KEY`(선택, AI 요약) — 값은 verish_offline/.env와 동일. 웹 폼 대신 `store-daily-dashboard/set-github-secrets.ps1`로 등록(파이프로 넣으면 CRLF가 붙어 복호화 실패)
- 대시보드는 **어제까지** 확정 데이터. 로컬 작업 스케줄러 `VerishStoreDailyDashboard`는 Actions 확인 후 비활성화(중복 push 방지)

## Vercel (최초 1회, 사람이 직접)

1. vercel.com → Add New → Project → `seonghoe-edgar/verish_offline`
2. Root Directory: `store-daily-dashboard-web`, Framework: Other, Build 비움
3. Production Branch: `online-folder-snapshot`
4. Deploy → 발급된 URL 공유(패스코드는 별도 전달)

## 신규 매장 추가

`refresh.ts`의 `STORES`에 한 줄 추가(shopCode, Slack 채널 접두어와 같은 label, mAsh place) 후 `--full` 한 번 실행.

## 주간 점검 Notion 문서 (매주 수 10시)
- PC Claude 예약 작업 `store-weekly-review-notion`: `node store-daily-dashboard/weekly-review.ts [--to YYYY-MM-DD]`로 지난주 수~어제(화) 집계(직전 7일 대비)를 만든 뒤, Notion "오프라인 세일즈 위클리" 하위에 "[매장 주간 점검] M/D(수)~M/D(화)" 페이지를 생성.
- 출력 markdown에는 평문 매출이 있으므로 스크래치/임시 폴더에만 두고 커밋 금지.
- 샘플: https://app.notion.com/p/42f2b591f1c081abbc37c1093a0613f5

## 자사몰 연동 구매 비중
- 연동 영수증 = PlayMD `/api/open/sales`의 `externalCustomerId`(자사몰 회원 ID)가 있는 영수증. 매일 갱신에서 최근 7일을 다시 받는다(`row.om` = [건수, 실결제]). 회원 ID는 저장하지 않는다. 전 기간 다시 받기: `refresh.ts --backfill-members`(약 6분).
- 기존 자사몰 구매 고객 = 데이터마트 `gl.f_orders`에서 매장 구매 시각 전에 cafe24 주문이 있던 회원(`row.ob` = [건수, 실결제, 연동 영수증]). 커넥터로 날짜·매장별 집계 [{d,s,n,bn,ba}]를 받아 `refresh.ts --mart-om-file <json>`으로 반영. 매일 11시 PC 예약 작업 `store-dashboard-mart-taxfree`의 C단계가 최근 14일을 반영(PC가 꺼진 날은 다음 실행에서 채워짐). `s:"TOTAL"` 행은 검산용.
