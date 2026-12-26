# Print Check 0.5.0-beta.1 · testowanie wersji beta

Sprawdź, czy element złożenia przechodzi przez całą zadaną drogę, znajdź pierwszą kolizję i oceń możliwą korektę. Możesz wygenerować próbkę do przymiarki. Wydanie działa lokalnie przez CLI i MCP. Stabilne wydanie i wpis w rejestrze MCP pozostają bez zmian.

## Przed startem

Pobierz [pełne wydanie](https://github.com/NextRealStudio/print-check/releases/tag/v0.5.0-beta.1) w pliku print-check-kit-0.5.0-beta.1.zip. Sprawdź jego SHA-256 względem pliku SHA256SUMS. Osobny pakiet MCPB obsługuje wyłącznie analizę cięcia. Po rozpakowaniu przejdź do katalogu `print-check`. Przykłady dla macOS i Linuksa wymagają Node.js 20+. Pierwsze trzy polecenia działają bez instalacji npm i bez Pythona.

```sh
node bin/print-check.mjs --version
node bin/print-check.mjs assembly --schema
node bin/print-check.mjs check public/example/sample.stl public/example/arachne.gcode.3mf --json
```

Oczekiwane wyniki to kolejno `0.5.0-beta.1`, [schemat wejścia](examples/fit/joint.schema.json) oraz `clear` dla przykładowego cięcia. Przykładowe pliki G-code służą wyłącznie do analizy. Nie wysyłaj ich na drukarkę.

## Kontrola ruchu

Do analizy brył potrzebny jest również Python 3.12. Instalacja pobiera zależności z indeksu pakietów. Jeżeli masz już środowisko z [wymaganymi wersjami](examples/fit/requirements.txt), ustaw tylko bezwzględną ścieżkę do jego interpretera.

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r examples/fit/requirements.txt
export PRINT_CHECK_PYTHON="$PWD/.venv/bin/python"
"$PRINT_CHECK_PYTHON" -I -B examples/fit/make_slide.py prints/slide
node bin/print-check.mjs assembly --root prints/slide --spec crossing.json --json
```

Ostatnie polecenie **celowo kończy się kodem 1**. Przy ruchu 16 mm pięć podstawowych położeń wygląda poprawnie. Dwie dodatkowe próbki ujawniają kolizję o objętości 0,40 mm³ na 7 mm przed końcem. W `limited.json` budżet jednej dodatkowej próbki nie wystarcza. Wynik to `unknown`, kod 2 i brak eksportu. W `clear.json` odstęp dla całej zadanej drogi wynosi co najmniej ok. 0,35 mm. [Wyniki porównawcze](examples/fit/slide-results.json).

## Korekta gniazda i próbka

```sh
"$PRINT_CHECK_PYTHON" -I -B examples/fit/make_demo.py prints/socket-demo
node bin/print-check.mjs assembly --root prints/socket-demo --spec joint.json --export --json
```

Oryginalna para pozostaje wadliwa, więc polecenie zwraca kod 1. Sprawdź propozycję poszerzenia gniazda z 9,8 do 10,4 mm. Zmiana i próbka po zapisie do STL przeszły kontrolę 61 pozycji. Pierwszą kopię modelu, parametryczny plik OpenSCAD i wycinek do przymiarki znajdziesz w nowym katalogu podanym w `files`. Otwórz ponownie `recheck.json` i `test.json` przez to samo polecenie bez `--export`, podając ich ścieżki z `files` jako `--spec`. Każdy generator przykładów wymaga nowego katalogu.

## Serwer dla agenta

Podstaw własne ścieżki bezwzględne do katalogu instalacji, osobnego katalogu wejściowego i interpretera. W przedstawionej konfiguracji dostęp do danych jest tylko do odczytu. Agent może przekazać wyniki swojemu dostawcy modelu.

```json
{
  "mcpServers": {
    "print-check-pilot": {
      "command": "node",
      "args": ["/path/to/print-check/bin/mcp.mjs", "/path/to/print-check/prints/socket-demo", "--allow-assembly"],
      "env": {"PRINT_CHECK_PYTHON": "/path/to/print-check/.venv/bin/python"}
    }
  }
}
```

Wywołaj `check_assembly` z argumentami `{"spec":"joint.json"}`. Dla zatwierdzonego zapisu można dodać do tablicy `args` opcję `--allow-fit-export`, która włączy `generate_fit_test`. Start bez obu opcji udostępnia tylko `check_print` i `compare_profiles`. Uruchomienie lokalnego slicera wymaga osobnego włączenia. Instrukcje dla agentów zawiera [SKILL.md](SKILL.md).

## Zakres i ograniczenia

Potrzebne są dwie zamknięte bryły STL, ich sumy SHA-256, pozycje, trajektoria i tolerancje w mm. Używaj dedykowanego katalogu ze zwykłymi plikami, bez dowiązań i współbieżnej edycji. Zawiasy są sprawdzane w próbkach. Tylko dla ruchu liniowego z `motion.maxExtraSamples` można uzyskać oszacowanie dla całej drogi. Kontrola sztywnej geometrii nie przesądza o odkształceniach, tarciu, wytrzymałości, jakości druku ani bezpieczeństwie montażu. Zobacz [szczegółową specyfikację](examples/fit/README.md).

[Opis zwykłych kontroli i testów](README.md) obejmuje także licencje oraz warunki korzystania z przykładowych plików.
