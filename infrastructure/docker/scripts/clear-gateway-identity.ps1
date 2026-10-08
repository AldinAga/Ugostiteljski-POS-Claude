# Called by ODVEZI-GATEWAY.cmd. Empties the hand-set gateway identity in
# infrastructure/docker/.env so the gateway starts unlinked and can be
# connected with admin-web's "Povezivanje restorana" wizard. Keeps a backup.
# SITE_GATEWAY_TENANT_ID/LOCATION_ID are left alone: compose also feeds them
# to the POS and KDS builds, and a wizard link overrides them on the gateway.
param([string]$EnvFile)

if (-not (Test-Path $EnvFile)) {
  Write-Host "  Nema fajla $EnvFile." -ForegroundColor Red
  exit 1
}

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
Copy-Item $EnvFile "$EnvFile.backup-$stamp"
Write-Host "  Rezervna kopija: $EnvFile.backup-$stamp"

$utf8 = New-Object System.Text.UTF8Encoding $false
$text = [IO.File]::ReadAllText($EnvFile)
foreach ($key in 'SITE_GATEWAY_DEVICE_ID', 'SITE_GATEWAY_DEVICE_CREDENTIAL', 'SITE_GATEWAY_SITE_ID') {
  $text = [regex]::Replace($text, "(?m)^$key=[^\r\n]*", "$key=")
}
[IO.File]::WriteAllText($EnvFile, $text, $utf8)
Write-Host "  Rucna veza gateway-a je uklonjena iz .env." -ForegroundColor Green
exit 0
