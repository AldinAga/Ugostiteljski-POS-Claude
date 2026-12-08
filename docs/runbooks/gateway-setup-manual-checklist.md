# Gateway Setup.exe: ručna provera na čistom Windowsu (M1–M16)

Automatski testovi pokrivaju skripte (`configure`, `preflight`, `build`), ali ne i sam čarobnjak, servis, zaštitni zid ni dozvole. Ove stvari proverava samo čovek na pravom računaru.

**Šta se proverava:** `UgostiteljskiPOS-Gateway-Setup.exe`, verzija 0.1.0, nepotpisan.
**Gde je:** `D:\Claude\Ugostiteljski POS\dist-installer\UgostiteljskiPOS-Gateway-Setup.exe` (33.781.026 bajta, oko 32 MB), sklopljen iz commit-a `d92fabf` (posle prvog pokretanja u Windows Sandbox-u).
**SHA-256:** `533a89b46ec583190ed051bc17b6b8f48e0236e0671d73da223d78791ab819e2`

Pored njega u istom folderu su `bundle-0.1.0.zip` (17.021.115 bajtova, SHA-256 `293d88045d8cab62e6e3bdc812be37ab169ca99df25193bbdec44c8527e2e16c`) i `manifest.unsigned.json`. Paket za ažuriranje je NEPOTPISAN i ne koristi se dok ne postoji potpisivanje.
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

| M16  | Posle M10 (dve verzije u `installs\`, `current` na novoj): kao administrator napravi `C:\ProgramData\UgostiteljskiPOS\Gateway\data\update-pending.json` sa `{"from":"0.1.0","to":"0.1.1","bootCount":3,"deadline":0}` (stare i nove verzije iz M10), pa u cmd pokreni `sc.exe stop UgostiteljskiPOS-Gateway` i zatim `sc.exe start UgostiteljskiPOS-Gateway` | U roku od 30 s `current` pokazuje na `installs\0.1.0` (rollback), servis je `RUNNING` (izlaz 75 ga je ponovo podigao), `update-pending.json` više ne postoji, a u `logs\` piše razlog rollbacka |          |

M12 se ne radi dok nemamo sertifikat. Do tada ostaje otvoren.

M6 je ujedno prva provera izlaza 75: posle povezivanja servis mora sam da se podigne bez ručnog starta. Ako se ne podigne, ažuriranje iz oblaka ne može da radi, jer koristi isti izlaz.

Naredbe za M3c (PowerShell):

```powershell
Get-NetFirewallRule -DisplayName "UgostiteljskiPOS Gateway (TCP 13100)" | Format-List DisplayName,Direction,Action,Profile,Enabled
Get-NetFirewallRule -DisplayName "UgostiteljskiPOS Gateway (TCP 13100)" | Get-NetFirewallPortFilter | Format-List Protocol,LocalPort
```

## Posle provere

Ako nešto padne, pošalji redni broj, tačan tekst greške i tri fajla iz priprema. Proveru ponovi iz M1 na novom čistom snimku.

## Poznate rupe (nisu deo ove provere)

- Putanje kvara prve instalacije (servis registrovan pa greška, ponovni pokušaj, deinstalacija nedovršene instalacije, kod izlaza tihe instalacije) nisu pokrivene redovima M1–M12. Za njih postoje M13–M15, koji traže posebnu negativnu probu (u Sandbox-u 2026-12-08 pokrenut je jedan namerni kvar, vidi rezultate). M16 pokriva rollback ažuriranja, ne prvu instalaciju.
- Ažuriranje iz oblaka restartuje servis izlazom 75 i proverava novu verziju posle restarta (M6 i M16 to proveravaju). Ne postoji još potpisivanje manifesta ni ruta `/updates` u cloud-api-ju, pa ceo tok od objave do uređaja nije proban.
- Nova verzija koja pukne već pri učitavanju ne stiže do rollback logike i ostaje u petlji restarta; od toga štite samo provera uvoza i smoke test u build-u.
- ADR-0021 paket za ažuriranje nema `node_modules` i `web/`.
- Docker slika gateway-a je i dalje na Node 20.
- Build instalera radi samo iz ne-ugnežđenog checkouta; u worktree-u unutar `repo/` pada `TS2688` zbog stranog `@types`.

## Rezultati u Windows Sandbox-u (2026-12-08, Setup.exe iz commita 0555be14, SHA-256 EF2294537EFF4358C39A6CEC2F84BF5724BF3FAF9DA48BBCB2DFD5F796931F33, 33.792.116 B, nepotpisan)

- Potvrđeno: tiha instalacija (izlazni kod 0, oko 2 min), servis WinSW `UgostiteljskiPOS-Gateway` (LocalService, auto start, recovery 5/10/60 s, failureflag), firewall pravilo, ACL, `/live`, oporavak posle ubijenog `node.exe` (novi PID u 20 s), rollback sa lažnim markerom (`current` vraćen na prethodnu verziju, marker obrisan, servis radi), tiha deinstalacija (izlazni kod 0, podaci ostaju).
- Potvrđeno: namerni kvar (root folder zauzet fajlom) daje izlazni kod 4, servis ne ostaje registrovan, `Program Files` folder je uklonjen.
- Nije potvrđeno: sadržaj `install-last-error.txt` (skripta ga nije našla na očekivanim putanjama), prava drugi-verzija update preko mreže, lokalizovan Windows (ACL SID provera), potpisan Setup.exe, M13 do M15 osim ovog jednog kvara.
