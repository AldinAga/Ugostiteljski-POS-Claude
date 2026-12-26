# Potpisivanje Setup.exe (plan, bez sertifikata)

Status: plan. Sertifikat ne postoji, ništa nije kupljeno ni naručeno. Setup.exe se zasad testira
nepotpisan u Windows Sandbox-u (korak M1 u listi vlasnika).

## Šta potpis donosi

- Authenticode potpis pokazuje ko je izdavač (ime firme umesto "Unknown publisher") i da fajl nije
  menjan posle potpisa. Ovo važi i za `unins000.exe`, koji se potpisuje zajedno sa Setup-om.
- SmartScreen gleda reputaciju izdavača i fajla. Potpis je preduslov za reputaciju, ali je ne daje
  odmah. Nov sertifikat može da prikazuje upozorenje dok se ne skupi dovoljno preuzimanja.
  Pišu da je Microsoft izjednačio OV i EV po ovom pitanju; ovo nisam proverio, proveriti pre kupovine.
- Bez potpisa SmartScreen staje na prvom pokretanju: "Više informacija", pa "Ipak pokreni".
  Ovo je danas dokumentovano u README-ju gateway-a (odeljak "Signing").

## Realne opcije za jednu firmu u Srbiji

Cene i uslove ne navodim: nisu proverene i brzo se menjaju. Pitati izdavača pre odluke.

1. OV sertifikat za potpisivanje koda (organization validation). Izdavač proverava firmu (APR,
   telefon, adresa). Od 2023. pravila CA/B foruma traže da privatni ključ stoji na hardveru (USB
   token ili HSM u oblaku), pa fajl `.pfx` više ne dobija. Ovo je iz mog znanja, nije ponovo
   proveravano.
2. EV sertifikat (extended validation). Stroža provera firme, ključ na hardverskom tokenu ili HSM-u.
   Token stiže poštom, pa potpisivanje radi samo na mašini u koju je token uključen. CI na GitHub-u
   ne može da ga koristi osim preko usluge sa ključem u oblaku.
3. Azure Trusted Signing (u međuvremenu preimenovan u Artifact Signing). Ključ je u Microsoft-ovom
   oblaku, bez tokena. Nisam mogao da potvrdim da li je dostupan firmi registrovanoj u Srbiji. Kad
   sam poslednji put znao, prihvatane su firme iz SAD, Kanade, EU i UK, a Srbija nije u EU. Ne
   računati na ovu opciju dok se uslovi ne pročitaju na Microsoft stranici usluge.

Nisam proverio ni cene, ni rokove izdavanja, ni da li neki izdavač radi sa firmama iz Srbije.
Ovaj spisak nije preporuka dok to ne postoji.

## Kako se potpisuje u build-u

`installer/build.mjs` ne zna ništa o sertifikatu. Ako je promenljiva `UGPOS_SIGN_COMMAND` postavljena,
build ISCC-u predaje `/Sugpos=<komanda>` i `/DSignToolName=ugpos`; `gateway.iss` tada uključuje
`SignTool=ugpos` i `SignedUninstaller=yes`. Bez nje build upozori da je Setup.exe nepotpisan.

Komanda je red za signtool u kome Inno umeće putanju fajla na mesto `$f`. Primer sa mestom za podatke
(PowerShell, jednostruki navodnici da `$f` ostane doslovan):

```powershell
$env:UGPOS_SIGN_COMMAND = 'signtool sign /fd sha256 /tr <TIMESTAMP_URL_IZDAVACA> /td sha256 /n "<NAZIV_FIRME_IZ_SERTIFIKATA>" $f'
npm run installer:build
```

`<TIMESTAMP_URL_IZDAVACA>` je adresa vremenskog servera koju daje izdavač sertifikata. Sa tokenom,
signtool traži PIN pri potpisivanju; ovo može da se desi dva puta, za Setup.exe i za `unins000.exe`.
Sa ključem u oblaku (Azure) komanda je drugačija (dlib plugin); tada se ovaj primer menja.

## Gde ključ sme da stoji

- Nikad u repou: repo je javan, a `.pfx` ili PIN u njemu znače da je sertifikat kompromitovan i da
  se opoziva.
- Hardverski token ili HSM u oblaku, kod vlasnika. Lozinku i PIN unosi samo vlasnik; ne upisuju se
  u fajlove, u `UGPOS_SIGN_COMMAND` ni u čet.
- `UGPOS_SIGN_COMMAND` ne sme da sadrži lozinku. Postavlja se u sesiji na mašini za potpisivanje, ne
  u fajlu iz repoa.
- Ključ koji potpisuje update manifest (Ed25519, ADR-0021) nije isto što i ovaj sertifikat i ne može
  da ga zameni.

## Timestamp

Uvek potpisivati sa `/tr` i `/td sha256`. Bez vremenskog žiga potpis prestaje da važi kad istekne
sertifikat; sa njim ostaje važeći za fajl potpisan dok je sertifikat bio važeći.

## Provere posle potpisivanja

Na Windows-u, za oba fajla (Setup i `unins000.exe` iz instalacije):

```powershell
Get-AuthenticodeSignature .\UgostiteljskiPOS-Gateway-Setup.exe | Format-List Status, StatusMessage, SignerCertificate, TimeStamperCertificate
(Get-FileHash .\UgostiteljskiPOS-Gateway-Setup.exe -Algorithm SHA256).Hash
```

- `Status` mora biti `Valid`, a `TimeStamperCertificate` popunjen.
- SHA-256 se zapisuje u belešku izdanja, posle potpisa. Potpis menja bajtove, pa se hash uzima samo
  od završnog fajla.
- Pokrenuti potpisan Setup na čistom Sandbox-u i zabeležiti šta SmartScreen prikazuje (M1, M12 u listi
  vlasnika). Prikaz izdavača ne garantuje da upozorenje nestaje.

## Šta ovaj plan ne tvrdi

Nijedna opcija iznad nije isprobana. Dostupnost u Srbiji, cene, rokovi i tačno ponašanje SmartScreen-a
za nove sertifikate nisu proveravani. Komanda iz primera nije pokrenuta jer sertifikata nema; potvrđeno
je samo da `isccArgs` u `build.mjs` predaje `/Sugpos=` i `/DSignToolName=ugpos`.
