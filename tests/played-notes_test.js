// played-notes.js の確認。alphaTab が作る MIDI のノートオン (tick と音程) と、
// collectPlayedNotes が返す音符が一致することを、いくつかの楽譜で確かめる。
//
// 実行:  deno test -A tests/played-notes_test.js

import { collectPlayedNotes } from "../src/played-notes.js";
import { readTempoMap, ticksToSeconds } from "../src/midi-tempo.js";

const alphaTabPath = Deno.env.get("ALPHATAB");
const alphaTab = await import(alphaTabPath ?? "npm:@coderline/alphatab@1.9.0");

const root = new URL("../", import.meta.url).pathname;

// SMF のノートオン (打楽器の channel 10 は除く) を、先頭からの tick で返す
function readNoteOns(bytes) {
  const noteOns = [];
  let position = 8 +
    ((bytes[4] << 24) | (bytes[5] << 16) | (bytes[6] << 8) | bytes[7]);
  while (position + 8 <= bytes.length) {
    const trackEnd = position + 8 +
      ((bytes[position + 4] << 24) | (bytes[position + 5] << 16) |
        (bytes[position + 6] << 8) | bytes[position + 7]);
    let index = position + 8;
    let tick = 0;
    let running = 0;
    while (index < trackEnd) {
      let delta = 0;
      while (bytes[index] & 0x80) delta = delta * 128 + (bytes[index++] & 0x7f);
      delta = delta * 128 + bytes[index++];
      tick += delta;
      const status = bytes[index];
      if (status === 0xff || status === 0xf0 || status === 0xf7) {
        let next = index + (status === 0xff ? 2 : 1);
        let length = 0;
        while (bytes[next] & 0x80) {
          length = length * 128 + (bytes[next++] & 0x7f);
        }
        length = length * 128 + bytes[next++];
        index = next + length;
        continue;
      }
      if (status & 0x80) {
        running = status;
        index++;
      }
      const type = running & 0xf0;
      const channel = running & 0x0f;
      if (type === 0x90 && bytes[index + 1] > 0 && channel !== 9) {
        noteOns.push({ tick, key: bytes[index] });
      }
      index += type === 0xc0 || type === 0xd0 ? 1 : 2;
    }
    position = trackEnd;
  }
  return noteOns;
}

function loadScore(source, settings) {
  if (typeof source === "string") {
    const importer = new alphaTab.importer.AlphaTexImporter();
    importer.initFromString(source, settings);
    return importer.readScore();
  }
  return alphaTab.importer.ScoreLoader.loadScoreFromBytes(source, settings);
}

// excluded: MIDI にはあるが、採点の対象にしないので一覧に入らない音の数 (装飾音符・デッド音)
function check(name, source, expectations = {}) {
  Deno.test(name, () => {
    const settings = new alphaTab.Settings();
    const score = loadScore(source, settings);
    const midiFile = new alphaTab.midi.MidiFile();
    midiFile.format = alphaTab.midi.MidiFileFormat.SingleTrackMultiChannel;
    const handler = new alphaTab.midi.AlphaSynthMidiFileHandler(midiFile, true);
    const generator = new alphaTab.midi.MidiFileGenerator(
      score,
      settings,
      handler,
    );
    generator.generate();
    const bytes = midiFile.toBinary();
    const tempoMap = readTempoMap(bytes);
    const played = collectPlayedNotes({
      score,
      tickLookup: generator.tickLookup,
      tickShift: handler.tickShift,
      toSeconds: (tick) => ticksToSeconds(tick, tempoMap),
      graceTypeNone: alphaTab.model.GraceType.None,
    });

    const counts = new Map();
    const noteOns = readNoteOns(bytes);
    for (let i = 0; i < noteOns.length; i++) {
      const key = `${noteOns[i].tick}|${noteOns[i].key}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    let notInMidi = 0;
    let sorted = true;
    for (let i = 0; i < played.length; i++) {
      const key = `${played[i].tick}|${played[i].pitch}`;
      const count = counts.get(key) ?? 0;
      if (count > 0) counts.set(key, count - 1);
      else notInMidi++;
      if (i > 0 && played[i - 1].sec > played[i].sec) sorted = false;
    }
    let midiNotInPlayed = 0;
    for (const count of counts.values()) midiNotInPlayed += count;

    const errors = [];
    if (notInMidi !== 0) errors.push(`MIDI にない音符 ${notInMidi} 個`);
    if (midiNotInPlayed !== (expectations.excluded ?? 0)) {
      errors.push(
        `一覧にない MIDI のノートオン ${midiNotInPlayed} 個 (除外する音は ${
          expectations.excluded ?? 0
        } 個のはず)`,
      );
    }
    if (!sorted) errors.push("sec の昇順になっていない");
    if (
      expectations.notes !== undefined && played.length !== expectations.notes
    ) {
      errors.push(`音符数 ${played.length} (期待 ${expectations.notes})`);
    }
    const playedBars = generator.tickLookup.masterBars.length;
    if (
      expectations.playedBars !== undefined &&
      playedBars !== expectations.playedBars
    ) {
      errors.push(
        `演奏される小節 ${playedBars} (期待 ${expectations.playedBars})`,
      );
    }
    const lastPass = played.reduce((max, n) => Math.max(max, n.pass), 0);
    if (expectations.passes !== undefined && lastPass !== expectations.passes) {
      errors.push(`最大の pass ${lastPass} (期待 ${expectations.passes})`);
    }
    if (errors.length > 0) throw new Error(errors.join("\n"));
  });
}

const header =
  '\\title "t"\n\\tempo 100\n.\n\\track "P"\n\\staff {score}\n\\ts 4 4\n';

// 実際の楽譜
check(
  "auld_lang_syne.musicxml",
  new Uint8Array(
    Deno.readFileSync(`${root}src/musicxml/auld_lang_syne.musicxml`),
  ),
  { notes: 110 },
);
for (
  const file of [...Deno.readDirSync(`${root}tests`)].map((entry) => entry.name)
    .sort()
) {
  if (!file.endsWith(".alphatex")) continue;
  check(file, Deno.readTextFileSync(`${root}tests/${file}`));
}

// 作った楽譜
check(
  "repeat (小節 1-3 を 2 回)",
  `${header}\\ro 3.3.4 4.3.4 5.3.4 6.3.4 | 3.2.2 4.2.2 | \\rc 2 8.3.4 9.3.4 10.3.4 11.3.4 |`,
  {
    notes: 20,
    playedBars: 6,
    passes: 2,
  },
);
check(
  "1番かっこ・2番かっこ",
  `${header}\\ro 3.3.1 | \\ae 1 5.3.1 \\rc 2 | \\ae 2 7.3.1 | 8.3.1 |`,
);
check(
  "2 声部",
  `${header}5.1.2 5.1.2 | 5.2.1 |\n\\voice\n3.3.1 | 0.4.2 0.4.2 |`,
  { notes: 6 },
);
check(
  "タイ (タイの先は数えない)",
  `${header}3.3.2 -.3.2 5.3.2 5.3.2 | 3.3.1 |`,
  { notes: 4 },
);
check(
  "和音・休符・デッド音 (デッド音は一覧に入れない)",
  `${header}(3.3 2.2).4 r.4 x.3.4 5.3.4 | 3.3.1 |`,
  {
    excluded: 1,
    notes: 4,
  },
);
check(
  "装飾音符 (一覧に入れない)",
  `${header}2.3.4{gr} 3.3.4 5.3.4 6.3.4 7.3.4 | 3.3.1 |`,
  {
    excluded: 1,
    notes: 5,
  },
);
check(
  "テンポ変化",
  `${header}3.3.4 4.3.4 5.3.4 6.3.4 | \\tempo 60 3.3.4 4.3.4 5.3.4 6.3.4 | \\tempo 180 3.3.1 |`,
  {
    notes: 9,
  },
);
check(
  "2 つの Track",
  `${header}3.3.1 | 4.3.1 |\n\\track "Q"\n\\staff {score}\n5.3.1 | 6.3.1 |`,
  { notes: 4 },
);
