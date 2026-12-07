# Gateway Setup.exe: ručna provera na čistom Windowsu (M1–M15)

Automatski testovi pokrivaju skripte (`configure`, `preflight`, `build`), ali ne i sam čarobnjak, servis, zaštitni zid ni dozvole. Ove stvari proverava samo čovek na pravom računaru.

**Šta se proverava:** `UgostiteljskiPOS-Gateway-Setup.exe`, verzija 0.1.0, nepotpisan.
**Gde je:** `D:\Claude\Ugostiteljski POS\dist-installer\UgostiteljskiPOS-Gateway-Setup.exe` (33.840.462 bajta, oko 32 MB).
**SHA-256:** `5d3af7c4ca25e6eaf27a8620b6fb75c976126de89e8e176b7139ab24e6bb8619`
(`Get-FileHash <putanja> -Algorithm SHA256` mora da vrati istu vrednost pre prvog pokretanja.)
**Ciljna adresa u buildu:** NAS (cloud-api `http://192.168.1.199:13000`, admin-web `http://192.168.1.199:13001`). Računar za test mora da vidi NAS.

## Priprema

- Čist Windows 10 i Windows 11 x64 (VM je dovoljna). Isprobaj oba.
- Prijava kao administrator. Računar je na kućnoj ili poslovnoj mreži (profil „Private“).
- Na računaru ne sme biti instaliran Node, da bi M4 imao smisla. Zato M2c koristi PowerShell, ne Node.
- Za M6 treba ti claim kod iz „Upravljanje lokalom → Povezivanje restorana“.
- Komande ispod su za cmd ili PowerShell kako piše u redu. U PowerShell-u `sc` je alias za `Set-Content`, zato se svuda piše `sc.exe`.
- Za M9 treba drugi nalog sa običnim (standardnim) pravima.
- Kad nešto padne, sačuvaj `C:\ProgramData\UgostiteljskiPOS\Gateway\logs\install.log`, `install-last-error.txt` i `Setup Log` iz `%TEMP%`.

## Provera

Upiši ✓ ili ✗ i kratku belešku u poslednju kolonu.

| #    | Šta radiš                                                                                                                                                                                     | Šta mora da se desi                                                                                                                                                                              | Rezultat |
| ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------- |
| M1   | Pokreni nepotpisan Setup                                                                                                                                                                      | SmartScreen pita; „Više informacija“ → „Ipak pokreni“                                                                                                                                            |          |
| M2a  | Počni instalaciju sa izvučenim mrežnim kablom                                                                                                                                                 | Korak „Provera računara“: mreža i oblak su ✗ sa jednom rečenicom razloga; „Dalje“ je blokirano                                                                                                   |          |
| M2b  | Uključi kabl, klikni „Proveri ponovo“                                                                                                                                                         | Sve postaje zeleno, „Dalje“ radi                                                                                                                                                                 |          |
| M2c  | PowerShell: `$l=[Net.Sockets.TcpListener]::new('0.0.0.0',13100);$l.Start()`, pa „Proveri ponovo“. Posle testa: `$l.Stop()`                                                                    | Port 13100 je ✗; posle `$l.Stop()` i „Proveri ponovo“ je ✓                                                                                                                                       |          |
| M2d  | Postavi mrežu na „Public“ (Settings → Network). Posle testa vrati na „Private“ (M6 i M7 ne rade na Public mreži)                                                                              | Profil je upozorenje (!), ne blokira                                                                                                                                                             |          |
| M3a  | cmd: `sc.exe qc UgostiteljskiPOS-Gateway`                                                                                                                                                     | `START_TYPE: AUTO_START`, `SERVICE_START_NAME: NT AUTHORITY\LocalService`                                                                                                                        |          |
| M3b  | cmd: `sc.exe qfailure UgostiteljskiPOS-Gateway`                                                                                                                                               | Tri akcije `RESTART` (5 s, 10 s, 60 s)                                                                                                                                                           |          |
| M3c  | PowerShell: naredbe ispod tabele                                                                                                                                                              | TCP 13100, ulazno (`Inbound`), `Allow`, profil samo `Private`, `Enabled: True`                                                                                                                   |          |
| M4   | Novi `cmd`: `where node`                                                                                                                                                                      | „Could not find files“ (instalacija nije dodala Node u sistem)                                                                                                                                   |          |
| M5   | Task Manager → završi `node.exe` servisa (ne `UgostiteljskiPOS-Gateway.exe`). PowerShell: `Invoke-WebRequest http://127.0.0.1:13100/live -UseBasicParsing`                                    | `/live` odgovara 200 ponovo u roku od 15 s (servis se sam podiže posle oko 5 s)                                                                                                                  |          |
| M6   | U Edge prozoru koji Setup otvori unesi claim kod                                                                                                                                              | Prozor sam pozeleni; servis se ponovo podigne u roku od 30 s; „Proveri vezu“ u čarobnjaku prikazuje ime restorana i lokacije                                                                     |          |
| M7   | Restartuj računar, ne prijavljuj se                                                                                                                                                           | S tableta otvori `http://<ip računara>:13100/`; vidi se izbor kase i kuhinje                                                                                                                     |          |
| M8   | „Odštampaj nalepnicu“                                                                                                                                                                         | Jedna A6 strana; skeniranje telefonom otvara adresu gateway-a; na nalepnici nema claim koda                                                                                                      |          |
| M9   | Kao običan korisnik: `type C:\ProgramData\UgostiteljskiPOS\Gateway\data\cloud-link.json`                                                                                                      | „Access is denied“                                                                                                                                                                               |          |
| M10  | U `apps/site-gateway/package.json` podigni `version` (npr. 0.1.1), napravi novi Setup i instaliraj ga preko ove. Proveri: `(Get-Item C:\ProgramData\UgostiteljskiPOS\Gateway\current).Target` | `.env` ostaje, gateway je i dalje povezan, `Target` pokazuje na `installs\0.1.1`                                                                                                                 |          |
| M11a | Deinstaliraj, na pitanje o podacima odgovori **Ne**                                                                                                                                           | cmd: `sc.exe query UgostiteljskiPOS-Gateway` vraća 1060; firewall pravilo ne postoji; folder `data\` postoji; nova instalacija je i dalje povezana                                               |          |
| M11b | Deinstaliraj, odgovori **Da**                                                                                                                                                                 | `C:\ProgramData\UgostiteljskiPOS\Gateway` više ne postoji                                                                                                                                        |          |
| M12  | Kasnije, kad postoji sertifikat: build sa `UGPOS_SIGN_COMMAND`                                                                                                                                | `Get-AuthenticodeSignature` je `Valid` na Setup-u i na `unins000.exe`                                                                                                                            |          |
| M13  | Pokvari prvu instalaciju namerno: pre koraka „Instalacija“ zaustavi i onemogući Windows Firewall servis (`mpssvc`), pa pokreni Setup sa `/VERYSILENT /LOG`. Zatim vrati servis i ponovi Setup | Setup prikaže srpski razlog i putanju do loga (u tihom režimu: kod izlaza različit od 0, `logs\install-last-error.txt` ima jednu srpsku liniju); ponovni pokušaj posle popravke prolazi do kraja |          |
| M14  | Instaliraj stariju verziju, pa pokreni novu i prekini je (Cancel ili ubij Setup) tek pošto je stari servis zaustavljen                                                                        | Servis `UgostiteljskiPOS-Gateway` ponovo radi (`sc.exe query` u cmd daje `RUNNING`) i `current` i dalje pokazuje na staru verziju                                                                |          |
| M15  | Posle neuspele prve instalacije (M13) pokreni deinstalaciju sa `unins000.exe`                                                                                                                 | Servis i firewall pravilo ne postoje (`sc.exe query` daje 1060, `Get-NetFirewallRule` ne nalazi pravilo); nema ostataka u Program Files                                                          |          |

M12 se ne radi dok nemamo sertifikat. Do tada ostaje otvoren.

Naredbe za M3c (PowerShell):

```powershell
Get-NetFirewallRule -DisplayName "UgostiteljskiPOS Gateway (TCP 13100)" | Format-List DisplayName,Direction,Action,Profile,Enabled
Get-NetFirewallRule -DisplayName "UgostiteljskiPOS Gateway (TCP 13100)" | Get-NetFirewallPortFilter | Format-List Protocol,LocalPort
```

## Posle provere

Ako nešto padne, pošalji redni broj, tačan tekst greške i tri fajla iz priprema. Proveru ponovi iz M1 na novom čistom snimku.

## Poznate rupe (nisu deo ove provere)

- Putanje kvara prve instalacije (servis registrovan pa greška, ponovni pokušaj, deinstalacija nedovršene instalacije, kod izlaza tihe instalacije) nisu pokrivene redovima M1–M12. Za njih postoje M13–M15, koji traže posebnu negativnu probu i do sada nisu rađeni.
- Ažuriranje iz oblaka (`NodeWindowsServiceController`) ne može da restartuje ovaj servis.
- ADR-0021 paket za ažuriranje nema `node_modules` i `web/`.
- Docker slika gateway-a je i dalje na Node 20.
- Build instalera radi samo iz ne-ugnežđenog checkouta; u worktree-u unutar `repo/` pada `TS2688` zbog stranog `@types`.
