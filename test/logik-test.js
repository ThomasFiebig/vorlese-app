// Tests der reinen Logik – Aufruf: node test/logik-test.js
'use strict';
const assert = require('assert');
const L = require('../app.js');

let ok = 0;
function test(name, fn) {
  try { fn(); ok++; console.log('✓', name); }
  catch (e) { console.error('✗', name, '\n ', e.message); process.exitCode = 1; }
}

/** Spielt eine Folge von Differenzwerten (alle 250 ms) durch und liefert die Aufnahme-Zeitpunkte. */
function abspielen(erkenner, werte, schritt = 250) {
  const treffer = [];
  werte.forEach((d, i) => { if (erkenner.schritt(d, i * schritt) === 'aufnehmen') treffer.push(i); });
  return treffer;
}
const wiederhole = (wert, n) => Array(n).fill(wert);

test('Graustufen und Bilddifferenz', () => {
  const grau = L.zuGrau(new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255]));
  assert.deepStrictEqual(Array.from(grau), [255, 0]);
  assert.strictEqual(L.bildDifferenz(new Uint8Array([10, 20]), new Uint8Array([20, 0])), 15);
  assert.strictEqual(L.bildDifferenz(null, new Uint8Array([1])), 0);
});

test('Schwellen aus Empfindlichkeit', () => {
  assert.deepStrictEqual(L.schwellenAusEmpfindlichkeit(5).bewegung, 20);
  assert.ok(L.schwellenAusEmpfindlichkeit(10).bewegung < L.schwellenAusEmpfindlichkeit(1).bewegung);
  assert.strictEqual(L.schwellenAusEmpfindlichkeit(99).bewegung, 10); // begrenzt
});

test('Erste Seite wird nach Ruhe gelesen', () => {
  const e = new L.UmblaetterErkenner({ bewegung: 20, ruhe: 6, ruheMs: 1300 });
  const t = abspielen(e, wiederhole(1, 12));
  assert.deepStrictEqual(t, [6]); // 6 × 250 ms = 1500 ms ≥ 1300 ms
});

test('Umblättern: Bewegung, dann Ruhe → genau eine Aufnahme', () => {
  const e = new L.UmblaetterErkenner({ bewegung: 20, ruhe: 6, ruheMs: 1300 });
  e.zuruecksetzen(false);
  const folge = [...wiederhole(1, 8), 30, 40, 35, 25, 10, ...wiederhole(2, 12)];
  const t = abspielen(e, folge);
  assert.strictEqual(t.length, 1);
  assert.strictEqual(t[0], 12 + 6 - 1 + 1); // letzte Bewegung bei Index 12 (Wert 10 > Ruhe), +6 Bilder Ruhe
});

test('Einzelner Ausreißer löst nichts aus', () => {
  const e = new L.UmblaetterErkenner({ bewegung: 20, ruhe: 6, ruheMs: 1300 });
  e.zuruecksetzen(false);
  const t = abspielen(e, [...wiederhole(1, 5), 50, ...wiederhole(1, 20)]);
  assert.deepStrictEqual(t, []);
});

test('Leichtes Wackeln während der Ruhe verlängert die Wartezeit', () => {
  const e = new L.UmblaetterErkenner({ bewegung: 20, ruhe: 6, ruheMs: 1300 });
  e.zuruecksetzen(false);
  const folge = [30, 30, 2, 2, 2, 8, 2, 2, 2, 2, 2, 2, 2];
  const t = abspielen(e, folge);
  assert.deepStrictEqual(t, [11]); // Wackeln bei Index 5 → Aufnahme erst bei 5 + 6
});

test('Zwei Umblätter-Vorgänge → zwei Aufnahmen', () => {
  const e = new L.UmblaetterErkenner({ bewegung: 20, ruhe: 6, ruheMs: 1000 });
  e.zuruecksetzen(false);
  const runde = [30, 30, ...wiederhole(1, 6)];
  assert.strictEqual(abspielen(e, [...runde, ...runde]).length, 2);
});

test('Handy in der Hand: Wackeln löst nichts aus, echtes Umblättern schon', () => {
  const e = new L.UmblaetterErkenner({ bewegung: 20, ruhe: 10, ruheMs: 1300 });
  const wackeln = (n) => Array.from({ length: n }, (_, i) => 18 + (i * 7) % 9); // 18–26
  // Start: erste Seite trotz Wackeln lesen
  const start = abspielen(e, wackeln(24));
  assert.strictEqual(start.length, 1, 'erste Seite nicht gelesen');
  // danach: nur Wackeln → nichts
  e.zuruecksetzen(false);
  const t0 = 1000;
  wackeln(40).forEach((d, i) => assert.strictEqual(e.schritt(d, (t0 + i) * 250), null, 'Wackeln hat ausgelöst'));
  // Umblättern (starke Bewegung), dann wieder nur Wackeln → genau eine Aufnahme
  let treffer = 0;
  [80, 95, 70, 60, ...wackeln(12)].forEach((d, i) => { if (e.schritt(d, (t0 + 40 + i) * 250) === 'aufnehmen') treffer++; });
  assert.strictEqual(treffer, 1);
});

test('Textaufbereitung: Trennung, Zeilen, Müll', () => {
  const t = L.textAufbereiten('Der kleine Hase hop-\npelte über die\nWiese. | ~ ;; ,,\n  Dann schlief er ein .');
  assert.strictEqual(t, 'Der kleine Hase hoppelte über die Wiese. Dann schlief er ein.');
});

test('Textaufbereitung: Zeilen mit niedriger Konfidenz werden verworfen', () => {
  const t = L.textAufbereiten({ lines: [
    { text: 'Es war einmal ein Bär.\n', confidence: 91 },
    { text: 'xK7r ii;l\n', confidence: 22 },
  ] });
  assert.strictEqual(t, 'Es war einmal ein Bär.');
});

test('Textaufbereitung: einzelne unsichere Wörter fallen weg, nicht die ganze Zeile', () => {
  const t = L.textAufbereiten({ lines: [
    { text: 'Die kleine Spinne freute sich\n', confidence: 45, words: [
      { text: 'Die', confidence: 90 }, { text: 'kleine', confidence: 88 }, { text: 'Spinne', confidence: 60 },
      { text: 'freute', confidence: 85 }, { text: 'sich', confidence: 92 }, { text: '~x', confidence: 10 } ] },
  ] });
  assert.strictEqual(t, 'Die kleine Spinne freute sich');
});

test('Genug Text vs. Bildseite', () => {
  assert.ok(L.hatGenugText('Es war einmal ein Bär.'));
  assert.ok(!L.hatGenugText(''));
  assert.ok(!L.hatGenugText('a i 1 ll'));
  assert.ok(!L.hatGenugText('Wi xx3k 9k2 ;l k4'));
});

test('Hash: gleich bei kleinen Schreibvarianten, verschieden bei anderem Text', () => {
  assert.strictEqual(L.hashText('Der Bär schläft.'), L.hashText('der  bär  schläft'));
  assert.notStrictEqual(L.hashText('Der Bär schläft.'), L.hashText('Der Fuchs lacht.'));
  assert.match(L.hashText('x'), /^[0-9a-f]{8}$/);
});

test('Ähnlichkeit erkennt dieselbe Seite trotz Erkennungsfehlern', () => {
  const a = 'Der kleine Hase hoppelte über die grüne Wiese und suchte Möhren für seine Familie.';
  const b = 'Der kleine Hase hoppelte uber die grüne Wiese und suchte Möhren fur seine Familie';
  const c = 'Am Abend kam der Mond und alle Tiere gingen schlafen.';
  assert.ok(L.aehnlichkeit(a, b) >= 0.7, `a~b = ${L.aehnlichkeit(a, b)}`);
  assert.ok(L.aehnlichkeit(a, c) < 0.2, `a~c = ${L.aehnlichkeit(a, c)}`);
  assert.strictEqual(L.aehnlichkeit('', a), 0);
});

test('Text in Stücke teilen', () => {
  const s = L.inStueckeTeilen('Hallo! Wie geht es dir? Gut.');
  assert.deepStrictEqual(s, ['Hallo!', 'Wie geht es dir?', 'Gut.']);
  const lang = L.inStueckeTeilen(('Wort '.repeat(100)).trim(), 60);
  assert.ok(lang.every(x => x.length <= 61), 'Stücke zu lang');
  assert.strictEqual(lang.join(' ').split(' ').length, 100);
  assert.deepStrictEqual(L.inStueckeTeilen('ohne Punkt am Ende'), ['ohne Punkt am Ende']);
});

test('Schärfe: scharfes Muster > verwaschenes Muster > Fläche', () => {
  const b = 40, h = 40;
  const scharf = new Uint8Array(b * h), weich = new Uint8Array(b * h), flach = new Uint8Array(b * h).fill(128);
  for (let y = 0; y < h; y++) for (let x = 0; x < b; x++) {
    scharf[y * b + x] = ((x >> 2) + (y >> 2)) % 2 ? 255 : 0;                       // harte Kanten
    weich[y * b + x] = 128 + 60 * Math.sin(x / 3) * Math.sin(y / 3);               // weiche Übergänge
  }
  assert.ok(L.schaerfe(scharf, b, h) > L.schaerfe(weich, b, h));
  assert.ok(L.schaerfe(weich, b, h) > L.schaerfe(flach, b, h));
  assert.strictEqual(L.schaerfe(flach, b, h), 0);
});

test('Seitenentscheidung: zu früh umgeblättert, zurück, weiter', () => {
  const A = { text: 'Der kleine Hase hoppelte über die grüne Wiese und suchte Möhren für seine Familie.' };
  const aWieder = 'Der kleine Hase hoppelte uber die grüne Wiese und suchte Möhren fur seine Familie';
  const B = 'Am Abend kam der Mond und alle Tiere gingen langsam schlafen.';
  const E = L.seitenEntscheidung;
  assert.strictEqual(E({ text: B, seite: null, fertig: true }), 'neueSeite');                 // erste Seite
  assert.strictEqual(E({ text: '', seite: A, fertig: false }), 'leer');                       // Bildseite / Hand
  assert.strictEqual(E({ text: aWieder, seite: A, fertig: false }), 'gleicheSeite');          // Hand bewegt, nicht geblättert
  assert.strictEqual(E({ text: B, seite: A, fertig: false }), 'zuFrueh');                     // zu früh umgeblättert
  assert.strictEqual(E({ text: B, seite: A, fertig: false, zurueck: true, zurueckSeitMs: 5000 }), 'zuFrueh');
  assert.strictEqual(E({ text: aWieder, seite: A, fertig: false, zurueck: true }), 'zurueckGeblaettert');
  assert.strictEqual(E({ text: B, seite: A, fertig: false, zurueck: true, zurueckSeitMs: 25000 }), 'neueSeite'); // Geduld zu Ende
  assert.strictEqual(E({ text: B, seite: A, fertig: true }), 'neueSeite');                    // ordentlich umgeblättert
});

test('Fingerabdruck und Hamming-Abstand', () => {
  const a = new Uint8Array(72).map((_, i) => (i * 37) % 256);
  const b = Uint8Array.from(a); b[3] = 255 - b[3];          // ein Pixel anders
  const c = new Uint8Array(72).map((_, i) => (i * 91 + 13) % 256);
  const fa = L.fingerabdruck(a), fb = L.fingerabdruck(b), fc = L.fingerabdruck(c);
  assert.match(fa, /^[0-9a-f]{16}$/);
  assert.strictEqual(L.hamming(fa, fa), 0);
  assert.ok(L.hamming(fa, fb) <= 2);
  assert.ok(L.hamming(fa, fc) > 10);
});

test('KI-Antwort → Seitentexte', () => {
  const t = L.kiTexte({ seiten: [
    { position: 'links', art: 'bild', abschnitte: [] },
    { position: 'rechts', art: 'comic', abschnitte: [{ sprecher: 'Tick', text: 'Onkel Donald' }, { sprecher: '', text: 'Am nächsten Morgen …' }] },
  ] });
  assert.deepStrictEqual(t, ['Onkel Donald. Am nächsten Morgen …']);
  assert.deepStrictEqual(L.kiTexte({ seiten: [], hinweis: 'unscharf' }), []);
});

test('KI-Entscheidung: Doppelseite, links schon gelesen → nur rechts', () => {
  const L1 = 'Die kleine Spinne freute sich sehr auf ihren Geburtstag am nächsten Tag.';
  const R1 = 'Am nächsten Morgen sind es die ersten Sonnenstrahlen, die die kleine Spinne wach kitzeln.';
  const L2 = 'Am Abend kam der Mond über den Berg und alle Tiere schliefen.';
  const E = L.kiEntscheidung;
  // erste Doppelseite komplett neu → beide Seiten
  assert.deepStrictEqual(E({ texte: [L1, R1], seite: null, fertig: true, gelesen: [] }), { entscheidung: 'neueSeite', teile: [L1, R1] });
  // links gelesen, fertig → nur rechts
  assert.deepStrictEqual(E({ texte: [L1, R1], seite: { text: L1, teile: [L1] }, fertig: true, gelesen: [L1] }), { entscheidung: 'neueSeite', teile: [R1] });
  // beide gelesen, liegt noch da → gleiche Seite
  assert.strictEqual(E({ texte: [L1, R1], seite: { text: R1, teile: [R1] }, fertig: true, gelesen: [L1, R1] }).entscheidung, 'gleicheSeite');
  // während des Lesens umgeblättert → zu früh
  assert.strictEqual(E({ texte: [L2], seite: { text: R1, teile: [R1] }, fertig: false, gelesen: [L1, R1] }).entscheidung, 'zuFrueh');
  // zurückgeblättert
  assert.strictEqual(E({ texte: [L1, R1], seite: { text: R1, teile: [R1] }, fertig: false, zurueck: true, gelesen: [L1, R1] }).entscheidung, 'zurueckGeblaettert');
  // fertig, Kind blättert zu einer früheren Seite zurück → nochmal vorlesen
  assert.deepStrictEqual(E({ texte: [L1, R1], seite: { text: L2, teile: [L2] }, fertig: true, gelesen: [L1, R1, L2] }), { entscheidung: 'neueSeite', teile: [L1, R1] });
  // nichts lesbar
  assert.strictEqual(E({ texte: [], seite: null, fertig: true }).entscheidung, 'leer');
});

test('Vortragsfassung: Seiten, Regie entfernen, Absatz-Stücke', () => {
  const s = L.kiSeiten({ seiten: [{ position: 'einzeln', art: 'text', abschnitte: [
    { sprecher: '', text: 'Es war einmal ein Igel', vortrag: '[softly] Es war einmal ein Igel…' },
    { sprecher: 'Bär', text: '»Hallo!«, brummt der Bär.', vortrag: '[in a deep, grumbly voice] »Hallo!«, brummt der Bär.' },
  ] }] });
  assert.strictEqual(s[0].text, 'Es war einmal ein Igel. »Hallo!«, brummt der Bär.');
  // Bilderbuch: alles liest die Erzählerin (Oma), auch wörtliche Rede
  assert.strictEqual(s[0].vortrag, '{{oma}} [softly] Es war einmal ein Igel…\n\n{{oma}} [in a deep, grumbly voice] »Hallo!«, brummt der Bär.');
  assert.strictEqual(L.ohneRegie(s[0].vortrag), 'Es war einmal ein Igel… »Hallo!«, brummt der Bär.');
  assert.deepStrictEqual(L.absatzStuecke('A eins.\n\nB zwei.'), ['A eins.', 'B zwei.']);
  const lang = L.absatzStuecke(('Ein Satz hier. ').repeat(120), 300);
  assert.ok(lang.length > 1 && lang.every(x => x.length <= 300));
  // ältere KI-Antwort ohne Vortrag → Wortlaut als Vortrag
  assert.strictEqual(L.kiSeiten({ seiten: [{ abschnitte: [{ text: 'Hallo' }] }] })[0].vortrag, '{{oma}} Hallo.');
  assert.deepStrictEqual(L.rolleAus('{{boesewicht}} Harhar!'), { rolle: 'boesewicht', text: 'Harhar!' });
  assert.strictEqual(L.ohneRegie('{{oma}} [softly] Hallo'), 'Hallo');
});

test('Comic: Figurenstimmen, Action-Erzähler, gleiche Stimme fürs ganze Buch', () => {
  const seite = (stimmeMoneysac) => ({ stil: 'action', seiten: [{ art: 'comic', abschnitte: [
    { sprecher: '', stimme: 'erzaehler', text: 'KRATSCH', vortrag: '[loudly] KRATSCH' },
    { sprecher: 'Dagobert', stimme: 'alter-grummel', text: 'Gut!', vortrag: '[grumpily] Gut!' },
    { sprecher: 'Moneysac', stimme: stimmeMoneysac, text: 'Harhar!', vortrag: 'Harhar!' },
  ] }] });
  let figuren = {};
  const a1 = seite('boesewicht');
  figuren = L.figurenAngleichen(a1, figuren);
  assert.deepStrictEqual(figuren, { Dagobert: 'alter-grummel#0', Moneysac: 'boesewicht#0' });
  assert.strictEqual(L.kiSeiten(a1, 2)[0].vortrag, '{{action-erzaehler#2}} [loudly] KRATSCH.\n\n{{alter-grummel#0}} [grumpily] Gut!\n\n{{boesewicht#0}} Harhar!');
  // nächste Seite: KI ordnet Moneysac anders zu → bekannte Rolle bleibt
  const a2 = seite('mann');
  figuren = L.figurenAngleichen(a2, figuren);
  assert.ok(L.kiSeiten(a2)[0].vortrag.includes('{{boesewicht#0}} Harhar!'));
  // zweiter Bösewicht im selben Buch → andere Variante
  const a3 = { stil: 'action', seiten: [{ art: 'comic', abschnitte: [{ sprecher: 'Panzerknacker', stimme: 'boesewicht', text: 'Her mit dem Geld!' }] }] };
  figuren = L.figurenAngleichen(a3, figuren);
  assert.strictEqual(figuren.Panzerknacker, 'boesewicht#1');
  assert.deepStrictEqual(L.rolleAus('{{boesewicht#1}} Hallo'), { rolle: 'boesewicht#1', text: 'Hallo' });
  // lange Absätze behalten beim Aufteilen ihre Rolle
  const teile = L.absatzStuecke('{{butler}} ' + 'Ein langer Satz des Butlers. '.repeat(40), 300);
  assert.ok(teile.length > 1 && teile.every(t => t.startsWith('{{butler}} ')));
});

test('Monatsschlüssel', () => {
  assert.strictEqual(L.monatsSchluessel(new Date(2026, 0, 5)), '2026-01');
  assert.strictEqual(L.monatsSchluessel(new Date(2026, 10, 30)), '2026-11');
});

test('Lautnummern: zerlegtes ç wird für kleine Modelle zusammengesetzt', () => {
  const tabelle = { _: [0], '^': [1], $: [2], c: [16], 'ç': [40], a: [14] };
  const zeile = { phonemes: ['a', 'c', '\u0327', '?'], phoneme_ids: [1, 0, 14, 0, 16, 0, 140, 0, 2] };
  assert.deepStrictEqual(L.lautNummern(zeile, tabelle), [1, 0, 14, 0, 40, 0, 2]);
  assert.deepStrictEqual(L.lautNummern({ phoneme_ids: [1, 0, 16, 140, 2] }, tabelle), [1, 0, 16, 2]);
});

console.log(`\n${ok} Tests bestanden${process.exitCode ? ', es gibt Fehler' : ''}.`);
