# DI Channels

Usługa Delivery Intelligence Suite w komunikatorach. Na start (krok 16 planu suity, decyzja D-P9): **Slack** i jedna
akcja — **„dodaj pytanie do historyjki”** dla DI Definition (ci_for_sdlc, R1c z `docs/REFINEMENT-PLAN.md`).

- **Skrót wiadomości** „Add question to a story”: otwiera okno z kluczem historyjki (wyciągniętym z wiadomości)
  i treścią do poprawienia; po wysłaniu pokazuje wynik i link do historyjki. Link do wiadomości w Slacku trafia
  przy pytaniu.
- **Komenda** `/di-question PAY-123 treść pytania`: odpowiedź widzi tylko pytający.
- **Skrót wiadomości** „Report a problem”: okno z polami *tytuł*, *kto ma problem*, *czego nie może zrobić*, *jaki to
  ma skutek* i opcjonalnie *obejście*. Pola wypełnia człowiek — nic nie jest zgadywane z rozmowy ani z modelu. Link do
  wiadomości idzie jako źródło, zgłaszającym jest osoba, która kliknęła (osoba suity z di-identity, a bez niej
  `slack:<zespół>/<użytkownik>`). Po wysłaniu okno pokazuje numer PRB.

Pytanie trafia do DI Definition przez podpisany `POST /api/webhooks/channels` (opis: ci_for_sdlc
`docs/CHANNELS.md`). Do czasu usługi tożsamości suity (krok 14) autorem jest nazwa ze Slacka; identyfikator
użytkownika Slacka idzie razem z pytaniem, żeby później powiązać go z kontem suity. Ponowne wysłanie tego samego
zdarzenia nie dodaje pytania drugi raz.

**„Report a problem” → DI Decision.** Okno wysyła do pdi podpisane zdarzenie `problem.reported` (kontrakt 0.31.0,
`POST <PDI_URL>/events/di-channels`, nagłówki `X-PDI-*`, HMAC jak w pozostałych zdarzeniach suity). pdi zapisuje
zgłoszenie PRB w statusie `new` z kanałem `slack` i odpowiada numerem. Kształt zdarzenia należy do kontraktu
([`contract/`](contract/) to przypięta kopia `dbqm45/di-contract`, nigdy nie edytowana tutaj; `npm run contract:check`
porównuje ją z tagiem, a `test/report.test.ts` sprawdza, że wysyłane zdarzenie jej odpowiada).
Niezawodność: id zdarzenia pochodzi z okna Slacka, więc ponowne naciśnięcie *Report* po przerwie nie dodaje drugiego
zgłoszenia, a gdy pdi nie odpowiada, okno zostaje otwarte z jasnym komunikatem. W logu nie ma treści zgłoszenia.
Bez `PDI_URL` skrót tylko informuje, że zgłaszanie nie jest skonfigurowane.

**Automatyczne propozycje „Report it?”** (etap 1: problemy). Na obserwowanych kanałach (ustawienia, niżej) aplikacja
dostaje wiadomości (Events API, `message.channels`). Tani filtr (długość i słowa nazywające awarię lub blokadę, po
polsku i angielsku) wybiera kandydatów; model (`ANTHROPIC_API_KEY`, domyślnie `claude-haiku-5-5`) ocenia jedną
wiadomość i podpowiada pola. Prywatnie, tylko autorowi wiadomości, pojawia się „Report it? / Not now”; „Report it”
otwiera to samo okno „Report a problem” z wypełnionymi polami do poprawienia. **Nic nie jest zapisywane bez
kliknięcia człowieka** i bez jego zatwierdzenia okna. Do modelu trafia tekst wiadomości z kanału na liście, a dla
odpowiedzi w wątku także do 20 wcześniejszych wiadomości tego wątku (pierwsza i najnowsze, bez botów, autorzy tylko jako identyfikatory);
treść nie jest logowana ani przechowywana. Ta sama wiadomość jest oceniana raz. Tekst ze Slacka jest w prompcie danymi (AN5): aplikacja owija go we własne znaczniki i rozbraja
znacznik `<message>` albo `<thread>` wpisany w treść, więc wiadomość nie zamknie ramki ani nie podszyje się pod inną
osobę w wątku ([procedura incydentu AI](https://github.com/dbqm45/pdi/blob/main/docs/procedura-incydentu-ai.md)).

**Decyzje (etap 2).** Ten sam filtr i ten sam model rozpoznają też wiadomość, która mówi, że coś *zdecydowano* lub
ustalono (nie że coś rozważamy). Autor dostaje „Save decision / Not now”; „Save decision” otwiera okno z polami
*co zdecydowano* i *dlaczego* wypełnionymi do poprawienia. Zapis to `decision.recorded` do pdi (kontrakt 0.32.0,
typ `slack.thread_decision`, pochodzenie `di-channels` z linkiem do wątku): decydującym jest osoba, która nacisnęła
*Save*, `drafted_by` = `ai`, a `draft_edited` mówi, czy poprawiła tekst modelu. Bez AI działa skrót wiadomości
„Save a decision” (okno puste). Powtórka tego samego okna to ta sama decyzja. Po nowym zapisie aplikacja odpowiada
w wątku wiadomości: kto zapisał, numer DEC, treść decyzji i — gdy pdi ma ustawione `PDI_CONSOLE_URL` — link do strony
decyzji w konsoli (pdi zwraca go jako `decision_url`). Powtórka okna nie pisze drugi raz. Odpowiedź wymaga, żeby
aplikacja była w kanale (`/invite`); gdy jej nie ma, decyzja i tak jest zapisana, a log mówi tylko, że odpowiedź się
nie udała.

**Decyzja z całego wątku.** Odpowiedź w wątku jest oceniana razem z wcześniejszymi wiadomościami wątku, więc krótkie
„Zgoda, robimy tak” albo „Agreed, let's do that” (filtr przepuszcza je tylko w wątku) staje się propozycją z decyzją,
do której wątek doszedł: *co zdecydowano* z propozycji z wątku, *dlaczego* z powodów podanych w wątku. Model ocenia
odpowiedź, nie wątek: sama dyskusja, sprzeciw albo pytanie to nic. Gdy wątku nie da się przeczytać (aplikacji nie ma
na kanale), krótka odpowiedź nie jest oceniana, a pełna wiadomość jest oceniana sama. Aplikacja czyta wątek do
odpowiedzi (`conversations.replies`, to samo uprawnienie `channels:history`, najwyżej 5 stron po 200 wiadomości) i
bierze jego pierwszą wiadomość oraz najnowsze przed odpowiedzią, razem do 20 i do 9000 znaków, więc w długim wątku
kontekstem jest to, na co odpowiedź odpowiada.

**Podsumowanie wątku.** Skrót wiadomości „Summarize thread” (na dowolnej wiadomości wątku) czyta cały wątek
(`conversations.replies` stronami, do 1000 wiadomości; aplikacja musi być na kanale). Model dostaje do 40 wiadomości:
dłuższy wątek skraca się w środku — zostaje pierwsza wiadomość (o czym jest wątek) i najnowsze (na czym stanął), a
znacznik mówi, ile pominięto. Aplikacja odpowiada **prywatnie, tylko osobie, która
kliknęła**: 2–4 zdania podsumowania oraz przyciski „Save decision” (gdy wątek stwierdza decyzję) i „Report it” (gdy
opisuje problem), z polami wypełnionymi do poprawienia. Zapis dalej wymaga zatwierdzenia okna. To akcja
wywołana przez człowieka, więc działa na każdym kanale z aplikacją, nie tylko na obserwowanych; wymaga
`ANTHROPIC_API_KEY`. Do modelu idzie tekst wątku (bez wiadomości botów, autorzy tylko jako identyfikatory), nic nie
jest logowane ani przechowywane.

**„Czeka na Ciebie” z DI Decision** (krok 17): pdi wysyła nową pozycję skrzynki (bramka, PR, triaż, ocena skutku) na
podpisany `POST /pdi/waiting`; zatwierdzający dostaje prywatną wiadomość z terminem z operating modelu (OM1). W godzinach
ciszy (ustawienia; domyślnie 18:00–8:00 i weekendy w Europe/Warsaw) Slack sam wstrzymuje wiadomość do końca ciszy
(`chat.scheduleMessage`).
Kolejne etapy terminu (N3) przychodzą jako osobne wiadomości: przypomnienie, „termin dziś”, „po terminie”, „zmiana
wstrzymana” (2 × termin) i „lista do przeglądu” (4 × termin).
Od N1 (operating model w konfiguracji pdi, OM3) pdi może podać w wiadomości `to`: do 5 `sub` osób, które decydują o
pozycji (decydent typu decyzji, a w czasie jego nieobecności i po terminie także zastępca). Z połączeniem z suitą
każda z nich, którą da się znaleźć w Slacku, dostaje wiadomość zamiast stałego zatwierdzającego. Gdy nie ma `to`,
połączenia z suitą albo nikogo z listy w Slacku, wiadomość idzie do zatwierdzającego zapasowego z ustawień
(`DI_CHANNELS_APPROVER`, gdy jest ustawiony); bez niego nie idzie do nikogo (`delivered: no_approver`, linia w logu).

**„Ask team” i dzienny skrót z DI Decision** (DI Team T6, plan: dbqm45/pdi `docs/plan-t6-skroty-slack.md`):
- `POST /pdi/asked`: gdy decydent w pdi pyta zespół, każda zapytana osoba dostaje prywatną wiadomość: kto pyta, o
  co, do kiedy i link „Answer in DI Decision”. pdi zna osoby tylko po `sub` z suity. Ta usługa pyta di-identity o
  zweryfikowany e-mail osoby (`GET /api/people/<sub>`, tylko dla klientów z `email: true`) i szuka jej w Slacku
  (`users.lookupByEmail`). E-mail nie wraca do pdi i nie trafia do logów. Odpowiedź mówi pdi, do kogo wiadomość
  doszła (`now`, `scheduled`, `not_in_slack`, `failed`, `duplicate`).
- `POST /pdi/digest`: raz w dzień roboczy jedna wiadomość dla zatwierdzającego (`to: { approver: true }`) albo dla
  osoby (`to: { person: <sub> }`): co czeka na decyzję (do 10 najpilniejszych), o co ją zapytano, co jest u zespołu,
  ile spraw jest na agendzie i kogo nie znaleziono w Slacku. Treść liczy pdi; pusty skrót nie wysyła niczego, a ten sam
  `id` drugi raz to `duplicate`.

- `POST /pdi/escalated` („Escalate”, DI Team T7, plan: dbqm45/pdi `docs/plan-t7-escalate.md`): osoba, do której
  eskalowano sprawę, dostaje wiadomość prywatną: kto przekazał decyzję, o co chodzi, dlaczego, do kiedy i link „Decide in
  DI Decision”. W jej dziennym skrócie jest sekcja „Escalated to you” (`escalated_to_you`), dopóki nie zdecyduje.

**Trzy poziomy powiadomień (N5, operating model pdi §6).** *Decydujesz* i *jesteś pytany* przychodzą od razu
(`/pdi/waiting`, `/pdi/escalated`, `/pdi/asked`). *Informowany* przychodzi tylko w dziennym skrócie, nigdy osobną
wiadomością: sekcja „In your services” (`in_your_services`) dla właściciela i zastępcy usługi z katalogu usług suity
(AN4) — zmiany ich usług, które czekają na bramce albo dostały decyzję w ostatniej dobie, „for your information,
nothing to do”. Wiersze zatwierdzającego mogą nazywać właścicieli usług zmiany (`owners`). Kogo informować, liczy
pdi; ta usługa tylko formułuje wiadomość.

Te wiadomości mają ten sam podpis co `gate.waiting` i te same godziny ciszy. Wiadomości do osób (nie do
zatwierdzającego) działają tylko z połączeniem z suitą (sekcja 7 `slack-setup.md`).

Bez głosowania, odpowiedzi w wątku i Teams — to kolejne kroki.

## Uruchomienie

Node ≥ 22.18 (TypeScript uruchamiany bezpośrednio), bez zależności w czasie działania.

```bash
npm ci
npm test && npm run typecheck
cp .env.example .env   # uzupełnij klucze; npm start czyta .env, gdy istnieje
npm start
```

| Zmienna | Znaczenie |
|---|---|
| `SLACK_SIGNING_SECRET` | Basic Information → Signing Secret aplikacji Slack |
| `SLACK_BOT_TOKEN` | OAuth & Permissions → Bot User OAuth Token (`xoxb-…`); uprawnienia: `commands`, a dla „czeka na Ciebie” `chat:write` i `im:write` |
| `SLACK_TEAM_ID` | opcjonalnie: tylko ta przestrzeń Slacka (`T…`) |
| `DI_DEFINITION_URL` | adres DI Definition (https; http tylko dla localhost) |
| `CI_CHANNELS_SIGNING_SECRET` | ten sam sekret co w DI Definition |
| `DI_CHANNELS_WORKSPACES` | opcjonalnie: `KANAŁ=przestrzeń,…` (np. `C0123ABCD=mobile`); reszta kanałów → przestrzeń domyślna |
| `PDI_URL` | „Report a problem”: adres pdi (https; http tylko dla localhost); razem z `PDI_DI_CHANNELS_SIGNING_SECRET` |
| `PDI_DI_CHANNELS_SIGNING_SECRET` | „Report a problem”: sekret nadawcy `di-channels` w pdi (`PDI_DI_CHANNELS_SIGNING_SECRET` po stronie pdi); to inny sekret niż `PDI_CHANNELS_SIGNING_SECRET` (ten podpisuje wiadomości z pdi do Channels) |
| `DI_CHANNELS_WATCH` | opcjonalnie, wygrywa z ustawieniami: kanały publiczne do obserwowania, `C0123ABCD,C0456EFGH`; wymaga `ANTHROPIC_API_KEY` i `PDI_URL` |
| `ANTHROPIC_API_KEY` | propozycje i podsumowania: klucz API modelu (nigdy w logu) |
| `DI_CHANNELS_CLASSIFIER_MODEL` | opcjonalnie: model do oceny wiadomości; domyślnie `claude-haiku-5-5` |
| `PDI_CHANNELS_SIGNING_SECRET` | „czeka na Ciebie”: ten sam sekret co w pdi |
| `DI_CHANNELS_APPROVER` | opcjonalnie, wygrywa z ustawieniami: identyfikator zatwierdzającego zapasowego w Slacku (`U…`; profil → ⋮ → Copy member ID) |
| `DI_CHANNELS_TIMEZONE` | opcjonalnie, wygrywa z ustawieniami: strefa godzin ciszy; godziny są wtedy stałe, 18:00–8:00 i weekendy |
| `SUITE_CONNECTIONS_SECRET` | stan połączenia ze Slackiem dla Admin Console suity (ekran Connections): ten sam sekret co `CONNECTIONS_SECRET_DI_CHANNELS` w di-identity, co najmniej 32 znaki; razem z `SUITE_ORGANIZATION` |
| `SUITE_ADMIN_SECRET` | ustawienia z Admin Console suity (ekran Channels): ten sam sekret co `CHANNELS_ADMIN_SECRET_DI_CHANNELS` w di-identity, co najmniej 32 znaki, inny niż `SUITE_CONNECTIONS_SECRET`; razem z `SUITE_ORGANIZATION` |
| `SUITE_ORGANIZATION` | alias organizacji suity, którą obsługuje ta instalacja |
| `PORT` | domyślnie 3100 |

### Stan połączenia dla Admin Console

Z `SUITE_CONNECTIONS_SECRET` i `SUITE_ORGANIZATION` DI Channels odpowiada na `GET /api/suite/connections?organization=<alias>`
(kontrakt suity 0.29.0, `connections-summary`). Żądanie konsoli niesie `X-DI-Timestamp` i
`X-DI-Signature: v1=HMAC-SHA256(sekret, "<timestamp>.<ścieżka z zapytaniem>")`, okno 5 minut; inaczej 401. Odpowiedź
dla obsługiwanej organizacji ma Slacka: `connected`, `expired` (Slack odrzucił token: `token_revoked`, `invalid_auth`,
…) albo `error` (ostatnie wywołanie API Slacka się nie udało), liczbę kanałów z `DI_CHANNELS_WORKSPACES` i czas
ostatniego udanego wywołania API (pamiętany w procesie). Inna organizacja dostaje pustą listę. Nigdy tokenu,
identyfikatora kanału ani treści ze Slacka. Bez tych zmiennych trasy nie ma (404), a aplikacja działa jak dotąd.

### Ustawienia powiadomień (Admin Console, ekran Channels)

Zasady powiadomień (kontrakt suity 0.37.0, `channels-settings`, AC4): godziny ciszy (od, do, czy weekendy są ciszą,
strefa), zatwierdzający zapasowy (osoba suity; w Slacku znajdowany przez di-identity, więc wymaga połączenia z suitą),
obserwowane kanały i osobne przełączniki propozycji problemów i decyzji. Są w pliku `settings.json` w
`DI_CHANNELS_STATE_DIR` i aplikacja czyta je przy każdej wiadomości, więc zmiana nie wymaga restartu. Zmienna
środowiskowa wygrywa: `DI_CHANNELS_TIMEZONE`, `DI_CHANNELS_APPROVER` i `DI_CHANNELS_WATCH`, gdy są ustawione, konsola
pokazuje tylko do odczytu (`managed`). Bez zmiennej obowiązuje plik, a bez pliku wartości domyślne: cisza 18:00–8:00
i weekendy w Europe/Warsaw, bez zatwierdzającego, bez kanałów, obie propozycje włączone.

Z `SUITE_ADMIN_SECRET` i `SUITE_ORGANIZATION` konsola czyta je przez `GET` i zmienia przez `PUT
/api/suite/channels-settings?organization=<alias>`, podpisane `X-DI-Signature: v1=HMAC-SHA256(sekret,
"<timestamp>.<METODA>.<ścieżka z zapytaniem>.<treść>")` (okno 5 minut, inaczej 401). Odpowiedź to ustawienia w mocy,
pola ze środowiska, czy da się je zmienić, stan instalacji w Slacku (`auth.test`: przestrzeń i uprawnienia z
`slack/manifest.yaml`, których token nie ma; nigdy token) i 20 ostatnich zmian z autorem. Odmowy zapisu: 409 (ktoś
zmienił ustawienia w międzyczasie), 422 z listą problemów, 403 (pole ze środowiska albo brak `DI_CHANNELS_STATE_DIR`),
inna organizacja 404. Plik zapisuje się atomowo (plik tymczasowy i zmiana nazwy); uszkodzony plik liczy się jak brak
pliku i trafia do logu. Bez tych zmiennych trasy nie ma (404).

## Aplikacja w Slacku

Krok po kroku z tunelem, kluczami i rozwiązywaniem problemów: [`slack-setup.md`](slack-setup.md).

1. Testowa przestrzeń Slacka (slack.com/get-started → „Create a new workspace”).
2. api.slack.com/apps → **Create New App** → **From a manifest** → ta przestrzeń → wklej
   [`slack/manifest.yaml`](slack/manifest.yaml) z `PUBLIC_URL` zamienionym na adres usługi.
3. **Install to Workspace**; potem Signing Secret i Bot User OAuth Token do zmiennych powyżej.

Slack wymaga publicznego adresu https; do testów wystarczy tunel do `localhost:3100`.

## Kontener

Obraz to tylko `package.json` i `src/` (bez `npm ci`, bo usługa nie ma zależności w czasie działania); działa jako
użytkownik `node`, ze sprawdzaniem `/health`. `compose.yaml` uruchamia go z `.env` i wystawia port tylko na
`127.0.0.1:3100`; publiczny adres https daje proxy przed nim (Caddy suity albo inne), a ten adres trafia do
`slack/manifest.yaml` jako `PUBLIC_URL`.

```bash
cp .env.example .env     # uzupełnij klucze
docker compose up -d --build
```

- **Znaczniki „już wysłane”** (ponowne zdarzenie od pdi, powtórzone zdarzenie Slacka) są w katalogu
  `DI_CHANNELS_STATE_DIR` (w obrazie `/data`, w `compose.yaml` wolumen `state`): pusty plik na znacznik, nazwany
  skrótem SHA-256 klucza, więc bez identyfikatorów jawnym tekstem; starsze niż 14 dni usuwa proces co 6 godzin.
  Przetrwają restart, a kilka replik montujących ten sam wolumen nie wyśle tej samej wiadomości drugi raz (zostaje
  wąskie okno, gdy dwie repliki dostaną to samo zdarzenie w tej samej chwili; pdi ponawia dopiero po błędzie).
  Bez tej zmiennej znaczniki są w pamięci procesu (do 50 000) i znikają przy restarcie. Pamięć podręczna osób i stan
  połączenia ze Slackiem dla Admin Console zostają w pamięci każdej repliki osobno.
- **Zatrzymanie:** SIGTERM kończy trwające żądania i zamyka proces (najwyżej 5 s), więc `docker stop` nie czeka na
  zabicie po 10 s.
- `test/container.test.ts` pilnuje, że obraz nie potrzebuje instalacji zależności; CI buduje obraz przy każdym PR,
  a każdy commit na `main` po zielonych testach publikuje go (po sprawdzeniu `/health`) jako
  `ghcr.io/dbqm45/di-channels:latest` i `:sha-<commit>`, a przy nowej wersji także `:X.Y.Z` (workflow Release,
  [`RELEASING.md`](RELEASING.md)).

Gdzie stoi usługa: jeszcze nie rozstrzygnięte (DA4a mówi Hetzner; rozważany jeden dostawca dla całej suity).
