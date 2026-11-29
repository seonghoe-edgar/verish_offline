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
- 국가별 = 면세 영수증(getTaxFreeInfo) 여권 국적. 내국인·비면세 = 실결제 − 면세 매출
- 카테고리 = 상품코드 4~5번째 글자(BR 브라, PT 팬티, AP 어패럴, IW/LW 웜터치, UW 누드브라·패치, FA/SH 레그웨어·잡화, GS/AU 굿즈·부자재)

## 체크 포인트 규칙

- 일: 4주 동요일 평균 대비 매출·방문객·구매전환·유입전환 ±25%, 객단가 ±15% (DAILY_ACTION_DIGEST와 같은 임계값)
- 주/월: 전주/전월 동기간 대비 ±15%(객단가 ±10%)
- 데이터 이상: 방문 있는데 매출 0 / 매출 있는데 방문 카운터 0 / 데이터 없음
- 마감보고: 미제출일, [안전](긴급), [불량/하자](주의), [품절](확인, 주·월은 반복 품목), [미진열]·고객 VOC(참고), 월 목표 페이스(마감보고의 목표·누계 매출)

## 실행 (로컬)

```powershell
cd C:UsersDEEPDIVEDesktopprojectsonline
node store-daily-dashboardefresh.ts                 # 증분(최근 7일 + 마감보고 16일 재수집)
node store-daily-dashboardefresh.ts --full          # 2026-01-01부터 전체 재수집(30분+)
node store-daily-dashboardefresh.ts --render-only   # 수집 없이 템플릿만 다시 렌더
```

Node 24(타입 스트리핑)로 바로 실행. 로컬 자격증명은 `verish_offline/.env`에서 읽는다.
패스코드 `STORE_DASHBOARD_PASSCODE`(레포가 public이라 필수). 바꾸면 .env와 GitHub Secret 둘 다 바꿔야 하고,
직전 배포본을 새 패스코드로 못 열므로 바꾼 직후 1회는 `--full` 필요. 마감보고의 직원 이름·근태 줄은 제거해서 올린다.

## 자동 갱신 (GitHub Actions — PC 꺼져 있어도 실행)

- 워크플로: **main 브랜치** `.github/workflows/store-daily-dashboard.yml` (예약 실행은 기본 브랜치에서만 동작해서 main에 둠)
- 매일 00:30 UTC = 09:30 KST 예약(GitHub 예약은 수~수십 분 늦게 시작될 수 있음) → `online-folder-snapshot` 체크아웃 → refresh → index.html만 commit/push → Vercel 자동 재배포
- 수동 실행: GitHub → Actions → "Store daily dashboard" → Run workflow
- 필요한 Repository secrets(Settings → Secrets and variables → Actions): `PLAYMD_API_KEY`, `PLAYMD_TENANT`, `MASH_EMAIL`, `MASH_PASSWORD`, `MASH_DASHBOARD_UID`, `SLACK_BOT_TOKEN`, `STORE_DASHBOARD_PASSCODE` (값은 verish_offline/.env와 동일)
- 대시보드는 **어제까지** 확정 데이터. 로컬 작업 스케줄러 `VerishStoreDailyDashboard`는 Actions 확인 후 비활성화(중복 push 방지)

## Vercel (최초 1회, 사람이 직접)

1. vercel.com → Add New → Project → `seonghoe-edgar/verish_offline`
2. Root Directory: `store-daily-dashboard-web`, Framework: Other, Build 비움
3. Production Branch: `online-folder-snapshot`
4. Deploy → 발급된 URL 공유(패스코드는 별도 전달)

## 신규 매장 추가

`refresh.ts`의 `STORES`에 한 줄 추가(shopCode, Slack 채널 접두어와 같은 label, mAsh place) 후 `--full` 한 번 실행.
