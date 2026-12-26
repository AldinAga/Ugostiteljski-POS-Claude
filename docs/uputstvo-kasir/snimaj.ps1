# Snima ekrane kase za uputstvo (PNG u $env:KASIR_SHOTS), jedan Vite server odjednom, pod bravom.
# Preduslov: node_modules na vrhu worktree-a (junction ka node_modules kasine iz glavnog repoa,
# bez pnpm install). Vidi README.md u ovom folderu.
#   powershell -File docs\uputstvo-kasir\snimaj.ps1 [-Themes light,dark]
param([string[]]$Themes = @('light', 'dark'))
$ErrorActionPreference = 'Stop'
$lock = 'D:\ClaudeData\scratch-sec\test.lock'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')
$cli = Join-Path $root 'node_modules\@playwright\test\cli.js'
$conf = Join-Path $PSScriptRoot 'playwright.config.ts'

# Brava: racunar se deli sa drugim agentima, pa samo jedan dev server/browser u isto vreme.
while (Test-Path $lock) { Write-Host 'Brava zauzeta, cekam 30 s'; Start-Sleep 30 }
New-Item $lock -ItemType File | Out-Null
try {
  Set-Location (Join-Path $root 'apps\pos-web')
  $env:KASIR_THEMES = ($Themes -join ',')
  foreach ($server in 'cloud', 'gateway') {
    $env:KASIR_SERVER = $server
    & node $cli test -c $conf
    if ($LASTEXITCODE -ne 0) { throw "Snimanje ($server) nije uspelo, izlaz $LASTEXITCODE" }
  }
} finally {
  Remove-Item $lock -ErrorAction SilentlyContinue
}
