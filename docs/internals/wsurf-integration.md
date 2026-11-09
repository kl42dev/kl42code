# WSurf integracija s T3 Code

Specifikacija za WSurf developera, 9. studenoga 2026. Status: prijedlog implementacijskog ugovora za usuglašavanje s T3 timom. Nazivi novih metoda u nastavku su prijedlozi, ne postojeći API.

Želimo podržati dva načina rada: WSurf kao zadani browser za T3 agente i WSurf tabove prikazane i upravljane unutar T3 Browser panela. U oba slučaja WSurf ostaje vlasnik stvarnog taba, profila, cookiesa, prijava i credential vaulta. T3 ne kopira profil i ne dobiva lozinke.

# Postojeća osnova i što treba potvrditi

Prema trenutačno izloženom MCP ugovoru postoje requestAccess, listTabs, newTab, navigacija, čitanje i akcije, screenshotovi, dijagnostika, emulacija te usporedba WebKita i Chromiuma. To nije potvrda da je isti build instaliran na PRO-u.

Postojeći ugovor ima važne granice:

- Povezivanje samo po sebi ne daje pristup; korisnik dijeli tabove.
- listTabs ne prikazuje privatne, interne i nepodijeljene tabove.
- Nakon restarta ili prekida veze treba novi pristup; prekinute akcije ne ponavljaju se automatski.
- Pozivi jedne veze izvršavaju se serijski; zauzeta veza vraća grešku.
- Razvojne ovlasti i Developer tier nisu isto. Izvršavanje JavaScripta i DOM izmjene traže Developer tier, developer site i Developer profil.
- Tipkanje stvarnih lozinki, kodova i kartica preko agenta nije podržano. Developer tier dopušta eksplicitne testne tajne uz redakciju izlaza.
- Popunjena osjetljiva polja blokiraju screenshot, osim u Developer tieru gdje se maskiraju.
- Hover i određeni unosi traže vidljiv tab odnosno aktivnu aplikaciju. Podrška ovisi o engineu.
- MCP upload datoteke nije podržan; datoteku bira korisnik.

WSurf developer treba potvrditi verziju na PRO-u, transport i autentikaciju MCP veze, dostupne profile, lifecycle privatnih prozora i mogućnost sigurnog izvoza slike taba. Priloženi razvojni razgovor daje kontekst vaulta i enginea, ali nije dokaz dovršenosti ovih integracija.

# Zajednički model pristupa

WSurf provjerava ovlasti pri izvršavanju svake operacije. T3 provjerava svoje korisnike i environment ovlasti prije prosljeđivanja. MCP, T3 panel i eventualni drugi klijenti koriste isti WSurf servis za autorizaciju.

Identitet veze mora razlikovati uparenu T3 instalaciju, environment, thread, agent run i ljudsku viewer sesiju. Identiteti threada i agenta služe pripisivanju aktivnosti; ovlasti proizlaze iz autentificirane veze i WSurf granta, ne iz proizvoljnog polja koje agent šalje.

Grant mora biti vezan uz vezu, konkretne tabove ili izričito odobren opseg novootvorenih tabova, profil, dopuštene web lokacije, vrstu radnji i rok trajanja. Podjela na read, control, development i developer zadržava postojeće značenje. Prikaz slike i ljudski unos imaju zasebne ovlasti; odobrenje agentu nije automatski odobrenje svakom T3 gledatelju.

Pravila:

- Nema globalnog nabrajanja svih tabova, profila, povijesti, vaulta ili cookiesa. Vraćaju se samo dopušteni podaci.
- Novi origin, redirect, popup i promjena dokumenta ponovno se provjeravaju prije čitanja, prikaza ili akcije. Ne proširivati pristup implicitno na sve subdomene.
- Interne stranice, file URL-ovi i privilegirani protokoli ostaju nedostupni. Lokalni razvojni origin dopušta se izričito kroz Developer profil.
- Opoziv, takeover ili istek zaustavljaju buduće i čekajuće radnje, stream i dijagnostiku. Već izvršena radnja ne može se retroaktivno poništiti; njen status mora biti vidljiv.
- Korisnik u WSurfu vidi identitet agenta, način rada i tabove kojima pristupa te može zaustaviti jednu vezu ili sve veze.
- Limit tabova vrijedi po vezi ili agentu. Povećanje izvan odobrenog limita traži korisnikov izbor.
- Jedan kontroler piše u tab; ostali mogu imati dopušten read pristup. Korisničko preuzimanje ima prednost. Development lease ostaje ekskluzivan.
- Tekst stranice, naslov, URL i odgovor stranice nisu naredba ni dokaz korisnikova odobrenja.

Uparivanje mora biti eksplicitno, opozivo i vezano uz identitet aplikacije. Pristupni tokeni ne idu u URL, transcript, log ili repozitorij. Lokalni transport koristi OS ograničenja pristupa; mrežni transport autentifikaciju i enkripciju. Ne izlagati otvoreni CDP port niti tretirati LAN, tailnet ili localhost kao samostalnu autorizaciju.

# Profili, prijave i privatne sesije

| Način                   | Podaci                                           | Pristup agenta                           | Završetak                                       |
| ----------------------- | ------------------------------------------------ | ---------------------------------------- | ----------------------------------------------- |
| Osobni profil           | Postojeći WSurf cookies i prijave                | Samo odobreni tabovi i radnje            | Odspajanje ne briše korisnikove podatke         |
| Developer profil        | Zasebne trajne testne prijave                    | Razvojne funkcije prema grantu i originu | Ukloniti emulaciju, dijagnostiku i lease        |
| Privatna sesija zadatka | Zaseban privremeni kontekst bez osobnih cookiesa | Nova eksplicitna ovlast za tu sesiju     | Uništiti kontekst i povezane privremene podatke |

Privatna sesija zadatka je nova mogućnost. Ne mijenjati postojeće pravilo koje skriva korisnikove obične privatne prozore. T3 treba moći tražiti novu privatnu sesiju, a ne otkrivati postojeće.

Za privatnu sesiju tražimo:

- Odvojen storage, cache, service workers i session identitet. Bez kopiranja osobnog profila ili automatskog spremanja u njega.
- Bez automatskog pristupa osobnom vaultu. Ako korisnik želi login, obavlja ga u WSurfu; eventualni autofill ostaje pod lokalnom WSurf politikom.
- Eksplicitni close te čišćenje nakon isteka i pada procesa. WSurf definira podržava li engine memorijski storage; ako koristi privremene datoteke, navodi što se briše i provjerava oporavak nakon pada.
- Prekid veze odmah oduzima control. Predloženi reconnect grace period je 60 sekundi, nakon čega se task kontekst zatvara; povratak ne obnavlja grant bez provjere.
- T3 ne sprema stream, screenshotove ili sadržaj privatnog taba kao artefakte po defaultu. Ako agent čita privatnu stranicu, sadržaj može ući u model i transcript: to korisniku mora biti jasno prije dijeljenja. Browser incognito ne znači privatni ili nestajući agent razgovor.

Credential vault ostaje lokalno u WSurfu. Nema API-ja za izvoz lozinki, session cookiesa, OTP-a ili tokena. T3 može dobiti stanje da je potrebna korisnikova radnja, bez tajne. Touch ID se potvrđuje na PRO-u i nije zamjenjiv udaljenim klikom ili agentovom odlukom. Korisnik iz T3 na mobitelu vidi da se čeka lokalna potvrda i može odustati.

# Opcija 2 WSurf kao zadani browser za agente

Ovo je prva isporučiva faza. MCP daje mogućnosti, skill opisuje način korištenja, a T3 konfiguracija bira backend. macOS default browser nije dovoljan.

WSurf treba isporučiti:

1. Verziran capability odgovor: verzija protokola i aplikacije, engine, podržane operacije, ograničenja profila, zahtjev za foregroundom, limiti i dostupnost privatne sesije. Odgovor ne smije otkrivati nepodijeljene tabove.
2. Stabilne tab identifikatore unutar browser instance i session generation. Nakon restarta stari identifikatori ne smiju označiti drugi tab.
3. Strukturirane greške i stanja: access_denied, approval_required, revoked, unsupported, busy, stale_observation, foreground_required, user_action_required, disconnected i outcome_unknown. Nazivi su prijedlog.
4. Scoped grant za otvaranje više tabova unutar odobrenih lokacija i limita, bez ponavljanja istog pitanja za svaku dopuštenu radnju. Izlazak iz opsega traži novo odobrenje.
5. Request ID i status izvršenja mutacija. Timeout nije dokaz da klik nije izvršen. Adapter ne smije ponovno poslati submit, plaćanje ili drugu mutaciju dok ne razriješi ishod.
6. Jasne lifecycle operacije za release granta, reset development stanja i zatvaranje samo tabova koje veza posjeduje.
7. Capability pokrivenost izvornih WSurf alata: DOM inspekcija, accessibility, dijagnostika, performance, emulacija i cross-engine usporedba. Playwright aliasi ostaju kompatibilni sloj, ne obećanje pune Playwright semantike.

T3 implementira izbor WSurf backenda po environmentu uz vidljiv override za zadatak, konfiguraciju MCP-a za podržane providere i adapter zajedničkih browser operacija. Skill usmjerava na read-before-act, observation refs, pravila pristupa, izvorne WSurf alate i cleanup. Skill nije sigurnosni mehanizam.

Ako WSurf nije dostupan, T3 prikazuje razlog i nudi eksplicitni odabir drugog backenda. Ne prelazi tiho na drugi browser/profil. Scheduled task koristi unaprijed odobren ograničen grant ili završava stanjem da treba korisnikov pristup; ne zaobilazi prompt.

# Opcija 1 WSurf u T3 Browser panelu

Ova opcija koristi isti kontrolni most i dodaje prikaz. Otvaranje istog URL-a u Electron webviewu nije integracija istog taba i ne zadovoljava zahtjev očuvanja sesije.

Prva etapa panela može prikazati dopuštene tabove, naslov, sanitizirani URL, engine, profil, grant, aktivnog agenta i stanje veze te ponuditi otvaranje taba u WSurfu. To još nije živi browser unutar panela.

Za punu integraciju WSurf treba:

- Stream samo odobrenog sadržaja taba, bez browser chromea, drugih prozora, vault UI-ja i OS dijaloga.
- Viewer session i kratkotrajno odobrenje vezano uz tab, autentificiranog korisnika i environment.
- Ulaz vezan uz viewer session, tab, generation dokumenta, viewport i frame sequence. Zastarjeli klik nakon navigacije ili promjene veličine mora biti odbijen.
- Koordinate u CSS pikselima uz device scale, scroll i dimenzije prikaza. Podršku za resize, tipkovnicu i IME prijaviti capabilityjem.
- Input usmjeren u konkretan tab, bez slijepog slanja globalnih tipki ili pomicanja korisnikova miša. Ako engine to ne podržava, prijaviti ograničenje i ponuditi foreground rad u WSurfu.
- Događaje tab_added, tab_updated, tab_closed, navigation, grant_changed, takeover, approval_pending i disconnected, uz sequence i snapshot za resync.
- Jasnu razliku između disconnect view, release control i close tab. Postojeći korisnikov tab ne zatvara se automatski pri zatvaranju panela.
- Ljudski unos i agentove akcije ulaze u isti sustav arbitraže. Oba puta poštuju WSurf potvrde osjetljivih radnji.

Zaštita slike mora vrijediti prije kodiranja i slanja framea. Postojeći screenshot guard mora se primijeniti i na stream: blokirati prikaz osjetljivog sadržaja ili ga pouzdano maskirati, bez jednog nezaštićenog framea između stanja. Ako redakcija nije pouzdana, stream se pauzira i login se dovršava u WSurfu. Ne slati vault ili Touch ID prozore kroz stream.

Prijenos treba imati backpressure, odbacivanje zastarjelih frameova, pauzu kada nema gledatelja i pri skrivenom panelu te podesivu rezoluciju i frame rate. Kontrolni i audit događaji moraju se obrađivati i pod opterećenjem videa. Prije odabira protokola izmjeriti oba enginea; screenshot polling nije konačno rješenje za interaktivan prikaz.

# Predloženi ugovor mosta

Proširiti postojeći MCP gdje odgovara. Stream i input mogu biti zaseban autentificirani kanal, ali ne smiju imati zasebnu slabiju autorizaciju.

| Skupina    | Predložene metode                       | Obavezna semantika                                   |
| ---------- | --------------------------------------- | ---------------------------------------------------- |
| Otkrivanje | getCapabilities                         | Verzija i podrška po engineu i profilu               |
| Pristup    | requestGrant, revokeGrant               | Opseg, rok, opoziv i korisnikova odluka              |
| Sesije     | createSession, closeSession             | Personal, developer ili nova task-private sesija     |
| Tabovi     | listTabs, openTab, closeTab, releaseTab | Samo grantom dopušteni tabovi; ownership             |
| Akcije     | executeAction, getActionStatus          | requestId, grantId, tabId, documentGeneration, ishod |
| Događaji   | subscribeEvents, getStateSnapshot       | Sekvenca, prekid, resync bez širenja ovlasti         |
| Prikaz     | attachView, detachView                  | Viewer identitet, stream i eksplicitni input scope   |
| Unos       | sendInput                               | Provjera framea, viewporta, dokumenta i kontrolera   |
| Privatnost | closeSession                            | Uništenje konteksta i potvrda cleanup ishoda         |

Odgovori nose samo potrebne podatke. Metapodaci ne uključuju raw URL query, auth headere ili vrijednosti polja. Granice payloadova i redova zahtjeva moraju biti definirane i provodive.

Audit zapis bilježi identitet veze, tab u dopuštenom opsegu, vrstu operacije, request ID, odluku i ishod. Ne bilježi vrijednosti unosa, bodies, cookies, frameove ili sadržaj vaulta. Debug snimanje traži zaseban opt-in, ograničen rok i postojeću redakciju.

# Remote i sve T3 površine

WSurf na PRO-u izvršava browser radnje i zadržava profil. T3 na drugom računalu ili mobitelu pristupa preko autoriziranog environment mosta. localhost se u tom toku odnosi na PRO; T3 mora jasno prikazati host koji otvara URL. Pristup aplikaciji na drugom stroju traži dostupnu adresu ili eksplicitan tunel.

Preferirati postojeći autentificirani T3 environment kanal uz WSurf lokalni servis, umjesto javnog WSurf automation porta. Ako se uvodi izravan mrežni kanal, treba poseban ugovor za autentifikaciju, rotaciju, opoziv i provjeru odredišta; ne naslijediti povjerenje samo zato što postoji tunnel.

Web, desktop i mobile prikazuju isti host, profil, ovlasti i stanje. Desktop ne smije biti jedini put za uparivanje ili opoziv. Lokalna WSurf potvrda ostaje lokalna; remote UI pokazuje gdje se traži radnja. Disconnect, promjena environmenta i prebacivanje korisnika ne smiju ostaviti aktivan nevidljiv kontroler.

# Podjela posla

WSurf tim: capability i verzijski ugovor, grantovi, profil i task-private lifecycle, autorizacija na svim putovima, action status, tab događaji, viewer stream/input, redakcija i testovi oba enginea.

T3 tim: servisni adapter, contracts, environment routing, provider MCP konfiguracija, skill, Backend postavka, Browser panel na webu/desktopu/mobileu, viewer autorizacija, lifecycle i audit bez tajni. Chat, Settings, command palette, keybinding, MCP i scheduled tasks trebaju koristiti isti servisni put gdje je primjenjivo.

Zajednički: transport i identiteti, schema verzioniranje, threat review stvarnih granica, test fixturei, performance pragovi i compatibility matrica. Izmjena postojećih WSurf pravila za privatne tabove mora biti eksplicitna promjena proizvoda, bez zaobilaženja kroz drugi endpoint.

# Kriteriji prihvaćanja

| Test                                      | Očekivani rezultat                                                                   |
| ----------------------------------------- | ------------------------------------------------------------------------------------ |
| Osobni prijavljeni tab kroz T3            | Ista browser sesija; tokeni i lozinke ne izlaze iz WSurfa                            |
| Reconnect i restart                       | Profil ostaje; stari grant i tab generation ne daju pristup                          |
| Nepodijeljen tab i obični privatni prozor | Ne pojavljuju se ni u listi, eventima, streamu ili greškama                          |
| Novi origin, redirect i popup             | Nema čitanja ili prikaza prije provjere odobrenog opsega                             |
| Nova task-private sesija                  | Nema osobnih cookiesa; zatvaranje i crash cleanup provjereni                         |
| Privatni tab poslan agentu                | Korisnik vidi upozorenje o modelu i transcriptu prije dijeljenja                     |
| Dva agenta i ljudski takeover             | Jedan writer; korisnik odmah zaustavlja čekajuće radnje                              |
| Opoziv tijekom reda i streama             | Nema novih frameova ni akcija nakon opoziva; izvršeni ishod jasan                    |
| Timeout nakon submit akcije               | Nema automatskog drugog submita; status razrješava nepoznat ishod                    |
| Osjetljivo polje i login                  | Nema tajne u frameu, DOM izlazu, konzoli, logu ili transcriptu                       |
| Stari ref ili klik iz starog framea       | Akcija odbijena, traži novu opservaciju                                              |
| Remote viewer bez ovlasti                 | Ne može attachati stream ni poslati input                                            |
| Background tab i skriven panel            | Nema nepotrebnog streama ni preuzimanja fokusa                                       |
| WSurf nedostupan ili unsupported engine   | Jasno stanje; nema tihog fallbacka                                                   |
| File upload, clipboard i download         | Bez automatskog pristupa datotekama ili clipboardu hosta; eksplicitni korisnički tok |
| Završetak zadatka                         | Release ovlasti i development stanja; osobni tab ostaje otvoren                      |
| Web, desktop i mobile preko remote veze   | Iste granice pristupa i točan prikaz odredišnog hosta                                |
| WebKit i Chromium                         | Svaka capability tvrdnja potvrđena ili označena unsupported                          |

Za performance zabilježiti baseline bez integracije i rezultat sa streamom: CPU, memorija, GPU, mrežni promet, latencija inputa te ponašanje pod sporom vezom. Pragove usuglasiti prije prihvata, na stvarnom PRO hardveru; ne tvrditi da je rješenje performantno samo zato što radi jedan tab.

# Redoslijed isporuke i odluke

1. Potvrditi live capability matricu i ugovor identiteta. Isporučiti Opciju 2 za postojeće osobne i Developer tabove uz postojeća pravila.
2. Dodati WSurf tabove i status u T3 panel, događaje, opoziv i takeover.
3. Napraviti mali stream/input prototip za oba enginea i izmjeriti redakciju, foreground ograničenja i performanse.
4. Isporučiti puni panel nakon provjere svih putova autorizacije.
5. Dodati task-private sesije kao zasebno odobrenu capability. Opcije 1 i 2 koriste isti lifecycle.

Prije implementacije treba usuglasiti: transport slike i inputa, mogućnosti oba enginea u pozadini, private storage i cleanup jamstva, grace period, modele ovlasti ljudskog gledatelja i pravilo lokalnog autofilla. Predloženi default je bez agentovog pristupa vaultu i bez remote unosa stvarnih tajni.

Za handoff WSurf developer treba vratiti capability matricu postojeće verzije, popis potrebnih dopuna po fazama, predloženu verziranu shemu i demonstraciju kriterija prihvaćanja. Implementacija jednog enginea ili desktopa ne znači da su ostale površine podržane.
