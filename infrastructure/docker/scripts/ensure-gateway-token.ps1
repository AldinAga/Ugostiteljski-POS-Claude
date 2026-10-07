# Called by AZURIRAJ-DOCKER.cmd. Makes sure infrastructure/docker/.env has a
# SITE_GATEWAY_ADMIN_TOKEN (compose refuses to start the gateway without one),
# then prints it: the operator types it into http://localhost:3100/admin.
param([string]$EnvFile)

if (-not (Test-Path $EnvFile)) {
  Write-Host "  Nema fajla $EnvFile - kopirajte .env.example u .env i popunite ga." -ForegroundColor Red
  exit 1
}

$utf8 = New-Object System.Text.UTF8Encoding $false
$text = [IO.File]::ReadAllText($EnvFile)
$existing = [regex]::Match($text, '(?m)^SITE_GATEWAY_ADMIN_TOKEN=(\S+)\s*$')

if ($existing.Success) {
  $token = $existing.Groups[1].Value
} else {
  $bytes = New-Object byte[] 32
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $token = -join ($bytes | ForEach-Object { $_.ToString('x2') })
  if ($text -match '(?m)^SITE_GATEWAY_ADMIN_TOKEN=\s*$') {
    # Replace the empty line in place rather than adding a second definition.
    $text = [regex]::Replace($text, '(?m)^SITE_GATEWAY_ADMIN_TOKEN=[ \t]*\r?$', "SITE_GATEWAY_ADMIN_TOKEN=$token")
  } else {
    if (-not $text.EndsWith("`n")) { $text += "`r`n" }
    $text += "SITE_GATEWAY_ADMIN_TOKEN=$token`r`n"
  }
  [IO.File]::WriteAllText($EnvFile, $text, $utf8)
  Write-Host "  Napravljen je novi token gateway-a i upisan u .env." -ForegroundColor Green
}

if ($text -match '(?m)^SITE_GATEWAY_DEVICE_CREDENTIAL=\S') {
  Write-Host "  PAZNJA: u .env je rucno upisan SITE_GATEWAY_DEVICE_CREDENTIAL, pa je gateway vec povezan." -ForegroundColor Yellow
  Write-Host "  Da biste probali carobnjak, obrisite vrednosti SITE_GATEWAY_DEVICE_ID i" -ForegroundColor Yellow
  Write-Host "  SITE_GATEWAY_DEVICE_CREDENTIAL u .env i ponovo pokrenite ovaj fajl." -ForegroundColor Yellow
}

Set-Content -Path (Join-Path $env:TEMP 'ugpos-gateway-token.txt') -Value $token -NoNewline
exit 0
