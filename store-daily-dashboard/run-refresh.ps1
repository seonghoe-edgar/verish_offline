# (예비) 매장 대시보드 로컬 수동 갱신 + push. 자동 갱신은 GitHub Actions(main의 store-daily-dashboard.yml)가 담당.
# Actions가 멈췄을 때만 수동 실행: powershell -File store-daily-dashboard\run-refresh.ps1
# git 경고(stderr)가 NativeCommandError로 승격돼 죽는 문제(RT 대시보드 2026-09-01 사례) 때문에
# git 구간은 ErrorActionPreference=Continue + $LASTEXITCODE로만 판단한다.
$repoRoot = Resolve-Path "$PSScriptRoot\.."
$logPath = "$PSScriptRoot\last-run.log"
$ErrorActionPreference = "Continue"

"=== $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') start" | Out-File $logPath -Encoding utf8

Set-Location $repoRoot
git pull --rebase --autostash -q origin online-folder-snapshot *>> $logPath
$ok = $false
for ($i = 1; $i -le 3 -and -not $ok; $i++) {
  & node "store-daily-dashboard\refresh.ts" *>> $logPath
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
