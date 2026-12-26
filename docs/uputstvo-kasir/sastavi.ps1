# Sastavlja uputstvo-kasir.html od sablona i PNG snimaka (WebP, base64, bez spoljnih zahteva).
# Preduslov: snimci u $Shots (vidi snimaj.ps1) i alatke iz vestine product-screenshot-collateral.
#   powershell -File docs\uputstvo-kasir\sastavi.ps1
param(
  [string]$Shots = 'D:\ClaudeData\scratch-sec\kasir-shots\slike',
  [string]$Scratch = 'D:\ClaudeData\scratch-sec\kasir-shots\out',
  [string]$Skill = (Join-Path $env:USERPROFILE '.claude\skills\product-screenshot-collateral\scripts'),
  [string]$PlaywrightFrom = 'D:\Claude\Ugostiteljski POS\repo\apps\pos-web'
)
$ErrorActionPreference = 'Stop'
$lock = 'D:\ClaudeData\scratch-sec\test.lock'
while (Test-Path $lock) { Write-Host 'Brava zauzeta, cekam 30 s'; Start-Sleep 30 }
New-Item $lock -ItemType File | Out-Null
try {
  New-Item -ItemType Directory -Force $Scratch | Out-Null
  $env:PLAYWRIGHT_FROM = $PlaywrightFrom
  & node (Join-Path $Skill 'build.cjs') $PSScriptRoot $Shots $Scratch
  if ($LASTEXITCODE -ne 0) { throw "build.cjs izlaz $LASTEXITCODE" }
  Copy-Item (Join-Path $Scratch 'uputstvo-kasir.html') (Join-Path $PSScriptRoot 'uputstvo-kasir.html') -Force
} finally {
  Remove-Item $lock -ErrorAction SilentlyContinue
}
