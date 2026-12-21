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
