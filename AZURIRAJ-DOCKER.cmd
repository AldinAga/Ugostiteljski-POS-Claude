@echo off
rem Dupli klik: povlaci najnoviji kod sa GitHub-a i ponovo gradi Docker servise.
rem Za korisnike koji ne rade sa Docker-om rucno. Radi iz foldera u kome se nalazi.
chcp 65001 >nul
cd /d "%~dp0"

echo.
echo === 1/4  Provera da li Docker Desktop radi ===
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
echo === 2/4  Preuzimanje najnovijeg koda (git pull) ===
git checkout master
git pull origin master
if errorlevel 1 (
  echo.
  echo  git pull nije uspeo - posalji ovaj ekran Claude-u.
  pause
  exit /b 1
)

echo.
echo === 3/4  Ponovna izgradnja i pokretanje servisa (moze potrajati 5-15 min) ===
docker compose -f infrastructure\docker\docker-compose.yml up -d --build
if errorlevel 1 (
  echo.
  echo  Izgradnja nije uspela - posalji ovaj ekran Claude-u.
  pause
  exit /b 1
)

echo.
echo === 4/4  Poslednjih 40 linija loga cloud-api servisa ===
timeout /t 15 /nobreak >nul
docker logs ugpos-cloud-api --tail 40

echo.
echo  GOTOVO. Osvezi admin panel u browseru (Ctrl+F5) i probaj ponovo.
echo.
pause
