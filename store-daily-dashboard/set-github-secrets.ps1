# GitHub Actions Secrets 일괄 등록/갱신 — verish_offline/.env 값을 그대로 올린다(값은 화면에 출력하지 않음).
# 사전 준비(최초 1회):  winget install --id GitHub.cli   ->  새 터미널에서  gh auth login --web
# 실행:  powershell -ExecutionPolicy Bypass -File store-daily-dashboard\set-github-secrets.ps1
$repo = "seonghoe-edgar/verish_offline"
$gh = (Get-Command gh -ErrorAction SilentlyContinue).Source
if (-not $gh) { $gh = "C:\Program Files\GitHub CLI\gh.exe" }
$envPath = Resolve-Path "$PSScriptRoot\..\..\verish_offline\.env"
$names = @("PLAYMD_API_KEY", "PLAYMD_TENANT", "MASH_EMAIL", "MASH_PASSWORD", "MASH_DASHBOARD_UID", "SLACK_BOT_TOKEN", "STORE_DASHBOARD_PASSCODE")

$values = @{}
foreach ($line in Get-Content $envPath -Encoding utf8) {
  if ($line -match '^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$') { $values[$Matches[1]] = $Matches[2].Trim('"', "'") }
}
foreach ($n in $names) {
  if (-not $values[$n]) { Write-Host "SKIP $n (.env에 없음)"; continue }
  $values[$n] | & $gh secret set $n --repo $repo
  if ($LASTEXITCODE -eq 0) { Write-Host "OK   $n" } else { Write-Host "FAIL $n" }
}
& $gh secret list --repo $repo
