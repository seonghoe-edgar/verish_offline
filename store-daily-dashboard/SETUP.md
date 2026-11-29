# 매장 일/주/월 대시보드

★Verish_Offline_Store_Master 시트의 매장 탭(일자별 방문자·영수증·매출·국가별 매출)을 대체/보완하는 웹 대시보드.
매장별로 일/주/월 단위 지표, 체크 포인트, 마감보고를 한 화면에서 본다.

## 구성

| 파일 | 역할 |
|---|---|
| `refresh.ts` | 데이터 수집 + 암호화 HTML 생성. `verish_offline`의 PlayMD/mAsh/Slack 클라이언트를 그대로 import |
| `template.html` | 화면(패스코드 게이트 + 대시보드). `__ENCRYPTED_PAYLOAD__` 자리에 암호문이 들어감 |
| `run-refresh.ps1` | 작업 스케줄러용: refresh → `store-daily-dashboard-web/index.html`만 commit/push |
| `cache/` | 수집 캐시(daily.json, reports.json — 직원 정보 포함 원문). gitignore |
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

## 실행

```powershell
cd C:\Users\DEEPDIVE\Desktop\projects\verish_offline
npx tsx ..\online\store-daily-dashboard\refresh.ts            # 증분(최근 7일 재수집)
npx tsx ..\online\store-daily-dashboard\refresh.ts --full     # 2026-01-01부터 전체 재수집(30분+)
npx tsx ..\online\store-daily-dashboard\refresh.ts --render-only  # 템플릿만 다시 렌더
```

패스코드는 `verish_offline/.env`의 `STORE_DASHBOARD_PASSCODE`(레포가 public이라 필수). 바꾸면 다음 갱신부터 새 패스코드로 암호화된다. 마감보고의 "마감 인원 보고"(직원 이름·근태) 블록은 추가로 제거해서 올린다.

## 자동 갱신

작업 스케줄러 `VerishStoreDailyDashboard` — 매일 10:00, PC가 꺼져 있었으면 켜진 뒤 바로 실행(StartWhenAvailable).
로그: `store-daily-dashboard/last-run.log`. 10시 실행이라 대시보드는 **어제까지** 확정 데이터.

## Vercel (최초 1회, 사람이 직접)

1. vercel.com → Add New → Project → `seonghoe-edgar/verish_offline`
2. Root Directory: `store-daily-dashboard-web`, Framework: Other, Build 비움
3. Production Branch: `online-folder-snapshot`
4. Deploy → 발급된 URL 공유(패스코드는 별도 전달)

## 신규 매장 추가

`refresh.ts`의 `STORES`에 한 줄 추가(shopCode, Slack 채널 접두어와 같은 label, mAsh place) 후 `--full` 한 번 실행.
