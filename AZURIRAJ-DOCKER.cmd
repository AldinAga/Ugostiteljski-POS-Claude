@echo off
rem Dupli klik: povlaci najnoviji kod sa GitHub-a i ponovo gradi Docker servise.
rem Za korisnike koji ne rade sa Docker-om rucno. Radi iz foldera u kome se nalazi.
chcp 65001 >nul
cd /d "%~dp0"

echo.
echo === 1/5  Provera da li Docker Desktop radi ===
docker info >nul 2>&1
if errorlevel 1 (
  echo.
  echo  Docker Desktop NIJE pokrenut.
  echo  Otvori ga iz Start menija, sacekaj da pise "Engine running", pa ponovo pokreni ovaj fajl.
  echo.
  pause
  exit /b 1
)
echo  OK

echo.
echo === 2/5  Preuzimanje najnovijeg koda (git pull) ===
git checkout master
git pull origin master
if errorlevel 1 (
  echo.
  echo  git pull nije uspeo - posalji ovaj ekran Claude-u.
  pause
  exit /b 1
)

echo.
echo === 3/5  Token za lokalni server (gateway) ===
powershell -NoProfile -ExecutionPolicy Bypass -File infrastructure\docker\scripts\ensure-gateway-token.ps1 -EnvFile infrastructure\docker\.env
if errorlevel 1 (
  pause
  exit /b 1
)
set /p GWTOKEN=<"%TEMP%\ugpos-gateway-token.txt"
del "%TEMP%\ugpos-gateway-token.txt" >nul 2>&1
echo  OK

echo.
echo === 4/5  Ponovna izgradnja i pokretanje servisa, ukljucujuci gateway (moze potrajati 5-15 min) ===
rem --profile full-stack-dev ukljucuje i lokalni server (site-gateway) na portu 3100.
docker compose -f infrastructure\docker\docker-compose.yml --profile full-stack-dev up -d --build
if errorlevel 1 (
  echo.
  echo  Izgradnja nije uspela - posalji ovaj ekran Claude-u.
  pause
  exit /b 1
)

echo.
echo === 5/5  Poslednje linije logova ===
timeout /t 15 /nobreak >nul
docker logs ugpos-cloud-api --tail 20
echo.
docker logs ugpos-site-gateway --tail 15

rem Read the ports Docker actually published: .env may override the defaults.
set ADMINPORT=
set GWPORT=
for /f "tokens=2 delims=:" %%P in ('docker port ugpos-admin-web 3000 2^>nul ^| findstr /b "0.0.0.0"') do set ADMINPORT=%%P
for /f "tokens=2 delims=:" %%P in ('docker port ugpos-site-gateway 3100 2^>nul ^| findstr /b "0.0.0.0"') do set GWPORT=%%P

echo.
echo  GOTOVO. Osvezi admin panel u browseru (Ctrl+F5).
echo.
if "%ADMINPORT%"=="" echo  PAZNJA: admin panel (ugpos-admin-web) ne radi - posalji ovaj ekran Claude-u.
if "%GWPORT%"=="" echo  PAZNJA: gateway (ugpos-site-gateway) ne radi - posalji ovaj ekran Claude-u.
echo  Carobnjak za povezivanje restorana:
echo    1. Admin panel:        http://localhost:%ADMINPORT%/locations/connect
echo    2. Stranica gateway-a: http://localhost:%GWPORT%/admin
echo       (ovu adresu upisite i u polje "adresa gateway-a" u carobnjaku)
echo    3. Token gateway-a:    %GWTOKEN%
echo.
docker compose -f infrastructure\docker\docker-compose.yml --profile full-stack-dev ps --format "table {{.Name}}\t{{.Status}}\t{{.Ports}}"
echo.
pause
