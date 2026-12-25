# Plan: wiele organizacji w DI Channels

Etap 1, punkt 2 planu pilotu (dbqm45/pdi `docs/plan-pilot-uzytkownikow.md`, decyzja 5, wariant A): każda firma ma
w suicie własną przestrzeń i nie widzi danych innej. Sprintdeck jest już po tej zmianie (dbqm45/sprintdeck
`docs/plan-wielodostepnosc.md`). Ten plan robi to samo w DI Channels. Kroki idą osobnymi PR-ami, po sygnale
właściciela.

## Stan dziś

Jedna instalacja DI Channels obsługuje jedną organizację i jedną przestrzeń Slacka.

- **Slack:** jeden token bota (`SLACK_BOT_TOKEN`) i opcjonalny `SLACK_TEAM_ID` ze zmiennych. Aplikację w Slacku
  instaluje się ręcznie z manifestu (`slack-setup.md`), a token wkleja do `env/channels.env`.
- **Organizacja:** `SUITE_ORGANIZATION` decyduje o:
  - modelu organizacji (AN14, `suite-model.ts`);
  - trasach konsoli suity: stan połączenia (`connections.ts`), ustawienia (`settings.ts`) i model;
  - każda inna organizacja dostaje 404 albo pustą listę połączeń.
- **Ustawienia powiadomień:** jeden plik `settings.json` w `DI_CHANNELS_STATE_DIR`.
- **Połączenia z innymi aplikacjami:**
  - do DI Decision (`PDI_URL`, „Report a problem”, decyzje) i do DI Definition (`DI_DEFINITION_URL`, pytania) po
    jednym adresie i sekrecie;
  - mapa kanał → przestrzeń DI Definition w `DI_CHANNELS_WORKSPACES`;
  - zdarzenia kontraktu (`problem.reported`, `decision.recorded`) nie niosą organizacji.
- **Wiadomości od DI Decision** (`/pdi/waiting`, `/pdi/asked`, `/pdi/digest`, `/pdi/escalated`): bez organizacji.
  Osoby szuka się w jedynej przestrzeni Slacka po e-mailu z DI Identity, który zwraca też organizacje osoby.

## Cel

- Każda organizacja podłącza własną przestrzeń Slacka sama, z konsoli suity, bez właściciela suity i bez wklejania
  tokenów.
- Jedna przestrzeń Slacka należy do jednej organizacji. Ustawienia, model, kanały i wiadomości jednej organizacji
  nigdy nie trafiają do drugiej.
- Organizacja pochodzi zawsze z podpisanego źródła: z instalacji przestrzeni Slacka (żądanie podpisane przez Slacka
  niesie `team_id`), z żądania konsoli suity podpisanego jej sekretem albo z podpisanej wiadomości DI Decision.
  Nigdy z treści, którą wpisał użytkownik.
- Obecna organizacja (`SUITE_ORGANIZATION`) i jej przestrzeń działają bez przerwy i bez ręcznej migracji.

## Decyzje do podjęcia

1. **Jak firma podłącza Slacka.**
   - Rekomendacja: instalacja OAuth z konsoli suity. Administrator organizacji klika „Connect Slack” na ekranie
     Connections. Konsola prosi DI Channels o link instalacji związany z organizacją i osobą. Slack wraca do DI
     Channels z kodem, a DI Channels zapisuje token bota tej przestrzeni zaszyfrowany i przypisuje przestrzeń
     organizacji. Jedna aplikacja Slacka suity, udostępniona do instalacji w wielu przestrzeniach (Slack: „public
     distribution”, bez wpisu w katalogu Slacka).
   - Alternatywa: właściciel suity dopisuje token każdej firmy do konfiguracji. Nie skaluje się, a token przechodzi
     przez człowieka.
2. **Przestrzeń już podłączona do innej organizacji.** Rekomendacja: odmowa z jasnym powodem; odłączyć ją może tylko
   organizacja, która ją ma (albo właściciel suity).
3. **Zdarzenia do DI Decision i DI Definition z przestrzeni innej organizacji.** DI Decision i DI Definition
   obsługują dziś jedną organizację (punkty 4 i 5 planu pilotu).
   - Rekomendacja: do czasu tych punktów „Report a problem”, zapis decyzji i „Add question to a story” działają
     tylko w przestrzeni organizacji, którą te aplikacje obsługują (`SUITE_ORGANIZATION`). W innej przestrzeni
     odpowiadają „This is not set up for your organization yet.” Organizację w zdarzeniach kontraktu dodajemy razem
     z odbiorcami, w ich krokach.
   - Alternatywa: dodać organizację do koperty zdarzeń już teraz. Wtedy zmiana kontraktu wyprzedza odbiorców, którzy
     i tak nie umieją jej użyć.
4. **Wiadomości od DI Decision.** Rekomendacja: opcjonalne pole `organization` w podpisanej treści. Brak pola znaczy
   organizację domyślną (`SUITE_ORGANIZATION`) do czasu punktu 5 planu pilotu. DI Channels dostarcza wiadomość tylko
   przez przestrzeń tej organizacji i tylko osobom, które według DI Identity do niej należą.

## Kroki

1. **Stan per organizacja, bez zmiany zachowania.**
   - Ustawienia w `settings/<alias>.json`. Przy starcie istniejący `settings.json` przechodzi do organizacji
     domyślnej (raz, z linią w logu).
   - Model organizacji (AN14) czytany i trzymany osobno dla każdej organizacji.
   - Trasy konsoli (połączenia, ustawienia, model) odpowiadają dla każdej organizacji, która ma podłączoną przestrzeń,
     a nie tylko dla `SUITE_ORGANIZATION`. Inna organizacja dostaje to, co dziś: 404 albo pustą listę.
   - `SUITE_ORGANIZATION` zostaje jako organizacja domyślna.
   - Testy: dwie organizacje, ustawienia i model jednej nie widać w drugiej.
   - Zrobione 2026-12-23:
     - `src/organizations.ts` mówi, które organizacje instalacja obsługuje i do której należy żądanie (dziś zawsze
       domyślna);
     - ustawienia w `settings/<alias>.json`, `moveSettings()` przenosi dawny plik bez nadpisania (dowiązanie);
     - `SuiteModels` trzyma osobny model dla każdej organizacji, limit tras konsoli jest wspólny dla procesu;
     - testy CS-12–CS-16, SM-20, SM-21.
2. **Przestrzenie Slacka.**
   - Magazyn instalacji `installations.json` w `DI_CHANNELS_STATE_DIR`: `team_id` → organizacja, token bota
     zaszyfrowany AES-256-GCM (`node:crypto`, klucz `DI_CHANNELS_TOKEN_KEY`, dane powiązane: przestrzeń
     i organizacja), kto i kiedy podłączył. Tokenu nie ma w logach ani w żadnej odpowiedzi.
   - Każde żądanie od Slacka (po sprawdzeniu podpisu) wybiera instalację po `team_id` z treści. Przestrzeń bez
     instalacji: żądanie zignorowane, linia w logu bez treści.
   - Każde wywołanie API Slacka (wiadomości, okna, `users.*`, `conversations.*`) idzie tokenem tej przestrzeni.
   - `SLACK_BOT_TOKEN` z `SLACK_TEAM_ID` to instalacja organizacji domyślnej, czytana ze zmiennych, nie z pliku.
     Działa jak dziś, dopóki właściciel jej nie zastąpi instalacją z konsoli.
   - Osoba ze Slacka jest osobą suity tylko wtedy, gdy DI Identity widzi ją w organizacji tej przestrzeni.
   - Testy: dwie przestrzenie, dwie organizacje, fałszywe API Slacka; token jednej przestrzeni nigdy nie idzie do
     drugiej.
   - Zrobione 2026-12-23:
     - `src/installations.ts`: magazyn i szyfrowanie (format `v1.<iv>.<szyfrogram>.<znacznik>`), jedna przestrzeń na
       organizację; wpis, którego nie da się otworzyć, jest w logu bez tokenu i nie liczy się jako przestrzeń;
     - `src/organizations.ts`: `workspaceOfTeam()` i `workspaceOfOrganization()`; bez `SLACK_TEAM_ID` token ze
       zmiennych odpowiada każdej przestrzeni tylko dopóki żadna nie jest podłączona;
     - wiadomości od DI Decision bez użytecznej przestrzeni dostają 503 (DI Decision ponawia);
     - stan połączenia per token (skrót SHA-256, nigdy token);
     - testy IN-01–IN-05, WS-01–WS-05, SP-01.
3. **Instalacja z konsoli suity (OAuth).**
   - `POST /api/suite/slack-install?organization=<alias>` podpisane jak pozostałe trasy konsoli (`SUITE_ADMIN_SECRET`),
     w treści `by` (osoba). Odpowiedź: adres instalacji w Slacku z jednorazowym `state` (HMAC, 10 minut, związany
     z organizacją i osobą).
   - `GET /slack/oauth/callback`: sprawdza `state`, wymienia kod (`oauth.v2.access`, `SLACK_CLIENT_ID`,
     `SLACK_CLIENT_SECRET`), odmawia przestrzeni innej organizacji (decyzja 2), zapisuje instalację i pokazuje
     prostą stronę „Slack is connected to <organizacja>”.
   - `DELETE /api/suite/slack-install?organization=<alias>`: odłączenie (`auth.revoke`, usunięcie instalacji).
   - Stan połączenia (`connections-summary`) pokazuje przestrzeń organizacji. Nowa trasa wchodzi do kontraktu
     (dbqm45/di-contract, wersja minor).
   - Manifest: adres powrotu OAuth. **[właściciel]** w ustawieniach aplikacji w Slacku: „public distribution”
     i adres powrotu.
   - Zrobione 2026-12-23 (kontrakt 0.43.0, dbqm45/di-contract#169):
     - `src/slack-oauth.ts`: `state` (HMAC kluczem `DI_CHANNELS_TOKEN_KEY`, 10 minut, jednorazowy przez znaczniki
       „już wysłane”), adres instalacji, wymiana kodu, `auth.revoke`, strona wyniku;
     - powrót odmawia przestrzeni innej organizacji bez unieważniania jej tokenu (Slack może dać ten sam token),
       drugiej przestrzeni organizacji, instalacji Enterprise Grid i tokenu z rotacją;
     - `state.slack` w odpowiedzi ustawień ma `source`, `connected_at`, `connected_by`;
     - testy OA-01–OA-06.
4. **Konsola suity (dbqm45/di-identity).** Ekran Connections: przy DI Channels „Connect Slack” i „Disconnect”, tylko
   dla administratora organizacji. Osobny PR w di-identity.
   - Zrobione 2026-12-23 (dbqm45/di-identity#63, wydanie 0.1.50): przyciski są na stronie Channels konsoli, nie na
     Connections; łączyć i odłączać może tylko osoba z rolą `di-channels:admin`, a każde z tych działań trafia do
     dziennika zmian konsoli.
5. **Wiadomości od DI Decision z organizacją.**
   - DI Channels: pole `organization` (decyzja 4), dostarczenie przez przestrzeń tej organizacji, osoby tylko z niej.
   - dbqm45/pdi: wysyła `organization`, gdy ma `PDI_SUITE_ORGANIZATION` (jak link do pokoju Sprintdecka).
   - Zrobione 2026-12-23 w DI Channels:
     - `organizationOfPdi()` czyta `organization` z podpisanej treści; bez niego organizacja domyślna, alias spoza
       wzorca to 400;
     - organizacja bez żadnej przestrzeni dostaje 200 `no_workspace` (nie używa Slacka, DI Decision nie ponawia),
       przestrzeń, której tokenu nie da się otworzyć, nadal 503;
     - znaczniki „już wysłane” innej organizacji mają jej alias z przodu, więc ten sam `id` z dwóch organizacji to
       dwie wiadomości;
     - `DI_CHANNELS_APPROVER` (użytkownik Slacka przestrzeni ze zmiennych) dostaje wiadomości tylko organizacji
       domyślnej; inna organizacja ma zatwierdzającego z własnych ustawień;
     - testy PO-01–PO-05.
6. **Akcje do DI Decision i DI Definition tylko dla obsługiwanej organizacji** (decyzja 3). W innej przestrzeni okna
   i komendy odpowiadają, że to jeszcze nie jest ustawione dla tej organizacji. Propozycje „Report it?” i „Save
   decision” w takiej przestrzeni się nie pokazują.
   - Zrobione 2026-12-23, zdjęte w kroku 9: `linked()` w `src/app.ts` (organizacja przestrzeni =
     `SUITE_ORGANIZATION`); w przestrzeni innej organizacji `/di-question` i skróty „Add question to a story”,
     „Save a decision”, „Report a problem”
     odpowiadają „This is not set up for your organization yet.”, wysłane okno jest odrzucone bez żądania do DI Decision
     i DI Definition, propozycje w obserwowanych kanałach się nie pokazują, a podsumowanie wątku nie ma przycisków
     „Save decision” i „Report it”; testy AC-01–AC-04.
7. **Wdrożenie.**
   - dbqm45/di-deploy: `DI_CHANNELS_TOKEN_KEY` (losuje `scripts/init.sh`), `SLACK_CLIENT_ID` i `SLACK_CLIENT_SECRET`
     w `env/channels.env` **[właściciel]**, ze strony aplikacji w Slacku (Basic Information).
   - Obraz przez CI, tag osobnym PR-em, Deploy z akceptacją w środowisku `prod`, wpis w `suite.yaml`.
   - Zrobione 2026-12-23: dbqm45/di-deploy#98 (klucz w `init.sh`, `DI_CHANNELS_PUBLIC_URL` dopiero przy obu wartościach
     ze Slacka); właściciel włączył dystrybucję publiczną, dodał adres powrotu i wpisał wartości; próba z konsoli
     zakończona „Cancel” w Slacku dała w logu start i anulowanie.
   - Poprawka po próbie: zamiast gołej strony DI Channels po Slacku przeglądarka wraca na stronę *Channels* konsoli z
     kodem wyniku (`CONSOLE_RESULTS`, konsola: `SLACK_RESULTS` w dbqm45/di-identity); test OA-07.
8. **Dokumentacja.** README (sekcja o organizacjach), `slack-setup.md` (instalacja z konsoli), rozdział „Slack”
   w instrukcji użytkownika suity (dbqm45/pdi `docs/instrukcja-uzytkownika.md`).
   - Zrobione 2026-12-23: README „Przestrzenie Slacka i organizacje” z tabelą, co działa w której organizacji;
     `slack-setup.md` punkt 11 (operator raz, administrator organizacji, objawy); w pdi rozdział „Slack” z
     podłączaniem przestrzeni firmy.
9. **Organizacja w zdarzeniach do DI Decision i DI Definition** (po kroku 6 obu odbiorców: dbqm45/pdi
   `docs/plan-wielodostepnosc.md`, dbqm45/ci_for_sdlc `docs/plan-wielodostepnosc.md`). Zdejmuje ograniczenie z kroku 6.
   - Zrobione 2026-12-25 (kontrakt 0.44.2):
     - `eventOrganization()` w `src/organizations.ts`: alias przestrzeni, gdy to nie organizacja domyślna; organizacja
       domyślna wysyła zdarzenia i pytania bez pola, dokładnie jak dawniej, więc odbiorca jednej organizacji nadal je
       przyjmuje;
     - `problem.reported` i `decision.recorded` mają w kopercie `organization`, a pytanie do DI Definition
       (`POST /api/webhooks/channels`) to samo pole w treści; oba podpisane jak reszta;
     - `linked()` zniknęło: `/di-question`, skróty, propozycje w obserwowanych kanałach (tylko w kanałach, które
       wybrał administrator tej organizacji) i przyciski pod podsumowaniem działają w każdej podłączonej przestrzeni;
     - odmowa odbiorcy (DI Decision 403, DI Definition 404 „No organization …” albo „No workspace …”) daje osobie
       „This is not set up for your organization yet.”, a log nie podaje aliasu;
     - testy OR-01–OR-05 zastąpiły AC-01–AC-04.

## Czego nie robi

- Nie dodaje Microsoft Teams ani Slack Enterprise Grid (jedna organizacja Slacka z wieloma przestrzeniami).
- Nie tworzy osobnej aplikacji Slacka dla każdej firmy: jedna aplikacja suity, instalowana w wielu przestrzeniach.
- Nie przenosi połączeń z DI Decision i DI Definition na organizacje: to kroki tych aplikacji w planie pilotu.
- Nie dodaje bazy danych: stan zostaje w plikach na wolumenie, jak dziś.

## Otwarte

- Czy Slack pozwala instalować aplikację z „public distribution” bez wpisu w katalogu w dowolnej przestrzeni, także
  na planie darmowym. Do sprawdzenia w dokumentacji Slacka przed krokiem 3.
- Rotacja tokenów Slacka (token rotation): dziś wyłączona w manifeście. Zostaje wyłączona, chyba że Slack jej wymaga
  dla aplikacji udostępnianych.
- Usunięcie organizacji (etap 2 planu pilotu): odłączenie jej przestrzeni i usunięcie jej ustawień.
