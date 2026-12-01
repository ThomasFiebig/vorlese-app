'use strict';

/* =====================================================================
   Vorlese-Freund – Prototyp
   ---------------------------------------------------------------------
   Aufbau dieser Datei:
     1. Logik     – reine Funktionen ohne Browser-Abhängigkeit
                    (Umblätter-Erkennung, Textaufbereitung, Hash, …).
                    Diese Teile werden mit test/logik-test.js in Node geprüft.
     2. Speicher  – IndexedDB: Cache (Text + Audio) und Seitenzähler
     3. Stimme    – austauschbare Vorlese-Stimme (jetzt Web Speech API)
     4. Kamera    – Livebild, Bildvergleich, Standbild
     5. Texterkennung – Tesseract.js (lokal)
     6. App       – Ablaufsteuerung und Oberfläche
   ===================================================================== */


/* =====================================================================
   1. LOGIK (testbar)
   ===================================================================== */
const Logik = (() => {

  /** Wandelt RGBA-Pixel (Canvas) in Graustufen um. */
  function zuGrau(rgba, ziel) {
    const n = rgba.length / 4;
    const out = ziel || new Uint8Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      // Gewichtung nach Helligkeitsempfinden
      out[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
    }
    return out;
  }

  /** Mittlere absolute Pixel-Differenz zweier Graustufenbilder (0–255). */
  function bildDifferenz(a, b) {
    if (!a || !b || a.length !== b.length || a.length === 0) return 0;
    let summe = 0;
    for (let i = 0; i < a.length; i++) summe += Math.abs(a[i] - b[i]);
    return summe / a.length;
  }

  /**
   * Rechnet die Empfindlichkeit (1 = träge … 10 = sehr empfindlich)
   * in Schwellwerte für die Pixel-Differenz um.
   */
  function schwellenAusEmpfindlichkeit(stufe) {
    const s = Math.min(10, Math.max(1, Number(stufe) || 5));
    const bewegung = 30 - s * 2;            // Stufe 5 → 20, Stufe 10 → 10, Stufe 1 → 28
    const ruhe = Math.max(4, bewegung * 0.5);   // Handy in der Hand wackelt immer etwas
    return { bewegung, ruhe };
  }

  /**
   * Umblätter-Erkenner als kleine Zustandsmaschine.
   *   "wartet"   – Seite liegt, wir warten auf Bewegung (Umblättern)
   *   "bewegung" – es bewegt sich etwas; wir warten auf Ruhe
   * Erst starke Bewegung (mind. 2 Bilder hintereinander), dann `ruheMs`
   * ohne Bewegung → Rückgabe "aufnehmen".
   *
   * Selbstlernend: Der Erkenner merkt sich das normale Grundrauschen
   * (z. B. Handy in der Hand wackelt leicht) und hebt die Schwellen
   * entsprechend an. In einer Halterung bleiben die eingestellten Werte.
   */
  class UmblaetterErkenner {
    constructor({ bewegung = 20, ruhe = 6, ruheMs = 700, minBewegungsBilder = 2 } = {}) {
      this.bewegung = bewegung;
      this.ruhe = ruhe;
      this.ruheMs = ruheMs;
      this.minBewegungsBilder = minBewegungsBilder;
      this.verlauf = [];            // letzte Messwerte (ca. 6 s)
      this.grund = 0;               // geschätztes Grundrauschen
      this.effRuhe = ruhe;          // tatsächlich verwendete Schwellen
      this.effBewegung = bewegung;
      this.zuruecksetzen(true);
    }

    /** Grundrauschen = unteres Viertel der letzten Messwerte. */
    lernen(diff) {
      if (diff <= 0) return;        // 0 = kein Vergleichsbild, kein echter Messwert
      this.verlauf.push(diff);
      if (this.verlauf.length > 24) this.verlauf.shift();
      const sortiert = [...this.verlauf].sort((a, b) => a - b);
      if (this.verlauf.length < 8) return;   // erst nach ca. 2 s Messung anpassen
      this.grund = sortiert[Math.floor(sortiert.length * 0.25)];
      this.effRuhe = Math.max(this.ruhe, this.grund * 1.5 + 3);
      this.effBewegung = Math.max(this.bewegung, this.grund * 2.2 + 8, this.effRuhe + 6);
    }

    /** Schwellwerte ändern (z. B. aus dem Elternbereich). */
    setzeSchwellen({ bewegung, ruhe }) {
      this.bewegung = bewegung;
      this.ruhe = ruhe;
    }

    /**
     * @param {boolean} ersteSeite true = die gerade liegende Seite soll
     *        gelesen werden, sobald Ruhe herrscht (z. B. direkt nach dem Start).
     */
    zuruecksetzen(ersteSeite = false) {
      this.zustand = ersteSeite ? 'bewegung' : 'wartet';
      this.letzteBewegung = null;   // Zeitpunkt der letzten Bewegung
      this.bewegungsBilder = 0;
    }

    /**
     * Ein Messwert pro Kamerabild.
     * @param {number} diff  Pixel-Differenz zum vorigen Bild
     * @param {number} jetzt Zeit in ms
     * @returns {"aufnehmen"|null}
     */
    schritt(diff, jetzt) {
      this.lernen(diff);
      if (this.zustand === 'wartet') {
        if (diff >= this.effBewegung) {
          this.bewegungsBilder++;
          if (this.bewegungsBilder >= this.minBewegungsBilder) {
            this.zustand = 'bewegung';
            this.letzteBewegung = jetzt;
          }
        } else {
          this.bewegungsBilder = 0;  // einzelner Ausreißer (Licht, Rauschen) zählt nicht
        }
        return null;
      }

      // Zustand "bewegung": auf Ruhe warten
      if (this.letzteBewegung === null) this.letzteBewegung = jetzt;
      if (diff > this.effRuhe) {
        this.letzteBewegung = jetzt;
        return null;
      }
      if (jetzt - this.letzteBewegung >= this.ruheMs) {
        this.zuruecksetzen(false);
        return 'aufnehmen';
      }
      return null;
    }
  }

  /**
   * Bereitet das Ergebnis der Texterkennung auf.
   * @param {object|string} daten Tesseract-Ergebnis (data) oder reiner Text
   * @param {number} minKonfidenz Zeilen darunter werden verworfen (0–100)
   */
  function textAufbereiten(daten, minKonfidenz = 30) {
    let roh;
    if (typeof daten === 'string') {
      roh = daten;
    } else if (daten && Array.isArray(daten.lines) && daten.lines.length) {
      // Pro Zeile nur die einzelnen sehr unsicheren Wörter verwerfen –
      // früher fiel bei einer unsicheren Zeile die ganze Zeile weg ("überlesene Wörter").
      roh = daten.lines
        .map(z => Array.isArray(z.words) && z.words.length
          ? z.words.filter(w => (w.confidence ?? 100) >= minKonfidenz).map(w => w.text).join(' ')
          : ((z.confidence ?? 100) >= minKonfidenz ? z.text.trim() : ''))
        .filter(Boolean)
        .join('\n');
    } else {
      roh = (daten && daten.text) || '';
    }

    let t = roh
      .replace(/\r/g, '')
      .replace(/[­]/g, '')                               // weiche Trennstriche
      .replace(/([a-zäöüß])[-‐‑]\s*\n\s*([a-zäöüß])/g, '$1$2') // Silbentrennung am Zeilenende
      .replace(/[|_~^`´<>{}\[\]\\@#$%*=+]/g, ' ')              // typischer Erkennungsmüll
      .replace(/\s*\n\s*/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();

    // Einzelne Wörter ohne Buchstaben entfernen (z. B. "„.;" oder "1l1")
    // – ein allein stehendes Satzende (" .") wird an das vorige Wort gehängt.
    const behalten = [];
    for (const w of t.split(' ')) {
      if (/[A-Za-zÄÖÜäöüß]/.test(w) || /^\d+[.,]?$/.test(w)) {
        behalten.push(w);
      } else if (/^[.!?]$/.test(w) && behalten.length && !/[.!?,;:]$/.test(behalten[behalten.length - 1])) {
        behalten[behalten.length - 1] += w;
      }
    }
    return behalten.join(' ').trim();
  }

  /** Ein "echtes" Wort: mind. 2 Buchstaben, überwiegend Buchstaben. */
  function istWort(w) {
    const nur = w.replace(/[^A-Za-zÄÖÜäöüß]/g, '');
    return nur.length >= 2 && nur.length / w.length >= 0.7;
  }

  /** Reicht der Text zum Vorlesen? (Bildseiten liefern meist nur Müll.) */
  function hatGenugText(text) {
    if (!text) return false;
    const woerter = text.split(/\s+/).filter(Boolean);
    const echte = woerter.filter(istWort);
    return echte.length >= 2 && echte.length / woerter.length >= 0.6;
  }

  /** Vereinheitlicht Text für Vergleich und Hash (klein, nur Buchstaben/Ziffern). */
  function normalisieren(text) {
    return (text || '')
      .toLowerCase()
      .replace(/[^a-zäöüß0-9]+/g, ' ')
      .trim();
  }

  /** FNV-1a-Hash (32 Bit) als Hex-Text – schnell, ohne Abhängigkeiten. */
  function hashText(text) {
    const s = normalisieren(text);
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  }

  /**
   * Ähnlichkeit zweier Texte (0–1), Jaccard über die Wortmengen.
   * Die Texterkennung liefert bei derselben Seite selten exakt den gleichen
   * Text – daher vergleichen wir unscharf.
   */
  function aehnlichkeit(a, b) {
    const A = new Set(normalisieren(a).split(' ').filter(w => w.length > 1));
    const B = new Set(normalisieren(b).split(' ').filter(w => w.length > 1));
    if (A.size === 0 || B.size === 0) return 0;
    let gemeinsam = 0;
    for (const w of A) if (B.has(w)) gemeinsam++;
    return gemeinsam / (A.size + B.size - gemeinsam);
  }

  /**
   * Teilt Text in Sätze bzw. Stücke bis maxLaenge Zeichen.
   * Kurze Stücke vermeiden Abbrüche der Sprachausgabe auf manchen Handys.
   */
  function inStueckeTeilen(text, maxLaenge = 180) {
    const saetze = (text || '').match(/[^.!?…]+[.!?…]+["“”»«']?|[^.!?…]+$/g) || [];
    const stuecke = [];
    for (let satz of saetze.map(s => s.trim()).filter(Boolean)) {
      while (satz.length > maxLaenge) {
        // an einem Komma oder Leerzeichen vor maxLaenge trennen
        let schnitt = satz.lastIndexOf(', ', maxLaenge);
        if (schnitt < maxLaenge * 0.4) schnitt = satz.lastIndexOf(' ', maxLaenge);
        if (schnitt <= 0) schnitt = maxLaenge;
        stuecke.push(satz.slice(0, schnitt + 1).trim());
        satz = satz.slice(schnitt + 1).trim();
      }
      if (satz) stuecke.push(satz);
    }
    return stuecke;
  }

  /**
   * Bildschärfe: Varianz des Laplace-Filters auf einem Graustufenbild.
   * Scharfe Schrift hat viele harte Kanten → hoher Wert; verwackelt → niedrig.
   */
  function schaerfe(grau, breite, hoehe) {
    let summe = 0, quadrate = 0, n = 0;
    for (let y = 1; y < hoehe - 1; y++) {
      const z = y * breite;
      for (let x = 1; x < breite - 1; x++) {
        const i = z + x;
        const l = 4 * grau[i] - grau[i - 1] - grau[i + 1] - grau[i - breite] - grau[i + breite];
        summe += l; quadrate += l * l; n++;
      }
    }
    if (!n) return 0;
    const mittel = summe / n;
    return quadrate / n - mittel * mittel;
  }

  /**
   * Was liegt jetzt im Buch, verglichen mit der Seite, die gerade gelesen wird?
   * @returns {"leer"|"gleicheSeite"|"zurueckGeblaettert"|"zuFrueh"|"neueSeite"}
   *   leer               – kein lesbarer Text (Bildseite, Hand im Bild)
   *   gleicheSeite       – noch dieselbe Seite (z. B. Hand bewegt, nicht umgeblättert)
   *   zurueckGeblaettert – Kind hat nach "Halt" wieder zur unfertigen Seite geblättert
   *   zuFrueh            – andere Seite, obwohl die aktuelle noch nicht fertig ist
   *   neueSeite          – andere Seite und die vorige ist fertig (oder Kind blättert nicht zurück)
   */
  function seitenEntscheidung({ text, seite, fertig, zurueck = false, zurueckSeitMs = 0, geduldMs = 20000 }) {
    if (!hatGenugText(text)) return 'leer';
    if (!seite) return 'neueSeite';
    if (aehnlichkeit(text, seite.text) >= 0.5) return zurueck ? 'zurueckGeblaettert' : 'gleicheSeite';
    if (fertig) return 'neueSeite';
    if (zurueck && zurueckSeitMs >= geduldMs) return 'neueSeite';  // Kind will offenbar weiter
    return 'zuFrueh';
  }

  /**
   * Bild-Fingerabdruck (dHash, 64 Bit als 16 Hex-Zeichen) aus einem 9×8-Graustufenbild.
   * Ähnliche Bilder → wenige abweichende Bits. Damit erkennt die App eine schon
   * gelesene Seite wieder, ohne die KI zu fragen. Das Bild selbst wird nicht gespeichert.
   */
  function fingerabdruck(grau) {
    let hex = '';
    for (let y = 0; y < 8; y++) {
      let nibbleHi = 0, nibbleLo = 0;
      for (let x = 0; x < 8; x++) {
        const bit = grau[y * 9 + x] > grau[y * 9 + x + 1] ? 1 : 0;
        if (x < 4) nibbleHi = (nibbleHi << 1) | bit; else nibbleLo = (nibbleLo << 1) | bit;
      }
      hex += nibbleHi.toString(16) + nibbleLo.toString(16);
    }
    return hex;
  }

  /** Anzahl unterschiedlicher Bits zweier Fingerabdrücke (0 = gleich, 64 = völlig anders). */
  function hamming(a, b) {
    if (!a || !b || a.length !== b.length) return 64;
    let n = 0;
    for (let i = 0; i < a.length; i++) {
      let x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
      while (x) { n += x & 1; x >>= 1; }
    }
    return n;
  }

  /** KI-Antwort → ein Vorlesetext pro Buchseite (in Lesereihenfolge). */
  function kiTexte(antwort) {
    return kiSeiten(antwort).map(s => s.text);
  }

  /** KI-Antwort → pro Buchseite { text (Wortlaut), vortrag (mit Regie-Anweisungen, Absätze durch Leerzeile) }. */
  function kiSeiten(antwort, erzaehlerVariante = 0) {
    const satz = (t) => { t = t.trim(); return /[.!?…"“”»«']$/.test(t) ? t : t + '.'; };
    const seiten = (antwort && antwort.seiten) || [];
    // Eigene Figurenstimmen nur im Comic – im Bilderbuch liest die Erzählerin alles
    const comic = seiten.some(s => s.art === 'comic');
    const erzaehler = antwort && antwort.stil === 'action' ? `action-erzaehler#${erzaehlerVariante}` : 'oma';
    const rolle = (a) => (!comic || !a.stimme || a.stimme === 'erzaehler') ? erzaehler : a.stimme;
    return seiten
      .map(s => {
        const ab = (s.abschnitte || []).filter(a => (a.text || '').trim());
        return {
          text: ab.map(a => satz(a.text)).join(' '),
          // jeder Absatz beginnt mit {{rolle}} → die KI-Stimme wählt danach die Sprecherstimme
          vortrag: ab.map(a => `{{${rolle(a)}}} ` + satz(a.vortrag && a.vortrag.trim() ? a.vortrag : a.text)).join('\n\n'),
        };
      })
      .filter(s => s.text.trim());
  }

  /**
   * Figuren eines Buchs behalten ihre Stimme: bekannte Zuordnungen übernehmen, neue merken.
   * Verändert die KI-Antwort und gibt die ergänzte Figurenliste zurück.
   */
  function figurenAngleichen(antwort, figuren = {}) {
    const neu = { ...figuren };
    for (const s of (antwort && antwort.seiten) || []) {
      for (const a of s.abschnitte || []) {
        const name = (a.sprecher || '').trim();
        if (!name || !a.stimme || a.stimme === 'erzaehler') continue;
        if (neu[name]) { a.stimme = neu[name]; continue; }
        // neue Figur: nächste freie Variante dieser Rolle (1. Bösewicht #0, 2. Bösewicht #1, …)
        const basis = a.stimme.split('#')[0];
        const schonDa = Object.values(neu).filter(r => r.split('#')[0] === basis).length;
        a.stimme = neu[name] = `${basis}#${schonDa % 3}`;
      }
    }
    return neu;
  }

  /** Absatz "{{rolle}} Text" → { rolle, text } */
  function rolleAus(absatz) {
    const m = /^\{\{([a-z-]+(?:#\d+)?)\}\}\s*/.exec(absatz || '');
    return m ? { rolle: m[1], text: absatz.slice(m[0].length) } : { rolle: '', text: absatz || '' };
  }

  /** Regie-Anweisungen wie [whispers] entfernen (für Stimmen, die sie nicht verstehen). */
  function ohneRegie(text) {
    return (text || '').replace(/\{\{[a-z-]+(?:#\d+)?\}\}\s*/g, '').replace(/\[[^\]]{1,60}\]\s*/g, '').replace(/\s{2,}/g, ' ').trim();
  }

  /**
   * Lautnummern für das gewählte Piper-Modell. Die Lautschrift zerlegt "ç" (wie in "ich") in c + Häkchen;
   * kleine Modelle (Kerstin) kennen das Häkchen nicht und würden abstürzen → wieder zusammensetzen,
   * unbekannte Laute weglassen.
   */
  function lautNummern(zeile, tabelle) {
    const ids = (zeile && zeile.phoneme_ids) || [];
    if (!zeile || !Array.isArray(zeile.phonemes) || !zeile.phonemes.length) {
      const max = Math.max(...Object.values(tabelle).flat());
      return ids.filter(i => i <= max);
    }
    const aus = [...(tabelle['^'] || []), ...(tabelle['_'] || [])];
    for (const laut of zeile.phonemes.join('').normalize('NFC')) {
      if (tabelle[laut] && !'^_$'.includes(laut)) aus.push(...tabelle[laut], ...(tabelle['_'] || []));
    }
    return [...aus, ...(tabelle['$'] || [])];
  }

  /** Für KI-Stimmen: absatzweise Stücke (bessere Betonung als Satz für Satz), höchstens maxLaenge. */
  function absatzStuecke(text, maxLaenge = 900) {
    const stuecke = [];
    for (const roh of (text || '').split(/\n{2,}/).map(a => a.trim()).filter(Boolean)) {
      if (roh.length <= maxLaenge) { stuecke.push(roh); continue; }
      const { rolle, text: absatz } = rolleAus(roh);
      const vorsatz = rolle ? `{{${rolle}}} ` : '';
      let aktuell = '';
      for (const satz of inStueckeTeilen(absatz, maxLaenge)) {
        if ((aktuell + ' ' + satz).trim().length > maxLaenge && aktuell) { stuecke.push(vorsatz + aktuell); aktuell = satz; }
        else aktuell = (aktuell + ' ' + satz).trim();
      }
      if (aktuell) stuecke.push(vorsatz + aktuell);
    }
    return stuecke;
  }

  /**
   * Entscheidung im KI-Modus. Die KI liefert pro sichtbarer Buchseite einen Text.
   * Merkt sich, was schon gelesen ist: Bei einer Doppelseite, deren linke Seite
   * schon vorgelesen wurde, wird nur die rechte gelesen.
   * @returns {{entscheidung: string, teile?: string[]}}
   */
  function kiEntscheidung({ texte, seite, fertig, zurueck = false, zurueckSeitMs = 0, geduldMs = 20000, gelesen = [] }) {
    const sichtbar = (texte || []).filter(t => t && t.trim());
    if (!sichtbar.length) return { entscheidung: 'leer' };
    const gleich = (a, b) => normalisieren(a) === normalisieren(b) || aehnlichkeit(a, b) >= 0.5;
    const teileJetzt = seite ? (seite.teile || [seite.text]) : [];
    const aktuellSichtbar = sichtbar.some(t => teileJetzt.some(p => gleich(t, p)));
    if (seite && !fertig) {
      if (aktuellSichtbar) return { entscheidung: zurueck ? 'zurueckGeblaettert' : 'gleicheSeite' };
      if (zurueck && zurueckSeitMs >= geduldMs) return { entscheidung: 'neueSeite', teile: sichtbar };
      return { entscheidung: 'zuFrueh' };
    }
    const neu = sichtbar.filter(t => !gelesen.some(g => gleich(t, g)));
    if (neu.length) return { entscheidung: 'neueSeite', teile: neu };
    if (aktuellSichtbar) return { entscheidung: 'gleicheSeite' };
    return { entscheidung: 'neueSeite', teile: sichtbar };   // zu einer früheren Seite zurückgeblättert → nochmal
  }

  /** Schlüssel für den Seitenzähler, z. B. "2026-11". */
  function monatsSchluessel(datum = new Date()) {
    return `${datum.getFullYear()}-${String(datum.getMonth() + 1).padStart(2, '0')}`;
  }

  /** Abo-Grenzen (für später). */
  const ABO_GRENZEN = { basis: 300, plus: 1000 };

  return {
    zuGrau, bildDifferenz, schwellenAusEmpfindlichkeit, UmblaetterErkenner,
    textAufbereiten, hatGenugText, normalisieren, hashText, aehnlichkeit,
    inStueckeTeilen, monatsSchluessel, ABO_GRENZEN, schaerfe, seitenEntscheidung,
    fingerabdruck, hamming, kiTexte, kiSeiten, figurenAngleichen, rolleAus, ohneRegie, absatzStuecke, lautNummern, kiEntscheidung,
  };
})();

// In Node (Tests) nur die Logik bereitstellen und hier aufhören.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = Logik;
}


/* =====================================================================
   Ab hier nur im Browser
   ===================================================================== */
if (typeof window !== 'undefined' && typeof document !== 'undefined') {

  /* -------------------------------------------------------------------
     Einstellungen (localStorage, mit Absicherung für private Fenster)
     ------------------------------------------------------------------- */
  const Einstellungen = {
    standard: { eigeneStimme: null, tempo: 0.9, stimme: 'oma', empfindlichkeit: 5, vorschau: true, diagnose: true, leser: 'ki-haiku', buchart: 'auto' },
    laden() {
      try {
        const e = { ...this.standard, ...JSON.parse(localStorage.getItem('vorlese-einstellungen') || '{}') };
        if (!e.leserGewaehlt) e.leser = this.standard.leser;   // Grundeinstellung Haiku, bis Eltern selbst wählen
        return e;
      } catch (e) {
        return { ...this.standard };
      }
    },
    speichern(werte) {
      try { localStorage.setItem('vorlese-einstellungen', JSON.stringify(werte)); } catch (e) { /* egal */ }
    },
  };


  /* -------------------------------------------------------------------
     2. SPEICHER – IndexedDB
        Store "seiten":  { schluessel, text, audio (Blob|null), erstellt }
        Store "zaehler": { monat, anzahl }
     ------------------------------------------------------------------- */
  const Speicher = (() => {
    let dbVersprechen = null;

    function db() {
      if (dbVersprechen) return dbVersprechen;
      dbVersprechen = new Promise((ok, fehler) => {
        const anfrage = indexedDB.open('vorlese-app', 1);
        anfrage.onupgradeneeded = () => {
          const d = anfrage.result;
          if (!d.objectStoreNames.contains('seiten')) d.createObjectStore('seiten', { keyPath: 'schluessel' });
          if (!d.objectStoreNames.contains('zaehler')) d.createObjectStore('zaehler', { keyPath: 'monat' });
        };
        anfrage.onsuccess = () => ok(anfrage.result);
        anfrage.onerror = () => fehler(anfrage.error);
      });
      return dbVersprechen;
    }

    async function vorgang(store, modus, arbeit) {
      const d = await db();
      return new Promise((ok, fehler) => {
        const tx = d.transaction(store, modus);
        const ergebnis = arbeit(tx.objectStore(store));
        tx.oncomplete = () => ok(ergebnis && 'result' in ergebnis ? ergebnis.result : undefined);
        tx.onerror = () => fehler(tx.error);
      });
    }

    return {
      holen: (schluessel) => vorgang('seiten', 'readonly', s => s.get(schluessel)),
      alle: () => vorgang('seiten', 'readonly', s => s.getAll()),
      anzahl: () => vorgang('seiten', 'readonly', s => s.count()),
      ablegen: (eintrag) => vorgang('seiten', 'readwrite', s => s.put(eintrag)),
      leeren: () => vorgang('seiten', 'readwrite', s => s.clear()),

      /** Gemerkte Seiten nach `tage` Tagen automatisch löschen. */
      async aufraeumen(tage = 30) {
        const grenze = Date.now() - tage * 86400000;
        const alt = (await this.alle()).filter(e => (e.erstellt || 0) < grenze);
        if (alt.length) await vorgang('seiten', 'readwrite', s => alt.forEach(e => s.delete(e.schluessel)));
        return alt.length;
      },

      /** Sucht eine bereits gelesene Seite: erst exakt per Hash, dann unscharf. */
      async aehnlicheSeite(text, mindestens = 0.8) {
        const exakt = await this.holen(Logik.hashText(text));
        if (exakt) return exakt;
        const alle = await this.alle();
        let bester = null, besterWert = 0;
        for (const e of alle) {
          const w = Logik.aehnlichkeit(text, e.text);
          if (w > besterWert) { besterWert = w; bester = e; }
        }
        return besterWert >= mindestens ? bester : null;
      },

      async seitenImMonat(monat = Logik.monatsSchluessel()) {
        const e = await vorgang('zaehler', 'readonly', s => s.get(monat));
        return e ? e.anzahl : 0;
      },
      async seiteZaehlen(monat = Logik.monatsSchluessel()) {
        const alt = await this.seitenImMonat(monat);
        await vorgang('zaehler', 'readwrite', s => s.put({ monat, anzahl: alt + 1 }));
        return alt + 1;
      },
    };
  })();


  /* -------------------------------------------------------------------
     3. STIMME – austauschbar
     Jede Stimme bietet:
       erzeugeAudio(text) → Promise<Blob|null>
            Cloud-Stimmen (ElevenLabs, OpenAI TTS) liefern hier eine
            Audiodatei, die im Cache landet. Die Web-Speech-Stimme kann
            kein Audio liefern und gibt null zurück.
       sprich(text)       → Promise, erfüllt sich nach dem Vorlesen
       stopp()
     Der Vorleser entscheidet: Audio vorhanden → abspielen, sonst sprechen.
     ------------------------------------------------------------------- */
  class WebSpeechStimme {
    // iPhone/Mac-Effektstimmen (klingen comicartig/roboterhaft) – nie automatisch wählen
    static SPASS = /^(eddy|flo|grandma|grandpa|reed|rocko|sandy|shelley|bad news|bahh|bells|boing|bubbles|cellos|jester|organ|superstar|trinoids|whisper|wobble|zarvox|albert|fred|junior|kathy|ralph)\b/i;

    constructor() {
      this.tempo = 0.9;
      this.stimmeName = '';
      this.aktiv = false;
      this.laufNummer = 0;
    }

    /** Alle deutschen Stimmen des Geräts. */
    stimmen() {
      if (!('speechSynthesis' in window)) return [];
      return speechSynthesis.getVoices().filter(v => /^de(-|_|$)/i.test(v.lang));
    }

    waehleStimme() {
      const liste = this.stimmen();
      const gewaehlt = liste.find(v => v.name === this.stimmeName);
      if (gewaehlt) return gewaehlt;
      // Automatisch: hochwertige Stimmen zuerst, iPhone-Spaßstimmen nie
      const bewertet = liste
        .filter(v => !WebSpeechStimme.SPASS.test(v.name))
        .map(v => ({ v, p: WebSpeechStimme.punkte(v) }))
        .sort((a, b) => b.p - a.p);
      return (bewertet[0] && bewertet[0].v) || liste[0] || null;
    }

    /** Je höher, desto lieber (Premium/Erweitert > bekannte gute Stimmen > Rest). */
    static punkte(v) {
      let p = 0;
      if (/premium|erweitert|enhanced|neural|natural/i.test(v.name + ' ' + v.voiceURI)) p += 10;
      if (/anna|petra|helena|yannick|markus|martin|viktor|google deutsch/i.test(v.name)) p += 5;
      if (/de-DE/i.test(v.lang)) p += 1;
      return p;
    }

    async erzeugeAudio() { return null; }

    /** Ein Stück sprechen; mit Zeitlimit, falls "onend" ausbleibt (alte Android-Geräte). */
    sprichStueck(stueck, nummer) {
      return new Promise((ok) => {
        if (nummer !== this.laufNummer) return ok();
        const u = new SpeechSynthesisUtterance(stueck);
        u.lang = 'de-DE';
        const stimme = this.waehleStimme();
        if (stimme) u.voice = stimme;
        u.rate = this.tempo;
        u.pitch = 1.0;
        let fertig = false;
        const ende = () => { if (!fertig) { fertig = true; clearTimeout(notbremse); ok(); } };
        const notbremse = setTimeout(ende, 4000 + (stueck.length * 110) / this.tempo);
        u.onend = ende;
        u.onerror = ende;
        speechSynthesis.speak(u);
      });
    }

    async sprich(text, ab = 0, melden = () => {}) {
      text = Logik.ohneRegie(text);
      if (!('speechSynthesis' in window)) return true;
      const lief = speechSynthesis.speaking || speechSynthesis.pending;
      this.stopp();
      if (lief) await new Promise(r => setTimeout(r, 150)); // iPhone verschluckt sonst den Anfang
      const nummer = ++this.laufNummer;
      this.aktiv = true;
      const stuecke = Logik.inStueckeTeilen(text, 220);
      for (let i = Math.min(ab, stuecke.length - 1); i < stuecke.length; i++) {
        if (nummer !== this.laufNummer) return false;
        melden(i);
        await this.sprichStueck(stuecke[i], nummer);
      }
      if (nummer !== this.laufNummer) return false;
      this.aktiv = false;
      return true;
    }

    stopp() {
      this.laufNummer++;
      this.aktiv = false;
      if ('speechSynthesis' in window && (speechSynthesis.speaking || speechSynthesis.pending)) speechSynthesis.cancel();
    }
  }

  /* -------------------------------------------------------------------
     Tonausgabe über Web Audio. Muss einmal durch einen Tipp freigeschaltet
     werden (iPhone-Regel). audioSession "playback" = auch bei Lautlos-Schalter hörbar.
     ------------------------------------------------------------------- */
  const Ton = {
    ctx: null,
    freischalten() {
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) { /* egal */ }
      if (!this.ctx) this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      if (this.ctx.state !== 'running') this.ctx.resume();
      // ein winziger stiller Ton, damit iOS den Kanal wirklich öffnet
      const b = this.ctx.createBuffer(1, 1, 22050);
      const q = this.ctx.createBufferSource();
      q.buffer = b; q.connect(this.ctx.destination); q.start();
    },

    frist(versprechen, ms) { return Promise.race([Promise.resolve(versprechen).catch(() => {}), new Promise(ok => setTimeout(ok, ms))]); },

    /** Ton wieder in Gang bringen (iOS legt ihn z. B. nach Sperren, Anruf oder Kamerawechsel still). */
    async wecken(neu = false) {
      try { if (navigator.audioSession && navigator.audioSession.type === 'auto') navigator.audioSession.type = 'playback'; } catch (e) { /* egal */ }
      if (this.ctx && this.ctx.state !== 'running') await this.frist(this.ctx.resume(), 1500);
      if (neu || !this.ctx || this.ctx.state !== 'running') {
        const alt = this.ctx;
        this.ctx = new (window.AudioContext || window.webkitAudioContext)();
        if (alt) this.frist(alt.close(), 1000);
        await this.frist(this.ctx.resume(), 1500);
      }
      return this.ctx.state === 'running';
    },

    /**
     * Einen Tonpuffer abspielen. Bleibt der Ton stehen, wird er neu gestartet; geht das nicht,
     * bittet der Bär um einen Tipp. Wartet nie ewig: stop() beendet auf jeden Fall.
     */
    spielen(puffer) {
      let q = null, ende, vorbei = false, uhr = null, rest = 0, gespielt = 0, ab = 0, laeuft = false;
      const fertig = new Promise(ok => { ende = ok; });
      const schluss = () => {
        if (vorbei) return;
        vorbei = true;
        clearInterval(uhr);
        if (q) { q.onended = null; try { q.stop(); } catch (e) { /* schon beendet */ } }
        ende();
      };
      const los = () => {
        if (vorbei) return;
        if (q) { q.onended = null; try { q.stop(); } catch (e) { /* egal */ } }
        q = this.ctx.createBufferSource();
        q.buffer = puffer;
        q.connect(this.ctx.destination);
        q.onended = schluss;
        ab = this.ctx.currentTime;
        q.start(0, gespielt);
        rest = puffer.duration - gespielt;
        laeuft = true;
      };
      let zuletzt = -1, steht = 0, versuche = 0;
      uhr = setInterval(async () => {
        if (vorbei || !laeuft) return;
        const t = this.ctx.currentTime;
        if (t - ab > rest + 1.5) return schluss();          // "Ende" wurde nicht gemeldet
        if (t !== zuletzt && this.ctx.state === 'running') { zuletzt = t; steht = 0; return; }
        if (++steht < 5) return;                            // 2 s Stillstand
        laeuft = false; steht = 0; versuche++;
        this.meldung = `stand still (${this.ctx.state}), Versuch ${versuche}`;
        gespielt = Math.min(Math.max(0, gespielt + Math.max(0, t - ab)), Math.max(0, puffer.duration - 0.05));
        const ok = await this.wecken(true);
        if (vorbei) return;
        if (!ok) window.dispatchEvent(new Event('ton-weg'));  // Tipp nötig
        zuletzt = -1;
        los();
      }, 400);
      (this.ctx.state === 'running' ? Promise.resolve(true) : this.wecken()).then(ok => {
        if (!ok) window.dispatchEvent(new Event('ton-weg'));
        los();
      });
      return { fertig, stop: schluss };
    },
  };

  /** Lädt ein klassisches Skript einmalig nach. */
  function skriptLaden(src) {
    return new Promise((ok, fehler) => {
      if (document.querySelector(`script[src="${src}"]`)) return ok();
      const s = document.createElement('script');
      s.src = src; s.onload = ok; s.onerror = () => fehler(new Error('Konnte ' + src + ' nicht laden'));
      document.head.appendChild(s);
    });
  }

  /** Datei laden und Fortschritt melden (für das große Stimmenmodell). */
  async function ladenMitFortschritt(url, melden, erwartet = 0) {
    const antwort = await fetch(url);
    if (!antwort.ok) throw new Error(`${url}: ${antwort.status}`);
    // Content-Length nur als Schätzung für die Prozentanzeige: Server (z. B. GitHub Pages)
    // liefern komprimiert aus, dann ist die echte Datei größer als angegeben.
    const gesamt = erwartet || +antwort.headers.get('Content-Length') || 0;
    if (!antwort.body) return await antwort.arrayBuffer();
    const leser = antwort.body.getReader();
    const teile = [];
    let geladen = 0;
    for (;;) {
      const { done, value } = await leser.read();
      if (done) break;
      teile.push(value);
      geladen += value.length;
      if (gesamt) melden(Math.min(0.99, geladen / gesamt));
    }
    const ziel = new Uint8Array(geladen);
    let pos = 0;
    for (const t of teile) { ziel.set(t, pos); pos += t.length; }
    return ziel.buffer;
  }

  /* -------------------------------------------------------------------
     PIPER-STIMME – läuft komplett auf dem Handy, Modell liegt in der App.
     Ablauf je Satz: Text → Lautschrift (espeak, piper_phonemize) →
     neuronales Sprachmodell (onnxruntime-web) → Tonsamples → Web Audio.
     Kein Text und kein Bild verlässt das Gerät.
     ------------------------------------------------------------------- */
  class PiperStimme {
    constructor() {
      this.modell = 'stimmen/de_DE-kerstin-low.onnx';
      this.modellGroesse = 63104526;   // Bytes (für Prozent- und Restzeitanzeige)
      this.fortschritt = 0;            // 0–1 beim Herunterladen
      this.restSekunden = null;
      this.sprecher = 0;        // nur für Modelle mit mehreren Sprechern
      this.tempo = 0.9;         // < 1 = langsamer
      this.status = 'nicht geladen';
      this.laufNummer = 0;
      this.kette = Promise.resolve();   // Sprachmodell immer nur eine Aufgabe gleichzeitig
      this.quelle = null;
      this.merker = { schluessel: '', stuecke: [] };  // letzter Text, für "Nochmal" ohne Neuberechnung
    }

    laden() {
      if (this.bereit) return this.bereit;
      this.bereit = (async () => {
        this.status = 'Stimme lädt …';
        await skriptLaden('vendor/ort/ort.wasm.min.js');
        ort.env.wasm.wasmPaths = new URL('vendor/ort/', location.href).href;
        ort.env.wasm.numThreads = 1;   // ohne SharedArrayBuffer, läuft auf allen Handys
        this.konfig = await (await fetch(this.modell + '.json')).json();
        const start = performance.now();
        const puffer = await ladenMitFortschritt(this.modell, (a) => {
          this.fortschritt = a;
          const vergangen = (performance.now() - start) / 1000;
          this.restSekunden = a > 0.02 ? Math.round(vergangen * (1 - a) / a) : null;
          this.status = `Stimme lädt ${Math.round(a * 100)} %`;
        }, this.modellGroesse);
        this.fortschritt = 1;
        this.status = 'Stimme startet …';
        this.sitzung = await ort.InferenceSession.create(puffer, { executionProviders: ['wasm'] });
        this.phonemizer = (await import('./vendor/piper/piper_phonemize.mjs')).createPiperPhonemize;
        this.status = 'bereit';
      })().catch((e) => { this.status = 'Fehler: ' + (e && e.message || e); this.bereit = null; throw e; });
      return this.bereit;
    }

    /** Text → Liste von Lautfolgen (eine pro Satz). */
    async lautschrift(text) {
      const ergebnis = [];
      const basis = new URL('vendor/piper/', location.href).href;
      const modul = await this.phonemizer({
        print: (zeile) => { try { ergebnis.push(Logik.lautNummern(JSON.parse(zeile), this.konfig.phoneme_id_map)); } catch (e) { /* keine Lautzeile */ } },
        printErr: () => {},
        locateFile: (f) => f.endsWith('.wasm') ? basis + 'piper_phonemize.wasm'
          : f.endsWith('.data') ? basis + 'piper_phonemize.data' : f,
      });
      try {
        modul.callMain(['-l', this.konfig.espeak.voice, '--input', JSON.stringify([{ text }]), '--espeak_data', '/espeak-ng-data']);
      } catch (e) { /* Programmende wird als "Fehler" gemeldet – ignorieren */ }
      return ergebnis.filter(ids => ids && ids.length);
    }

    /** Lautfolge → Tonsamples (Float32, Abtastrate laut Modell). */
    async rechnen(ids) {
      const inf = this.konfig.inference;
      const feeds = {
        input: new ort.Tensor('int64', BigInt64Array.from(ids.map(BigInt)), [1, ids.length]),
        input_lengths: new ort.Tensor('int64', BigInt64Array.from([BigInt(ids.length)]), [1]),
        scales: new ort.Tensor('float32', Float32Array.from([inf.noise_scale, inf.length_scale / this.tempo, inf.noise_w]), [3]),
      };
      if (this.konfig.num_speakers > 1) feeds.sid = new ort.Tensor('int64', BigInt64Array.from([BigInt(this.sprecher)]), [1]);
      const { output } = await this.sitzung.run(feeds);
      return output.data;
    }

    /** Ein Textstück komplett erzeugen (Sätze mit kurzer Pause verbunden). */
    erzeuge(text) {
      const aufgabe = this.kette.then(async () => {
        const saetze = await this.lautschrift(text);
        const teile = [];
        for (const ids of saetze) teile.push(await this.rechnen(ids));
        const pause = Math.round(this.konfig.audio.sample_rate * 0.45);
        const laenge = teile.reduce((n, t) => n + t.length + pause, 0);
        const alles = new Float32Array(laenge);
        let pos = 0;
        for (const t of teile) { alles.set(t, pos); pos += t.length + pause; }
        return alles;
      });
      this.kette = aufgabe.catch(() => {});
      return aufgabe;
    }

    abspielen(samples, nummer) {
      return new Promise((ok) => {
        if (nummer !== this.laufNummer || !samples.length || !Ton.ctx) return ok();
        const puffer = Ton.ctx.createBuffer(1, samples.length, this.konfig.audio.sample_rate);
        puffer.copyToChannel(samples, 0);
        const q = Ton.spielen(puffer);
        this.quelle = q;
        q.fertig.then(() => { if (this.quelle === q) this.quelle = null; ok(); });
      });
    }

    async erzeugeAudio() { return null; }   // Audio wird nicht gespeichert, nur der Text (spart Speicher)

    /**
     * @param {number} ab        ab welchem Stück (Satz) gelesen wird
     * @param {function} melden  meldet das gerade gelesene Stück (für Weiterlesen nach "Halt")
     * @returns {boolean} true = bis zum Ende gelesen, false = unterbrochen
     */
    async sprich(text, ab = 0, melden = () => {}) {
      text = Logik.ohneRegie(text);
      this.stopp();
      const nummer = ++this.laufNummer;
      await this.laden();
      if (nummer !== this.laufNummer) return false;
      const schluessel = `${this.sprecher}|${this.tempo}|${text}`;
      const stuecke = Logik.inStueckeTeilen(text, 220);
      const gemerkt = this.merker.schluessel === schluessel ? this.merker.stuecke : [];
      const neu = [];
      // Stück 1 erzeugen, abspielen und währenddessen Stück 2 erzeugen usw.
      const start = Math.min(ab, stuecke.length - 1);
      let naechstes = gemerkt[start] ? Promise.resolve(gemerkt[start]) : this.erzeuge(stuecke[start]);
      for (let i = start; i < stuecke.length; i++) {
        const samples = await naechstes;
        if (nummer !== this.laufNummer) return false;
        neu[i] = samples;
        melden(i);
        naechstes = i + 1 < stuecke.length
          ? (gemerkt[i + 1] ? Promise.resolve(gemerkt[i + 1]) : this.erzeuge(stuecke[i + 1]))
          : null;
        await this.abspielen(samples, nummer);
        if (nummer !== this.laufNummer) { this.merker = { schluessel, stuecke: neu }; return false; }
      }
      this.merker = { schluessel, stuecke: neu };
      return true;
    }

    stopp() {
      this.laufNummer++;
      if (this.quelle) { try { this.quelle.stop(); } catch (e) { /* schon beendet */ } this.quelle = null; }
    }
  }

  /* -------------------------------------------------------------------
     EIGENE STIMME (Aufpreis-Funktion) – über den Worker bei ElevenLabs.
     Die Stimme ist an dieses Gerät gebunden (Geräte-Kennung + signierter Schein).
     Gesprochene Sätze bleiben nur auf diesem Gerät (IndexedDB, 30 Tage).
     ------------------------------------------------------------------- */
  const KI_BASIS = KI_DIENST_BASIS();
  function KI_DIENST_BASIS() { return 'https://vorlese-ki.news-3dbe51.workers.dev'; }

  /** Zufällige, dauerhafte Kennung dieses Geräts (verlässt das Gerät nur zur Prüfung beim Worker). */
  function geraeteKennung() {
    try {
      let k = localStorage.getItem('vorlese-geraet');
      if (!k) {
        k = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
        localStorage.setItem('vorlese-geraet', k);
      }
      return k;
    } catch (e) { return ''; }
  }

  /** Audio-Speicher für gesprochene Sätze der eigenen Stimme (nur auf diesem Gerät). */
  const AudioSpeicher = (() => {
    let db = null;
    const oeffnen = () => db || (db = new Promise((ok, fehler) => {
      const a = indexedDB.open('vorlese-audio', 1);
      a.onupgradeneeded = () => a.result.createObjectStore('stuecke', { keyPath: 'k' });
      a.onsuccess = () => ok(a.result);
      a.onerror = () => fehler(a.error);
    }));
    const tx = async (modus, arbeit) => {
      const d = await oeffnen();
      return new Promise((ok, fehler) => {
        const t = d.transaction('stuecke', modus);
        const r = arbeit(t.objectStore('stuecke'));
        t.oncomplete = () => ok(r && 'result' in r ? r.result : undefined);
        t.onerror = () => fehler(t.error);
      });
    };
    return {
      holen: (k) => tx('readonly', s => s.get(k)).catch(() => null),
      ablegen: (k, blob) => tx('readwrite', s => s.put({ k, blob, zeit: Date.now() })).catch(() => {}),
      leeren: () => tx('readwrite', s => s.clear()).catch(() => {}),
      async aufraeumen(tage = 30) {
        const grenze = Date.now() - tage * 86400000;
        const alle = await tx('readonly', s => s.getAll()).catch(() => []);
        const alt = (alle || []).filter(e => e.zeit < grenze);
        if (alt.length) await tx('readwrite', s => alt.forEach(e => s.delete(e.k))).catch(() => {});
      },
    };
  })();
  AudioSpeicher.aufraeumen();

  /**
   * KI-Stimme über ElevenLabs (Worker): art "oma" (Grundeinstellung, Kontingent) oder
   * "eigen" (eigene Stimme, an dieses Gerät gebunden). Versteht Regie-Anweisungen (Betonung).
   * Gesprochene Stücke bleiben auf diesem Gerät (30 Tage) → Wiederholen kostet nichts.
   */
  class ElevenStimme {
    constructor(art) {
      this.art = art;
      this.daten = null;        // eigen: { stimme, schein }
      this.mitRegie = true;
      this.tempo = 0.9;
      this.laufNummer = 0;
      this.quelle = null;
      this.status = 'bereit';
    }

    bereit() { return this.art === 'oma' ? true : !!this.daten; }
    laden() { return Promise.resolve(); }
    async erzeugeAudio() { return null; }

    async holen(stueck, vorher, nachher) {
      const { rolle, text } = Logik.rolleAus(stueck);
      const kennung = this.art === 'oma' ? `oma:${rolle || 'oma'}` : this.daten.stimme;
      const k = `${kennung}|${text}`;
      const eintrag = await AudioSpeicher.holen(k);
      let blob = eintrag && eintrag.blob;
      if (!blob) {
        const abbruch = new AbortController();
        const zeit = setTimeout(() => abbruch.abort(), 15000);   // schwaches Netz: nicht ewig warten, dann liest Kerstin
        try {
        const r = await fetch(`${KI_BASIS}/sprechen`, {
          signal: abbruch.signal,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...(this.daten || {}), art: this.art, rolle, geraet: geraeteKennung(), text, vorher, nachher }),
        });
        if (!r.ok) {
          const j = await r.json().catch(() => ({}));
          const f = new Error(j.fehler || `Dienst ${r.status}`);
          f.status = r.status;
          throw f;
        }
        blob = await r.blob();
        } finally { clearTimeout(zeit); }
        AudioSpeicher.ablegen(k, blob);
      }
      const puffer = await Ton.frist(Ton.ctx.decodeAudioData(await blob.arrayBuffer()), 8000);
      if (!puffer) throw new Error('Ton nicht lesbar');
      return puffer;
    }

    abspielen(puffer, nummer) {
      return new Promise((ok) => {
        if (nummer !== this.laufNummer || !Ton.ctx) return ok();
        const q = Ton.spielen(puffer);
        this.quelle = q;
        q.fertig.then(() => { if (this.quelle === q) this.quelle = null; ok(); });
      });
    }

    async sprich(text, ab = 0, melden = () => {}) {
      this.stopp();
      const nummer = ++this.laufNummer;
      if (!this.bereit() || !Ton.ctx) return Vorleser.piper.sprich(text, ab, melden);
      const stuecke = Logik.absatzStuecke(text);
      if (!stuecke.length) return true;
      const start = Math.min(ab, stuecke.length - 1);
      const holeStueck = (i) => this.holen(stuecke[i], Logik.ohneRegie(stuecke[i - 1] || ''), Logik.ohneRegie(stuecke[i + 1] || ''));
      // Eigene Stimme: Rollen-Markierungen ignorieren (eine Stimme für alles)
      let i = start;
      try {
        // Absatz i abspielen, währenddessen die nächsten drei holen (Comics: viele kurze Sprechblasen)
        const vorrat = new Map();
        const sichern = (j) => {
          if (j < stuecke.length && !vorrat.has(j)) { const p = holeStueck(j); p.catch(() => {}); vorrat.set(j, p); }
        };
        for (; i < stuecke.length; i++) {
          for (let j = i; j <= i + 3; j++) sichern(j);
          this.status = `holt Stück ${i + 1}/${stuecke.length}`;
          const puffer = await vorrat.get(i);
          vorrat.delete(i);
          if (nummer !== this.laufNummer) return false;
          melden(i);
          this.status = `spielt Stück ${i + 1}/${stuecke.length}`;
          await this.abspielen(puffer, nummer);
          if (nummer !== this.laufNummer) return false;
        }
        this.status = 'bereit';
        return true;
      } catch (e) {
        if (nummer !== this.laufNummer) return false;
        if (e.status === 402 && this.art === 'oma') {
          // Oma-Guthaben aufgebraucht → kurz ansagen, ab jetzt Standardstimme, Eltern können nachkaufen
          this.status = 'Guthaben aufgebraucht → Standardstimme';
          window.dispatchEvent(new Event('oma-leer'));
          await Vorleser.piper.sprich('Dein Guthaben ist aufgebraucht, ich verwende jetzt die Standardstimme.', 0, () => {});
          if (nummer !== this.laufNummer) return false;
        } else {
          // Kein Internet / ElevenLabs gestört → Kerstin liest weiter, damit das Kind nicht wartet
          this.status = 'Fehler: ' + (e && e.message || e) + ' → Kerstin';
        }
        const rest = stuecke.slice(i).join('\n\n');
        return Vorleser.piper.sprich(rest, 0, (j) => melden(i + j));
      }
    }

    stopp() {
      this.laufNummer++;
      if (this.quelle) { try { this.quelle.stop(); } catch (e) { /* schon beendet */ } this.quelle = null; }
    }
  }

  /* Vorlage für später (nicht aktiv):
  class CloudStimme {
    async erzeugeAudio(text) {
      // Achtung: API-Schlüssel nie im Browser! Über einen eigenen kleinen Server
      // (z. B. Cloudflare Worker) anfragen, der ElevenLabs/OpenAI aufruft.
      const antwort = await fetch('https://<dein-server>/tts', { method: 'POST', body: JSON.stringify({ text }) });
      return await antwort.blob();
    }
    async sprich() {}   // nicht nötig: der Vorleser spielt das Audio ab
    stopp() {}
  }
  */

  /** Spielt Cache-Audio ab oder lässt die Stimme sprechen. */
  const Vorleser = {
    piper: new PiperStimme(),
    handy: new WebSpeechStimme(),
    eigen: new ElevenStimme('eigen'),
    oma: new ElevenStimme('oma'),
    stimme: null,          // aktuell verwendete Stimme
    audio: null,

    /** Auswahl: "oma", "eigen", "piper:0" (Kerstin) oder "handy". */
    waehle(wert, tempo) {
      if (this.stimme) this.stimme.stopp();
      if (wert === 'oma') {
        this.stimme = this.oma;
      } else if (wert === 'eigen' && this.eigen.daten) {
        this.stimme = this.eigen;
      } else if (wert === 'handy') {
        this.stimme = this.handy;
      } else {
        this.stimme = this.piper;
      }
      this.piper.tempo = this.handy.tempo = this.eigen.tempo = this.oma.tempo = tempo;
    },

    async vorlesen({ text, vortrag, audio }, ab = 0, melden = () => {}) {
      this.stopp();
      if (audio instanceof Blob) {
        const url = URL.createObjectURL(audio);
        this.audio = new Audio(url);
        this.audio.playbackRate = this.stimme.tempo / 0.9;
        await new Promise((ok) => {
          this.audio.onended = ok;
          this.audio.onerror = ok;
          this.audio.onpause = ok;
          this.audio.play().catch(ok);
        });
        URL.revokeObjectURL(url);
        this.audio = null;
        return true;
      }
      // KI-Stimmen bekommen die Vortragsfassung mit Betonung, Kerstin den reinen Text
      return await this.stimme.sprich(this.stimme.mitRegie && vortrag ? vortrag : text, ab, melden);
    },

    stopp() {
      this.stimme.stopp();
      if (this.audio) { this.audio.pause(); this.audio = null; }
    },
  };


  /* -------------------------------------------------------------------
     4. KAMERA
     ------------------------------------------------------------------- */
  const Kamera = {
    video: document.getElementById('kamera'),
    strom: null,
    klein: Object.assign(document.createElement('canvas'), { width: 80, height: 60 }),
    vorher: null,
    ersatz: null,

    /** Kamera aus und wieder an (z. B. nach dem Sperren des Handys). */
    async neuStarten() {
      if (this.startet) return this.startet;
      this.startet = (async () => {
        try { if (this.strom) this.strom.getTracks().forEach(t => t.stop()); } catch (e) { /* egal */ }
        this.strom = null;
        this.vorher = null;
        await this.starten();
      })().finally(() => { this.startet = null; this.dunkelSeit = 0; });
      return this.startet;
    },

    /** Läuft die Kamera noch? (iOS beendet sie beim Sperren oder liefert schwarze Bilder) */
    laeuft() {
      const spur = this.strom && this.strom.getVideoTracks()[0];
      return !!(spur && spur.readyState === 'live' && !spur.muted && !this.video.paused);
    },

    async starten() {
      this.strom = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 3840 },    // kleine Buchschrift braucht viele Pixel
          height: { ideal: 2160 },
        },
      });
      this.video.srcObject = this.strom;
      await this.video.play().catch(() => {});
      // warten, bis Bildmaße bekannt sind
      if (!this.video.videoWidth) {
        await new Promise(ok => this.video.addEventListener('loadedmetadata', ok, { once: true }));
      }
    },

    /** Kleines Graustufenbild holen und Differenz zum vorigen Bild liefern. */
    differenz() {
      if (!this.video.videoWidth) return 0;
      const ctx = this.klein.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(this.video, 0, 0, this.klein.width, this.klein.height);
      const pixel = ctx.getImageData(0, 0, this.klein.width, this.klein.height).data;
      // zwei Puffer abwechselnd nutzen, damit nicht jedes Bild neuen Speicher braucht
      const neu = Logik.zuGrau(pixel, this.ersatz);
      // mittlere Helligkeit merken: dauerhaft fast 0 = Kamera liefert nur Schwarz
      let summe = 0;
      for (let i = 0; i < neu.length; i += 8) summe += neu[i];
      this.helligkeit = summe / (neu.length / 8);
      const d = this.vorher ? Logik.bildDifferenz(neu, this.vorher) : 0;
      this.ersatz = this.vorher;
      this.vorher = neu;
      return d;
    },

    /** Schärfe des aktuellen Kamerabildes (auf 480 px Breite gemessen). */
    schaerfeJetzt() {
      const v = this.video;
      if (!v.videoWidth) return 0;
      if (!this.mittel) this.mittel = document.createElement('canvas');
      const b = 480, h = Math.round(v.videoHeight * b / v.videoWidth);
      this.mittel.width = b; this.mittel.height = h;
      const ctx = this.mittel.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(v, 0, 0, b, h);
      return Logik.schaerfe(Logik.zuGrau(ctx.getImageData(0, 0, b, h).data), b, h);
    },

    /** Vergleichsbild verwerfen (z. B. nach dem Vorlesen). */
    vergessen() { this.ersatz = this.vorher; this.vorher = null; },

    /**
     * Ein Standbild für die Texterkennung: Graustufen + mehr Kontrast,
     * höchstens 1600 px breit (alte Handys sind sonst zu langsam).
     */
    standbild() {
      const v = this.video;
      const massstab = Math.min(1, 3000 / Math.max(v.videoWidth, v.videoHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(v.videoWidth * massstab);
      c.height = Math.round(v.videoHeight * massstab);
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
      return c;
    },
  };


  /* -------------------------------------------------------------------
     5. TEXTERKENNUNG – Tesseract.js, lokal im Browser
     ------------------------------------------------------------------- */
  const Texterkennung = {
    worker: null,
    bereit: null,
    status: 'noch nicht gestartet',

    vorbereiten() {
      if (this.bereit) return this.bereit;
      if (typeof Tesseract === 'undefined') {
        this.bereit = Promise.reject(new Error('Tesseract.js nicht geladen'));
        return this.bereit;
      }
      this.bereit = Tesseract.createWorker('deu', 1, {
        logger: (m) => { Texterkennung.status = `${m.status} ${Math.round((m.progress || 0) * 100)} %`; },
      }).then(async (w) => {
        // Buchseiten: Textblöcke automatisch erkennen
        await w.setParameters({ tessedit_pageseg_mode: '3', preserve_interword_spaces: '1' });
        this.worker = w;
        this.status = 'bereit';
        return w;
      }).catch((e) => { this.status = 'Fehler: ' + (e && e.message || e); throw e; });
      return this.bereit;
    },

    /** Canvas um 90/180/270 Grad drehen. */
    drehen(quelle, grad) {
      if (!grad) return quelle;
      const c = document.createElement('canvas');
      const quer = grad % 180 !== 0;
      c.width = quer ? quelle.height : quelle.width;
      c.height = quer ? quelle.width : quelle.height;
      const ctx = c.getContext('2d');
      ctx.translate(c.width / 2, c.height / 2);
      ctx.rotate(grad * Math.PI / 180);
      ctx.drawImage(quelle, -quelle.width / 2, -quelle.height / 2);
      return c;
    },

    async lesen(canvas) {
      const w = await this.vorbereiten();
      // Liegt das Handy quer, das Kamerabild kommt aber hochkant (iPhone-Eigenheit),
      // steht der Text seitlich → gedreht versuchen.
      const bildschirmQuer = window.innerWidth > window.innerHeight;
      const bildQuer = canvas.width > canvas.height;
      const drehungen = bildschirmQuer !== bildQuer ? [90, 270, 0] : [0];
      let data = null, gut = false, versuche = [];
      await w.setParameters({ tessedit_pageseg_mode: '3' });       // Seite mit Textblöcken
      for (const grad of drehungen) {
        const bild = this.drehen(canvas, grad);
        ({ data } = await w.recognize(bild));
        if (bild !== canvas) bild.width = bild.height = 0;
        const n = (data.text || '').trim().length;
        versuche.push(`${grad}°:${n}`);
        if (Logik.hatGenugText(Logik.textAufbereiten(data))) { gut = true; this.drehung = grad; break; }
      }
      if (!gut) {
        // verstreuter Text (Sprechblasen, Bildseiten)
        await w.setParameters({ tessedit_pageseg_mode: '11' });
        const bild = this.drehen(canvas, drehungen[0]);
        ({ data } = await w.recognize(bild));
        if (bild !== canvas) bild.width = bild.height = 0;
        versuche.push(`dünn:${(data.text || '').trim().length}`);
      }
      this.info = { bild: `${canvas.width}×${canvas.height}`, versuche: versuche.join(' ') };
      return data;
    },
  };


  /* -------------------------------------------------------------------
     5b. KI-LESER – Foto an den eigenen Cloudflare-Worker, der Claude fragt.
     Der API-Schlüssel liegt nur im Worker. Ohne Internet: eingebaute Texterkennung.
     ------------------------------------------------------------------- */
  const KI_DIENST = 'https://vorlese-ki.news-3dbe51.workers.dev/lesen';
  const KiLeser = {
    info: '',
    /** Canvas auf höchstens `kante` Pixel verkleinern → JPEG als base64. */
    alsJpeg(canvas, kante) {
      const m = Math.min(1, kante / Math.max(canvas.width, canvas.height));
      const c = document.createElement('canvas');
      c.width = Math.round(canvas.width * m);
      c.height = Math.round(canvas.height * m);
      const ctx = c.getContext('2d');
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(canvas, 0, 0, c.width, c.height);
      const daten = c.toDataURL('image/jpeg', 0.85).split(',')[1];
      c.width = c.height = 0;
      return daten;
    },

    async lesen(canvas, modell, figuren = {}) {
      // Comic: großes Bild zum Abschreiben (Haiku) + kleines zum Zuordnen der Sprecher (Sonnet).
      // Sonst ein Bild mit 1600 px.
      const bilder = modell === 'comic'
        ? { bild: this.alsJpeg(canvas, 1100), bildGross: this.alsJpeg(canvas, 2400) }
        : { bild: this.alsJpeg(canvas, 1600) };
      const abbruch = new AbortController();
      const zeit = setTimeout(() => abbruch.abort(), 60000);   // erste Seite mit Opus kann 15–25 s dauern
      try {
        const antwort = await fetch(KI_DIENST, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          // comicMitOpus false: Der Worker liest einen erkannten Comic nicht selbst neu – die App schickt dann das große Bild nach
          body: JSON.stringify({ ...bilder, modell, figuren, buchart: einstellungen.buchart, comicMitOpus: false }),
          signal: abbruch.signal,
        });
        const daten = await antwort.json().catch(() => ({}));
        if (!antwort.ok) throw new Error(daten.fehler || `Dienst ${antwort.status}`);
        this.info = `${daten.modell} ${(daten.ms / 1000).toFixed(1)} s, ${daten.tokens.ein}+${daten.tokens.aus} Token` +
          (daten.hinweis ? `, Hinweis: ${daten.hinweis}` : '');
        return daten;
      } finally {
        clearTimeout(zeit);
      }
    },
  };

  /** 9×8-Fingerabdruck eines Bildes (für "kenne ich schon"). */
  const fpLeinwand = Object.assign(document.createElement('canvas'), { width: 9, height: 8 });
  function fingerabdruckVon(canvas) {
    const ctx = fpLeinwand.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, 9, 8);
    return Logik.fingerabdruck(Logik.zuGrau(ctx.getImageData(0, 0, 9, 8).data));
  }

  /** Erinnerung an schon gelesene Aufnahmen: nur Fingerabdruck + Text, 30 Tage, max. 300. */
  const Aufnahmen = {
    liste: [],
    laden() {
      // v1 enthielt Lesungen aus gedrehten Fotos mit falscher Seitenreihenfolge → verwerfen
      try { ['vorlese-aufnahmen', 'vorlese-aufnahmen-v2'].forEach(k => localStorage.removeItem(k)); } catch (e) { /* egal */ }
      try { this.liste = JSON.parse(localStorage.getItem('vorlese-aufnahmen-v3') || '[]'); } catch (e) { this.liste = []; }
      const grenze = Date.now() - 30 * 86400000;
      this.liste = this.liste.filter(a => a.zeit > grenze);
    },
    finden(fp) {
      let bester = null, abstand = 99;
      for (const a of this.liste) { const d = Logik.hamming(fp, a.fp); if (d < abstand) { abstand = d; bester = a; } }
      return abstand <= 6 ? bester : null;
    },
    merken(fp, texte, vortraege = null) {
      this.liste.push({ fp, texte, vortraege, zeit: Date.now() });
      if (this.liste.length > 300) this.liste.shift();
      try { localStorage.setItem('vorlese-aufnahmen-v3', JSON.stringify(this.liste)); } catch (e) { /* voll/privat */ }
    },
    leeren() { this.liste = []; try { localStorage.removeItem('vorlese-aufnahmen-v3'); } catch (e) { /* egal */ } },
  };
  Aufnahmen.laden();


  /* -------------------------------------------------------------------
     6. APP – Ablauf und Oberfläche
     ------------------------------------------------------------------- */
  const $ = (id) => document.getElementById(id);
  const el = {
    laden: $('laden'), ladenText: $('ladenText'), ladenBalken: $('ladenBalken'),
    buehne: $('buehne'), maskottchen: $('maskottchen'), blase: $('blase'),
    start: $('startKnopf'), steuerung: $('steuerung'), pause: $('pauseKnopf'), nochmal: $('nochmalKnopf'),
    ecke: $('elternKnopf'), tor: $('elternTor'), aufgabe: $('aufgabe'), antwort: $('antwort'),
    torOk: $('torOk'), torAbbrechen: $('torAbbrechen'), eltern: $('eltern'),
    tempo: $('tempo'), tempoWert: $('tempoWert'), stimmeWahl: $('stimmeWahl'), stimmeTesten: $('stimmeTesten'),
    empf: $('empfindlichkeit'), empfWert: $('empfWert'), diffWert: $('diffWert'), schwelleWert: $('schwelleWert'),
    vorschau: $('vorschau'), seitenZahl: $('seitenZahl'), monatName: $('monatName'), cacheZahl: $('cacheZahl'),
    cacheLeeren: $('cacheLeeren'), diagnoseWahl: $('diagnoseWahl'), leserWahl: $('leserWahl'), buchartWahl: $('buchartWahl'), testbild: $('testbild'), letzterText: $('letzterText'), elternZu: $('elternZu'),
  };

  const einstellungen = Einstellungen.laden();
  const erkenner = new Logik.UmblaetterErkenner(Logik.schwellenAusEmpfindlichkeit(einstellungen.empfindlichkeit));
  if (!['handy', 'eigen', 'oma'].includes(einstellungen.stimme) && !/^piper:/.test(einstellungen.stimme)) einstellungen.stimme = 'oma';
  // Bisherige Grundeinstellung Thorsten → neue Grundeinstellung Oma (solange nicht selbst gewählt)
  if (!einstellungen.stimmeGewaehlt && einstellungen.stimme === 'piper:0') einstellungen.stimme = 'oma';
  if (/^piper:/.test(einstellungen.stimme)) einstellungen.stimme = 'piper:0';   // frühere Thorsten-Varianten → Kerstin
  Vorleser.eigen.daten = einstellungen.eigeneStimme || null;
  Vorleser.waehle(einstellungen.stimme, einstellungen.tempo);

  const app = {
    nochmalVersuche: 0,          // Wiederholungen nach unscharfem Bild oder Netzproblem
    zustand: 'start',      // start | schaut | denkt | liest | zurueck | pause
    pausiert: false,
    elternOffen: false,
    letzteSeite: null,     // { text, audio }
    seite: null,           // Seite, die gerade gelesen wird
    seiteFp: null,         // Bild-Fingerabdruck dazu (KI-Modus)
    seiteTexte: [],        // alle Texte auf diesem Bild
    gelesen: [],           // zuletzt gelesene Seitentexte (für Doppelseiten)
    kiDrehung: null,       // so weit wird das Kamerabild vor dem Senden gedreht (null = noch nicht gelernt)
    figuren: {},           // Figur → Stimmrolle (bleibt fürs ganze Buch gleich)
    comicModus: false,     // Comic erkannt → direkt den Comic-Weg nehmen
    erzaehlerVariante: Math.floor(Math.random() * 3),   // Action-Erzähler wechselt von Buch zu Buch (pro Start)
    position: 0,           // aktueller Satz dieser Seite
    fertig: true,          // Seite zu Ende gelesen?
    pruefen: false,        // Texterkennung läuft gerade
    zurueckSeit: 0,        // seit wann wir aufs Zurückblättern warten
    letzteZwangspruefung: 0,
    takt: null,
    wachHalten: null,
    blasenTimer: null,
    letzterDiff: 0,
    bestesBild: null,     // schärfstes Bild seit dem Umblättern
    besteSchaerfe: 0,
    fehler: '',
    ergebnis: '',        // Kurzinfo zur letzten Seite (Diagnose)
  };

  /** Zustand setzen und Maskottchen anpassen. */
  function setzeZustand(z) {
    app.zustand = z;
    const klasse = { start: 'schlaeft', schaut: 'schaut', denkt: 'denkt', liest: 'liest', zurueck: 'hinweis', pause: 'pause' }[z] || 'schaut';
    el.maskottchen.setAttribute('class', klasse);
  }

  /** Kurzer Hinweis in der Sprechblase. */
  function blase(text, ms = 3000) {
    clearTimeout(app.blasenTimer);
    el.blase.textContent = text;
    el.blase.hidden = false;
    app.blasenTimer = setTimeout(() => { el.blase.hidden = true; }, ms);
  }

  /** Bildschirm wach halten (Wake Lock API). */
  async function bildschirmWachHalten() {
    try {
      if ('wakeLock' in navigator && document.visibilityState === 'visible') {
        app.wachHalten = await navigator.wakeLock.request('screen');
      }
    } catch (e) { /* nicht unterstützt oder abgelehnt – App läuft trotzdem */ }
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || app.zustand === 'start') return;
    bildschirmWachHalten();
    // Nach dem Entsperren: Ton und Kamera wieder in Gang bringen
    if (Ton.ctx && Ton.ctx.state !== 'running') Ton.ctx.resume().catch(() => {});
    setTimeout(kameraPruefen, 600);
  });

  /** Kamera tot oder schwarz → neu starten; klappt das nicht, Eltern Bescheid geben. */
  async function kameraPruefen() {
    if (app.zustand === 'start' || Kamera.startet) return;
    const schwarz = Kamera.dunkelSeit && Date.now() - Kamera.dunkelSeit > 2000;
    if (Kamera.laeuft() && !schwarz) return;
    try {
      await Kamera.neuStarten();
      app.fehler = '';
      erkenner.zuruecksetzen(false);
    } catch (e) {
      app.fehler = 'Kamera: ' + (e && e.message || e);
      blase('📷 ?', 8000);
    }
  }

  // Jeder Tipp auf den Bildschirm weckt den Ton wieder (iOS stoppt ihn beim Sperren)
  ['pointerdown', 'touchend', 'click'].forEach(art => document.addEventListener(art, () => {
    if (Ton.ctx && Ton.ctx.state !== 'running') Ton.ctx.resume().catch(() => {});
  }));
  window.addEventListener('ton-weg', () => blase('👆 Tipp mich für Ton', 8000));

  /* ---------- Fortschritt beim Lesen einer Seite (KI) ---------- */
  // Geschätzte Dauer je Modell, lernt aus den echten Zeiten (gleitender Mittelwert)
  const LeseAnzeige = {
    dauer: (() => { try { return JSON.parse(localStorage.getItem('vorlese-ki-dauer')) || {}; } catch (e) { return {}; } })(),
    timer: null,
    start(modell) {
      const erwartet = this.dauer[modell] || (modell === 'opus' ? 12000 : modell === 'comic' ? 9000 : 6000);
      const t0 = Date.now();
      clearInterval(this.timer);
      const zeigen = () => {
        // nähert sich 95 % an, springt erst beim Fertigwerden auf 100 %
        const anteil = Math.min(0.95, 1 - Math.exp(-2.2 * (Date.now() - t0) / erwartet));
        el.laden.hidden = false;
        el.ladenBalken.classList.remove('unbestimmt');
        el.ladenBalken.style.width = `${Math.max(3, anteil * 100)}%`;
        el.ladenText.textContent = `Ich lese die Seite … ${Math.round(anteil * 100)} %`;
      };
      zeigen();
      this.timer = setInterval(zeigen, 200);
    },
    stop(modell, ms) {
      clearInterval(this.timer); this.timer = null;
      if (modell && ms > 500) {
        const alt = this.dauer[modell];
        this.dauer[modell] = alt ? Math.round(alt * 0.7 + ms * 0.3) : ms;
        try { localStorage.setItem('vorlese-ki-dauer', JSON.stringify(this.dauer)); } catch (e) { /* egal */ }
      }
      el.laden.hidden = true;
    },
    get aktiv() { return !!this.timer; },
  };

  /* ---------- Ladeanzeige beim Start ---------- */
  function ladeAnzeigeAktualisieren() {
    if (LeseAnzeige.aktiv) return;   // gerade wird eine Seite gelesen – deren Fortschritt zeigen
    const P = Vorleser.piper;
    const stimmeFertig = Vorleser.stimme !== P || P.status === 'bereit' || /^Fehler/.test(P.status);
    const ocrFertig = einstellungen.leser !== 'offline' || Texterkennung.status === 'bereit' || /^Fehler/.test(Texterkennung.status);
    if (stimmeFertig && ocrFertig) { el.laden.hidden = true; return; }
    let text, anteil = null;
    if (!stimmeFertig && /lädt/.test(P.status)) {
      anteil = P.fortschritt;
      text = `Stimme wird geladen: ${Math.round(anteil * 100)} %` +
        (P.restSekunden != null ? ` · noch ca. ${P.restSekunden < 60 ? P.restSekunden + ' Sek.' : Math.ceil(P.restSekunden / 60) + ' Min.'}` : '');
    } else if (!stimmeFertig) {
      text = 'Stimme wird vorbereitet … (einige Sekunden)';
    } else {
      const m = /(\d+) %/.exec(Texterkennung.status);
      anteil = m && /load/.test(Texterkennung.status) ? Number(m[1]) / 100 : null;
      text = 'Texterkennung wird vorbereitet …';
    }
    el.laden.hidden = false;
    el.ladenText.textContent = text;
    el.ladenBalken.classList.toggle('unbestimmt', anteil == null);
    el.ladenBalken.style.width = anteil == null ? '' : `${Math.max(3, anteil * 100)}%`;
  }

  /* ---------- Hinweis: Buch richtig hinlegen (bei jedem Start, über den ?-Knopf jederzeit) ---------- */
  const hinweisEl = $('buchHinweis');
  $('hinweisOk').addEventListener('click', () => { hinweisEl.hidden = true; });
  $('hinweisKnopf').addEventListener('click', () => { hinweisEl.hidden = false; });

  /* ---------- Start ---------- */
  el.start.addEventListener('click', async () => {
    // iPhone: Ton muss durch einen Tipp "freigeschaltet" werden
    Ton.freischalten();
    if (Vorleser.stimme === Vorleser.handy) Vorleser.handy.sprich('');
    const stimmeBereit = Vorleser.stimme.laden ? Vorleser.stimme.laden() : Promise.resolve();
    stimmeBereit.catch(() => {});
    el.buehne.classList.remove('start');
    el.steuerung.hidden = false;
    setzeZustand('denkt');
    Texterkennung.vorbereiten().catch(() => {});
    bildschirmWachHalten();
    const ladeAnzeige = setInterval(ladeAnzeigeAktualisieren, 400);
    ladeAnzeigeAktualisieren();

    try {
      await Kamera.starten();
    } catch (e) {
      console.error(e);
      app.fehler = 'Kamera: ' + (e && e.message || e);
      clearInterval(ladeAnzeige); el.laden.hidden = true;
      blase('📷 ?', 8000);
      Vorleser.stimme.sprich('Ich kann die Kamera nicht benutzen. Frag bitte Mama oder Papa.');
      setzeZustand('pause');
      return;
    }

    try {
      // Eingebaute Texterkennung nur abwarten, wenn ohne Internet gelesen wird (sonst lädt sie nebenbei als Reserve)
      if (einstellungen.leser === 'offline') await Texterkennung.vorbereiten();
    } catch (e) {
      console.error(e);
      app.fehler = 'Texterkennung laden: ' + (e && e.message || e);
      clearInterval(ladeAnzeige); el.laden.hidden = true;
      blase('📶 ?', 8000);
      Vorleser.stimme.sprich('Ich muss erst etwas aus dem Internet laden. Frag bitte Mama oder Papa.');
      setzeZustand('pause');
      return;
    }

    // Sofort ins Buch schauen – die erste Seite wird schon gelesen, während die Stimme noch lädt
    erkenner.zuruecksetzen(true);
    Kamera.vergessen();
    setzeZustand('schaut');
    app.takt = setInterval(beobachten, 250); // ca. 4 Bilder pro Sekunde

    // Kerstin als Reserve im Hintergrund laden, falls die Oma-/eigene Stimme ausfällt oder aufgebraucht ist
    if (Vorleser.stimme !== Vorleser.piper) setTimeout(() => Vorleser.piper.laden().catch(() => {}), 3000);

    // Stimme fertig laden (beim allerersten Start einmalig ca. 63 MB)
    try {
      await stimmeBereit;
    } catch (e) {
      console.error(e);
      app.fehler = 'Stimme: ' + (e && e.message || e);
      Vorleser.waehle('handy', einstellungen.tempo);   // Notlösung, damit das Kind trotzdem etwas hört
    } finally {
      clearInterval(ladeAnzeige);
      el.laden.hidden = true;
    }
    // Begrüßen nur, wenn nicht schon gelesen wird
    if (app.zustand === 'schaut' && !app.pruefen && !app.seite) {
      await Vorleser.stimme.sprich('Hallo! Leg dein Buch schön flach hin. Ich schaue jetzt hinein.');
    }
  });

  /* ---------- Umblättern beobachten (auch während des Vorlesens) ---------- */
  function beobachten() {
    if (!['schaut', 'liest', 'zurueck'].includes(app.zustand) || app.pausiert) return;
    const diff = Kamera.differenz();
    app.letzterDiff = diff;
    if (Kamera.helligkeit < 4) {
      if (!Kamera.dunkelSeit) Kamera.dunkelSeit = Date.now();
      if (Date.now() - Kamera.dunkelSeit > 2000) { kameraPruefen(); return; }
    } else {
      Kamera.dunkelSeit = 0;
    }
    if (!Kamera.laeuft()) { kameraPruefen(); return; }
    if (app.elternOffen) el.diffWert.textContent = diff.toFixed(1);
    const ergebnis = erkenner.schritt(diff, performance.now());

    // Kurzes "Video": Sobald sich die Seite beruhigt, wird jedes Bild auf
    // Schärfe geprüft und das beste behalten – statt auf ein einzelnes zu hoffen.
    if (erkenner.zustand === 'bewegung' && diff <= erkenner.effRuhe * 1.5 && !app.pruefen) {
      const s = Kamera.schaerfeJetzt();
      if (!app.bestesBild || s > app.besteSchaerfe) {
        if (app.bestesBild) app.bestesBild.width = 0;
        app.bestesBild = Kamera.standbild();
        app.besteSchaerfe = s;
      }
    }

    if (ergebnis === 'aufnehmen') {
      const bild = app.bestesBild || Kamera.standbild();
      app.bestesBild = null;
      app.besteSchaerfe = 0;
      seitePruefen(bild);
      return;
    }

    // Kind blättert nach "Halt" nicht zurück: alle 5 s nachsehen, nach 20 s die neue Seite akzeptieren
    if (app.zustand === 'zurueck' && !app.pruefen && Date.now() - app.zurueckSeit > 20000
        && Date.now() - app.letzteZwangspruefung > 5000) {
      app.letzteZwangspruefung = Date.now();
      seitePruefen(Kamera.standbild());
    }
  }

  /** Mehrere Bilder kurz hintereinander, das schärfste nehmen (für "Bärchen antippen"). */
  async function schaerfstesBild(anzahl = 5, abstandMs = 120) {
    let bestes = null, beste = -1;
    for (let i = 0; i < anzahl; i++) {
      const s = Kamera.schaerfeJetzt();
      if (s > beste) {
        if (bestes) bestes.width = 0;
        bestes = Kamera.standbild();
        beste = s;
      }
      await new Promise(r => setTimeout(r, abstandMs));
    }
    return bestes;
  }

  /** Kurzer Satz des Maskottchens (mit Sprechblase). */
  async function sag(text, symbol) {
    if (symbol) blase(symbol, 4000);
    await Vorleser.stimme.sprich(text);
  }

  /**
   * Ein Blick ins Buch: Texterkennung → entscheiden, was passiert.
   * Läuft gerade das Vorlesen, wird im Hintergrund geprüft und nur
   * eingegriffen, wenn wirklich eine andere Seite daliegt.
   * Das Standbild wird danach sofort verworfen (Datenschutz).
   * @param {boolean} erzwingen true = diese Seite auf jeden Fall (neu) lesen (Bärchen, Testbild)
   */
  async function seitePruefen(canvas, erzwingen = false) {
    if (app.pruefen || !canvas) { if (canvas) canvas.width = 0; return; }
    app.pruefen = true;
    const vorher = app.zustand;
    const imHintergrund = vorher === 'liest';
    if (!imHintergrund) setzeZustand('denkt');
    const t0 = performance.now();
    let text = '', texte = null, vortraege = null, quelle = '', fp = null;
    let leerGrund = '';   // 'bild' = Seite ohne Text, 'unscharf' = KI kann nichts erkennen, 'netz' = KI nicht erreichbar
    try {
      if (einstellungen.leser !== 'offline') {
        // KI-Modus: erst schauen, ob wir das Bild schon kennen (kostet nichts), sonst KI fragen
        fp = fingerabdruckVon(canvas);
        const bekannt = Aufnahmen.finden(fp);
        if (app.seiteFp && Logik.hamming(fp, app.seiteFp) <= 10) {
          texte = app.seiteTexte; vortraege = app.seiteVortraege; quelle = 'gleiches Bild';
        } else if (bekannt) {
          texte = bekannt.texte; vortraege = bekannt.vortraege || null; quelle = 'Erinnerung';
        } else {
          try {
            let antwort, notlesung = false;
            if (app.kiDrehung === null) {
              // Erste Seite: Opus erkennt zuverlässig, wie herum das Handy über dem Buch liegt,
              // und liest auch gedrehte Fotos in richtiger Reihenfolge. Haiku verwechselt das.
              if (!imHintergrund) LeseAnzeige.start('opus');
              const tk = Date.now();
              antwort = await KiLeser.lesen(canvas, 'opus', app.figuren);
              LeseAnzeige.stop('opus', Date.now() - tk);
              const d = Number(antwort.drehung || 0);
              if (Logik.kiTexte(antwort).length) app.kiDrehung = d;   // nur lernen, wenn wirklich Text da war
              quelle = KiLeser.info + `, Lage gelernt: ${d}°`;
            } else {
              // Danach: Foto selbst gerade drehen, dann liest das gewählte Modell (Standard Haiku) schnell und günstig
              // Comics ("comic"): Haiku schreibt ab, Sonnet ordnet die Figuren zu
              const modell = einstellungen.leser === 'ki-opus' ? 'opus' : (app.comicModus || einstellungen.buchart === 'comic' ? 'comic' : 'haiku');
              const bild = app.kiDrehung ? Texterkennung.drehen(canvas, app.kiDrehung) : canvas;
              if (!imHintergrund) LeseAnzeige.start(modell);
              const tk = Date.now();
              antwort = await KiLeser.lesen(bild, modell, app.figuren);
              LeseAnzeige.stop(modell, Date.now() - tk);
              // Comic entdeckt, aber noch mit Haiku allein gelesen → Comic-Weg (großes Bild, Figuren zuordnen)
              if (modell === 'haiku' && einstellungen.buchart !== 'bilderbuch' && antwort.seiten.some(x => x.art === 'comic')) {
                if (!imHintergrund) LeseAnzeige.start('comic');
                const tc = Date.now();
                try {
                  antwort = await KiLeser.lesen(bild, 'comic', app.figuren);
                  LeseAnzeige.stop('comic', Date.now() - tc);
                } catch (e) {
                  LeseAnzeige.stop();   // Text von Haiku ist schon da – damit weiter, nächste Seite klappt es wieder
                  notlesung = true;
                }
              } else if (modell === 'comic' && einstellungen.buchart === 'auto' && antwort.seiten.some(x => x.art === 'text')
                         && !antwort.seiten.some(x => x.art === 'comic')) {
                app.comicModus = false;   // anderes Buch: kein Comic mehr → nächste Seite wieder günstig mit Haiku
              }
              if (bild !== canvas) bild.width = bild.height = 0;
              quelle = KiLeser.info + (app.kiDrehung ? `, gedreht ${app.kiDrehung}°` : '');
            }
            if (einstellungen.buchart === 'bilderbuch') antwort.seiten.forEach(x => { if (x.art === 'comic') x.art = 'text'; });
            if (einstellungen.buchart === 'comic') { antwort.stil = 'action'; antwort.seiten.forEach(x => { if (x.art === 'text') x.art = 'comic'; }); }
            if (einstellungen.buchart !== 'bilderbuch' && (antwort.seiten || []).some(x => x.art === 'comic')) app.comicModus = true;   // ab jetzt direkt der Comic-Weg
            if (!Logik.kiTexte(antwort).length) leerGrund = (antwort.seiten || []).some(x => x.art === 'bild') ? 'bild' : 'unscharf';
            // Hinweis steht schon in „Letzter Blick“ – kein FEHLER. Ist die Seite angeschnitten, sagt der Bär es an.
            if (antwort.hinweis && /teilweise|angeschnitten|abgeschnitten|nicht (ganz|vollständig)|außerhalb/i.test(antwort.hinweis)) app.zuNah = true;
            if (/^KI:/.test(app.fehler)) app.fehler = '';   // hat wieder geklappt
            app.figuren = Logik.figurenAngleichen(antwort, app.figuren);
            const seitenKi = Logik.kiSeiten(antwort, app.erzaehlerVariante);
            texte = seitenKi.map(x => x.text);
            vortraege = seitenKi.map(x => x.vortrag);
            if (!notlesung && antwort.zuordnung !== false) Aufnahmen.merken(fp, texte, vortraege);   // Notlesungen nicht 30 Tage behalten
          } catch (e) {
            LeseAnzeige.stop();
            app.fehler = 'KI: ' + (e && e.message || e) + ' → Offline-Texterkennung';
            leerGrund = 'netz';
            texte = null;
          }
        }
      }
      if (!texte) {
        text = Logik.textAufbereiten(await Texterkennung.lesen(canvas));
        const i = Texterkennung.info || {};
        quelle = `Texterkennung, Bild ${i.bild} (${i.versuche})`;
      }
    } catch (e) {
      console.error('Lesen fehlgeschlagen', e);
      app.fehler = 'Texterkennung: ' + (e && e.message || e);
    } finally {
      canvas.width = canvas.height = 0;  // Bild verwerfen
      app.pruefen = false;
    }
    if (app.pausiert) return;

    let entscheidung, teile;
    if (texte) {
      const d = erzwingen
        ? { entscheidung: texte.length ? 'neueSeite' : 'leer', teile: texte }
        : Logik.kiEntscheidung({
            texte, seite: app.seite, fertig: app.fertig, gelesen: app.gelesen,
            zurueck: vorher === 'zurueck', zurueckSeitMs: Date.now() - app.zurueckSeit,
          });
      entscheidung = d.entscheidung;
      teile = d.teile;
      text = texte.join(' ');
    } else {
      entscheidung = erzwingen
        ? (Logik.hatGenugText(text) ? 'neueSeite' : 'leer')
        : Logik.seitenEntscheidung({
            text, seite: app.seite, fertig: app.fertig,
            zurueck: vorher === 'zurueck', zurueckSeitMs: Date.now() - app.zurueckSeit,
          });
      teile = [text];
    }
    app.ergebnis = `${entscheidung}, ${((performance.now() - t0) / 1000).toFixed(1)} s, ${quelle}, ` +
      `${text.split(' ').filter(Boolean).length} Wörter: ${text.slice(0, 50)}`;

    // Während des Vorlesens nur bei echtem Umblättern eingreifen
    if (imHintergrund && app.zustand === 'liest' && !['zuFrueh', 'neueSeite'].includes(entscheidung)) return;

    switch (entscheidung) {
      case 'leer':
        if (vorher === 'zurueck') return setzeZustand('zurueck');
        if (app.seite && !app.fertig) return seiteLesen(app.position);
        el.maskottchen.classList.add('hinweis');
        if ((leerGrund === 'netz' || leerGrund === 'unscharf') && app.nochmalVersuche < 3) {
          // Nicht auf Umblättern warten: sobald das Bild ruhig ist, dieselbe Seite nochmal ansehen
          app.nochmalVersuche++;
          if (leerGrund === 'netz') await sag('Hoppla, ich komme gerade nicht ins Internet. Ich versuche es gleich nochmal.', '📶 ?');
          else await sag('Ich kann die Seite nicht gut sehen. Halte mich bitte ruhig über das Buch.', '👀 ?');
          if (app.pausiert) return;
          if (leerGrund === 'netz') await new Promise(r => setTimeout(r, 3000));
          erkenner.zuruecksetzen(true);
          Kamera.vergessen();
          setzeZustand('schaut');
          return;
        }
        app.nochmalVersuche = 0;
        if (leerGrund === 'netz' || leerGrund === 'unscharf') {
          await sag('Es klappt gerade nicht. Tipp auf mich, dann schaue ich nochmal.', '👆 ?');
        } else {
          await sag('Hier gibt es nur Bilder. Blätter weiter!', 'Blätter weiter! 📖');
        }
        return weiterSchauen();

      case 'gleicheSeite':
        if (!app.fertig) return seiteLesen(app.position);
        return weiterSchauen();

      case 'zurueckGeblaettert':
        await sag('Danke! Weiter geht’s.', '👍');
        return seiteLesen(app.position);

      case 'zuFrueh':
        Vorleser.stopp();
        if (vorher !== 'zurueck') app.zurueckSeit = Date.now();
        setzeZustand('zurueck');
        erkenner.zuruecksetzen(false);
        Kamera.vergessen();
        el.maskottchen.classList.add('hinweis');
        await sag('Halt! Ich bin noch nicht fertig. Blätter bitte zurück.', '✋ Zurück!');
        return;

      case 'neueSeite':
        app.nochmalVersuche = 0;
        Vorleser.stopp();
        return neueSeiteLesen(teile, texte ? fp : null, texte, vortraege);
    }
  }

  /** Neue Seite: zählen, merken (nur Text, 30 Tage), von vorn vorlesen. */
  async function neueSeiteLesen(teile, fp = null, alleTexte = null, alleVortraege = null) {
    const text = teile.join(' ');
    // passende Vortragsfassung (Betonung) zu den gelesenen Teilen
    const vortragVon = (t) => {
      const i = alleTexte ? alleTexte.indexOf(t) : -1;
      return i >= 0 && alleVortraege && alleVortraege[i] ? alleVortraege[i] : t;
    };
    const vortrag = teile.map(vortragVon).join('\n\n');
    if (app.zuNah) {
      app.zuNah = false;
      // höchstens alle 2 Minuten erinnern, sonst nervt es
      if (!app.zuNahGesagt || Date.now() - app.zuNahGesagt > 120000) {
        app.zuNahGesagt = Date.now();
        await sag('Halte mich bitte ein bisschen höher, dann sehe ich beide Seiten ganz.', '📏 ?');
      }
    }
    let seite = null;
    try {
      seite = await Speicher.aehnlicheSeite(text);
      if (!seite) {
        await Speicher.seiteZaehlen();
        seite = { schluessel: Logik.hashText(text), text, audio: null, erstellt: Date.now() };
        await Speicher.ablegen(seite);
      } else if (seite.text !== text) {
        // Bekannte Seite (nur fürs Zählen): vorgelesen wird immer die frische Lesung in der
        // aktuellen Reihenfolge – der Speicher vergleicht nur Wörter, nicht ihre Reihenfolge.
        seite.text = text;
        await Speicher.ablegen(seite);
      }
    } catch (e) {
      console.error('Speicher nicht verfügbar', e);
      seite = { text, audio: null };
    }
    seite.teile = teile;
    seite.vortrag = vortrag;
    app.seite = seite;
    app.letzteSeite = seite;
    app.seiteFp = fp;                       // Fingerabdruck der Aufnahme (KI-Modus)
    app.seiteTexte = alleTexte || teile;    // alles, was auf dem Bild zu sehen war
    app.seiteVortraege = alleVortraege;
    app.gelesen.push(...teile);
    if (app.gelesen.length > 60) app.gelesen.splice(0, app.gelesen.length - 60);
    app.position = 0;
    app.fertig = false;
    return seiteLesen(0);
  }

  /** Aktuelle Seite ab Satz `ab` vorlesen; am Ende zum Umblättern auffordern. */
  async function seiteLesen(ab = 0) {
    if (app.pausiert || !app.seite) return;
    setzeZustand('liest');
    erkenner.zuruecksetzen(false);       // ab jetzt auf Umblättern achten
    Kamera.vergessen();
    const fertig = await Vorleser.vorlesen(app.seite, ab, (i) => { app.position = i; });
    if (!fertig || app.zustand !== 'liest') return;   // unterbrochen ("Halt", Pause, neue Seite)
    app.fertig = true;
    app.position = 0;
    await sag('Fertig! Du kannst umblättern.', 'Umblättern! 📖');
    if (app.zustand === 'liest') weiterSchauen();
  }

  // ältere Aufrufe (Testbild) – Seite auf jeden Fall lesen
  const seiteVerarbeiten = (canvas) => seitePruefen(canvas, true);

  function weiterSchauen() {
    if (app.pausiert) return;
    erkenner.zuruecksetzen(false);       // jetzt auf das nächste Umblättern warten
    Kamera.vergessen();
    setzeZustand('schaut');
  }

  /* ---------- Bärchen antippen = diese Seite jetzt (neu) lesen ---------- */
  el.maskottchen.addEventListener('click', () => {
    if (['schaut', 'zurueck'].includes(app.zustand) && !app.pausiert && !app.pruefen && Kamera.video.videoWidth) {
      Ton.freischalten();
      setzeZustand('denkt');
      schaerfstesBild().then(bild => seitePruefen(bild, true));
    }
  });

  /* ---------- Diagnose-Zeile (für den Test, im Elternbereich abschaltbar) ---------- */
  const diagnoseEl = document.getElementById('diagnose');
  setInterval(() => {
    if (!einstellungen.diagnose) { diagnoseEl.hidden = true; return; }
    diagnoseEl.hidden = false;
    const z = erkenner.zustand === 'bewegung' ? 'wartet auf Ruhe' : 'wartet auf Umblättern';
    diagnoseEl.textContent =
      `${app.zustand}${app.pruefen ? ' (prüft)' : ''} | ${z} | Satz ${app.position + 1}${app.fertig ? ' fertig' : ''} | ` +
      `Bewegung ${app.letzterDiff.toFixed(1)} ` +
      `(Grund ${erkenner.grund.toFixed(0)}, Ruhe < ${erkenner.effRuhe.toFixed(0)}, Blättern > ${erkenner.effBewegung.toFixed(0)}) | ` +
      `Texterkennung: ${Texterkennung.status} | Ton: ${Ton.ctx ? Ton.ctx.state : 'aus'}${Ton.meldung ? ' – ' + Ton.meldung : ''} | Stimme: ${Vorleser.stimme === Vorleser.handy ? 'Handy' : Vorleser.stimme === Vorleser.eigen ? 'eigene – ' + Vorleser.eigen.status : Vorleser.stimme === Vorleser.oma ? 'Oma – ' + Vorleser.oma.status : 'Kerstin – ' + Vorleser.piper.status}` +
      (app.ergebnis ? ` | Letzter Blick: ${app.ergebnis}` : '') +
      (app.fehler ? ` | FEHLER: ${app.fehler}` : '');
  }, 500);

  /* ---------- Knöpfe für das Kind ---------- */
  el.pause.addEventListener('click', () => {
    Ton.freischalten();
    app.pausiert = !app.pausiert;
    el.pause.classList.toggle('pausiert', app.pausiert);
    if (app.pausiert) {
      Vorleser.stopp();
      setzeZustand('pause');
    } else {
      // Weiter: nachsehen, was jetzt im Buch liegt (gleiche Seite → an der Stelle weiterlesen)
      setzeZustand('schaut');
      schaerfstesBild().then(bild => seitePruefen(bild));
    }
  });

  el.nochmal.addEventListener('click', () => {
    Ton.freischalten();
    if (!app.seite) {
      blase('📖 ?');
      Vorleser.stimme.sprich('Ich habe noch keine Seite gelesen. Halte mich über das Buch.');
      return;
    }
    if (app.pausiert) {
      app.pausiert = false;
      el.pause.classList.remove('pausiert');
    }
    app.fertig = false;
    app.position = 0;
    seiteLesen(0);
  });

  /* ---------- Elternbereich: lange drücken + Rechenaufgabe ---------- */
  let druckTimer = null;
  let loesung = 0;
  const druckStart = (e) => {
    e.preventDefault();
    el.ecke.classList.add('drueckt');
    druckTimer = setTimeout(() => {
      el.ecke.classList.remove('drueckt');
      // Mal- oder Geteilt-Aufgabe (für Vorschulkinder zu schwer, für Eltern leicht)
      const a = 2 + Math.floor(Math.random() * 4);   // 2–5: kleines Einmaleins
      const b = 2 + Math.floor(Math.random() * 4);
      if (Math.random() < 0.5) {
        loesung = a * b;
        el.aufgabe.textContent = `${a} × ${b} = ?`;
      } else {
        loesung = a;
        el.aufgabe.textContent = `${a * b} : ${b} = ?`;
      }
      el.antwort.value = '';
      el.tor.hidden = false;
      el.antwort.focus();
    }, 2000);
  };
  const druckEnde = () => { clearTimeout(druckTimer); el.ecke.classList.remove('drueckt'); };
  el.ecke.addEventListener('touchstart', druckStart, { passive: false });
  el.ecke.addEventListener('mousedown', druckStart);
  ['touchend', 'touchcancel', 'mouseup', 'mouseleave'].forEach(t => el.ecke.addEventListener(t, druckEnde));

  el.torAbbrechen.addEventListener('click', () => { el.tor.hidden = true; });
  const torPruefen = () => {
    if (Number(el.antwort.value) === loesung) {
      el.tor.hidden = true;
      elternOeffnen();
    } else {
      el.antwort.value = '';
      el.antwort.placeholder = 'nochmal';
    }
  };
  el.torOk.addEventListener('click', torPruefen);
  el.antwort.addEventListener('keydown', (e) => { if (e.key === 'Enter') torPruefen(); });

  async function elternOeffnen() {
    app.elternOffen = true;
    el.tempo.value = einstellungen.tempo;
    el.tempoWert.textContent = `${Number(einstellungen.tempo).toFixed(2)}×`;
    el.empf.value = einstellungen.empfindlichkeit;
    el.empfWert.textContent = einstellungen.empfindlichkeit;
    el.schwelleWert.textContent = erkenner.bewegung.toFixed(0);
    el.vorschau.checked = einstellungen.vorschau;
    el.diagnoseWahl.checked = einstellungen.diagnose;
    el.leserWahl.value = einstellungen.leser;
    el.buchartWahl.value = einstellungen.buchart;
    stimmeUIAktualisieren();
    omaKontingentZeigen();
    stimmenListeFuellen();
    el.letzterText.textContent = app.letzteSeite ? `Zuletzt erkannt: ${app.letzteSeite.text}` : '';
    try {
      const monat = Logik.monatsSchluessel();
      el.seitenZahl.textContent = await Speicher.seitenImMonat(monat);
      el.monatName.textContent = `(${monat}, Basis ${Logik.ABO_GRENZEN.basis} / Plus ${Logik.ABO_GRENZEN.plus})`;
      el.cacheZahl.textContent = await Speicher.anzahl();
    } catch (e) { /* IndexedDB nicht verfügbar */ }
    el.eltern.hidden = false;
  }

  function stimmenListeFuellen() {
    el.stimmeWahl.innerHTML = '';
    [
      ['piper:0', 'Kerstin – ohne Internet (Sparstimme)'],
      ['handy', 'Handy-Stimme (Notlösung)'],
    ].forEach(([wert, name]) => el.stimmeWahl.add(new Option(name, wert)));
    el.stimmeWahl.add(new Option('Oma – Erzählstimme (Standard)', 'oma'), 0);
    if (einstellungen.eigeneStimme) el.stimmeWahl.add(new Option('Eigene Stimme', 'eigen'), 1);
    el.stimmeWahl.value = einstellungen.stimme;
    el.stimmeWahl.value = einstellungen.stimme;
  }

  const speichern = () => Einstellungen.speichern(einstellungen);

  el.tempo.addEventListener('input', () => {
    einstellungen.tempo = Number(el.tempo.value);
    Vorleser.piper.tempo = Vorleser.handy.tempo = einstellungen.tempo;
    el.tempoWert.textContent = `${einstellungen.tempo.toFixed(2)}×`;
    speichern();
  });
  el.stimmeWahl.addEventListener('change', () => {
    einstellungen.stimme = el.stimmeWahl.value;
    einstellungen.stimmeGewaehlt = true;
    Vorleser.waehle(einstellungen.stimme, einstellungen.tempo);
    speichern();
  });
  el.stimmeTesten.addEventListener('click', () => {
    Ton.freischalten();
    Vorleser.stimme.sprich('Es war einmal ein kleiner Fuchs, der wollte die Welt entdecken.');
  });
  el.empf.addEventListener('input', () => {
    einstellungen.empfindlichkeit = Number(el.empf.value);
    erkenner.setzeSchwellen(Logik.schwellenAusEmpfindlichkeit(einstellungen.empfindlichkeit));
    el.empfWert.textContent = einstellungen.empfindlichkeit;
    el.schwelleWert.textContent = erkenner.bewegung.toFixed(0);
    speichern();
  });
  const vorschauAnwenden = () => Kamera.video.classList.toggle('versteckt', !einstellungen.vorschau);
  el.vorschau.addEventListener('change', () => {
    einstellungen.vorschau = el.vorschau.checked;
    vorschauAnwenden();
    speichern();
  });
  vorschauAnwenden();
  el.diagnoseWahl.addEventListener('change', () => { einstellungen.diagnose = el.diagnoseWahl.checked; speichern(); });
  el.leserWahl.addEventListener('change', () => { einstellungen.leser = el.leserWahl.value; einstellungen.leserGewaehlt = true; speichern(); });
  el.buchartWahl.addEventListener('change', () => {
    einstellungen.buchart = el.buchartWahl.value;
    app.comicModus = einstellungen.buchart === 'comic';
    speichern();
  });

  // "Cache leeren" mit zweitem Tipp zur Bestätigung (keine Browser-Dialoge)
  let leerenBestaetigen = false;
  el.cacheLeeren.addEventListener('click', async () => {
    if (!leerenBestaetigen) {
      leerenBestaetigen = true;
      el.cacheLeeren.textContent = 'Wirklich leeren?';
      setTimeout(() => { leerenBestaetigen = false; el.cacheLeeren.textContent = 'Cache leeren'; }, 4000);
      return;
    }
    leerenBestaetigen = false;
    try { await Speicher.leeren(); } catch (e) { /* egal */ }
    Aufnahmen.leeren();
    AudioSpeicher.leeren();
    app.gelesen = [];
    app.letzteSeite = null;
    el.cacheZahl.textContent = '0';
    el.cacheLeeren.textContent = 'Geleert ✓';
  });

  // Testbild: OCR + Vorlesen ohne Kamera (z. B. am Mac)
  el.testbild.addEventListener('change', async () => {
    const datei = el.testbild.files[0];
    if (!datei) return;
    const bild = await createImageBitmap(datei);
    const c = document.createElement('canvas');
    const massstab = Math.min(1, 3000 / Math.max(bild.width, bild.height));   // wie die Kamera, Comics brauchen viele Pixel
    c.width = Math.round(bild.width * massstab);
    c.height = Math.round(bild.height * massstab);
    c.getContext('2d').drawImage(bild, 0, 0, c.width, c.height);
    bild.close?.();
    el.testbild.value = '';
    el.letzterText.textContent = 'Lese Testbild …';
    el.buehne.classList.remove('start');
    el.steuerung.hidden = false;
    elternSchliessen();
    app.pausiert = false;
    app.letzteSeite = null;   // Testbild immer vorlesen
    await seiteVerarbeiten(c);
  });

  /* ---------- Oma-Stimme: Kontingent anzeigen, nachkaufen ---------- */
  const omaUI = { text: $('omaKontingent'), kaufen: $('omaNachkaufen') };
  async function omaKontingentZeigen() {
    try {
      const r = await fetch(`${KI_BASIS}/kontingent`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ geraet: geraeteKennung() }),
      });
      const k = await r.json();
      if (!r.ok) throw new Error(k.fehler);
      const seiten = (z) => Math.floor(z / 500);   // grob 500 Zeichen pro Bilderbuchseite
      omaUI.text.textContent = !k.oma ? 'Oma-Stimme wird gerade eingerichtet – bis dahin liest Kerstin.'
        : k.rest > 0 ? `Noch ca. ${seiten(k.rest)} Seiten mit der Oma-Stimme (diesen Monat ${seiten(Math.max(0, k.frei - k.verbraucht))} inklusive` + (k.guthaben ? `, ${seiten(k.guthaben)} nachgekauft)` : ')')
        : 'Oma-Stimme für diesen Monat aufgebraucht – jetzt liest Kerstin. Nachkaufen?';
    } catch (e) {
      omaUI.text.textContent = 'Kontingent gerade nicht abrufbar (' + (e.message || e) + ').';
    }
  }
  omaUI.kaufen.addEventListener('click', async () => {
    omaUI.kaufen.disabled = true;
    try {
      const r = await fetch(`${KI_BASIS}/nachkaufen`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ geraet: geraeteKennung() }),
      });
      const j = await r.json();
      if (!r.ok) throw new Error(j.fehler);
      if (einstellungen.stimme === 'oma') Vorleser.waehle('oma', einstellungen.tempo);   // zurück zur Oma
      Vorleser.oma.status = 'bereit';
      await omaKontingentZeigen();
    } catch (e) {
      omaUI.text.textContent = 'Nachkauf fehlgeschlagen: ' + (e.message || e);
    } finally {
      omaUI.kaufen.disabled = false;
    }
  });
  window.addEventListener('oma-leer', () => {
    // Für den Rest der Sitzung Kerstin fröhlich, damit nicht jede Seite erneut scheitert
    Vorleser.waehle('piper:0', einstellungen.tempo);
    if (app.elternOffen) omaKontingentZeigen();
  });

  /* ---------- Eigene Stimme aufnehmen ---------- */
  const stimmeUI = {
    box: $('eigeneStimmeBox'), status: $('eigeneStimmeStatus'), einverstanden: $('stimmeEinverstanden'),
    knopf: $('aufnahmeKnopf'), zeit: $('aufnahmeZeit'), loeschen: $('stimmeLoeschen'),
  };
  let rekorder = null, aufnahmeTeile = [], aufnahmeStart = 0, aufnahmeUhr = null, mikro = null;

  function stimmeUIAktualisieren(text) {
    const da = !!einstellungen.eigeneStimme;
    stimmeUI.status.textContent = text || (da ? '✓ Eigene Stimme ist eingerichtet (nur auf diesem Handy).' : 'Noch keine eigene Stimme.');
    stimmeUI.loeschen.hidden = !da;
    stimmeUI.knopf.textContent = rekorder ? 'Aufnahme beenden' : (da ? 'Neu aufnehmen' : 'Aufnahme starten');
  }

  stimmeUI.knopf.addEventListener('click', async () => {
    if (rekorder) {
      if (Date.now() - aufnahmeStart < 60000) { stimmeUIAktualisieren('Bitte mindestens 1 Minute lesen – weiter geht’s.'); return; }
      rekorder.stop();
      return;
    }
    if (!stimmeUI.einverstanden.checked) { stimmeUIAktualisieren('☝️ Bitte zuerst oben das Häkchen beim Einverständnis setzen.'); return; }
    stimmeUIAktualisieren('🎤 Mikrofon wird angefragt … bitte „Erlauben“ tippen.');
    const warnung = setTimeout(() => stimmeUIAktualisieren(
      '🎤 Keine Mikrofon-Freigabe? In Safari auf „aA“ → Website-Einstellungen → Mikrofon: Erlauben, dann neu laden.'), 8000);
    // iPhone: Im Modus "playback" (für Ton trotz Lautlos-Schalter) ist keine Aufnahme erlaubt → umschalten
    try { if (navigator.audioSession) navigator.audioSession.type = 'play-and-record'; } catch (e) { /* ältere Geräte */ }
    try {
      mikro = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (e) {
      try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e2) { /* egal */ }
      clearTimeout(warnung);
      stimmeUIAktualisieren('🎤 Mikrofon nicht erlaubt (' + (e.name || e) + '). In Safari: „aA“ → Website-Einstellungen → Mikrofon: Erlauben.');
      return;
    }
    clearTimeout(warnung);
    const typ = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm'].find(t => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
    rekorder = new MediaRecorder(mikro, typ ? { mimeType: typ } : undefined);
    aufnahmeTeile = [];
    rekorder.ondataavailable = (e) => { if (e.data.size) aufnahmeTeile.push(e.data); };
    rekorder.onstop = () => aufnahmeHochladen(typ);
    rekorder.start(1000);
    aufnahmeStart = Date.now();
    aufnahmeUhr = setInterval(() => {
      const s = Math.round((Date.now() - aufnahmeStart) / 1000);
      stimmeUI.zeit.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` + (s < 60 ? ' (mind. 1:00)' : ' ✓');
      if (s >= 150 && rekorder) rekorder.stop();   // nach 2,5 Minuten automatisch Schluss
    }, 500);
    stimmeUIAktualisieren('🔴 Aufnahme läuft – lies den Igel-Text ruhig und freundlich vor.');
    const lesetext = stimmeUI.box.querySelector('details');
    if (lesetext) lesetext.open = true;
  });

  async function aufnahmeHochladen(typ) {
    clearInterval(aufnahmeUhr);
    if (mikro) mikro.getTracks().forEach(t => t.stop());
    try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (e) { /* egal */ }
    rekorder = null;
    stimmeUI.zeit.textContent = '';
    stimmeUIAktualisieren('Stimme wird eingerichtet … (ca. 10–30 Sekunden)');
    try {
      const blob = new Blob(aufnahmeTeile, { type: typ || 'audio/mp4' });
      aufnahmeTeile = [];
      const form = new FormData();
      form.append('aufnahme', blob, /webm/.test(typ) ? 'aufnahme.webm' : 'aufnahme.m4a');
      form.append('geraet', geraeteKennung());
      form.append('einverstanden', '1');
      const r = await fetch(`${KI_BASIS}/stimme`, { method: 'POST', body: form });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.fehler + (j.text ? ` (${j.text})` : ''));
      // alte Stimme (falls vorhanden) bei ElevenLabs entfernen
      if (einstellungen.eigeneStimme) stimmeEntfernen(einstellungen.eigeneStimme).catch(() => {});
      einstellungen.eigeneStimme = { stimme: j.stimme, schein: j.schein };
      einstellungen.stimme = 'eigen';
      Vorleser.eigen.daten = einstellungen.eigeneStimme;
      Vorleser.waehle('eigen', einstellungen.tempo);
      speichern();
      AudioSpeicher.leeren();
      stimmenListeFuellen();
      stimmeUIAktualisieren(j.pruefung ? 'Eingerichtet, ElevenLabs verlangt aber noch eine Prüfung.' : '✓ Fertig! Ab jetzt liest die App mit deiner Stimme.');
      Ton.freischalten();
      Vorleser.stimme.sprich('Hallo! So klinge ich jetzt. Ich freue mich aufs Vorlesen.');
    } catch (e) {
      stimmeUIAktualisieren('Das hat nicht geklappt: ' + (e.message || e));
    }
  }

  function stimmeEntfernen(daten) {
    return fetch(`${KI_BASIS}/stimme-loeschen`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...daten, geraet: geraeteKennung() }),
    });
  }

  let loeschenBestaetigen = false;
  stimmeUI.loeschen.addEventListener('click', async () => {
    if (!loeschenBestaetigen) {
      loeschenBestaetigen = true;
      stimmeUI.loeschen.textContent = 'Wirklich löschen?';
      setTimeout(() => { loeschenBestaetigen = false; stimmeUI.loeschen.textContent = 'Eigene Stimme löschen'; }, 4000);
      return;
    }
    loeschenBestaetigen = false;
    stimmeUI.loeschen.textContent = 'Eigene Stimme löschen';
    const daten = einstellungen.eigeneStimme;
    try { if (daten) await stimmeEntfernen(daten); } catch (e) { /* trotzdem lokal entfernen */ }
    einstellungen.eigeneStimme = null;
    if (einstellungen.stimme === 'eigen') einstellungen.stimme = 'piper:0';
    Vorleser.eigen.daten = null;
    Vorleser.waehle(einstellungen.stimme, einstellungen.tempo);
    speichern();
    AudioSpeicher.leeren();
    stimmenListeFuellen();
    stimmeUIAktualisieren('Eigene Stimme gelöscht – auf dem Handy und bei ElevenLabs.');
  });

  function elternSchliessen() {
    app.elternOffen = false;
    el.eltern.hidden = true;
  }
  el.elternZu.addEventListener('click', elternSchliessen);

  Speicher.aufraeumen(30).catch(() => {});

  /* ---------- Service Worker (Offline-Fähigkeit) ---------- */
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('service-worker.js').catch((e) => console.warn('Service Worker:', e));
    });
  }

  // Für Fehlersuche in der Konsole
  window.VorleseApp = { app, erkenner, Speicher, Vorleser, Texterkennung, Logik, seitePruefen, Ton, KiLeser, Aufnahmen };
}
