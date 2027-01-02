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
polsku i angielsku) wybiera kandydatów; model (model organizacji z suity, niżej, albo `ANTHROPIC_API_KEY`, domyślnie `claude-haiku-5-5`) ocenia jedną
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
wywołana przez człowieka, więc działa na każdym kanale z aplikacją, nie tylko na obserwowanych; wymaga modelu
(organizacji albo `ANTHROPIC_API_KEY`). Do modelu idzie tekst wątku (bez wiadomości botów, autorzy tylko jako identyfikatory), nic nie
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

Każda z tych wiadomości może mieć w podpisanej treści `organization` (alias organizacji suity, DI Decision dodaje
go z `PDI_SUITE_ORGANIZATION`). Wtedy idzie przez przestrzeń Slacka tej organizacji i tylko do jej osób; bez pola
należy do organizacji domyślnej (`SUITE_ORGANIZATION`). Organizacja bez podłączonej przestrzeni dostaje
`{ "delivered": "no_workspace" }`, a przestrzeń, której tokenu nie da się otworzyć, 503. `DI_CHANNELS_APPROVER`
dotyczy tylko organizacji domyślnej.

Akcje kierowane do DI Decision i DI Definition (`/di-question`, skróty „Add question to a story”, „Save a decision”,
„Report a problem”, propozycje w obserwowanych kanałach i przyciski pod podsumowaniem wątku) działają w przestrzeni
każdej organizacji. Zdarzenie albo pytanie z przestrzeni innej niż domyślna ma w podpisanej treści `organization`
(kontrakt 0.44.0), a organizacji domyślnej idzie bez pola, jak dawniej. Gdy DI Decision (403) albo DI Definition
(404 „No organization” lub „No workspace”) tej organizacji nie obsługuje, osoba widzi „This is not set up for your
organization yet.”, a nic nie zostaje zapisane.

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
| `SLACK_BOT_TOKEN` | OAuth & Permissions → Bot User OAuth Token (`xoxb-…`) przestrzeni organizacji domyślnej; uprawnienia: `commands`, a dla „czeka na Ciebie” `chat:write` i `im:write` |
| `SLACK_TEAM_ID` | przestrzeń Slacka (`T…`) tokenu `SLACK_BOT_TOKEN`; bez niej token odpowiada każdej przestrzeni, ale tylko dopóki żadna nie jest podłączona do organizacji (niżej) |
| `SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET` | podłączanie przestrzeni z Admin Console (OAuth): Basic Information → App Credentials; razem z `DI_CHANNELS_PUBLIC_URL` i `DI_CHANNELS_TOKEN_KEY` |
| `DI_CHANNELS_PUBLIC_URL` | publiczny adres https DI Channels (ten sam co `PUBLIC_URL` w manifeście); Slack wraca na `<adres>/slack/oauth/callback` |
| `DI_CHANNELS_TOKEN_KEY` | klucz szyfrujący tokeny botów przestrzeni podłączonych do organizacji: 32 losowe bajty w base64 (`openssl rand -base64 32`); bez niego takie przestrzenie są znane, ale nieużywane |
| `DI_DEFINITION_URL` | adres DI Definition (https; http tylko dla localhost) |
| `CI_CHANNELS_SIGNING_SECRET` | ten sam sekret co w DI Definition |
| `DI_CHANNELS_WORKSPACES` | opcjonalnie: `KANAŁ=przestrzeń,…` (np. `C0123ABCD=mobile`); reszta kanałów → przestrzeń domyślna |
| `PDI_URL` | „Report a problem”: adres pdi (https; http tylko dla localhost); razem z `PDI_DI_CHANNELS_SIGNING_SECRET` |
| `PDI_DI_CHANNELS_SIGNING_SECRET` | „Report a problem”: sekret nadawcy `di-channels` w pdi (`PDI_DI_CHANNELS_SIGNING_SECRET` po stronie pdi); to inny sekret niż `PDI_CHANNELS_SIGNING_SECRET` (ten podpisuje wiadomości z pdi do Channels) |
| `DI_CHANNELS_WATCH` | opcjonalnie, wygrywa z ustawieniami: kanały publiczne do obserwowania, `C0123ABCD,C0456EFGH`; wymaga modelu (organizacji albo `ANTHROPIC_API_KEY`) i `PDI_URL` |
| `ANTHROPIC_API_KEY` | propozycje i podsumowania, gdy organizacja nie wskazała modelu: klucz API dostawcy (nigdy w logu); przy połączeniu organizacji nieużywany |
| `DI_CHANNELS_CLASSIFIER_MODEL` | opcjonalnie: model do oceny wiadomości; domyślnie `claude-haiku-5-5` |
| `PDI_CHANNELS_SIGNING_SECRET` | „czeka na Ciebie”: ten sam sekret co w pdi |
| `DI_CHANNELS_APPROVER` | opcjonalnie, wygrywa z ustawieniami: identyfikator zatwierdzającego zapasowego w Slacku (`U…`; profil → ⋮ → Copy member ID) |
| `DI_CHANNELS_TIMEZONE` | opcjonalnie, wygrywa z ustawieniami: strefa godzin ciszy; godziny są wtedy stałe, 18:00–8:00 i weekendy |
| `SUITE_CONNECTIONS_SECRET` | stan połączenia ze Slackiem dla Admin Console suity (ekran Connections): ten sam sekret co `CONNECTIONS_SECRET_DI_CHANNELS` w di-identity, co najmniej 32 znaki; razem z `SUITE_ORGANIZATION` |
| `SUITE_ADMIN_SECRET` | ustawienia z Admin Console suity (ekran Channels): ten sam sekret co `CHANNELS_ADMIN_SECRET_DI_CHANNELS` w di-identity, co najmniej 32 znaki, inny niż `SUITE_CONNECTIONS_SECRET`; razem z `SUITE_ORGANIZATION` |
| `SUITE_ORGANIZATION` | alias organizacji suity, którą obsługuje ta instalacja (organizacja domyślna: do niej należą dawne ustawienia i dane bez organizacji); z połączeniem z suitą (`SUITE_ISSUER`, `SUITE_CLIENT_SECRET`, `DI_IDENTITY_URL`) włącza model organizacji |
| `SUITE_MODEL_SECRET` | lista modeli, „Check the model” i stan AI dla Admin Console (ekran modelu): ten sam sekret co `MODEL_SECRET_DI_CHANNELS` w di-identity, co najmniej 32 znaki, inny niż pozostałe sekrety konsoli |
| `SUITE_MODEL_CLIENT_SECRET` | gateway z `auth: suite_token`: sekret klienta `di-channels-model` w realmie suity (`SUITE_CLIENT_SECRET_DI_CHANNELS_MODEL` w di-identity) |
| `SUITE_MODEL_CLIENT_ID` | opcjonalnie: klient modelu; domyślnie `di-channels-model` |
| `DI_CHANNELS_AI_GATEWAY_KEY` | gateway z `auth: app_key`: klucz do gatewaya organizacji `SUITE_ORGANIZATION`, tylko jej (nigdy klucz dostawcy, nigdy w logu) |
| `DI_CHANNELS_AI_GATEWAY_ALLOW_PRIVATE` | opcjonalnie `1`: gateway może być w sieci prywatnej (i na `http://localhost`); domyślnie tylko adresy publiczne |
| `PORT` | domyślnie 3100 |

### Przestrzenie Slacka i organizacje

Jedna instalacja DI Channels obsługuje wiele organizacji suity (firm z pilota), każdą w jej własnej przestrzeni
Slacka. Administrator organizacji podłącza przestrzeń sam, z Admin Console (*Channels* → **Connect Slack**); operator
serwera ustawia to raz (`slack-setup.md`, punkt 11). Co działa w której organizacji:

| | organizacja domyślna (`SUITE_ORGANIZATION`) | inna organizacja |
|---|---|---|
| przestrzeń Slacka | ze zmiennych (`SLACK_BOT_TOKEN`) albo z konsoli | tylko z konsoli |
| ustawienia powiadomień i model AI | Admin Console → *Channels*, *AI model* | to samo, osobno dla organizacji |
| wiadomości od DI Decision | tak | tak, gdy DI Decision wyśle je z polem `organization` tej organizacji |
| `/di-question`, skróty, propozycje „Report it?” i „Save decision” | tak, bez pola `organization` | tak, z polem `organization`; „This is not set up for your organization yet.”, gdy DI Decision albo DI Definition jej nie obsługuje |
| podsumowanie wątku | z przyciskami „Save decision” i „Report it” | to samo |

Żadna organizacja nie widzi przestrzeni, ustawień, osób ani wiadomości innej; log nie podaje treści z żadnej z nich.

Jedna przestrzeń Slacka należy do jednej organizacji suity (plan `docs/plan-wielodostepnosc.md`, krok 2). Przestrzenie
podłączone do organizacji są w `installations.json` w `DI_CHANNELS_STATE_DIR` (plik tylko dla właściciela): `team_id`,
organizacja, kto i kiedy podłączył oraz token bota zaszyfrowany AES-256-GCM kluczem `DI_CHANNELS_TOKEN_KEY`, z
przestrzenią i organizacją jako danymi powiązanymi (token przeniesiony do innej przestrzeni się nie otworzy). Tokenu
nie ma w logu ani w żadnej odpowiedzi.

Podłączanie z Admin Console (kontrakt suity 0.43.0, `channels-settings`): konsola wysyła podpisane jak ustawienia
`POST /api/suite/slack-install?organization=<alias>` z `{ "by": osoba }` i dostaje `install_url` (autoryzacja w
Slacku z jednorazowym `state`, podpisanym `DI_CHANNELS_TOKEN_KEY`, ważnym 10 minut, związanym z organizacją i osobą)
oraz `expires_at`. Slack wraca na `GET /slack/oauth/callback`: DI Channels sprawdza `state`, wymienia kod
(`oauth.v2.access`), zapisuje przestrzeń dla tej organizacji i odsyła przeglądarkę (303) na stronę *Channels* konsoli:
`<pochodzenie SUITE_ISSUER>/admin/o/<organizacja>/channels?slack=<kod>`, kod z `CONSOLE_RESULTS` (`connected`,
`cancelled`, `failed`, `other_organization`, `taken`); konsola pokazuje do niego własny tekst. Adres konsoli pochodzi
z konfiguracji, nigdy z żądania. Bez połączenia z suitą, a także przy złym lub zużytym `state`, DI Channels pokazuje
prostą stronę z wynikiem (bez skryptu, bez adresu odsyłającego). Odmawia przestrzeni innej organizacji (także
przestrzeni `SLACK_TEAM_ID` dla organizacji innej niż domyślna) i drugiej przestrzeni tej samej organizacji; ponowna
instalacja tej samej przestrzeni odnawia token.
Odmawia też instalacji na całą organizację Enterprise Grid i tokenu z rotacją. `DELETE` tej samej ścieżki odłącza
przestrzeń podłączoną z konsoli (`auth.revoke`, usunięcie; 204), a przestrzeni ze zmiennych nie rusza (409). Bez
`SLACK_CLIENT_ID`, `SLACK_CLIENT_SECRET`, `DI_CHANNELS_PUBLIC_URL`, `DI_CHANNELS_TOKEN_KEY` i `DI_CHANNELS_STATE_DIR`
POST odpowiada 409 z powodem, a strony powrotu nie ma. W odpowiedzi ustawień `slack.source` mówi, skąd przestrzeń
(`env` / `console`), a przy `console` także kto i kiedy ją podłączył. W aplikacji Slacka właściciel włącza
„public distribution” (Manage Distribution) i dodaje adres powrotu (OAuth & Permissions → Redirect URLs, jak w
manifeście).

- Każde żądanie od Slacka, po sprawdzeniu podpisu, wybiera przestrzeń po `team_id`; każde wywołanie API Slacka idzie
  tokenem tej przestrzeni, a organizacja (ustawienia, model, osoby) to organizacja tej przestrzeni. Przestrzeń, której
  aplikacja nie zna, dostaje „This app is not set up for this Slack workspace.” (polecenie) albo nic, a log mówi tylko,
  że żądanie pominięto.
- `SLACK_BOT_TOKEN` to przestrzeń organizacji domyślnej (`SUITE_ORGANIZATION`) ze zmiennych. Przestrzeń podłączona do
  organizacji wygrywa: gdy jej token się nie otwiera (brak klucza, inny klucz), przestrzeń jest nieczynna, a nie
  obsługiwana tokenem ze zmiennych.
- Wiadomości od DI Decision („czeka na Ciebie”, decyzje, przypomnienia) idą przestrzenią organizacji z pola
  `organization` (bez pola: domyślnej, wyżej); gdy jej przestrzeni nie da się użyć, DI Channels odpowiada 503, a
  DI Decision ponawia.
- Osoba ze Slacka jest osobą suity tylko wtedy, gdy DI Identity widzi ją w organizacji tej przestrzeni; pamięć
  podręczna osób jest osobna dla każdej przestrzeni.
- Konsola (połączenia, ustawienia, model) obsługuje organizację domyślną i każdą z podłączoną przestrzenią. Stan
  połączenia i `auth.test` w ustawieniach dotyczą przestrzeni tej organizacji; kanały z `DI_CHANNELS_WORKSPACES`
  liczą się tylko w przestrzeni ze zmiennych.

**Usunięcie organizacji** (krok 7 planu `docs/plan-usuwanie-organizacji.md` w dbqm45/pdi, polecenie operatora suity po
`org freeze` w DI Identity): `node src/delete-organization.ts <alias> --dry-run` liczy, co zniknie, a
`--confirm <alias>` odłącza przestrzeń Slacka organizacji tak jak `DELETE` z konsoli (`auth.revoke`, wpis znika
z `installations.json`) i usuwa `settings/<alias>.json` z historią zmian. Na serwerze:
`docker compose exec channels node src/delete-organization.ts <alias> --confirm <alias>`. Działający serwer czyta oba
pliki przy każdym żądaniu, więc przestaje obsługiwać organizację bez restartu. Organizacji domyślnej
(`SUITE_ORGANIZATION`, przestrzeń ze zmiennych) nie usuwa. Wynik to jedna linia JSON z liczbami (`slackWorkspaces`,
`tokenRevoked`, `settingsFiles`), bez tokenów, przestrzeni i osób. Gdy Slack nie odpowiada, nic nie jest usuwane (kod 1)
i wystarczy uruchomić polecenie ponownie; gdy Slack odmówi unieważnienia albo tokenu nie da się tu otworzyć, wpis i tak
znika, a firma usuwa aplikację DI Channels ze swojej przestrzeni sama. Znaczniki dostarczeń nie niosą organizacji (to
skróty identyfikatorów wiadomości) i znikają same po 14 dniach.

### Stan połączenia dla Admin Console

Z `SUITE_CONNECTIONS_SECRET` i `SUITE_ORGANIZATION` DI Channels odpowiada na `GET /api/suite/connections?organization=<alias>`
(kontrakt suity 0.29.0, `connections-summary`). Żądanie konsoli niesie `X-DI-Timestamp` i
`X-DI-Signature: v1=HMAC-SHA256(sekret, "<timestamp>.<ścieżka z zapytaniem>")`, okno 5 minut; inaczej 401. Odpowiedź
dla obsługiwanej organizacji ma Slacka: `connected`, `expired` (Slack odrzucił token: `token_revoked`, `invalid_auth`,
…) albo `error` (ostatnie wywołanie API Slacka się nie udało), liczbę kanałów z `DI_CHANNELS_WORKSPACES` i czas
ostatniego udanego wywołania API (pamiętany w procesie). Inna organizacja dostaje pustą listę. Nigdy tokenu,
identyfikatora kanału ani treści ze Slacka. Bez tych zmiennych trasy nie ma (404), a aplikacja działa jak dotąd.

### Model organizacji (AN14)

Model wskazuje organizacja (decyzja DS5, kontrakt suity 0.40.0, `model-connection`): jej admin ustawia w Admin Console
adres własnego gatewaya albo API dostawcy, sposób uwierzytelnienia i modele; di-identity trzyma to bez żadnego klucza.
Z połączeniem z suitą i `SUITE_ORGANIZATION` DI Channels czyta je tokenem swojego konta usługowego (klient
`di-channels`, rola `di-identity:model-connection-reader`) z `GET <DI_IDENTITY_URL>/api/suite/model-connection?organization=<alias>`,
co 5 minut (po błędzie ponawia po minucie i używa ostatniej znanej odpowiedzi). Pierwszeństwo:

- **Organizacja ustawiła model**: propozycje i podsumowania idą tylko do jej gatewaya, modelem szybkim, gdy go wybrała,
  inaczej domyślnym; `ANTHROPIC_API_KEY` nie jest wtedy używany. Protokół (`anthropic`: `POST /v1/messages`, `openai`:
  `POST /v1/chat/completions`) wykryła konsola przy odczycie listy modeli. Przy `auth: suite_token` gateway dostaje
  token klienta `di-channels-model` (bez żadnej roli w suicie; nigdy token konta usługowego), o który DI Channels prosi
  z zakresem `model-gateway-<alias>` tej organizacji: odbiorca `di-model-gateway:<alias>` (do kroku 8f także wspólny
  `di-model-gateway`), więc gateway jednej firmy nie użyje go u drugiej; organizacja bez takiego zakresu nie dostaje
  tokenu wcale. Przy `auth: app_key` klucz z `DI_CHANNELS_AI_GATEWAY_KEY`, ale tylko dla organizacji
  `SUITE_ORGANIZATION`; inna organizacja dostaje `no_key`, a klucz nie wychodzi pod jej adres (kontrakt 0.44.1, krok 8b
  planu `docs/plan-model-wielu-firm.md` w `dbqm45/di-identity`). Bez potrzebnego sekretu albo gdy model zniknął z
  listy gatewaya, AI jest wyłączone, a log i konsola mówią dlaczego.
- **Organizacja nie ustawiła modelu** (404): jak dotąd, `ANTHROPIC_API_KEY`, a bez niego AI nie działa.
- **Usługa tożsamości jeszcze ani razu nie odpowiedziała**: nic nie idzie do żadnego modelu, dopóki nie odpowie.

Każde wywołanie gatewaya przechodzi przez `src/gateway-fetch.ts` (te same zasady co w DI Definition): tylko https
(http tylko do localhost przy `DI_CHANNELS_AI_GATEWAY_ALLOW_PRIVATE=1`), bez danych logowania w adresie, każdy adres z
DNS publiczny (chyba że instalacja dopuści sieć prywatną), połączenie do sprawdzonego adresu, bez przekierowań, limit
czasu i rozmiaru odpowiedzi. Do gatewaya idzie ten sam tekst co wcześniej do dostawcy; w logu jest tylko stała
przyczyna błędu (`unauthorized`, `timeout`, …), nigdy treść wiadomości, odpowiedzi ani klucza.

Z `SUITE_MODEL_SECRET` konsola pyta DI Channels o listę modeli (`GET /api/suite/model-connection/models`), sprawdzenie
modelu (`POST …/check` z `{ "model", "by": { "name", "id" } }`, jedno krótkie zapytanie o odpowiedź w schemacie JSON;
wynik nie jest zapisywany) i stan AI (`GET …/status`: źródło `suite` / `env` / `none`, `on` / `off` z przyczyną, klucz
`present` / `missing` / `not_needed`), każde z `?organization=<alias>`, podpisane `X-DI-Signature: v1=HMAC-SHA256(sekret,
"<timestamp>.<METODA>.<ścieżka z zapytaniem>.<treść>")` (okno 5 minut, inaczej 401), do 30 żądań na minutę (potem 429),
odpowiedzi z `cache-control: no-store`. Inna organizacja 404; bez sekretu tras nie ma (404).

### Ustawienia powiadomień (Admin Console, ekran Channels)

Zasady powiadomień (kontrakt suity 0.37.0, `channels-settings`, AC4): godziny ciszy (od, do, czy weekendy są ciszą,
strefa), zatwierdzający zapasowy (osoba suity; w Slacku znajdowany przez di-identity, więc wymaga połączenia z suitą),
obserwowane kanały i osobne przełączniki propozycji problemów i decyzji. Każda organizacja ma własny plik
`settings/<alias>.json` w `DI_CHANNELS_STATE_DIR` (bez `SUITE_ORGANIZATION` plik instalacji `settings.json`), a
aplikacja czyta go przy każdej wiadomości, więc zmiana nie wymaga restartu. Dawny `settings.json` przy starcie staje
się plikiem organizacji domyślnej (`SUITE_ORGANIZATION`), raz i nigdy w miejsce jej własnego pliku; log mówi, co się
stało. Zmienna
środowiskowa wygrywa: `DI_CHANNELS_TIMEZONE`, `DI_CHANNELS_APPROVER` i `DI_CHANNELS_WATCH`, gdy są ustawione, konsola
pokazuje tylko do odczytu (`managed`). Bez zmiennej obowiązuje plik, a bez pliku wartości domyślne: cisza 18:00–8:00
i weekendy w Europe/Warsaw, bez zatwierdzającego, bez kanałów, obie propozycje włączone.

Z `SUITE_ADMIN_SECRET` i `SUITE_ORGANIZATION` konsola czyta je przez `GET` i zmienia przez `PUT
/api/suite/channels-settings?organization=<alias>`, podpisane `X-DI-Signature: v1=HMAC-SHA256(sekret,
"<timestamp>.<METODA>.<ścieżka z zapytaniem>.<treść>")` (okno 5 minut, inaczej 401). Odpowiedź to ustawienia w mocy,
pola ze środowiska, czy da się je zmienić, stan instalacji w Slacku (`auth.test`: przestrzeń i uprawnienia z
`slack/manifest.yaml`, których token nie ma; nigdy token) i 20 ostatnich zmian z autorem. Odmowy zapisu: 409 (ktoś
zmienił ustawienia w międzyczasie), 422 z listą problemów, 403 (pole ze środowiska albo brak `DI_CHANNELS_STATE_DIR`),
organizacja, której instalacja nie obsługuje, 404 (obsługuje `SUITE_ORGANIZATION` i organizacje z podłączoną
przestrzenią Slacka, wyżej). Plik zapisuje się atomowo (plik tymczasowy i zmiana nazwy); uszkodzony
plik liczy się jak brak pliku i trafia do logu. Bez tych zmiennych trasy nie ma (404).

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
