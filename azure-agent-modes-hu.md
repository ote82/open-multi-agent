# Azure agent módok működése és mérési eredményei

Ez a dokumentum a két Azure-alapú dokumentumkérdező mód működését írja le:

- `azure-collaborative-team`
- `azure-export-team`

A futások az Azure OpenAI endpointon mentek:

- Endpoint: `https://ks-gpt-germany.openai.azure.com`
- Deployment: `gpt-5.1-chat-hays`
- Konfiguráció: `d:\Repos\claude_codes\azure.txt`
- Tesztkérdések: `d:\Repos\haysaidocs\test_querstions.csv`
- Dokumentumgyökér: `d:\Repos\haysaidocs\final_source`

## Közös működési alapok

Mindkét mód ugyanarra a Jira, Confluence, PPT/calc_logic exportált dokumentumhalmazra dolgozik. A corpus sokféle fájlt tartalmaz: markdown, XML, CSV, SQL, drawio, képek és képekhez tartozó sidecar markdown leírások.

A két futtató közös célja:

1. A kérdés alapján releváns dokumentumokat és bizonyítékokat keresni.
2. Az exportált fájlokból választ előállítani.
3. A választ ugyanazzal az Azure deploymenttel judge-olni a CSV második oszlopában lévő referencia-válaszhoz képest.
4. Az eredményt CSV-be írni: kérdés, referencia-válasz, agent válasza, judge score, token usage.
5. A console-ra kiírni a strict és a `>=30%` accuracy-t.

A strict accuracy akkor számít jónak, ha a judge `is_correct=true` eredményt ad. A `>=30%` accuracy akkor számít jónak, ha a judge score legalább `0.30`, akkor is, ha strictben nem correct.

## `azure-collaborative-team`

Ez a mód valódi multi-agent orchestrationként működik az OpenMultiAgent framework `Team`, task orchestration és shared memory funkcióival.

Fő komponensek:

- `workflow-planner`: rövid kutatási tervet készít.
- `confluence-investigator`: Confluence-specifikus bizonyítékokat keres.
- `jira-investigator`: Jira-specifikus bizonyítékokat keres.
- `calc-logic-investigator`: PPT/calc_logic exportból keres képleteket, logikákat, üzleti szabályokat.
- `evidence-curator`: összerendezi a specialisták jegyzeteit és evidence mapet készít.
- `challenge-reviewer`: ellentmondásokat, hiányzó bizonyítékokat és túl általános válaszokat keres.
- `answer-author`: végső választ ír.
- `final-answer-editor`: post-processing finomítást végez a végső válaszon, ha vannak valid evidence pathok.

Működési lépések:

1. A runner beindexeli a teljes export gyökeret, és statisztikát készít a fájlokról.
2. A kérdéshez előre elkészül egy retrieval dossier és egy raw evidence pack.
3. Ezek shared memory-ba kerülnek `retrieval-engine/question-dossier` és `retrieval-engine/final-raw-evidence-pack` kulcsokon.
4. A planner, specialisták, curator, reviewer és answer-author taskok egymás után vagy függőségek szerint párhuzamosan futnak.
5. A remote framework frissítése óta a taskok shared memory látása alapból szűkebb. Emiatt a döntési és finalizáló taskoknál explicit `memoryScope: 'all'` van használva.
6. A final answer author és editor a raw evidence packot magasabb prioritással kezeli, mint a shared-memory összefoglalókat.

Erősségek:

- Jól használja a framework team, shared memory és task dependency képességeit.
- Több forrásból tud összevetni bizonyítékokat.
- Erős, ha a releváns evidence már bekerült a preloaded dossierbe vagy a specialisták jegyzeteibe.

Gyengeségek:

- Instabilabb futásról futásra.
- A pre-final exact verifier task regressziót okozott, ezért nem maradt bent.
- Ha a retrieval rossz dokumentumot rangsorol előre, a team sokszor ugyanabban a hibás evidence-körben marad.
- Workflow/formula/priority kérdéseknél még gyakran szomszédos vagy részfolyamat evidence alapján válaszol.

## `azure-export-team`

Ez a mód egyszerűbb fan-out/fan-in felépítésű AgentPool alapú megoldás. Nem használ olyan mély shared-memory task orchestrationt, mint a collaborative team.

Fő komponensek:

- `confluence-researcher`: Confluence exportot kutat.
- `jira-researcher`: Jira exportot kutat.
- `calc-logic-researcher`: calc_logic exportot kutat.
- `answer-synthesizer`: a három memo alapján végső választ ír.
- `exact-answer-verifier`: guardrail jelleggel fut, csak kockázatos válaszoknál írhatja felül a synthesizer választ.

Működési lépések:

1. A runner beindexeli a teljes export gyökeret.
2. A három specialistát párhuzamosan futtatja.
3. A CSV harmadik oszlopában lévő source hint nem kizáró szűrő, hanem prioritási jelzés. Tehát minden source-specialista fut, de a kérdésben megadott preferált forrás nagyobb súlyt kap.
4. A specialisták rövid kutatási memót adnak vissza exact file pathokkal.
5. A synthesizer ezekből ír végső választ.
6. Ha a synthesizer válasza kockázatos markerrel él, például `no evidence`, `not documented`, `cannot be determined`, `conflict`, `uncertain`, akkor lefut az exact verifier.
7. Az exact verifier csak ilyenkor írhatja felül a választ. Ez azért fontos, mert a korábbi minden-válaszon-futó verifier néha lerontotta a már jó válaszokat.

A mostani új javítások ebben a módban:

- Kérdéstípus szerinti általános research guidance került a kutató és szintetizáló promptokba.
- Workflow/steps kérdéseknél explicit kéri az end-to-end folyamatot, nem csak egy al-DAG vagy almodul listát.
- Formula kérdéseknél explicit kéri az operandus sorrendet, előjelet, max/min viselkedést és fallback logikát.
- Priority/order kérdéseknél explicit kéri a dokumentált sorrend megtartását.
- List/KPI/display kérdéseknél explicit kéri a legerősebb önálló lista/tábla preferálását.
- A verifier csak guardrail módban fut, nem minden kérdésnél.

Erősségek:

- Egyszerűbb és stabilabb.
- A legutóbbi futásban strict accuracy alapján ez lett az erősebb mód.
- Q4-nél a workflow guidance konkrétan segített: az export-team 0%-ról 100%-ra javult ezen a kérdésen.

Gyengeségek:

- Kevesebb framework-level shared memory képességet használ.
- A specialisták memói között nincs olyan explicit challenge-review kör, mint a collaborative módban.
- Ha minden specialistának hiányos vagy félrevezető memoja van, a synthesizernek kevés lehetősége van helyrehozni.

## Utolsó teljes futáspár eredménye

Ez a futáspár a mostani új javítás előtti utolsó, teljes GPT-5.1 Azure mérés volt.

| Mód | Strict accuracy | `>=30%` accuracy | Input token | Output token | CSV |
|---|---:|---:|---:|---:|---|
| `azure-collaborative-team` | 11/20 = 55% | 13/20 = 65% | 4,185,625 | 49,959 | `d:\Repos\haysaidocs\azure_collaborative_team_eval_results_20260413_232057.csv` |
| `azure-export-team` | 14/20 = 70% | 14/20 = 70% | 4,182,743 | 57,193 | `d:\Repos\haysaidocs\azure_export_team_eval_results_20260413_230439.csv` |

## Új javítás utáni teljes futáspár eredménye

Ez a futáspár a mostani research guidance és verifier gating módosítás után futott.

| Mód | Strict accuracy | `>=30%` accuracy | Input token | Output token | CSV |
|---|---:|---:|---:|---:|---|
| `azure-collaborative-team` | 11/20 = 55% | 13/20 = 65% | 3,455,584 | 50,190 | `d:\Repos\haysaidocs\azure_collaborative_team_eval_results_20260414_065228.csv` |
| `azure-export-team` | 14/20 = 70% | 15/20 = 75% | 5,078,074 | 47,398 | `d:\Repos\haysaidocs\azure_export_team_eval_results_20260414_063520.csv` |

Értelmezés:

- Strict accuracy-ben az export-team maradt 70%-on.
- A laza `>=30%` metrika export-teamnél 70%-ról 75%-ra javult.
- A collaborative team mostani kódon 55% strict / 65% `>=30%` eredményt adott.
- A collaborative korábbi futásai alapján látszik futási variancia, de a jelenlegi párosított futásban az export-team egyértelműen jobb.

## Új javítás utáni kérdésenkénti összehasonlítás

| # | Kérdés | Collaborative judge | Export-team judge | Jobb |
|---:|---|---|---|---|
| 1 | How do we differentiate Contracting from Contracting in Sales Channels? | INCORRECT 10% (>=30 no) | INCORRECT 10% (>=30 no) | tie |
| 2 | What is the source for Variable Salary? | CORRECT 100% (>=30 yes) | CORRECT 100% (>=30 yes) | tie |
| 3 | Where can I check the FTE of a specific employee? | INCORRECT 40% (>=30 yes) | INCORRECT 0% (>=30 no) | collaborative |
| 4 | What are steps of the daily load, which is running every morning and loading data into P.HAYS? | INCORRECT 0% (>=30 no) | CORRECT 100% (>=30 yes) | export-team |
| 5 | Why are the last two months sometimes shown with forecast values instead of actuals? | CORRECT 100% (>=30 yes) | CORRECT 100% (>=30 yes) | tie |
| 6 | Who initiates the switch to the next forecast period? | CORRECT 100% (>=30 yes) | INCORRECT 0% (>=30 no) | collaborative |
| 7 | How long is the active forecast period for different sales channels? | CORRECT 100% (>=30 yes) | CORRECT 100% (>=30 yes) | tie |
| 8 | What happens for Contracting and MSP projects if Belegstatus is V or N? | CORRECT 95% (>=30 yes) | CORRECT 100% (>=30 yes) | export-team |
| 9 | How is Marge calculated in contracting project details? | CORRECT 100% (>=30 yes) | CORRECT 100% (>=30 yes) | tie |
| 10 | How is Stundenlohn calculated in temp TS details? | CORRECT 100% (>=30 yes) | CORRECT 100% (>=30 yes) | tie |
| 11 | How are overtime hours derived in temp TS details? | INCORRECT 0% (>=30 no) | INCORRECT 0% (>=30 no) | tie |
| 12 | What happens if no actual price data is available for a contracting project? | CORRECT 100% (>=30 yes) | CORRECT 100% (>=30 yes) | tie |
| 13 | What is the priority logic for Monatsstunden in contracting project details during Active FC? | INCORRECT 0% (>=30 no) | INCORRECT 0% (>=30 no) | tie |
| 14 | In which export table can I find the export from the Headcount module? | CORRECT 100% (>=30 yes) | CORRECT 100% (>=30 yes) | tie |
| 15 | What data is display int he Target field in the Module Merkmalsplanung? | INCORRECT 20% (>=30 no) | CORRECT 100% (>=30 yes) | export-team |
| 16 | Which KPIs are display in ProjektPlanung? | INCORRECT 30% (>=30 yes) | INCORRECT 60% (>=30 yes) | export-team |
| 17 | How is Stundenvolumen handled in in ProjektPlanung? | CORRECT 100% (>=30 yes) | CORRECT 100% (>=30 yes) | tie |
| 18 | Can “# Projekte / TS (Bestandsvolumen)” be adjusted directly in ProjektPlanung? | CORRECT 100% (>=30 yes) | CORRECT 100% (>=30 yes) | tie |
| 19 | Which KPIs on ProjektPlanung are initialized from operative Kennzahlen and can be adjusted directly? | INCORRECT 0% (>=30 no) | CORRECT 100% (>=30 yes) | export-team |
| 20 | What is a merged Simulation? | INCORRECT 0% (>=30 no) | CORRECT 100% (>=30 yes) | export-team |

## Mit mutatnak a hibák?

A közös vagy visszatérő gyenge pontok:

- Q1: Contracting vs Contracting Others differenciálás. A rendszer gyakran Sales Channel kategóriára válaszol, miközben a benchmark SAP Projektart és `ZIO_WBS__0PS_PRJTYPE` jellegű választ vár.
- Q3: FTE ellenőrzési hely. A rendszer gyakran csak egy UI helyet talál meg, miközben a referencia két módot vár.
- Q11: overtime hours formula. A dokumentumkeresés gyakran azt állítja, hogy nincs dokumentált formula. Ez retrieval vagy OCR/evidence coverage probléma.
- Q13: Monatsstunden priority. A calc_logic exportban talált sorrend és a referencia-válasz között látható feszültség van: a dokumentumban a TimeFlow/MyTime előrébb jelenik meg, míg a referencia manual KAM UI-t vár előrébb.
- Q16: ProjektPlanung KPI lista. Az export-team részlegesen jó, de strictben azért bukik, mert extra vagy hiányzó tétel is megjelenhet.

## További javítási ötletek

1. Evidence-first reranker külön lépésben:
   A mostani agentek keresnek, olvasnak és értelmeznek is. Érdemes lenne külön, determinisztikusabb evidence-reranker réteget építeni, ami csak fájlokat és line range-eket rangsorol, válaszírás nélkül.

2. Question-type specifikus retrieval csomag:
   Formula, workflow, priority és list kérdésekre külön retrieval stratégiát lehetne adni. Például workflow-nál kötelező lenne end-to-end process dokumentumot keresni, formula/priority kérdésnél pedig nagyobb line contextet beemelni.

3. Multi-candidate final voting:
   A final answer előtt két független candidate answer készülhetne: egy evidence-pack alapú és egy specialist-memo alapú. Egy harmadik judge csak azt döntené el, melyik válasz közvetlenebb és teljesebb.

4. Reference-free confidence score:
   A produkciós rendszerben nem lesz referencia-válasz. Ezért hasznos lenne egy belső confidence mező, ami jelzi: közvetlen evidencia, részleges evidencia, ellentmondó evidencia vagy nincs evidencia.

5. Kép/OCR pipeline erősítése:
   Több bukás UI/KPI/lista jellegű. A képek sidecar markdownja hasznos, de érdemes lehet előfeldolgozni a képeket strukturált OCR/táblázat formára, hogy a retrieval ne csak runtime vision hívásokra támaszkodjon.

6. Benchmark audit:
   Legalább Q13-nál úgy tűnik, hogy a referencia-válasz és a calc_logic dokumentum sorrendje nem teljesen egyezik. A benchmark sorokat érdemes külön auditálni, mert ha a referencia hibás vagy túl szűk, az agent dokumentumhű válasza strictben hibának fog látszani.

## Futtatott parancsok

```powershell
npm run lint
npm run test:e2e:azure-export-team
npm run test:e2e:azure-collaborative-team
```

Mindkét e2e teszt teljes 20 kérdéses futás volt, `EVAL_LIMIT` nélkül.

## Fejlesztési iteráció - 2026-04-14 délután

Ebben az iterációban a korábbi "további javítási ötletek" közül az evidence discovery és question-type specifikus retrieval/prompt guidance irányt próbáltam továbbvinni.

Megtartott módosítás:

- `azure-collaborative-team`: bekerült egy általános `Evidence discovery guidance` blokk a kérdésfejlécekbe és a preloaded retrieval artifactokba.
- Ez a guidance workflow, formula, priority/order, list/KPI/display és source/location kérdéstípusoknál konkrétan megmondja az agenteknek, hogy mit kell ellenőrizni.
- Nem tartalmaz dokumentum- vagy kérdés-specifikus választ, csak általános kutatási stratégiát.

Kipróbált, de visszavont módosítás:

- `azure-export-team`: kipróbáltam egy új `search_export_context` toolt, ami literal találatok körüli line contextet adott vissza.
- Teljes futásban rontott: 12/20 strict és 12/20 `>=30%` lett.
- Emiatt ezt a tool-kísérletet visszavontam, és nem maradt bent a kódban.

Az export-team végső megtartott állapota továbbra is a guardrail jellegű exact verifier + question-type research guidance modell. A visszavont tool után ezzel a megtartott kóddal újra lefuttattam a teljes export-team tesztet.

### Iterációs futási eredmények

| Futás | Strict accuracy | `>=30%` accuracy | Input token | Output token | CSV |
|---|---:|---:|---:|---:|---|
| Visszavont export tool kísérlet | 12/20 = 60% | 12/20 = 60% | 2,839,492 | 44,044 | `d:\Repos\haysaidocs\azure_export_team_eval_results_20260414_134108.csv` |
| Megtartott `azure-collaborative-team` módosítás | 12/20 = 60% | 13/20 = 65% | 4,139,844 | 49,630 | `d:\Repos\haysaidocs\azure_collaborative_team_eval_results_20260414_140413.csv` |
| Megtartott `azure-export-team` végső kód | 15/20 = 75% | 15/20 = 75% | 4,709,179 | 51,992 | `d:\Repos\haysaidocs\azure_export_team_eval_results_20260414_144229.csv` |

Baseline összevetés:

- Collaborative baseline az előző szakaszban: 11/20 strict, 13/20 `>=30%`.
- Collaborative új eredmény: 12/20 strict, 13/20 `>=30%`.
- Következtetés: strictben javult, ezért a collaborative evidence-guidance módosítás bent maradt.
- Export-team baseline az előző szakaszban: 14/20 strict, 15/20 `>=30%`.
- Export-team új végső futás: 15/20 strict, 15/20 `>=30%`.
- Következtetés: strictben javult, a megtartott export-team állapot érvényes.

### Legfrissebb kérdésenkénti összehasonlítás

| # | Kérdés | Collaborative judge | Export-team judge | Jobb |
|---:|---|---|---|---|
| 1 | How do we differentiate Contracting from Contracting in Sales Channels? | CORRECT 100% (>=30 yes) | CORRECT 95% (>=30 yes) | collaborative |
| 2 | What is the source for Variable Salary? | CORRECT 100% (>=30 yes) | CORRECT 100% (>=30 yes) | tie |
| 3 | Where can I check the FTE of a specific employee? | INCORRECT 0% (>=30 no) | INCORRECT 0% (>=30 no) | tie |
| 4 | What are steps of the daily load, which is running every morning and loading data into P.HAYS? | INCORRECT 37.5% (>=30 yes) | CORRECT 100% (>=30 yes) | export-team |
| 5 | Why are the last two months sometimes shown with forecast values instead of actuals? | CORRECT 100% (>=30 yes) | CORRECT 100% (>=30 yes) | tie |
| 6 | Who initiates the switch to the next forecast period? | CORRECT 100% (>=30 yes) | INCORRECT 0% (>=30 no) | collaborative |
| 7 | How long is the active forecast period for different sales channels? | CORRECT 100% (>=30 yes) | CORRECT 100% (>=30 yes) | tie |
| 8 | What happens for Contracting and MSP projects if Belegstatus is V or N? | CORRECT 100% (>=30 yes) | CORRECT 100% (>=30 yes) | tie |
| 9 | How is Marge calculated in contracting project details? | INCORRECT 0% (>=30 no) | CORRECT 100% (>=30 yes) | export-team |
| 10 | How is Stundenlohn calculated in temp TS details? | CORRECT 100% (>=30 yes) | CORRECT 95% (>=30 yes) | collaborative |
| 11 | How are overtime hours derived in temp TS details? | INCORRECT 0% (>=30 no) | INCORRECT 0% (>=30 no) | tie |
| 12 | What happens if no actual price data is available for a contracting project? | CORRECT 100% (>=30 yes) | CORRECT 100% (>=30 yes) | tie |
| 13 | What is the priority logic for Monatsstunden in contracting project details during Active FC? | INCORRECT 0% (>=30 no) | INCORRECT 0% (>=30 no) | tie |
| 14 | In which export table can I find the export from the Headcount module? | CORRECT 100% (>=30 yes) | INCORRECT 0% (>=30 no) | collaborative |
| 15 | What data is display int he Target field in the Module Merkmalsplanung? | INCORRECT 20% (>=30 no) | CORRECT 100% (>=30 yes) | export-team |
| 16 | Which KPIs are display in ProjektPlanung? | INCORRECT 0% (>=30 no) | CORRECT 100% (>=30 yes) | export-team |
| 17 | How is Stundenvolumen handled in in ProjektPlanung? | CORRECT 100% (>=30 yes) | CORRECT 100% (>=30 yes) | tie |
| 18 | Can “# Projekte / TS (Bestandsvolumen)” be adjusted directly in ProjektPlanung? | CORRECT 100% (>=30 yes) | CORRECT 100% (>=30 yes) | tie |
| 19 | Which KPIs on ProjektPlanung are initialized from operative Kennzahlen and can be adjusted directly? | CORRECT 100% (>=30 yes) | CORRECT 100% (>=30 yes) | tie |
| 20 | What is a merged Simulation? | INCORRECT 20% (>=30 no) | CORRECT 100% (>=30 yes) | export-team |

### Mit érdemes következőnek fejleszteni?

A mostani iteráció után az export-team a legerősebb mód: 15/20 strict. A maradék közös vagy fontos hibák alapján a következő legnagyobb értékű fejlesztés nem újabb prompt, hanem determinisztikusabb retrieval:

1. Külön evidence-reranker modul, ami agent nélkül, kódoldalon rangsorolja a fájlokat és line range-eket.
2. Formula/priority/list/workflow kérdéstípusokra külön line-context méretezés a retrieval packben, nem runtime toolként.
3. A benchmark problémás sorainak auditja, különösen Q13, ahol a dokumentumban látott priority order és a referencia-válasz között eltérés látszik.
4. Képek előfeldolgozása strukturált OCR/táblázat formára, hogy a KPI/UI kérdéseknél ne runtime vision híváson múljon a találat.

## Fejlesztési iteráció - 2026-04-14 késő este

Ebben az iterációban több kisebb, dokumentumfüggetlen orchestration és retrieval javítást próbáltam ki. A szabály az volt, hogy csak akkor maradhat kódmódosítás, ha a teljes 20 kérdéses e2e futáson javítja az adott mód strict accuracy eredményét. Egyik új kísérlet sem javította a saját strict baseline-t, ezért ezek a módosítások vissza lettek vonva.

Aktuális megtartott baseline:

| Mód | Strict accuracy | `>=30%` accuracy | Input token | Output token | CSV |
|---|---:|---:|---:|---:|---|
| Megtartott `azure-collaborative-team` | 12/20 = 60% | 13/20 = 65% | 4,139,844 | 49,630 | `d:\Repos\haysaidocs\azure_collaborative_team_eval_results_20260414_140413.csv` |
| Megtartott `azure-export-team` | 15/20 = 75% | 15/20 = 75% | 4,709,179 | 51,992 | `d:\Repos\haysaidocs\azure_export_team_eval_results_20260414_144229.csv` |

### Kipróbált és visszavont módosítások

| Kísérlet | Érintett mód | Strict accuracy | `>=30%` accuracy | Input token | Output token | CSV | Döntés |
|---|---|---:|---:|---:|---:|---|---|
| Final-answer-editor guardrail: a collaborative final editor csak javítási kényszernél fusson | `azure-collaborative-team` | 11/20 = 55% | 12/20 = 60% | 4,614,691 | 49,951 | `d:\Repos\haysaidocs\azure_collaborative_team_eval_results_20260414_204247.csv` | Visszavonva, strict romlott |
| Broad exact-verifier escalation: több egzakt kérdéstípusnál automatikus export verifier | `azure-export-team` | 13/20 = 65% | 14/20 = 70% | 5,968,382 | 50,994 | `d:\Repos\haysaidocs\azure_export_team_eval_results_20260414_211909.csv` | Visszavonva, strict romlott |
| Szűk source/location/export-table verifier escalation | `azure-export-team` | 14/20 = 70% | 15/20 = 75% | 6,670,292 | 50,146 | `d:\Repos\haysaidocs\azure_export_team_eval_results_20260414_214323.csv` | Visszavonva, strict romlott |
| Formula és merged/composite prompt guardrail a collaborative final editorben | `azure-collaborative-team` | 12/20 = 60% | 13/20 = 65% | 4,404,054 | 50,896 | `d:\Repos\haysaidocs\azure_collaborative_team_eval_results_20260414_220611.csv` | Visszavonva, strict nem javult és más kérdéseket rontott |
| FTE/headcount és overtime szinonima-bővítés a collaborative retrievalben | `azure-collaborative-team` | 11/20 = 55% | 12/20 = 60% | 3,797,500 | 50,906 | `d:\Repos\haysaidocs\azure_collaborative_team_eval_results_20260414_223750.csv` | Visszavonva, strict romlott |
| FTE/headcount és overtime research guidance az export agenteknek | `azure-export-team` | 14/20 = 70% | 16/20 = 80% | 3,634,853 | 48,076 | `d:\Repos\haysaidocs\azure_export_team_eval_results_20260414_230235.csv` | Visszavonva, mert a `>=30%` javult, de a strict romlott |

### Következtetés

A mostani eredmények alapján a kis prompt- és verifier-szabályok nem stabilan javítanak. Több esetben egy konkrét hibát javítottak, de közben más, korábban helyes választ elrontottak. Ez különösen látszott a collaborative módban: a final editor kikapcsolása vagy szűkítése javított néhány formula/merged választ, de rontotta a listás és forrás-szétválasztós kérdéseket.

Az export módban a szinonima/guidance kísérlet növelte a `>=30%` mutatót 15/20-ról 16/20-ra, de a strict eredmény 15/20-ról 14/20-ra csökkent. Mivel a cél a pontos, teljes válasz, ezt nem tartottam meg.

### Következő nagyobb értékű irány

A következő fejlesztést érdemes nem újabb promptként, hanem determinisztikus evidence rétegként megépíteni:

- Offline evidence cache: minden text, markdown, XML, CSV és image-sidecar szöveg előfeldolgozása chunkokra.
- Chunk szintű scoring: BM25 vagy hasonló lexikális ranker, source-hint súlyozással, kérdéstípus szerinti bónuszokkal.
- Képlet/lista/workflow felismerés: a cache jelölje, ha egy chunk formula, rendezett lista, táblázat, workflow lépés vagy source/export definíció.
- Agent input stabilizálás: az agentek ne saját keresési tool szerencséből induljanak, hanem mindig ugyanazt a top evidence packot kapják.
- Képek strukturált OCR-e: a screenshotokból és UI képekből előre készüljön kereshető markdown/táblázatos leírás.

Ez nagyobb refaktor, de várhatóan stabilabb, mint további prompt-finomhangolás, mert a hibák többsége rossz vagy hiányos evidence kiválasztásból indul.

## Költségszámítás - 2026-04-16

A tesztfuttatók költségszámítása EUR alapú lett az alábbi árakkal:

- Input: €1.52 / 1M token
- Cached input: €0.16 / 1M token
- Output: €12.16 / 1M token

A képlet:

```text
cost_eur =
  ((input_tokens - cached_input_tokens) / 1_000_000) * 1.52
  + (cached_input_tokens / 1_000_000) * 0.16
  + (output_tokens / 1_000_000) * 12.16
```

Fontos: a korábbi CSV-k még nem rögzítették a `cached_input_tokens` értéket, ezért az alábbi historikus költségeknél `cached_input_tokens = 0`. A 2026-04-16 utáni új futásoknál a CSV már külön írja a cached input tokeneket is, ha az Azure API visszaadja őket.

### Megtartott baseline költségek

| Mód | Strict accuracy | `>=30%` accuracy | Input token | Cached input token | Output token | Költség EUR | CSV |
|---|---:|---:|---:|---:|---:|---:|---|
| Megtartott `azure-collaborative-team` | 12/20 = 60% | 13/20 = 65% | 4,139,844 | 0 | 49,630 | €4.943715 | `d:\Repos\haysaidocs\azure_collaborative_team_eval_results_20260414_140413.csv` |
| Megtartott `azure-export-team` | 15/20 = 75% | 15/20 = 75% | 4,709,179 | 0 | 51,992 | €5.584816 | `d:\Repos\haysaidocs\azure_export_team_eval_results_20260414_144229.csv` |

### Legutóbbi visszavont kísérletek költségei

| Kísérlet | Érintett mód | Strict accuracy | `>=30%` accuracy | Input token | Cached input token | Output token | Költség EUR | CSV |
|---|---|---:|---:|---:|---:|---:|---:|---|
| Final-answer-editor guardrail | `azure-collaborative-team` | 11/20 = 55% | 12/20 = 60% | 4,614,691 | 0 | 49,951 | €5.464087 | `d:\Repos\haysaidocs\azure_collaborative_team_eval_results_20260414_204247.csv` |
| Broad exact-verifier escalation | `azure-export-team` | 13/20 = 65% | 14/20 = 70% | 5,968,382 | 0 | 50,994 | €6.948674 | `d:\Repos\haysaidocs\azure_export_team_eval_results_20260414_211909.csv` |
| Szűk source/location/export-table verifier escalation | `azure-export-team` | 14/20 = 70% | 15/20 = 75% | 6,670,292 | 0 | 50,146 | €7.706387 | `d:\Repos\haysaidocs\azure_export_team_eval_results_20260414_214323.csv` |
| Formula és merged/composite prompt guardrail | `azure-collaborative-team` | 12/20 = 60% | 13/20 = 65% | 4,404,054 | 0 | 50,896 | €5.242705 | `d:\Repos\haysaidocs\azure_collaborative_team_eval_results_20260414_220611.csv` |
| FTE/headcount és overtime szinonima-bővítés | `azure-collaborative-team` | 11/20 = 55% | 12/20 = 60% | 3,797,500 | 0 | 50,906 | €4.581648 | `d:\Repos\haysaidocs\azure_collaborative_team_eval_results_20260414_223750.csv` |
| FTE/headcount és overtime research guidance | `azure-export-team` | 14/20 = 70% | 16/20 = 80% | 3,634,853 | 0 | 48,076 | €4.379770 | `d:\Repos\haysaidocs\azure_export_team_eval_results_20260414_230235.csv` |

### Kódváltozás

Az e2e CSV-k új oszlopai:

- `team_cached_input_tokens`
- `judge_cached_input_tokens`
- `total_cached_input_tokens`
- `estimated_cost_eur`

A console output most kiírja a cached input tokeneket és az EUR költséget is. Az alapértelmezett árak felülírhatók ezekkel:

- `AZURE_INPUT_PRICE_EUR_PER_1M_TOKENS`
- `AZURE_CACHED_INPUT_PRICE_EUR_PER_1M_TOKENS`
- `AZURE_OUTPUT_PRICE_EUR_PER_1M_TOKENS`
