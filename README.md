# Vorlese-Freund (Prototyp)

Handy liegt in der Halterung über dem Bilderbuch, Kind tippt einmal auf Start.
Die App erkennt das Umblättern und liest jede neue Seite vor.

## Dateien
- `index.html`, `style.css`, `app.js`: App (Code auf Deutsch kommentiert)
- `manifest.json`, `service-worker.js`, `icons/`: PWA (installierbar, startet offline)
- `test/logik-test.js`: Tests der Logik → `node test/logik-test.js`
- `test/testseite.jpg`: Testbild für den Elternbereich („Testbild lesen“)

## Lokal testen (Mac)
    cd ~/Desktop/Claude-Projekte/vorlese-app
    python3 -m http.server 8765
Dann in Chrome `http://localhost:8765` öffnen (localhost gilt als sicher, die Kamera funktioniert).
Auf dem Handy reicht die WLAN-Adresse des Macs NICHT: ohne HTTPS gibt der Browser die Kamera nicht frei.

## Kostenlos veröffentlichen (HTTPS)
**Netlify Drop (am einfachsten):** app.netlify.com/drop öffnen, den Ordner `vorlese-app` hineinziehen
→ man bekommt sofort eine https-Adresse. Mit kostenlosem Konto bleibt sie dauerhaft.

**GitHub Pages:** neues Repository (z. B. `vorlese-app`), alle Dateien hochladen,
Settings → Pages → Branch `main` / Ordner `/ (root)`. Adresse: `https://<konto>.github.io/vorlese-app/`.

Auf dem Handy die Adresse öffnen → „Zum Startbildschirm hinzufügen“ → startet im Vollbild, quer.

## Elternbereich
Zahnrad oben rechts 2 Sekunden gedrückt halten → Rechenaufgabe → Einstellungen
(Tempo, Stimme, Empfindlichkeit mit Live-Bewegungswert, Kamerabild, Seitenzähler, Cache, Testbild).

## Hinweise
- Tesseract.js und die deutschen Sprachdaten (einige MB) werden beim ersten Start aus dem Internet geladen
  (cdn.jsdelivr.net bzw. tessdata), danach liegen sie im Browser-Speicher. Es werden dabei keine Bilder
  oder Texte hochgeladen. Für „gar kein Internet“ könnte man die Dateien später direkt mitliefern.
- Fotos werden nie gespeichert; das Standbild wird nach der Texterkennung verworfen.
- Cache: Text (+ später Audio der Cloud-Stimme) pro Seite in IndexedDB, Schlüssel = Hash des Textes,
  Wiedererkennung auch unscharf (Erkennung liefert nie exakt denselben Text).
- Cloud-Stimme später: Klasse `CloudStimme` in app.js (Vorlage auskommentiert). API-Schlüssel nie
  in die App, sondern über einen kleinen eigenen Server (z. B. Cloudflare Worker).
- Nach Änderungen an App-Dateien in `service-worker.js` die `VERSION` erhöhen.

## Stimme (Piper, läuft auf dem Handy)
- Standard: „Thorsten fröhlich“ (`stimmen/de_DE-thorsten_emotional-medium.onnx`, Lizenz CC0). Im Elternbereich: ruhig, müde (Gute-Nacht), Handy-Stimme als Notlösung.
- Bausteine in `vendor/`: onnxruntime-web 1.18.0 (MIT, Microsoft), piper_phonemize aus @diffusionstudio/piper-wasm 1.0.0 (MIT, enthält espeak-ng = **GPL-3** → vor einem Verkauf rechtlich prüfen).
- Erster Start lädt einmalig ca. 110 MB (Stimme 77 MB, Lautschrift 18 MB, Rechenkern 10 MB), danach offline aus dem Cache.
- Gespeichert wird nur der erkannte Text (ca. 1 KB pro Seite) und ein 64-Bit-Bildfingerabdruck, kein Foto und kein Audio; Einträge werden nach 30 Tagen gelöscht.

## KI-Lesen
- Foto (max. 1600 px, JPEG) → eigener Cloudflare-Worker `vorlese-ki` (Code liegt außerhalb dieses Repos) → Claude (Opus 5.5 oder Haiku 5.5, umschaltbar im Elternbereich) → Text pro Buchseite in Lesereihenfolge, Comics Sprechblase für Sprechblase.
- Schon bekannte Aufnahmen (Fingerabdruck) werden ohne KI-Anfrage wiederverwendet. Ohne Internet: eingebaute Texterkennung.
