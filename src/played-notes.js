// 再生順 (リピート展開後) の音符の一覧を作る。DOM にも alphaTab の API にも依存しない純粋な関数。
// 採点など、楽譜の音符を「いつ・どの高さで鳴るか」で扱いたいアプリ (alphatab-trainer) が使う。
//
// 時刻は、alphaTab が作った MIDI (MidiFileGenerator) と同じ tick から求める。
//   tick = (その小節が演奏される位置) + beat.playbackStart + tickShift
// 「その小節が演奏される位置」は MidiTickLookup.masterBars (リピートで同じ小節が複数回並ぶ) の start。
// MIDI のノートオンと全音符が一致することは、付属の tests/played-notes.test.mjs で確かめている。

/**
 * @typedef {object} PlayedNote
 * @property {object} note alphaTab の Note (楽譜上の音符。リピートでは同じ Note が複数回出る)
 * @property {number} trackIndex Track の番号
 * @property {number} tick MIDI の tick (tickShift を含む)
 * @property {number} sec 鳴り始める時刻 (秒。テンポ 1.0 のとき)
 * @property {number} pitch MIDI ノート番号 (移調を含む)
 * @property {number} pass その小節が何回目に演奏されたか (1 から。リピートなしは常に 1)
 */

/**
 * @param {object} options
 * @param {object} options.score alphaTab の Score
 * @param {object} options.tickLookup MidiFileGenerator.tickLookup (MidiTickLookup)
 * @param {number} options.tickShift AlphaSynthMidiFileHandler.tickShift
 * @param {(tick: number) => number} options.toSeconds tick を秒 (テンポ 1.0) にする関数
 * @param {Set<number>} [options.trackIndexes] 対象の Track の番号。省略時は全 Track
 * @param {number} [options.transpose] 半音単位の移調 (演奏のずれ)。既定 0
 * @param {object} options.graceTypeNone alphaTab.model.GraceType.None
 * @returns {PlayedNote[]} sec の昇順
 */
export function collectPlayedNotes(options) {
  const {
    score,
    tickLookup,
    tickShift,
    toSeconds,
    trackIndexes,
    graceTypeNone,
  } = options;
  const transpose = options.transpose ?? 0;
  const result = [];
  if (!score || !tickLookup) return result;

  // 小節ごとに、何回目の演奏かを数える
  const passCounts = new Map();
  const masterBars = tickLookup.masterBars;
  for (let m = 0; m < masterBars.length; m++) {
    const lookup = masterBars[m];
    const barIndex = lookup.masterBar.index;
    const pass = (passCounts.get(barIndex) ?? 0) + 1;
    passCounts.set(barIndex, pass);

    for (let t = 0; t < score.tracks.length; t++) {
      const track = score.tracks[t];
      // 打楽器は音程がないので対象にしない
      if (track.isPercussion) continue;
      if (trackIndexes && !trackIndexes.has(track.index)) continue;

      for (let s = 0; s < track.staves.length; s++) {
        const bar = track.staves[s].bars[barIndex];
        if (!bar) continue;
        for (let v = 0; v < bar.voices.length; v++) {
          const beats = bar.voices[v].beats;
          for (let b = 0; b < beats.length; b++) {
            const beat = beats[b];
            if (beat.isRest || beat.isEmpty) continue;
            // 装飾音符は本音符の直前に置かれ、聞き分けにくいので採点しない
            if (beat.graceType !== graceTypeNone) continue;
            const tick = lookup.start + beat.playbackStart + tickShift;
            const sec = toSeconds(tick);
            const notes = beat.notes;
            for (let n = 0; n < notes.length; n++) {
              const note = notes[n];
              // タイで続く音と、音程のないデッド音は、新しく鳴らさない
              if (note.isTieDestination || note.isDead) continue;
              result.push({
                note,
                trackIndex: track.index,
                tick,
                sec,
                pitch: note.realValue + transpose,
                pass,
              });
            }
          }
        }
      }
    }
  }
  result.sort((a, b) => a.sec - b.sec);
  return result;
}
