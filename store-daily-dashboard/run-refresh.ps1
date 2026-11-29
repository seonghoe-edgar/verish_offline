# 매장 일/주/월 대시보드 일일 자동 갱신 — Windows 작업 스케줄러 "VerishStoreDailyDashboard"가 매일 10:00 실행.
# 1) verish_offline 폴더(.env 자격증명)에서 refresh.ts 실행 -> 최근 7일 재수집 + 마감보고 수집 -> 암호화된 index.html 생성
# 2) store-daily-dashboard-web/index.html만 git commit + push (online-folder-snapshot 브랜치) -> Vercel 자동 재배포
# git 경고(stderr)가 NativeCommandError로 승격돼 죽는 문제(RT 대시보드 2026-09-01 사례) 때문에
# git 구간은 ErrorActionPreference=Continue + $LASTEXITCODE로만 판단한다.
$repoRoot = Resolve-Path "$PSScriptRoot\.."
$offlineRoot = Resolve-Path "$repoRoot\..\verish_offline"
$logPath = "$PSScriptRoot\last-run.log"
$ErrorActionPreference = "Continue"

"=== $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') start" | Out-File $logPath -Encoding utf8

Set-Location $offlineRoot
$ok = $false
for ($i = 1; $i -le 3 -and -not $ok; $i++) {
  & npx.cmd tsx "$PSScriptRoot\refresh.ts" *>> $logPath
  if ($LASTEXITCODE -eq 0) { $ok = $true } else {
    Add-Content $logPath "refresh attempt $i failed (exit $LASTEXITCODE)" -Encoding utf8
    Start-Sleep -Seconds 60
  }
}
if (-not $ok) { Add-Content $logPath "ERROR: refresh failed 3 times, skip commit" -Encoding utf8; exit 1 }

Set-Location $repoRoot
git add "store-daily-dashboard-web/index.html" *>> $logPath
git diff --cached --quiet -- "store-daily-dashboard-web/index.html"
if ($LASTEXITCODE -eq 0) {
  Add-Content $logPath "no change, skip commit" -Encoding utf8
  exit 0
}
$dateStr = Get-Date -Format "yyyy-MM-dd HH:mm"
git commit -m "Store daily dashboard refresh - $dateStr" -- "store-daily-dashboard-web/index.html" *>> $logPath
if ($LASTEXITCODE -ne 0) { Add-Content $logPath "ERROR: git commit failed, exit $LASTEXITCODE" -Encoding utf8; exit 1 }
git push origin HEAD:online-folder-snapshot *>> $logPath
if ($LASTEXITCODE -ne 0) { Add-Content $logPath "ERROR: git push failed, exit $LASTEXITCODE" -Encoding utf8; exit 1 }
Add-Content $logPath "=== done $(Get-Date -Format 'HH:mm:ss')" -Encoding utf8
