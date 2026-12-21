# Owner Mobile push: šta klijent traži od backenda (chat 9)

Klijent je gotov iza `EXPO_PUBLIC_FEATURE_PUSH=true` (podrazumevano ugašeno). Registracija tokena već radi preko postojećeg `POST/DELETE /notifications/push-tokens`; za nju ništa novo nije potrebno. Ispod su stvari koje danas ne postoje.

## 1. Pravila u katalogu (`DEFAULT_RULE_CATALOG`)

Klijent traži pravilo po `eventType` iz `GET /notification-rules`. Ako ga nema, red u Podešavanjima piše "Server još ne podržava ovo obaveštenje" i ne dozvoljava uključivanje.

- `payment.voided`: kanali `in_app`, `push`; severity `warning`; podrazumevano `enabled: false` dok vlasnik ne zada prag. Događaj nosi `amountMinor` (ceo broj, najmanja jedinica). Klijent šalje `PATCH /notification-rules/:ruleId` sa `{ "enabled": true, "channels": ["in_app","push"], "conditions": { "field": "amountMinor", "op": "gte", "value": <ceo broj> } }`. `conditions` je jedan objekat (DTO ima `@IsObject`, niz bi bio 400).
- `sales.below_expected`: kanali `in_app`, `push`; prag procenta živi na serveru (klijent ne menja `conditions`, samo `enabled` i `channels`).
- `sales.daily_summary`: već postoji.

## 2. Status push provajdera

Klijent ne može da sazna da li je `PUSH_PROVIDER=noop` na serveru. Predlog: `GET /notifications/push-status` koji vraća `{ "provider": "expo" | "noop", "configured": boolean }` (tenant-scoped, dozvola `notifications.manage_preferences`). Dok ne postoji, uključivanje u aplikaciji može da uspe, a push ipak završi kao `failed` u `notification_deliveries` (iskren neuspeh, ali vlasnik to u aplikaciji ne vidi).

## 3. Greške

Odbijen PATCH (npr. zaključano pravilo ne može da se ugasi) treba da vrati 400 sa srpskom porukom u `message`; klijent je prikazuje kako je dobije.

## 4. Isti Expo token ne sme ostati aktivan kod dva naloga (istekla sesija bez odjave)

Problem, potvrđen čitanjem koda: `NotificationsService.revokePushToken` traži red po `id + tenantId + employeeId` iz trenutnog tokena, a `registerPushToken` upisuje po `(tenantId, token)`. Scenario: nalog A (tenant T1) se prijavi na telefonu, sesija istekne bez odjave, na istom telefonu se prijavi nalog B (tenant T2). Klijent B pošalje `DELETE /notifications/push-tokens/<A-ov id>` sa B-ovim JWT-om, server ne nalazi red za B/T2 i vraća 404. Klijent to ne može da popravi (ne sme da koristi A-ovu sesiju) i ne tvrdi da je uspelo; A-ov red u T1 ostaje aktivan sa istim Expo tokenom, pa push iz T1 i dalje stiže na telefon na kom je sada B.

Zahtev: pri upisu tokena (`registerPushToken`), u istoj transakciji opozvati (`revokedAt = now()`) sve ostale aktivne redove sa istim `token` u bilo kom tenantu ili kod bilo kog zaposlenog, osim reda koji se upravo upisuje. Expo token identifikuje jedan fizički telefon, pa je samo jedan aktivan red ispravan. Upit za opoziv je jedini koji sme preko granice tenanta, mora da se poziva samo iz ovog upisa i da filtrira isključivo po `token`.

Test scenario (mora da pada kad se opoziv ukloni):

1. Upiši token `ExponentPushToken[x]` za (T1, A). Upiši isti token za (T2, B).
2. `listPushTokens(T1, A)` mora da vrati prazno; `listPushTokens(T2, B)` vraća tačno jedan red.
3. Slanje push-a iz T1 ka A ne sme da pozove provajdera sa tim tokenom.
4. Ponovni upis istog tokena za (T2, B) ostaje idempotentan: jedan aktivan red, isti `id`.
5. Mutacija: ukloni opoziv u `registerPushToken`; koraci 2 i 3 moraju da padnu.

Do tada klijent radi ovo: posle uspešnog POST-a pokuša DELETE starog sopstvenog reda (ako je id različit), a 404 se beleži kao neuspeo pokušaj, ne kao uspeh.
