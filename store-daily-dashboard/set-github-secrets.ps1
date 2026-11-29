# GitHub Actions Secrets 일괄 등록/갱신 — verish_offline/.env 값을 그대로 올린다(값은 화면에 출력하지 않음).
# 사전 준비(최초 1회):  winget install --id GitHub.cli   ->  새 터미널에서  gh auth login --web
# 실행:  powershell -ExecutionPolicy Bypass -File store-daily-dashboard\set-github-secrets.ps1
$repo = "seonghoe-edgar/verish_offline"
$gh = (Get-Command gh -ErrorAction SilentlyContinue).Source
if (-not $gh) { $gh = "C:\Program Files\GitHub CLI\gh.exe" }
$envPath = Resolve-Path "$PSScriptRoot\..\..\verish_offline\.env"
$names = @("PLAYMD_API_KEY", "PLAYMD_TENANT", "MASH_EMAIL", "MASH_PASSWORD", "MASH_DASHBOARD_UID", "SLACK_BOT_TOKEN", "STORE_DASHBOARD_PASSCODE", "ANTHROPIC_API_KEY")

$values = @{}
foreach ($line in Get-Content $envPath -Encoding utf8) {
  if ($line -match '^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$') { $values[$Matches[1]] = $Matches[2].Trim('"', "'") }
}
foreach ($n in $names) {
  if (-not $values[$n]) { Write-Host "SKIP $n (.env에 없음)"; continue }
  # 파이프(stdin)로 넘기면 Windows PowerShell이 끝에 CRLF를 붙여 값이 달라진다 -> --body로 전달
  & $gh secret set $n --repo $repo --body $values[$n]
  if ($LASTEXITCODE -eq 0) { Write-Host "OK   $n" } else { Write-Host "FAIL $n" }
}
# (선택) 입점 매장 외국인 매출용 BigQuery 서비스 계정: .env에 GCP_SA_KEY_FILE=키 JSON 경로
if ($values["GCP_SA_KEY_FILE"] -and (Test-Path $values["GCP_SA_KEY_FILE"])) {
  $json = (Get-Content $values["GCP_SA_KEY_FILE"] -Raw -Encoding utf8).Trim()
  & $gh secret set GCP_SA_KEY --repo $repo --body $json
  if ($LASTEXITCODE -eq 0) { Write-Host "OK   GCP_SA_KEY" } else { Write-Host "FAIL GCP_SA_KEY" }
}
& $gh secret list --repo $repo
