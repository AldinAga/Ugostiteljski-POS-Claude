@echo off
rem Dupli klik: uklanja rucno upisanu vezu gateway-a sa oblakom (iz .env) i
rem ponovo pokrece gateway nepovezan, da bi se povezao carobnjakom
rem "Povezivanje restorana" u admin panelu.
chcp 65001 >nul
cd /d "%~dp0"

echo.
echo === 1/3  Provera da li Docker Desktop radi ===
docker info >nul 2>&1
if errorlevel 1 (
  echo  Docker Desktop NIJE pokrenut. Pokreni ga, pa ponovo pokreni ovaj fajl.
  pause
  exit /b 1
)
echo  OK

echo.
echo === 2/3  Uklanjanje rucne veze iz .env ===
powershell -NoProfile -ExecutionPolicy Bypass -File infrastructure\docker\scripts\clear-gateway-identity.ps1 -EnvFile infrastructure\docker\.env
if errorlevel 1 (
  pause
  exit /b 1
)

echo.
echo === 3/3  Ponovno pokretanje gateway-a ===
git pull origin master
docker compose -f infrastructure\docker\docker-compose.yml --profile full-stack-dev up -d --build site-gateway
if errorlevel 1 (
  echo  Pokretanje nije uspelo - posalji ovaj ekran Claude-u.
  pause
  exit /b 1
)

set ADMINPORT=
set GWPORT=
for /f "tokens=2 delims=:" %%P in ('docker port ugpos-admin-web 3000 2^>nul ^| findstr /b "0.0.0.0"') do set ADMINPORT=%%P
for /f "tokens=2 delims=:" %%P in ('docker port ugpos-site-gateway 3100 2^>nul ^| findstr /b "0.0.0.0"') do set GWPORT=%%P

echo.
echo  GOTOVO. Gateway sada nije povezan i ceka kod iz carobnjaka:
echo    1. Carobnjak:          http://localhost:%ADMINPORT%/locations/connect
echo    2. Stranica gateway-a: http://localhost:%GWPORT%/admin
echo.
pause
