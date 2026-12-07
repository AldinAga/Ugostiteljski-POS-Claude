# Gateway Setup.exe: ručna provera na čistom Windowsu (M1–M12)

Automatski testovi pokrivaju skripte (`configure`, `preflight`, `build`), ali ne i sam čarobnjak, servis, zaštitni zid ni dozvole. Ove stvari proverava samo čovek na pravom računaru.

**Šta se proverava:** `UgostiteljskiPOS-Gateway-Setup.exe`, verzija 0.1.0, nepotpisan.
**Gde je:** `D:\Claude\Ugostiteljski POS\dist-installer\UgostiteljskiPOS-Gateway-Setup.exe` (197 MB).
**SHA-256:** `5d3af7c4ca25e6eaf27a8620b6fb75c976126de89e8e176b7139ab24e6bb8619`
(`Get-FileHash <putanja> -Algorithm SHA256` mora da vrati istu vrednost pre prvog pokretanja.)
**Ciljna adresa u buildu:** NAS (cloud-api `http://192.168.1.199:13000`, admin-web `http://192.168.1.199:13001`). Računar za test mora da vidi NAS.

## Priprema

- Čist Windows 10 i Windows 11 x64 (VM je dovoljna). Isprobaj oba.
- Prijava kao administrator. Računar je na kućnoj ili poslovnoj mreži (profil „Private“).
- Na računaru ne sme biti instaliran Node, da bi M4 imao smisla.
- Za M6 treba ti claim kod iz „Upravljanje lokalom → Povezivanje restorana“.
- Za M9 treba drugi nalog sa običnim (standardnim) pravima.
- Kad nešto padne, sačuvaj `C:\ProgramData\UgostiteljskiPOS\Gateway\logs\install.log`, `install-last-error.txt` i `Setup Log` iz `%TEMP%`.

## Provera

Upiši ✓ ili ✗ i kratku belešku u poslednju kolonu.

| #    | Šta radiš                                                                                                                        | Šta mora da se desi                                                                                                                       | Rezultat |
| ---- | -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | -------- |
| M1   | Pokreni nepotpisan Setup                                                                                                         | SmartScreen pita; „Više informacija“ → „Ipak pokreni“                                                                                     |          |
| M2a  | Počni instalaciju sa izvučenim mrežnim kablom                                                                                    | Korak „Provera računara“: mreža i oblak su ✗ sa jednom rečenicom razloga; „Dalje“ je blokirano                                            |          |
| M2b  | Uključi kabl, klikni „Proveri ponovo“                                                                                            | Sve postaje zeleno, „Dalje“ radi                                                                                                          |          |
| M2c  | Zauzmi port: `node -e "require('net').createServer().listen(13100)"` (potreban Node na probnoj mašini)                           | Port 13100 je ✗                                                                                                                           |          |
| M2d  | Postavi mrežu na „Public“                                                                                                        | Profil je upozorenje (!), ne blokira                                                                                                      |          |
| M3a  | `sc qc UgostiteljskiPOS-Gateway`                                                                                                 | `START_TYPE: AUTO_START`, `SERVICE_START_NAME: NT AUTHORITY\LocalService`                                                                 |          |
| M3b  | `sc qfailure UgostiteljskiPOS-Gateway`                                                                                           | Tri akcije `RESTART` (5 s, 10 s, 60 s)                                                                                                    |          |
| M3c  | `Get-NetFirewallRule -DisplayName "UgostiteljskiPOS Gateway (TCP 13100)" \| Get-NetFirewallPortFilter` i `Get-NetFirewallRule …` | TCP 13100, ulazno, profil samo Private                                                                                                    |          |
| M4   | Novi `cmd`: `where node`                                                                                                         | „Could not find files“ (instalacija nije dodala Node u sistem)                                                                            |          |
| M5   | Task Manager → završi `node.exe` servisa                                                                                         | `http://127.0.0.1:13100/api/v1/health/live` odgovara ponovo u roku od 15 s                                                                |          |
| M6   | U Edge prozoru koji Setup otvori unesi claim kod                                                                                 | Prozor sam pozeleni; servis se ponovo podigne u roku od 30 s; „Proveri vezu“ u čarobnjaku prikazuje ime restorana i lokacije              |          |
| M7   | Restartuj računar, ne prijavljuj se                                                                                              | S tableta otvori `http://<ip računara>:13100/`; vidi se izbor kase i kuhinje                                                              |          |
| M8   | „Odštampaj nalepnicu“                                                                                                            | Jedna A6 strana; skeniranje telefonom otvara adresu gateway-a; na nalepnici nema claim koda                                               |          |
| M9   | Kao običan korisnik: `type C:\ProgramData\UgostiteljskiPOS\Gateway\data\cloud-link.json`                                         | „Access is denied“                                                                                                                        |          |
| M10  | Instaliraj novu verziju preko ove                                                                                                | `.env` ostaje, gateway je i dalje povezan, `C:\ProgramData\UgostiteljskiPOS\Gateway\current` pokazuje na novu verziju                     |          |
| M11a | Deinstaliraj, na pitanje o podacima odgovori **Ne**                                                                              | `sc query UgostiteljskiPOS-Gateway` vraća 1060; firewall pravilo ne postoji; folder `data\` postoji; nova instalacija je i dalje povezana |          |
| M11b | Deinstaliraj, odgovori **Da**                                                                                                    | `C:\ProgramData\UgostiteljskiPOS\Gateway` više ne postoji                                                                                 |          |
| M12  | Kasnije, kad postoji sertifikat: build sa `UGPOS_SIGN_COMMAND`                                                                   | `Get-AuthenticodeSignature` je `Valid` na Setup-u i na `unins000.exe`                                                                     |          |

M12 se ne radi dok nemamo sertifikat. Do tada ostaje otvoren.

## Posle provere

Ako nešto padne, pošalji redni broj, tačan tekst greške i tri fajla iz priprema. Proveru ponovi iz M1 na novom čistom snimku.

## Poznate rupe (nisu deo ove provere)

- Ažuriranje iz oblaka (`NodeWindowsServiceController`) ne može da restartuje ovaj servis.
- ADR-0021 paket za ažuriranje nema `node_modules` i `web/`.
- Docker slika gateway-a je i dalje na Node 20.
- Build instalera radi samo iz ne-ugnežđenog checkouta; u worktree-u unutar `repo/` pada `TS2688` zbog stranog `@types`.
