import * as alphaTab from "https://cdn.jsdelivr.net/npm/@coderline/alphatab@1.9.0/dist/alphaTab.min.mjs";
import { Midy } from "https://cdn.jsdelivr.net/gh/marmooo/midy@0.7.7/dist/midy.wasm.js";
import { MIDIPlayer } from "https://cdn.jsdelivr.net/npm/@marmooo/midi-player@0.1.0/+esm";
import {
  Alert,
  Modal,
  Offcanvas,
} from "https://cdn.jsdelivr.net/npm/bootstrap@5.3.8/+esm";
import {
  strFromU8,
  unzipSync,
} from "https://cdn.jsdelivr.net/npm/fflate@0.8.4/+esm";
import { readTempoMap, ticksToSeconds } from "./midi-tempo.js";
import { collectPlayedNotes } from "./played-notes.js";

// ---- 外部のアプリ (alphatab-trainer など) から使うための公開 ----
// このファイルは、ページの本体として読むほか、別のアプリから import して使える。
// import するだけで画面の組み立て (boot) まで行うので、使う側のページには、このアプリと同じ DOM (id) を置く。
// 使い方は、末尾の `player` (今の状態) と `listPlayedNotes` (再生順の音符)、playerEvents (状態の変化) を参照。

/**
 * 状態の変化を知らせる。type と、いつ起きるか:
 * - "apiready": alphaTab の API (player.api) ができた
 * - "midyready": Midy と MIDIPlayer (player.midy / player.midiPlayer) ができた
 * - "midiloaded": 再生用の MIDI を (読み込み・移調で) 作り直した。音符の一覧を作り直すとき
 * - "tracks": 表示する Track の選択が変わった
 * - "rendered": 楽譜の描画が終わった (音符の位置が確定した)
 */
export const playerEvents = new EventTarget();
function emit(type) {
  playerEvents.dispatchEvent(new Event(type));
}

function toggleDarkMode() {
  const html = document.documentElement;
  const newTheme = html.getAttribute("data-bs-theme") === "dark"
    ? "light"
    : "dark";
  html.setAttribute("data-bs-theme", newTheme);
  localStorage.setItem("darkMode", newTheme);
}

// ?q=<楽譜のURL> が付いていれば、音源・描画ライブラリの初期化と並行して、先に取りに行く
const scoreUrl = new URLSearchParams(location.search).get("mxl");
let scoreRequest = null; // { url, promise }
if (scoreUrl) {
  let promise;
  try {
    promise = fetch(scoreUrl);
  } catch (err) {
    promise = Promise.reject(err);
  }
  promise.catch(() => {}); // 失敗は、開くときにまとめて知らせる
  scoreRequest = { url: scoreUrl, promise };
}

// alphaTab Player — application logic (shared by /, /en/, /ja/)
// 最初に開く曲は、ページごとに <body data-sample="..." data-sample-title="..."> で決める
// (日本語ページは蛍の光、英語ページは Auld Lang Syne)。パスは index.js と同じ場所が基準
const SAMPLE_URL = new URL(document.body.dataset.sample, import.meta.url);
const SAMPLE_TITLE = document.body.dataset.sampleTitle;

// 画面に出す文言は、多言語化のため HTML の <template id="messages"> に言語ごとに書いてある。
// {name} の部分は、msg() の引数で置き換える
function readMessages() {
  const template = document.querySelector("#messages");
  const elements = template.content.querySelectorAll("[data-key]");
  const messages = new Map();
  for (let i = 0; i < elements.length; i++) {
    messages.set(elements[i].dataset.key, elements[i].textContent);
  }
  return messages;
}
const MESSAGES = readMessages();

function msg(key, params = {}) {
  const text = MESSAGES.get(key);
  if (text === undefined) {
    console.error(`Missing message: ${key}`);
    return key;
  }
  return text.replace(
    /\{(\w+)\}/g,
    (match, name) => (name in params ? String(params[name]) : match),
  );
}

// DOM要素参照
const alphaTabContainer = document.querySelector("#alphaTab");
const playerRoot = document.querySelector("#player");
const alphaTabViewport = document.querySelector("#alphaTabViewport");
const viewportContainer = document.querySelector("#viewportContainer");

// UIボタン & コントロール
// PlaybackUIは #player の midi-player が担当 (旧ボタン DOM は無し)
const speedSelect = document.querySelector("#speedSelect");
const btnPrint = document.querySelector("#btnPrint");
const transposeSelect = document.querySelector("#transposeSelect");
const btnMute = document.querySelector("#btnMute");
const volumeIcon = document.querySelector("#volumeIcon");
const volumeSlider = document.querySelector("#volumeSlider");
const btnZoomOut = document.querySelector("#btnZoomOut");
const btnZoomIn = document.querySelector("#btnZoomIn");
const zoomLevelLabel = document.querySelector("#zoomLevel");
const btnLayoutPage = document.querySelector("#btnLayoutPage");
const btnLayoutHorizontal = document.querySelector("#btnLayoutHorizontal");
// ローディング
const loadingOverlay = document.querySelector("#loadingOverlay");
const loadingTitle = document.querySelector("#loadingTitle");
const loadingDetail = document.querySelector("#loadingDetail");
const loadingProgress = document.querySelector("#loadingProgress");

// 楽曲情報
const tracksLabel = document.querySelector("#tracksLabel");
const chkCursor = document.querySelector("#chkCursor");
const chkMeasure = document.querySelector("#chkMeasure");
const chkNotes = document.querySelector("#chkNotes");
const chkLyrics = document.querySelector("#chkLyrics");
const chkNoteNames = document.querySelector("#chkNoteNames");
const noteNameSystemSelect = document.querySelector("#noteNameSystem");
const lyricsLabel = document.querySelector("#lyricsLabel");
const trackList = document.querySelector("#trackList");
const btnShowAllTracks = document.querySelector("#btnShowAllTracks");
const staveProfileSelect = document.querySelector("#staveProfileSelect");

// ファイル入力
const fileInput = document.querySelector("#fileInput");

// 内部状態変数

let api = null;
let audioContext = null;
let midy = null;
let midiTempoMap = null; // createMidiBytes 後の tempo map (tick→秒)
let midiTickShift = 0; // createMidiBytes の tickShift (装飾音符で全体がずれる tick 数)
let midiTickLookup = null; // createMidiBytes の MidiTickLookup (リピート展開後の小節の並び)
let midiPlayer = null; // @marmooo/midi-player wrapper (optional UI); we bridge directly too

// ---- Midy bridge (from alphatab-midy.wip.js) ----
let bridging = false;
let seekPending = false;
let pendingStartMs = 0;
let positionMs = 0;
let frameId = 0;
let externalOutput = null;
let isStarting = false;
let suppressStopReset = false;
let metronomeBeats = [];
let midyReady = false;

function syncAlphaTab(action) {
  bridging = true;
  try {
    action();
  } finally {
    bridging = false;
  }
}

function createMidiBytes() {
  const midiFile = new alphaTab.midi.MidiFile();
  midiFile.format = alphaTab.midi.MidiFileFormat.SingleTrackMultiChannel;
  const handler = new alphaTab.midi.AlphaSynthMidiFileHandler(midiFile, true);
  const generator = new alphaTab.midi.MidiFileGenerator(
    api.score,
    api.settings,
    handler,
  );
  generator.generate();
  return {
    bytes: midiFile.toBinary(),
    tickShift: handler.tickShift,
    tickLookup: generator.tickLookup,
  };
}

// 1小節の拍の位置 (小節先頭からの全音符単位)。6/8・9/8・12/8 は付点4分を1拍。弱起は後ろから数える
function measureBeatPositions(duration, numerator, denominator) {
  const compound = numerator % 3 === 0 && numerator >= 6 && denominator >= 8;
  const beatLength = (compound ? 3 : 1) / denominator;
  const fullLength = numerator / denominator;
  const positions = [];
  if (duration >= fullLength - 1e-6) {
    for (let position = 0; position < duration - 1e-9; position += beatLength) {
      positions.push({ position, accent: position === 0 });
    }
  } else {
    const count = Math.floor(duration / beatLength + 1e-6);
    for (let i = 0; i < count; i++) {
      positions.push({
        position: duration - (count - i) * beatLength,
        accent: false,
      });
    }
  }
  return positions;
}

// ---- メトロノーム (osmd-player と同じ方式) ----
// MIDI には拍を入れず、Web Audio でクリック音を予約して鳴らす。
// 拍の位置 (楽譜上の秒) は楽譜から作る。Midy の再生位置から AudioContext の時刻を求めて予約する。
const METRONOME_GAIN = 0.7;
const METRONOME_LOOKAHEAD_SEC = 1.5;
const METRONOME_INTERVAL_MS = 50;
let metronomeOn = false;
let metronomeBus = null;
let metronomeTimer = 0;

function buildMetronomeBeats(score, tempoMap, tickShift) {
  const beats = [];
  const tpq = (tempoMap && tempoMap.ticksPerQuarter) || 480;
  const shift = tickShift || 0;

  // 1) 楽譜の小節から (alphaTab masterBars)
  if (score && score.masterBars && score.masterBars.length && tempoMap) {
    for (let i = 0; i < score.masterBars.length; i++) {
      const bar = score.masterBars[i];
      let barTicks;
      try {
        barTicks = bar.calculateDuration();
      } catch (_) {
        barTicks = (bar.timeSignatureNumerator / bar.timeSignatureDenominator) *
          tpq * 4;
      }
      const wholeNotes = barTicks / (tpq * 4);
      const positions = measureBeatPositions(
        wholeNotes,
        bar.timeSignatureNumerator || 4,
        bar.timeSignatureDenominator || 4,
      );
      for (let j = 0; j < positions.length; j++) {
        const tick = (bar.start || 0) + shift + positions[j].position * tpq * 4;
        beats.push({
          sec: ticksToSeconds(tick, tempoMap),
          accent: positions[j].accent,
        });
      }
    }
  }

  // 2) 取れない / 怪しいときは tempoMap + midy の長さから四分音符で埋める
  if (beats.length < 2 && tempoMap) {
    const micros = (tempoMap.tempos && tempoMap.tempos[0] &&
      tempoMap.tempos[0].microsPerQuarter) || 500000;
    const beatSec = micros / 1e6; // tempo=1 のときの1拍 (四分) 秒
    let totalSec = 60;
    if (midy && midy.totalTime) {
      totalSec = Math.max(
        0,
        (midy.totalTime - (midy.startDelay || 0)) * (midy.tempo || 1),
      );
    }
    beats.length = 0;
    const num = 4;
    for (let i = 0, sec = 0; sec < totalSec + beatSec; i++, sec = i * beatSec) {
      beats.push({ sec, accent: (i % num) === 0 });
    }
  }

  beats.sort((a, b) => a.sec - b.sec);
  return beats;
}

function cancelMetronomeClicks() {
  if (!audioContext) return;
  if (metronomeBus) {
    try {
      metronomeBus.disconnect();
    } catch (_) { /* ignore */ }
  }
  metronomeBus = audioContext.createGain();
  metronomeBus.gain.value = METRONOME_GAIN;
  try {
    metronomeBus.connect(audioContext.destination);
  } catch (_) { /* ignore */ }
  if (midy && midy.masterVolume) {
    try {
      metronomeBus.connect(midy.masterVolume);
    } catch (_) { /* ignore */ }
  }
}

function playMetronomeClick(when, accent) {
  if (!audioContext) return;
  if (!metronomeBus) cancelMetronomeClicks();
  if (!metronomeBus) return;
  try {
    const osc = audioContext.createOscillator();
    const env = audioContext.createGain();
    osc.type = "triangle";
    osc.frequency.value = accent ? 1568 : 1046;
    const t0 = Math.max(when, audioContext.currentTime);
    env.gain.setValueAtTime(accent ? 0.9 : 0.55, t0);
    env.gain.linearRampToValueAtTime(0.0001, t0 + 0.06);
    osc.connect(env);
    env.connect(metronomeBus);
    osc.start(t0);
    osc.stop(t0 + 0.07);
  } catch (err) {
    console.warn("metronome click failed", err);
  }
}

let midyPlaybackActive = false;
// midy は preroll 中 isPlaying=true だが startTime 未設定 → currentTime が破綻する。
// "started"/"resumed" までカーソル用クロックを武装しない。
// startDelay 経過後にだけ api.play() する (score 時刻が動き出す前に CSS アニメが走らないように)
let alphaTabPlayArmed = false;
let metroNextAudio = 0;
let metroBeatIndex = 0;
let metroScoreBeatSec = 0.5; // 楽譜上の1拍の長さ (秒, tempo=1)

function isMidyActivelyPlaying() {
  return !!(midyPlaybackActive || (midy && midy.isPlaying) ||
    (midiPlayer && midiPlayer.isPlaying));
}

function getMetronomeBeatSec() {
  // metronomeBeats があれば隣接拍の間隔、なければ 0.5s (120BPM)
  if (metronomeBeats.length >= 2) {
    for (let i = 1; i < Math.min(metronomeBeats.length, 16); i++) {
      const d = metronomeBeats[i].sec - metronomeBeats[i - 1].sec;
      if (d > 0.05 && d < 4) return d;
    }
  }
  return 0.5;
}

function resyncMetronome() {
  if (!midy || !audioContext) return;
  cancelMetronomeClicks();
  metroScoreBeatSec = getMetronomeBeatSec();
  const tempo = midy.tempo || 1;
  const scorePos = midy.currentTime();
  // 次の拍境界 (楽譜秒)
  const i = Math.ceil(scorePos / metroScoreBeatSec - 1e-9);
  metroBeatIndex = Math.max(0, i);
  const nextScore = metroBeatIndex * metroScoreBeatSec;
  const waitWall = (nextScore - scorePos) / tempo;
  metroNextAudio = audioContext.currentTime + Math.max(0, waitWall);
}

function scheduleMetronome() {
  if (!metronomeOn || !audioContext) return;
  if (!isMidyActivelyPlaying()) return;
  if (!metronomeBus) cancelMetronomeClicks();
  const tempo = (midy && midy.tempo) || 1;
  const wallInterval = metroScoreBeatSec / tempo;
  if (!(wallInterval > 0) || !Number.isFinite(wallInterval)) return;
  const audioNow = audioContext.currentTime;
  // 大きくずれていたら張り直す
  if (!metroNextAudio || metroNextAudio < audioNow - 1) {
    resyncMetronome();
  }
  // 先読み分まで予約
  let guard = 0;
  while (metroNextAudio <= audioNow + METRONOME_LOOKAHEAD_SEC && guard < 64) {
    guard += 1;
    if (metroNextAudio >= audioNow - 0.02) {
      const accent = (metroBeatIndex % 4) === 0;
      playMetronomeClick(metroNextAudio, accent);
    }
    metroNextAudio += wallInterval;
    metroBeatIndex += 1;
  }
}

function startMetronomeTimer() {
  if (metronomeTimer !== 0) return;
  if (!audioContext) return;
  if (audioContext.state === "suspended") {
    audioContext.resume().catch((e) => console.warn("resume failed", e));
  }
  resyncMetronome();
  scheduleMetronome();
  metronomeTimer = setInterval(scheduleMetronome, METRONOME_INTERVAL_MS);
}

function stopMetronomeTimer() {
  if (metronomeTimer !== 0) {
    clearInterval(metronomeTimer);
    metronomeTimer = 0;
  }
  metroNextAudio = 0;
  if (metronomeBus) cancelMetronomeClicks();
}

async function setMetronome(on) {
  metronomeOn = !!on;
  const btn = document.getElementById("btnMetronome");
  if (btn) {
    btn.classList.toggle("text-primary", metronomeOn);
    btn.setAttribute("aria-pressed", metronomeOn ? "true" : "false");
  }
  if (!metronomeOn) {
    stopMetronomeTimer();
    return;
  }
  if (!audioContext && midy && midy.audioContext) {
    audioContext = midy.audioContext;
  }
  if (!audioContext) audioContext = new AudioContext();
  if (audioContext.state === "suspended") {
    try {
      await audioContext.resume();
    } catch (e) {
      console.warn(e);
    }
  }
  cancelMetronomeClicks();
  // ON 時の確認音
  playMetronomeClick(audioContext.currentTime + 0.03, true);
  if (isMidyActivelyPlaying()) startMetronomeTimer();
}

function bindMetronomeEvents() {
  if (!midy) return;
  const restart = () => {
    midyPlaybackActive = true;
    if (!metronomeOn) return;
    if (audioContext && audioContext.state === "suspended") {
      audioContext.resume().catch(() => {});
    }
    stopMetronomeTimer();
    startMetronomeTimer();
  };
  const halt = () => {
    midyPlaybackActive = false;
    stopMetronomeTimer();
  };
  midy.addEventListener("started", restart);
  midy.addEventListener("resumed", restart);
  midy.addEventListener("seeked", () => {
    if (metronomeOn && metronomeTimer !== 0) resyncMetronome();
  });
  midy.addEventListener("looped", () => {
    if (metronomeOn && metronomeTimer !== 0) resyncMetronome();
  });
  midy.addEventListener("tempoChanged", () => {
    if (metronomeOn && metronomeTimer !== 0) resyncMetronome();
  });
  for (const type of ["paused", "stopped", "ended"]) {
    midy.addEventListener(type, halt);
  }
}

const SOUNDFONT_LIBRARY_URL = "https://soundfonts.pages.dev";
let soundFontListLoaded = false;

function addMetronomeButton() {
  const btn = document.getElementById("btnMetronome");
  if (!btn) return;
  btn.onclick = () => setMetronome(!metronomeOn);
}

function addSoundFontButton() {
  // HTML の data-bs-toggle でモーダルを開く
}

async function loadSoundFontList() {
  if (soundFontListLoaded) return;
  const listEl = document.getElementById("soundFontList");
  if (!listEl) return;
  try {
    const response = await fetch(SOUNDFONT_LIBRARY_URL + "/list.json");
    if (!response.ok) throw new Error("HTTP " + response.status);
    const list = await response.json();
    listEl.replaceChildren();
    for (let i = 0; i < list.length; i++) {
      listEl.append(buildSoundFontItem(list[i]));
    }
    soundFontListLoaded = true;
  } catch (err) {
    console.error(msg("failedSoundFontList"), err);
    listEl.textContent = msg("couldNotFetchSoundFontList");
  }
}

function buildSoundFontItem(soundFont) {
  const item = document.createElement("div");
  item.className = "form-check";
  const label = document.createElement("label");
  label.className = "form-check-label";
  const radio = document.createElement("input");
  radio.className = "form-check-input";
  radio.type = "radio";
  radio.name = "soundFont";
  radio.value = soundFont.name;
  const current = midiPlayer && midiPlayer.soundFontURL;
  radio.checked = current === SOUNDFONT_LIBRARY_URL + "/" + soundFont.name;
  radio.addEventListener("change", () => {
    if (radio.checked) changeSoundFont(soundFont.name);
  });
  label.append(radio, " " + soundFont.name + " (");
  if (soundFont.license && String(soundFont.license).startsWith("http")) {
    const link = document.createElement("a");
    link.href = soundFont.license;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = "custom";
    label.append(link);
  } else {
    label.append(soundFont.license || "");
  }
  label.append(")");
  item.append(label);
  return item;
}

async function changeSoundFont(name) {
  if (!midiPlayer || !midy) return;
  midiPlayer.soundFontURL = SOUNDFONT_LIBRARY_URL + "/" + name;
  if (!midy.instruments) return;
  suppressStopReset = true;
  try {
    if (midy.isPlaying || midy.isPaused) {
      if (midiPlayer.handleStop) await midiPlayer.handleStop();
      else if (typeof midy.stop === "function") await midy.stop();
    }
  } finally {
    suppressStopReset = false;
  }
  resetPlayback();
  loadingOverlay.classList.remove("d-none", "opacity-0");
  loadingTitle.textContent = msg("loadingSoundFont");
  loadingDetail.textContent = name;
  loadingProgress.style.width = "90%";
  try {
    midy.soundFonts = [];
    if (midy.soundFontTable) {
      for (let i = 0; i < midy.soundFontTable.length; i++) {
        midy.soundFontTable[i] = [];
      }
    }
    await midy.loadSoundFont(midiPlayer.getSoundFontPaths());
  } catch (err) {
    console.error(msg("failedSoundFont"), err);
    showNotice("danger", msg("couldNotLoadSoundFont"), [
      midiPlayer.soundFontURL,
      String(err.message || err),
    ]);
  } finally {
    loadingOverlay.classList.add("d-none");
  }
}

function applyMidyVolume(vol) {
  if (!midy) return;
  const v = Math.max(0, Math.min(1, Number(vol) || 0));
  if (typeof midy.setMasterVolume === "function") midy.setMasterVolume(v);
}

function setupExternalMedia() {
  if (!api || !api.player) {
    console.warn("setupExternalMedia: player not ready");
    return false;
  }
  const output = api.player.output;
  if (!output) {
    console.warn("setupExternalMedia: player.output not ready");
    return false;
  }
  externalOutput = output;
  // alphaTab 公式 video-sync と同じ: handler は getter で常に最新の duration を返す
  const handler = {
    get backingTrackDuration() {
      return mediaDurationMs();
    },
    get playbackRate() {
      return midy ? (midy.tempo || 1) : 1;
    },
    set playbackRate(v) {
      if (midy && typeof midy.tempoChange === "function" && v > 0) {
        midy.tempoChange(v);
      }
    },
    get masterVolume() {
      return 1;
    },
    set masterVolume(v) {
      applyMidyVolume(typeof v === "number" ? v : 1);
    },
    seekTo(timeMs) {
      // 自前の updatePosition 連動からのフィードバック seek は無視
      if (bridging) return;
      const t = Number(timeMs) || 0;
      const cur = mediaPositionMs();
      // ごく近い位置への連続 seek のみ無視（クリックでのジャンプは通す）
      if (Math.abs(t - cur) < 20) return;
      seekMidy(t);
    },
    // alphaTab → 外部メディア制御。
    // bridging 中 (こちらから api.play/pause したとき) は再入しない。
    // ページ読込時は api.play を呼ばないので、ここからの自動再生は起きない。
    play() {
      if (bridging) return;
      if (!midy || midy.isPlaying || isStarting || midyPlaybackActive) return;
      startPlayback();
    },
    pause() {
      if (bridging) return;
      if (!midy || !midiPlayer) return;
      if (midy.isPlaying || midiPlayer.isPlaying) {
        try {
          midiPlayer.handlePause();
        } catch (_) { /* ignore */ }
      }
    },
  };
  output.handler = handler;
  if ("handler" in api.player) {
    try {
      api.player.handler = handler;
    } catch (_) { /* ignore */ }
  }
  return true;
}

function seekMidy(timeMs) {
  // ExternalMedia からの seek も osmd と同じルールに統一
  seekToPositionMs(timeMs);
}

// beat の楽譜上の絶対時刻 (ms)。現在の再生位置には依存しない。
function beatAbsoluteTimeMs(beat) {
  if (!beat || !api) return 0;
  try {
    let tick = null;
    if (typeof beat.absolutePlaybackStart === "number") {
      tick = beat.absolutePlaybackStart;
    } else {
      const cache = api.tickCache || api._tickCache;
      if (cache && typeof cache.getMasterBarStart === "function") {
        const barStart = cache.getMasterBarStart(beat.voice.bar.masterBar);
        const rel = (cache.getRelativeBeatPlaybackRange &&
          cache.getRelativeBeatPlaybackRange(beat)?.startTick) ??
          beat.playbackStart ?? 0;
        tick = barStart + rel;
      } else if (beat.voice && beat.voice.bar && beat.voice.bar.masterBar) {
        const barStart = beat.voice.bar.masterBar.start || 0;
        tick = barStart + (beat.playbackStart || 0);
      }
    }
    if (tick == null || !Number.isFinite(tick)) return 0;

    const seq = api.player &&
      (api.player.sequencer ||
        (api.player.instance && api.player.instance.sequencer));
    if (seq && typeof seq.mainTickPositionToTimePosition === "function") {
      return Math.max(0, seq.mainTickPositionToTimePosition(tick));
    }
    if (midiTempoMap) {
      return Math.max(0, ticksToSeconds(tick, midiTempoMap) * 1000);
    }
    if (api.score && api.score.tempo >= 1) {
      return Math.max(0, (tick / 480) * (60000 / api.score.tempo));
    }
  } catch (_) { /* ignore */ }
  return 0;
}

// クリックした beat の絶対時刻 (ms) を求め、Midy + カーソルを合わせて必要なら再生する
function beatToTimeMs(beat) {
  if (!beat || !api) return 0;
  // mouseup 直後は alphaTab が tickPosition を動かしているので timePosition が最も確実
  if (
    typeof api.timePosition === "number" && Number.isFinite(api.timePosition)
  ) {
    return Math.max(0, api.timePosition);
  }
  const abs = beatAbsoluteTimeMs(beat);
  if (abs > 0) return abs;
  return Math.max(0, positionMs || 0);
}

// beatMouseUp と noteMouseUp が同じクリックで両方来るので、短い間は1回だけ処理する
let lastScoreClickAt = 0;

// osmd-player の seekToSec と同じ + 開始中の二重 start 防止
function seekToPositionMs(ms) {
  if (!midy) return;
  const posSec = Math.max(0, Number(ms) || 0) / 1000;
  positionMs = Math.max(0, Number(ms) || 0);

  if (midy.isPlaying || midy.isPaused) {
    seekPending = true;
    try {
      midy.seekTo(posSec);
    } catch (err) {
      console.warn("midy.seekTo failed", err);
    }
    setTimeout(() => {
      seekPending = false;
    }, 80);
  } else {
    pendingStartMs = positionMs;
    if (
      isStarting || (midiPlayer && midiPlayer.isPlaying) || midyPlaybackActive
    ) {
      seekPending = true;
      try {
        midy.seekTo(posSec);
      } catch (_) { /* ignore */ }
      setTimeout(() => {
        seekPending = false;
      }, 80);
    }
  }
  pushCursorPosition(positionMs);
  if (!midy.isPlaying) showPlayerPosition(positionMs);
}

function seekToBeatAndPlay(beat) {
  if (!beat || !midy) return;
  const now = performance.now();
  if (now - lastScoreClickAt < 80) return;
  lastScoreClickAt = now;

  const ms = beatToTimeMs(beat);
  seekToPositionMs(ms);

  // 再生中・開始中は seek のみ (もう一度 start すると音が二重になる)
  if (midy.isPlaying || midy.isPaused) return;
  if (
    isStarting || (midiPlayer && midiPlayer.isPlaying) || midyPlaybackActive
  ) return;
  startPlayback();
}

function mediaDurationMs() {
  if (!midy || !(midy.totalTime > 0)) return Math.max(0, currentTotalTime || 0);
  return Math.max(0, midy.totalTime * 1000);
}

function mediaPositionMs() {
  if (!midy) return Math.max(0, positionMs || 0);
  if (midy.isPlaying || midy.isPaused) {
    try {
      return Math.max(0, midy.currentTime() * 1000);
    } catch (_) {
      return Math.max(0, positionMs || 0);
    }
  }
  return Math.max(0, positionMs || 0);
}

function durationMsFromMedia() {
  return mediaDurationMs();
}

function clearPlaybackWallClock() {}

function pushCursorPosition(ms) {
  if (!api) return;
  const t = Math.max(0, Number(ms) || 0);
  positionMs = t;
  // ExternalMedia が未接続ならつなぐ
  if (!externalOutput) {
    try {
      setupExternalMedia();
    } catch (_) { /* ignore */ }
  }
  const output = externalOutput || (api.player && api.player.output);
  // 公式 video-sync と同じ: 位置は updatePosition だけで渡す。
  // ここで api.play() や api.timePosition を触ると seek 再入や読込時の自動再生の原因になる。
  if (output && typeof output.updatePosition === "function") {
    try {
      const dur = mediaDurationMs();
      const clamped = dur > 0 ? Math.min(t, Math.max(0, dur - 1)) : t;
      output.updatePosition(clamped);
    } catch (err) {
      console.warn("updatePosition failed", err);
    }
  }
}

// イベントに頼らず midy.isPlaying を見てカーソルを動かす（started が来なくても追従する）
function ensureCursorWatchdog() {
  // osmd-player には無い。カーソルは tick() が midy.isPlaying 中だけ midy.currentTime で進める。
  // wall clock / api.Playing だけで進めると、音とカーソルがずれるので何もしない。
  if (globalThis.__cursorWatchdog) {
    clearInterval(globalThis.__cursorWatchdog);
    globalThis.__cursorWatchdog = null;
  }
}

function ensureAlphaTabPlaying() {
  if (!api || !alphaTabPlayArmed) return;
  try {
    if (api.playerState !== alphaTab.synth.PlayerState.Playing) {
      syncAlphaTab(() => {
        try {
          api.play();
        } catch (_) { /* ignore */ }
      });
    }
  } catch (_) { /* ignore */ }
}

function tick() {
  frameId = 0;
  if (!midy) return;
  const active = !!(midy.isPlaying || midyPlaybackActive || isStarting ||
    (midiPlayer && midiPlayer.isPlaying));
  if (!active) return;

  let ms = positionMs;
  if (!seekPending && (midy.isPlaying || midy.isPaused)) {
    try {
      ms = Math.max(0, midy.currentTime() * 1000);
    } catch (_) { /* ignore */ }
  }

  // startDelay 中は score 時刻が 0。CSS transition が先に走らないよう、
  // score が動き出してから alphaTab を Playing にする。
  if (!alphaTabPlayArmed && (midy.isPlaying || midyPlaybackActive)) {
    if (
      ms > 0.5 ||
      (typeof midy.currentTime === "function" &&
        midy.currentTime() >= (midy.startDelay || 0) - 0.001)
    ) {
      alphaTabPlayArmed = true;
      ensureAlphaTabPlaying();
    }
  }

  if (api && api.isLooping !== !!midy.loop) {
    try {
      api.isLooping = !!midy.loop;
    } catch (_) { /* ignore */ }
  }
  if (!seekPending) {
    positionMs = ms;
    pushCursorPosition(ms);
  }

  if (alphaTabPlayArmed && (midy.isPlaying || midyPlaybackActive)) {
    ensureAlphaTabPlaying();
  }

  frameId = requestAnimationFrame(tick);
}

function startTicking() {
  if (frameId) cancelAnimationFrame(frameId);
  frameId = requestAnimationFrame(tick);
}

function stopTicking() {
  if (frameId) cancelAnimationFrame(frameId);
  frameId = 0;
}

async function startPlayback() {
  if (!midy || isStarting) return;
  if (midy.isPlaying) {
    midyPlaybackActive = true;
    alphaTabPlayArmed = true;
    setupExternalMedia();
    ensureAlphaTabPlaying();
    startTicking();
    return;
  }
  // midi-player 側がすでに再生中なら二重 start しない
  if (midiPlayer && midiPlayer.isPlaying && !midy.isPaused) {
    midyPlaybackActive = true;
    startTicking();
    return;
  }
  isStarting = true;
  midyPlaybackActive = true;
  alphaTabPlayArmed = false;
  try {
    if (audioContext && audioContext.state === "suspended") {
      await audioContext.resume();
    }
    setupExternalMedia();
    if (typeof setupMidiPlayerUi === "function") {
      try {
        setupMidiPlayerUi();
      } catch (_) { /* ignore */ }
    }
    const hasNodes = !!(
      midiPlayer &&
      midiPlayer.playNode &&
      midiPlayer.pauseNode &&
      midiPlayer.resumeNode
    );

    let promise;
    if (
      hasNodes && midy.isPaused && typeof midiPlayer.handleResume === "function"
    ) {
      promise = midiPlayer.handleResume();
    } else if (
      hasNodes && !midy.isPaused && typeof midiPlayer.handlePlay === "function"
    ) {
      promise = midiPlayer.handlePlay();
    } else {
      promise = (async () => {
        if (pendingStartMs > 0) {
          try {
            midy.seekTo(pendingStartMs / 1000);
          } catch (_) { /* ignore */ }
        }
        if (midy.isPaused) await midy.resume();
        else await midy.start();
      })();
    }

    promise.then(() => {
      // 曲終了
      midyPlaybackActive = false;
      stopTicking();
      isStarting = false;
    }).catch((err) => {
      console.error("playback promise failed", err);
      midyPlaybackActive = false;
      isStarting = false;
      stopTicking();
    });

    // preroll 中は api.play() しない。started 後に Playing にして
    // smooth のビート transition が startDelay より先に走らないようにする。
    startTicking();
  } catch (err) {
    console.error("startPlayback failed", err);
    updateStatus("error", msg("failedStartPlayback"));
    isStarting = false;
    midyPlaybackActive = false;
    stopTicking();
  }
}

function resetPlayback() {
  seekPending = false;
  pendingStartMs = 0;
  isStarting = false;
  positionMs = 0;
  alphaTabPlayArmed = false;
  syncAlphaTab(() => {
    if (api) api.stop();
  });
  showPlayerPosition(0);
}

function bindMidyEvents() {
  if (!midy) return;
  midy.addEventListener("started", () => {
    isStarting = false;
    midyPlaybackActive = true;
    // osmd-player と同じ: pending があるときだけ seek。常時 seek すると
    // 再生開始直後に currentTime / カーソルが一度跳ぶことがある。
    if (pendingStartMs > 0) {
      const keep = pendingStartMs;
      pendingStartMs = 0;
      seekPending = true;
      try {
        midy.seekTo(keep / 1000);
      } catch (_) { /* ignore */ }
      positionMs = keep;
      // seeked で解除されるが、イベントが来ない場合の保険
      setTimeout(() => {
        seekPending = false;
      }, 120);
    } else {
      seekPending = false;
      pendingStartMs = 0;
    }
    // 意図した位置でカーソルを固定してから追従開始。
    // api.play() は startDelay 経過後に tick 内で行う (smooth の先走り防止)
    pushCursorPosition(positionMs);
    showPlayerPosition(positionMs);
    alphaTabPlayArmed = false;
    if (metronomeOn) {
      stopMetronomeTimer();
      startMetronomeTimer();
    }
    startTicking();
    updateStatus("playing", msg("playing"));
  });
  midy.addEventListener("resumed", () => {
    isStarting = false;
    midyPlaybackActive = true;
    seekPending = false;
    // resume は既に音が出ている位置なのですぐ Playing でよい
    alphaTabPlayArmed = true;
    ensureAlphaTabPlaying();
    if (metronomeOn) {
      stopMetronomeTimer();
      startMetronomeTimer();
    }
    startTicking();
    updateStatus("playing", msg("playing"));
  });
  midy.addEventListener("paused", () => {
    seekPending = false;
    midyPlaybackActive = false;
    alphaTabPlayArmed = false;
    clearPlaybackWallClock();
    stopTicking();
    // pause 時に seek し直すと位置が飛ぶことがあるので、カーソル位置の保持だけする
    pushCursorPosition(positionMs);
    syncAlphaTab(() => {
      try {
        api.pause();
      } catch (_) { /* ignore */ }
    });
    updateStatus("paused", msg("pausedStatus"));
  });
  midy.addEventListener("seeked", () => {
    seekPending = false;
  });
  midy.addEventListener("tempoChanged", () => {
    const t = midy.tempo || 1;
    syncAlphaTab(() => {
      api.playbackSpeed = t;
    });
    if (speedSelect) {
      let best = 0, bestDiff = Infinity;
      for (let i = 0; i < speedSelect.options.length; i++) {
        const d = Math.abs(parseFloat(speedSelect.options[i].value) - t);
        if (d < bestDiff) {
          bestDiff = d;
          best = i;
        }
      }
      speedSelect.selectedIndex = best;
    }
  });
  midy.addEventListener("stopped", () => {
    midyPlaybackActive = false;
    alphaTabPlayArmed = false;
    clearPlaybackWallClock();
    stopTicking();
    if (!suppressStopReset) resetPlayback();
    updateStatus("ready", msg("stopped"));
  });
  midy.addEventListener("ended", () => {
    midyPlaybackActive = false;
    alphaTabPlayArmed = false;
    clearPlaybackWallClock();
    stopTicking();
    resetPlayback();
    updateStatus("ready", msg("finished"));
  });
}

async function ensureMidy() {
  if (midyReady) return midy;
  // verovio-player と同じ: new Midy(AudioContext) → MIDIPlayer(midy)
  if (!audioContext) {
    audioContext = new AudioContext();
    if (audioContext.state === "running") await audioContext.suspend();
  }
  midy = new Midy(audioContext);
  midy.cacheMode = "chunk";
  midiPlayer = new MIDIPlayer(midy);
  // 既定の分割 SoundFont。URL は指定しない
  setupMidiPlayerUi();
  bindMidyEvents();
  bindMetronomeEvents();
  bindPlayerSeekBar();
  ensureCursorWatchdog();
  if (volumeSlider) applyMidyVolume(parseFloat(volumeSlider.value) / 100);
  if (speedSelect && midy) {
    const speed = parseFloat(speedSelect.value);
    if (!Number.isNaN(speed)) midy.tempo = speed;
  }
  midyReady = true;
  emit("midyready");
  return midy;
}

// verovio-player の setupPlayer 相当: midi-player の UI を #player に載せる
function setupMidiPlayerUi() {
  if (!midiPlayer || !playerRoot) return;
  if (playerRoot.dataset.ready === "1") return;
  midiPlayer.defaultLayout();
  addMetronomeButton();
  addSoundFontButton();
  // osmd-player と同じ: ページの CSS を Shadow DOM に入れ、Bootstrap の小さなクラスを足す
  try {
    midiPlayer.applyTheme(getGlobalCSS(), {
      "midi-player-btn": "btn bg-light-subtle p-1",
      "midi-player-text": "p-1",
      "midi-player-range": "form-range",
    });
  } catch (err) {
    console.warn("midi-player theme failed", err);
  }
  playerRoot.replaceChildren(midiPlayer.root);
  bindMidiPlayerToolbarSync();
  // プレイヤーの再生ボタンからもカーソル追従を開始する
  if (midiPlayer.playNode) {
    midiPlayer.playNode.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      startPlayback();
    };
  }
  if (midiPlayer.resumeNode) {
    midiPlayer.resumeNode.onclick = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      startPlayback();
    };
  }
  playerRoot.dataset.ready = "1";
}

function getGlobalCSS() {
  const sheet = new CSSStyleSheet();
  let css = "";
  for (const styleSheet of document.styleSheets) {
    try {
      for (const rule of styleSheet.cssRules) css += rule.cssText;
    } catch (_) {
      /* cross-origin */
    }
  }
  sheet.replaceSync(css);
  return sheet;
}

// midi-player の速度・音量操作をツールバーLayoutに反映する
function bindMidiPlayerToolbarSync() {
  if (!midiPlayer || !midiPlayer.shadow) return;
  const root = midiPlayer.shadow;
  const selects = root.querySelectorAll("select");
  for (let i = 0; i < selects.length; i++) {
    selects[i].addEventListener("change", () => {
      if (!midy || !speedSelect) return;
      const t = midy.tempo || 1;
      let best = 0, bestDiff = Infinity;
      for (let j = 0; j < speedSelect.options.length; j++) {
        const d = Math.abs(parseFloat(speedSelect.options[j].value) - t);
        if (d < bestDiff) {
          bestDiff = d;
          best = j;
        }
      }
      speedSelect.selectedIndex = best;
      syncAlphaTab(() => {
        if (api) api.playbackSpeed = t;
      });
    });
  }
  const ranges = root.querySelectorAll("input[type=range]");
  for (let i = 0; i < ranges.length; i++) {
    if (ranges[i] === midiPlayer.seekBarNode) continue;
    ranges[i].addEventListener("input", () => {
      if (!volumeSlider) return;
      let vol = 1;
      if (midy && midy.masterVolume && midy.masterVolume.gain) {
        vol = midy.masterVolume.gain.value;
      } else {
        vol = parseFloat(ranges[i].value);
        if (vol > 1.5) vol = vol / 100;
      }
      volumeSlider.value = String(
        Math.round(Math.max(0, Math.min(1, vol)) * 100),
      );
      updateVolumeIconFromSlider();
    });
  }
}

function updateVolumeIconFromSlider() {
  if (!volumeSlider || !volumeIcon) return;
  const vol = parseFloat(volumeSlider.value) / 100;
  if (vol === 0) setIcon(volumeIcon, "volume-mute-fill", "text-danger");
  else if (vol < 0.5) setIcon(volumeIcon, "volume-down-fill");
  else setIcon(volumeIcon, "volume-up-fill");
}

// シークバー操作 → Midy と alphaTab Cursor を合わせる
// シークバーの値は midy.currentTime / totalTime（壁時計秒）。カーソルは楽譜時間に変換する。
function bindPlayerSeekBar() {
  if (!midiPlayer || !midiPlayer.seekBarNode) return;
  midiPlayer.seekBarNode.addEventListener("input", () => {
    if (!midy) return;
    // midi-player シークバーは position 基準
    const end = midy.totalTime > 0 ? midy.totalTime : mediaDurationMs() / 1000;
    const scoreMs = Math.max(0, midiPlayer.seekBarNode.value * end * 1000);
    if (!midy.isPlaying && !midy.isPaused) pendingStartMs = scoreMs;
    seekMidy(scoreMs);
  });
}

function showPlayerPosition(ms) {
  if (!midiPlayer || !midy) return;
  // ms は position 時間。midi-player も同じ基準
  const posSec = Math.max(0, (Number(ms) || 0) / 1000);
  if (midiPlayer.currTimeNode) {
    midiPlayer.currTimeNode.textContent = midiPlayer.formatTime
      ? midiPlayer.formatTime(posSec)
      : formatTime(posSec * 1000);
  }
  if (midiPlayer.seekBarNode) {
    const end = midy.totalTime > 0 ? midy.totalTime : mediaDurationMs() / 1000;
    midiPlayer.seekBarNode.value = end > 0 ? posSec / end : 0;
  }
}

async function loadMidyFromScore(transposeSemitones = 0) {
  await ensureMidy();
  const { bytes, tickShift, tickLookup } = createMidiBytes();
  const tempoMap = readTempoMap(bytes);
  midiTempoMap = tempoMap;
  midiTickShift = tickShift;
  midiTickLookup = tickLookup;
  metronomeBeats = buildMetronomeBeats(api.score, tempoMap, tickShift);
  if (!metronomeBeats.length) ensureMetronomeBeatsFallback();
  let midiBytes = bytes;
  if (transposeSemitones !== 0) {
    midiBytes = transposeMidiBytes(bytes, transposeSemitones);
  }
  // verovio-player と同じ: midiPlayer.loadMIDI → midy.loadSoundFont(getSoundFontPaths())
  // SoundFont URL は指定しない (MIDIPlayer 既定の分割 GeneralUser GS)
  await midiPlayer.loadMIDI(midiBytes);
  try {
    await midy.loadSoundFont(midiPlayer.getSoundFontPaths());
  } catch (err) {
    // Playbackを始めるときに、ライブラリがもう一度取りに行く
    console.error("Failed to preload SoundFont:", err);
  }
  // totalTime 確定後に ExternalMedia を張り直す（duration を alphaTab に認識させる）
  setupExternalMedia();
  currentTotalTime = durationMsFromMedia();
  showPlayerPosition(0);
  pushCursorPosition(0);
  emit("midiloaded");
  return bytes;
}

// minimal transpose for SMF (channel 9 skipped)
function readVariableLength(bytes, position) {
  let value = 0, index = position;
  while (bytes[index] & 0x80) {
    value = value * 128 + (bytes[index] & 0x7f);
    index++;
  }
  value = value * 128 + bytes[index];
  return { value, next: index + 1 };
}
function transposeMidiBytes(bytes, semitones) {
  const result = new Uint8Array(bytes);
  if (!semitones) return result;
  let position = 8 +
    ((result[4] << 24) | (result[5] << 16) | (result[6] << 8) | result[7]);
  while (position + 8 <= result.length) {
    const trackEnd = position + 8 +
      ((result[position + 4] << 24) | (result[position + 5] << 16) |
        (result[position + 6] << 8) | result[position + 7]);
    let index = position + 8, running = 0;
    while (index < trackEnd) {
      index = readVariableLength(result, index).next;
      const status = result[index];
      if (status === 0xff) {
        const length = readVariableLength(result, index + 2);
        index = length.next + length.value;
        continue;
      }
      if (status === 0xf0 || status === 0xf7) {
        const length = readVariableLength(result, index + 1);
        index = length.next + length.value;
        continue;
      }
      if (status & 0x80) {
        running = status;
        index++;
      }
      const type = running & 0xf0;
      if ((type === 0x80 || type === 0x90) && (running & 0x0f) !== 9) {
        result[index] = Math.max(0, Math.min(127, result[index] + semitones));
      }
      index += type === 0xc0 || type === 0xd0 ? 1 : 2;
    }
    position = trackEnd;
  }
  return result;
}

// 楽譜の見た目 (他プレイヤーと揃える用)。scale=拡大、padding=[左,上,右,下] px
const SCORE_VIEW = {
  scale: 1.0,
  padding: [16, 28, 16, 16], // top を少し広げてタイトルと作曲者の下端が重ならないように
};

// ---- タイトル・作曲者・作詞者・歌詞のフォント設定 ----
// alphaTab は display.resources で各テキストのフォントを指定できる。
// CSS フォント短縮形 (例: 'bold 32px Georgia, serif') または null でライブラリ既定のまま。
// null の項目は変更しない。表示を変えたいときだけ値を入れる。
// 参考: https://alphatab.net/docs/features/render/custom-text-fonts
//       https://alphatab.net/docs/reference/settings/display/resources
const HEADER_FONT = {
  // 曲タイトル (既定例: 32px Georgia, serif)
  titleFont: null, // 例: 'bold 32px "Noto Serif JP", Georgia, serif'
  // サブタイトル (既定例: 20px Georgia, serif)
  subTitleFont: null, // 例: 'italic 20px Georgia, serif'
  // 作詞 (Words) / 作曲表記まわり。既定例: 15px Arial, sans-serif
  // このプレイヤーでは wordsFont を ScoreWords / ScoreArtist / ScoreMusic にも揃えている
  wordsFont: null, // 例: '14px "Noto Sans JP", Arial, sans-serif'
  // 著作権表示 (既定例: bold 12px Arial, sans-serif)
  copyrightFont: null,
  // 音符下の歌詞 (lyrics)。resources に専用キーが無い場合がある。
  // 設定できない場合は null のまま（コメント参照）。
  lyricsFont: null, // 設定できない場合あり。将来 resources に追加されたらここに書く
};

let currentZoom = SCORE_VIEW.scale;
let currentTotalTime = 0;

// 時間フォーマット関数 (ms -> mm:ss)
function formatTime(ms) {
  if (!ms || isNaN(ms) || ms < 0) return "00:00";
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes.toString().padStart(2, "0")}:${
    seconds.toString().padStart(2, "0")
  }`;
}

// ステータスバッジの更新
// アイコンは /alphatab-player/icons.svg#名前 を <use> で参照
function setIcon(svg, name, extraClass = "") {
  svg.setAttribute("class", extraClass ? `bi ${extraClass}` : "bi");
  const use = svg.querySelector("use") || svg.firstElementChild;
  if (use) use.setAttribute("href", `/alphatab-player/icons.svg#${name}`);
}

function updateStatus(type, message) {
  // osmd-player と同様、ナビに「Ready」等は出さない。Loading・エラー時だけオーバーレイ文言を更新
  if (type === "loading" && loadingTitle) {
    if (message) loadingTitle.textContent = message;
  }
  if (type === "error" && loadingDetail) {
    loadingDetail.textContent = message || "";
  }
}

// alphaTabの初期化

// iOS 対策: flex レイアウト確定前は clientWidth が 0 のことがあり、その状態で描画すると真っ白のまま残る
function getScoreViewWidth() {
  return Math.max(
    alphaTabViewport ? alphaTabViewport.clientWidth : 0,
    alphaTabContainer ? alphaTabContainer.clientWidth : 0,
    0,
  );
}

function forceScoreRerender(reason) {
  if (!api || !api.score) return;
  const w = getScoreViewWidth();
  if (w < 32) return;
  try {
    console.info("[alphaTab] forceScoreRerender", reason, "width=", w);
    api.updateSettings();
    api.render();
  } catch (err) {
    console.warn("[alphaTab] forceScoreRerender failed", err);
  }
}

function whenScoreViewportReady(callback) {
  if (getScoreViewWidth() >= 32) {
    callback();
    return;
  }
  let done = false;
  const finish = () => {
    if (done) return;
    if (getScoreViewWidth() < 32) return;
    done = true;
    if (ro) ro.disconnect();
    clearInterval(poll);
    callback();
  };
  let ro = null;
  if (alphaTabViewport && typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver(() => finish());
    ro.observe(alphaTabViewport);
  }
  let n = 0;
  const poll = setInterval(() => {
    n += 1;
    finish();
    if (n > 40) {
      clearInterval(poll);
      if (ro) ro.disconnect();
      callback(); // 最後は幅 0 でも進める
    }
  }, 50);
}

function initAlphaTab() {
  updateStatus("loading", msg("initializing"));
  loadingOverlay.classList.remove("d-none", "opacity-0");
  loadingProgress.style.width = "10%";
  loadingTitle.textContent = msg("initializingAlphaTab");
  // alphaTab が読む Bravura の場所 (init 前のグローバルでも可)
  globalThis.ALPHATAB_FONT =
    "https://cdn.jsdelivr.net/npm/@coderline/alphatab@1.9.0/dist/font/";

  // Settings
  // HEADER_FONT で指定した項目だけ resources に載せる（null は既定のまま）
  const resources = {};
  if (HEADER_FONT.titleFont) resources.titleFont = HEADER_FONT.titleFont;
  if (HEADER_FONT.subTitleFont) {
    resources.subTitleFont = HEADER_FONT.subTitleFont;
  }
  if (HEADER_FONT.wordsFont) resources.wordsFont = HEADER_FONT.wordsFont;
  if (HEADER_FONT.copyrightFont) {
    resources.copyrightFont = HEADER_FONT.copyrightFont;
  }
  // lyricsFont は alphaTab の resources に専用キーが無い場合があるため、設定できても無視されることがある
  if (HEADER_FONT.lyricsFont) resources.effectFont = HEADER_FONT.lyricsFont; // 試行。効かない場合あり

  const settings = {
    core: {
      logLevel: "warn",
      engine: "svg",
      // CDN から ESM で読むとき、既定の font 相対パスが iOS Safari で解決できず
      // 記号が欠けたり、真っ白に見えることがある。絶対 URL を明示する。
      fontDirectory:
        "https://cdn.jsdelivr.net/npm/@coderline/alphatab@1.9.0/dist/font/",
      scriptFile:
        "https://cdn.jsdelivr.net/npm/@coderline/alphatab@1.9.0/dist/alphaTab.min.mjs",
      // iOS Safari では Worker 内のフォント／描画が失敗して結果が空になることがある
      useWorkers: false,
      includeNoteBounds: true, // Note namesの位置に、各音符の境界が必要
      enableLazyLoading: false, // PlaybackCursorが後半の段で止まらないように全描画
    },
    display: {
      scale: currentZoom,
      padding: SCORE_VIEW.padding.slice(),
      layoutMode: alphaTab.LayoutMode.Page,
      staveProfile: alphaTab.StaveProfile.Default,
      ...(Object.keys(resources).length ? { resources } : {}),
    },
    player: {
      // Midy が音を鳴らし、alphaTab は時間軸だけを駆動する
      playerMode: alphaTab.PlayerMode.EnabledExternalMedia,
      scrollElement: alphaTabViewport,
      scrollMode: alphaTab.ScrollMode.Continuous,
      scrollSpeed: 300,
      enableCursor: true,
      // 既定は Line (smooth)。音符ごとのスナップは thin / band
      enableAnimatedBeatCursor: true,
      enableElementHighlighting: true,
      enableUserInteraction: true,
    },
  };

  // APIインスタンスの作成
  api = new alphaTab.AlphaTabApi(alphaTabContainer, settings);
  emit("apiready");

  // ビューポート幅が後から確定したとき（iOS の flex で起きやすい）再描画する
  if (alphaTabViewport && typeof ResizeObserver !== "undefined") {
    let resizeTimer = 0;
    let lastW = getScoreViewWidth();
    new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        const w = getScoreViewWidth();
        if (Math.abs(w - lastW) < 8) return;
        lastW = w;
        if (w >= 32 && api && api.score) forceScoreRerender("resize");
      }, 120);
    }).observe(alphaTabViewport);
  }
  // 作詞者・作曲者のフォントと字号を揃える (wordsFont 基準。タイトル等は触らない)
  // HEADER_FONT.wordsFont が指定されていればそれを、なければ既定の wordsFont を使う
  try {
    const res = api.settings.display.resources;
    const NE = alphaTab.NotationElement;
    const creditFont = HEADER_FONT.wordsFont || res.wordsFont; // 既定: 15px Arial, sans-serif
    if (
      creditFont && res.elementFonts &&
      typeof res.elementFonts.set === "function"
    ) {
      for (
        const el of [
          NE.ScoreWords,
          NE.ScoreArtist,
          NE.ScoreMusic,
          NE.ScoreWordsAndMusic,
        ]
      ) {
        if (el !== undefined) res.elementFonts.set(el, creditFont);
      }
    }
  } catch (_) { /* resources の形が違っても描画は続ける */ }

  // 初期音量
  if (typeof volumeSlider !== "undefined" && volumeSlider) {
    api.masterVolume = parseFloat(volumeSlider.value) / 100;
  }

  // 1. SoundFont ロード進捗
  // soundFontLoad removed (Midy handles audio)

  // 2. SoundFont ロード完了
  // soundFontLoaded removed (Midy handles audio)

  // 3. プレイヤー準備完了
  api.playerReady.on(async () => {
    try {
      // playerReady 時点で alphaTab 内部 MIDI は既にロード済み。
      // ここで loadMidiForScore() を呼ぶと readyForPlayback が再発火して無限再帰になる。
      // Midy 用 MIDI を載せて totalTime を確定してから ExternalMedia を繋ぐ
      await loadMidyFromScore(
        typeof transposeSemitones !== "undefined" ? transposeSemitones : 0,
      );
      if (!setupExternalMedia()) {
        await new Promise((r) => requestAnimationFrame(r));
        setupExternalMedia();
      }
      setupExternalMedia();
      // 読込完了時は先頭にカーソルを置くだけ。api.play はしない（自動再生防止）
      positionMs = 0;
      midyPlaybackActive = false;
      isStarting = false;
      pushCursorPosition(0);
      ensureCursorWatchdog();
      updateStatus("ready", msg("ready"));
      loadingProgress.style.width = "100%";
      loadingOverlay.classList.add("opacity-0");
      setTimeout(() => loadingOverlay.classList.add("d-none"), 200);
    } catch (err) {
      console.error("Midy load failed", err);
      updateStatus("error", msg("failedPrepareAudio"));
      loadingDetail.textContent = String(err.message || err);
      // 音はダメでも楽譜は出す (iOS で AudioContext / WASM が止まったとき用)
      loadingOverlay.classList.add("opacity-0");
      setTimeout(() => loadingOverlay.classList.add("d-none"), 200);
    }
  });

  // 4. Playback状態の変更 (Playing / Paused / Stopped)
  api.playerStateChanged.on((args) => {
    if (args.state === alphaTab.synth.PlayerState.Playing) {
      /* play icon: midi-player handles */
      updateStatus("playing", msg("playing"));
    } else {
      /* play icon: midi-player handles */
      updateStatus("ready", msg("paused"));
    }
  });

  // 5. Playback位置の変更
  api.playerPositionChanged.on((args) => {
    // Finished時刻は Midy の totalTime を正とする (alphaTab の endTime は段ごとに短く来ることがある)
    if (midy) currentTotalTime = durationMsFromMedia();
    else if (args && args.endTime) currentTotalTime = args.endTime;
  });

  // 6. Scoreの読み込み完了
  api.scoreLoaded.on((score) => {
    settleLoad({ ok: true });
    // Transpose: 元の調号を覚えておく。選んであるTranspose (Scoreを切り替えても保つ) をこのScoreにも反映する。
    // LayoutのTranspose (displayTranspositionPitches) はこのあと描画前に適用されるので、ここでは打Tracksの分だけ戻す
    originalKeySignatures = [];
    for (let i = 0; i < score.tracks.length; i++) {
      const staves = [];
      for (let j = 0; j < score.tracks[i].staves.length; j++) {
        const keys = [];
        const bars = score.tracks[i].staves[j].bars;
        for (let k = 0; k < bars.length; k++) keys.push(bars[k].keySignature);
        staves.push(keys);
      }
      originalKeySignatures.push(staves);
    }
    if (transposeSemitones !== 0) applyTrackTransposition(score);

    // Tracks名をLayoutする (1Tracksでも複数でも、最初の段は名前、以降の段は略称)
    score.stylesheet.singleTrackTrackNamePolicy =
      alphaTab.model.TrackNamePolicy.AllSystems;
    score.stylesheet.multiTrackTrackNamePolicy =
      alphaTab.model.TrackNamePolicy.AllSystems;
    score.stylesheet.firstSystemTrackNameMode =
      alphaTab.model.TrackNameMode.FullName;
    score.stylesheet.otherSystemsTrackNameMode =
      alphaTab.model.TrackNameMode.ShortName;
    score.stylesheet.firstSystemTrackNameOrientation =
      alphaTab.model.TrackNameOrientation.Horizontal;
    score.stylesheet.otherSystemsTrackNameOrientation =
      alphaTab.model.TrackNameOrientation.Horizontal;

    // ヘッダー配置を MusicXML credit-words に近づける
    // (lyricist = 左、composer/music = 右)。osmd-player の表示に合わせる
    applyHeaderFooterLayout(score);

    fillTrackNames(score);
    buildTrackSelector(score);
    updateLyricsAvailability(score);
  });

  // 7. レンダリング開始/Finished
  api.renderStarted.on(() => {
    // レンダリング中
  });

  api.renderFinished.on(() => {
    // 楽譜の描画完了時点で表示する。
    // iOS では playerReady / Midy 準備が遅れたり失敗したりしても、楽譜自体は見えるようにする。
    loadingProgress.style.width = "80%";
    loadingOverlay.classList.add("opacity-0");
    setTimeout(() => loadingOverlay.classList.add("d-none"), 200);

    // SVG が空、または幅 0 で描画されていたら、レイアウト後にもう一度
    const hasSvg =
      !!(alphaTabContainer && alphaTabContainer.querySelector("svg, canvas"));
    if (!hasSvg || getScoreViewWidth() < 32) {
      whenScoreViewportReady(() => forceScoreRerender("renderFinished-empty"));
    }
  });

  // Note namesは描画結果の座標が確定してから描く (Zoom・Tracks・Lyrics・レイアウトの変更で描き直される)
  api.postRenderFinished.on(() => {
    drawNoteNames();
    emit("rendered");
  });

  // 8. エラーハンドリング
  api.error.on((err) => {
    console.error("alphaTab Error:", err);
    // Scoreの形式のエラーだけが、Scoreの読み込みの失敗 (音源などのエラーは対象外)
    if (
      err.type === alphaTab.AlphaTabErrorType.Format ||
      err.type === alphaTab.AlphaTabErrorType.AlphaTex
    ) {
      settleLoad({ ok: false, reason: err.message });
    }
    updateStatus("error", msg("anErrorOccurred"));
    loadingTitle.textContent = msg("loadError");
    loadingDetail.textContent = err.message || msg("failedLoadScoreOrSf");
  });

  // 8'. 小節・音符クリックでその位置へシークして再生 (osmd-player と同じ: midy.seekTo)
  // alphaTab は mouseup で tickPosition を動かしてから beatMouseUp を出す。
  // noteMouseUp と beatMouseUp が連続するため、seekToBeatAndPlay 側でデバウンスする。
  api.beatMouseUp.on((beat) => {
    if (!beat) return;
    // 範囲選択（始点≠終点）のときは alphaTab の playbackRange に任せる
    if (api.playbackRange) {
      const r = api.playbackRange;
      if (
        r.startTick != null && r.endTick != null && r.startTick !== r.endTick
      ) return;
    }
    seekToBeatAndPlay(beat);
  });
  api.noteMouseUp.on((note) => {
    if (!note || !note.beat) return;
    if (api.playbackRange) {
      const r = api.playbackRange;
      if (
        r.startTick != null && r.endTick != null && r.startTick !== r.endTick
      ) return;
    }
    seekToBeatAndPlay(note.beat);
  });

  // 初期のScore (?q= で渡されたもの、無ければサンプル)
  loadInitialScore();
}

// MusicXML データのロード処理
// Scoreの読み込みの結果。alphaTab は結果を scoreLoaded / error のイベントで知らせるので、
// 読み込みを始めるたびに待ち合わせを作り、イベントが来たら解決する
let pendingLoad = null;

function settleLoad(result) {
  if (!pendingLoad) return;
  pendingLoad(result);
  pendingLoad = null;
}

// Scoreを読み込む。形式 (Guitar Pro・MusicXML・Capella・alphaTex) は alphaTab が中身から判定する。
// 結果 { ok, reason } を返す。quiet でなければ、読めなかったときに alert で知らせる

function loadMusicXmlData(xmlData, title, quiet = false) {
  if (!api) {
    return Promise.resolve({
      ok: false,
      reason: "alphaTab の準備ができていません",
    });
  }
  settleLoad({ ok: false, superseded: true }); // 前の読み込みが終わっていなければ、切り替える
  const result = new Promise((resolve) => {
    pendingLoad = resolve;
  });

  loadingOverlay.classList.remove("d-none", "opacity-0");
  loadingTitle.textContent = msg("parsingScore");
  loadingDetail.textContent = title
    ? msg("loadingTitle", { title })
    : msg("parsingScore");
  loadingProgress.style.width = "30%";

  try {
    // 文字列 (alphaTex など) は Uint8Array に変換
    const scoreData = typeof xmlData === "string"
      ? new TextEncoder().encode(xmlData)
      : xmlData;

    // MusicXML のTracks名 (Layout用)。.mxl (zip) など、MusicXML のテキストでないものは読まない
    let text = typeof xmlData === "string" ? xmlData : "";
    if (!text && xmlData instanceof Uint8Array && xmlData[0] === 0x3c) {
      text = new TextDecoder().decode(xmlData);
    }
    lastPartNames = readPartNames(text);

    // [-1] = 全TracksをLayout (指定しないと alphaTab は先頭トラックだけをLayoutする)
    api.load(scoreData, [-1]);
  } catch (err) {
    console.error(msg("failedLoadScore"), err);
    settleLoad({ ok: false, reason: err.message });
  }

  result.then((outcome) => {
    if (outcome.ok || outcome.superseded) return;
    loadingOverlay.classList.add("d-none");
    if (quiet) return;
    showNotice("warning", msg("scoreCouldNotBeLoaded"), [
      title || "",
      msg("supportsFormats", { formats: SUPPORTED_TEXT }),
      msg("details", { reason: outcome.reason }),
    ]);
  });
  return result;
}

// ---- ?q=<ScoreのURL> ----
// ScoreのURLを ?q= で渡されたら、サンプルの代わりにそれを初期状態で開く (取得は <head> で始めている)
const SUPPORTED_TEXT =
  "Guitar Pro (.gp / .gp3 / .gp4 / .gp5 / .gpx)、MusicXML (.musicxml / .xml / .mxl)、Capella (.capx)、alphaTex (.alphatex / .tex)";

// Bootstrap の alert で知らせる。文字は textContent で入れるので、URL に何が入っていても HTML として解釈されない
function showNotice(type, title, lines) {
  const box = document.createElement("div");
  box.className = `alert alert-${type} alert-dismissible fade show shadow mb-2`;
  box.setAttribute("role", "alert");
  const heading = document.createElement("div");
  heading.className = "fw-bold";
  heading.textContent = title;
  box.append(heading);
  for (let i = 0; i < lines.length; i++) {
    const line = document.createElement("div");
    line.className = "small text-break";
    line.textContent = lines[i];
    box.append(line);
  }
  const close = document.createElement("button");
  close.type = "button";
  close.className = "btn-close";
  close.setAttribute("aria-label", "Close");
  close.addEventListener("click", () => Alert.getOrCreateInstance(box).close());
  box.append(close);
  document.getElementById("alertArea").append(box);
}

// URL の最後の名前 (無ければ score)
function urlLastName(url) {
  try {
    return decodeURIComponent(
      new URL(url, location.href).pathname.split("/").pop() || "",
    ) || "score";
  } catch (_err) {
    return "score";
  }
}

// 開けなかった理由を alert で知らせる
function showUnsupported(request, response, reason) {
  const lines = [
    request.url,
    msg("supportsFormats", { formats: SUPPORTED_TEXT }),
    `Content-Type: ${response.headers.get("content-type") || msg("none")}`,
  ];
  if (reason) lines.push(msg("details", { reason }));
  showNotice("warning", msg("unsupportedFormat"), lines);
}

// 形式 (Guitar Pro・MusicXML・Capella・alphaTex) は alphaTab が中身から判定する。読めなければ非対応
async function openQueryScore(bytes, request, response) {
  const result = await loadMusicXmlData(bytes, urlLastName(request.url), true);
  if (!result.ok) {
    showUnsupported(request, response, result.reason);
    return false;
  }
  return true;
}

// ?q= のScoreを取得して開く。開けたら true。開けないときは理由を alert で知らせて false
async function loadScoreFromQuery() {
  const request = scoreRequest;
  let response;
  try {
    response = await request.promise;
  } catch (_err) {
    showNotice("danger", msg("couldNotFetchScore"), [
      request.url,
      "ネットワークに繋がっていないか、サーバーが他のサイトからの読み込み (CORS) を許可していない可能性があります。",
    ]);
    return false;
  }
  if (!response.ok) {
    showNotice("danger", msg("couldNotFetchScore"), [
      request.url,
      `HTTP ${response.status} ${response.statusText}`,
    ]);
    return false;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  return await openQueryScore(bytes, request, response);
}

// 初期状態のScore。?q= で渡されたものがあればそれを、無い (開けない) ときはサンプルを開く
async function loadInitialScore() {
  if (scoreRequest && await loadScoreFromQuery()) return;
  await loadSampleScore();
}

// サンプル曲のロード（fetch試行 -> 失敗時はインラインフォールバック）
async function loadSampleScore() {
  try {
    const res = await fetch(SAMPLE_URL);
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    const buffer = await res.arrayBuffer();
    loadMusicXmlData(new Uint8Array(buffer), SAMPLE_TITLE);
  } catch (e) {
    console.error(msg("fetchSampleFailed"), e);
    if (loadingTitle) loadingTitle.textContent = msg("loadError");
    if (loadingDetail) loadingDetail.textContent = String(e.message || e);
    showNotice("danger", msg("couldNotFetchScore"), [
      String(SAMPLE_URL),
      String(e.message || e),
    ]);
  }
}

// ---- Note namesLayout ----
// Note namesの体系は NOTE_NAME_SYSTEMS に登録する。Layoutは format() の結果だけで決まるので、日本語などを足すときは
// ここに1つ足して、<select id="noteNameSystem"> に <option> を足すだけでよい (選択肢が1つの間はセレクトは隠れる)。
//   pitch = { step: 0..6 (C D E F G A B), alter: -2..2 (♭♭ ♭ 変化None ♯ ♯♯), octave: 科学的Note namesの番号 (C4 = 中央のド) }
//   例 (日本語・固定ド): japanese: { label: '日本語 (ド レ ミ)', format: (pitch) => ['ド', 'レ', 'ミ', 'ファ', 'ソ', 'ラ', 'シ'][pitch.step] + ACCIDENTAL_SYMBOLS[pitch.alter + 2] }
//   例 (日本語・ハニホ): '嬰'・'変' を前に付けるなど、format() の中で自由に組み立てられる
const ACCIDENTAL_SYMBOLS = ["♭♭", "♭", "", "♯", "♯♯"];
const NOTE_NAME_SYSTEMS = {
  english: {
    label: "English (C D E)",
    format: (pitch) =>
      "CDEFGAB"[pitch.step] + ACCIDENTAL_SYMBOLS[pitch.alter + 2],
  },
};

function setupNoteNameSystems(select) {
  for (const key of Object.keys(NOTE_NAME_SYSTEMS)) {
    const option = document.createElement("option");
    option.value = key;
    option.textContent = NOTE_NAME_SYSTEMS[key].label;
    select.appendChild(option);
  }
  select.classList.toggle("d-none", select.options.length < 2);
}

// Note namesのラベルの配置。常に符頭のすぐ近くに置く。
// 基本は符幹と反対側 (符幹が上向きの音は符頭の下、下向きの音は上、符幹のない音は上)。
// そこがLyricsなどの文字と重なるとき (大譜表では、上段のLyricsが下段の音符の上に来る) だけ、符幹側へ逃がす。
// 符幹と重ならないよう、符幹側では符頭の中心から符幹と反対方向へずらす。和音は縦に積み重なるので、音符の左に置く。
//   spec = { text, head: { left, top, width, height }, stem: 'up' | 'down' | 'none', isChord }
//   座標は全てオーバーレイ内。obstacles は避ける文字の矩形
function collectTextObstacles(root, origin) {
  // <text> 要素の外接矩形は、入れ子の tspan などで実際の文字より大きくなる (Verovio のテンポ表記など) ので、
  // 文字列ごとの矩形 (Range) を使う。alphaTab は音符や休符などの記号も <text> (音楽記号フォントの私用領域の文字) で描くので、除く
  const obstacles = [];
  const range = document.createRange();
  const texts = root.querySelectorAll("svg text");
  for (let i = 0; i < texts.length; i++) {
    const walker = document.createTreeWalker(texts[i], NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (/^[\s\uE000-\uF8FF]*$/.test(node.nodeValue)) continue;
      range.selectNodeContents(node);
      const rects = range.getClientRects();
      for (let j = 0; j < rects.length; j++) {
        if (rects[j].width === 0 || rects[j].height === 0) continue;
        obstacles.push({
          left: rects[j].left - origin.left - 1,
          top: rects[j].top - origin.top - 1,
          right: rects[j].right - origin.left + 1,
          bottom: rects[j].bottom - origin.top + 1,
        });
      }
    }
  }
  return obstacles;
}

function hitsObstacle(box, obstacles) {
  for (let i = 0; i < obstacles.length; i++) {
    const o = obstacles[i];
    if (
      box.left < o.right && box.right > o.left && box.top < o.bottom &&
      box.bottom > o.top
    ) return true;
  }
  return false;
}

function createNoteNameLabels(specs, obstacles) {
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < specs.length; i++) {
    const { text, head, stem, isChord } = specs[i];
    const fontSize = Math.max(8, Math.round(head.height * 1.15));
    const width = text.length * fontSize * 0.62;
    const centerX = head.left + head.width / 2;
    const label = document.createElement("span");
    label.className = "note-name";
    label.textContent = text;
    label.style.fontSize = fontSize + "px";
    if (isChord) {
      label.style.left = (head.left - 2) + "px";
      label.style.top = (head.top + head.height / 2) + "px";
      label.style.transform = "translate(-100%, -50%)";
      fragment.appendChild(label);
      continue;
    }
    // 置き場所の候補: above / below (符頭の真上・真下)。align: 符頭の中心を基準に、中央・右へ伸ばす・左へ伸ばす
    const place = (side, align) => {
      const x = align === "center"
        ? centerX - width / 2
        : align === "right"
        ? centerX
        : centerX - width;
      const y = side === "above"
        ? head.top - 1 - fontSize
        : head.top + head.height + 1;
      return {
        side,
        align,
        box: { left: x, right: x + width, top: y, bottom: y + fontSize },
      };
    };
    const preferred = place(stem === "up" ? "below" : "above", "center");
    let chosen = preferred;
    if (hitsObstacle(preferred.box, obstacles)) {
      // 符幹は、上向きなら符頭の右端、下向きなら左端にあるので、その反対方向へずらす
      const fallback = place(
        stem === "up" ? "above" : "below",
        stem === "up" ? "left" : stem === "down" ? "right" : "center",
      );
      if (!hitsObstacle(fallback.box, obstacles)) chosen = fallback;
    }
    label.style.left = centerX + "px";
    label.style.top =
      (chosen.side === "above" ? head.top - 1 : head.top + head.height + 1) +
      "px";
    const shiftX = chosen.align === "center"
      ? "-50%"
      : chosen.align === "right"
      ? "0"
      : "-100%";
    label.style.transform = `translate(${shiftX}, ${
      chosen.side === "above" ? "-100%" : "0"
    })`;
    fragment.appendChild(label);
  }
  return fragment;
}

// alphaTab は MusicXML の alter を音の高さ (tone) に畳み込み、♯/♭ の綴りは調号から決めて描く。
// 描かれる綴りと同じになるよう、同じ規則 (調号に合う綴り → 無ければ ♯ 系/♭ 系の既定) でNote namesを決める。
const STEP_SEMITONES = [0, 2, 4, 5, 7, 9, 11];
const SHARP_KEY_STEPS = [3, 0, 4, 1, 5, 2, 6]; // 調号の ♯ が付く順 (F C G D A E B)
const FLAT_KEY_STEPS = [6, 2, 5, 1, 4, 0, 3]; // 調号の ♭ が付く順 (B E A D G C F)
const SHARP_SPELLINGS = [
  [0, 0],
  [0, 1],
  [1, 0],
  [1, 1],
  [2, 0],
  [3, 0],
  [3, 1],
  [4, 0],
  [4, 1],
  [5, 0],
  [5, 1],
  [6, 0],
];
const FLAT_SPELLINGS = [
  [0, 0],
  [1, -1],
  [1, 0],
  [2, -1],
  [2, 0],
  [3, 0],
  [4, -1],
  [4, 0],
  [5, -1],
  [5, 0],
  [6, -1],
  [6, 0],
];

function keySignatureOffset(keySignature, step) {
  if (keySignature > 0) {
    for (let i = 0; i < keySignature; i++) {
      if (SHARP_KEY_STEPS[i] === step) return 1;
    }
  } else if (keySignature < 0) {
    for (let i = 0; i < -keySignature; i++) {
      if (FLAT_KEY_STEPS[i] === step) return -1;
    }
  }
  return 0;
}

function spellMidiNote(noteValue, keySignature) {
  const chroma = ((noteValue % 12) + 12) % 12;
  let step = -1;
  let alter = 0;
  for (let candidate = 0; candidate < 7; candidate++) {
    const offset = keySignatureOffset(keySignature, candidate);
    if ((STEP_SEMITONES[candidate] + offset + 12) % 12 === chroma) {
      step = candidate;
      alter = offset;
      break;
    }
  }
  if (step < 0) {
    const spelling =
      (keySignature < 0 ? FLAT_SPELLINGS : SHARP_SPELLINGS)[chroma];
    step = spelling[0];
    alter = spelling[1];
  }
  const octave = Math.floor((noteValue - (STEP_SEMITONES[step] + alter)) / 12) -
    1;
  return { step, alter, octave };
}

// Note namesは alphaTab のオーバーレイ (#alphaTab 内) に描く。座標は描画結果 (boundsLookup) の値をそのまま使う
const noteNameOverlay = document.createElement("div");
noteNameOverlay.className = "note-names";

function drawNoteNames() {
  if (!noteNameOverlay.isConnected) {
    alphaTabContainer.appendChild(noteNameOverlay);
  }
  noteNameOverlay.textContent = "";
  if (!chkNoteNames.checked) return;
  const lookup = api.renderer ? api.renderer.boundsLookup : null;
  if (!lookup || !lookup.isFinished) return;
  const system = NOTE_NAME_SYSTEMS[noteNameSystemSelect.value];
  const origin = alphaTabContainer.getBoundingClientRect();
  const specs = [];
  for (const staffSystem of lookup.staffSystems) {
    for (const masterBar of staffSystem.bars) {
      for (const barBounds of masterBar.bars) {
        const staffMiddle = barBounds.realBounds.y + barBounds.realBounds.h / 2;
        for (const beatBounds of barBounds.beats) {
          if (!beatBounds.notes) continue;
          const isChord = beatBounds.notes.length > 1;
          for (const noteBounds of beatBounds.notes) {
            const note = noteBounds.note;
            const bar = note.beat.voice.bar;
            if (!bar.staff.showStandardNotation || bar.staff.isPercussion) {
              continue; // タブ譜・打Tracksには付けない
            }
            const pitch = spellMidiNote(note.displayValue, bar.keySignature);
            const bounds = noteBounds.noteHeadBounds;
            const head = {
              left: bounds.x,
              top: bounds.y,
              width: bounds.w,
              height: bounds.h,
            };
            // alphaTab は符幹の向きを公開しないので、作図の通例 (五線の中央以下の音は符幹が上向き、上の音は下向き、全音符には符幹がない) から決める
            const stem = note.beat.duration <= 1
              ? "none"
              : head.top + head.height / 2 >= staffMiddle
              ? "up"
              : "down";
            specs.push({ text: system.format(pitch), head, stem, isChord });
          }
        }
      }
    }
  }
  noteNameOverlay.appendChild(
    createNoteNameLabels(
      specs,
      collectTextObstacles(alphaTabContainer, origin),
    ),
  );
}

// ---- Transpose ----
// 半音単位。Layoutは displayTranspositionPitches (Layoutだけを移す) と調号の付け替えで、演奏は changeTrackTranspositionPitch で行う。
// alphaTab は調号をTransposeしないので、元の調号を覚えておいて、Transposeした調号に置き換える
// (♯/♭ の綴りは調号から決まるので、これでTranspose後の調に合った綴りになる)。打TracksはTransposeしない。
const TRANSPOSE_RANGE = 12;
let transposeSemitones = 0;
let originalKeySignatures = []; // [トラック][五線][小節] の元の調号

function setupTransposeSelect(select) {
  for (
    let semitones = -TRANSPOSE_RANGE;
    semitones <= TRANSPOSE_RANGE;
    semitones++
  ) {
    const option = document.createElement("option");
    option.value = String(semitones);
    option.textContent = semitones > 0 ? `+${semitones}` : String(semitones);
    option.selected = semitones === 0;
    select.appendChild(option);
  }
}

// 調号 (♯の数が正、♭の数が負) を半音数だけ移す。5度上 (♯が1つ増える) = 7半音
function transposeKeySignature(keySignature, semitones) {
  const fifths = (((keySignature + 7 * semitones) % 12) + 12) % 12;
  return fifths > 6 ? fifths - 12 : fifths;
}

function isPercussionTrack(track) {
  return track.staves.length > 0 && track.staves[0].isPercussion;
}

function applyTrackTransposition(score) {
  const pitches = [];
  for (let i = 0; i < score.tracks.length; i++) {
    pitches.push(isPercussionTrack(score.tracks[i]) ? 0 : transposeSemitones);
  }
  api.settings.notation.displayTranspositionPitches = pitches;
  // 読み込み時に適用済みのSettingsは前のScoreの配列のままなので、モデルの値も直接合わせる (applyPitchOffsets と同じ符号)
  for (let i = 0; i < score.tracks.length; i++) {
    for (let j = 0; j < score.tracks[i].staves.length; j++) {
      score.tracks[i].staves[j].displayTranspositionPitch = -pitches[i];
    }
  }
  // 調号は五線ごとの小節が持っている (MasterBar.keySignature は最初の五線にしか届かない)
  for (
    let i = 0;
    i < score.tracks.length && i < originalKeySignatures.length;
    i++
  ) {
    if (isPercussionTrack(score.tracks[i])) continue;
    for (let j = 0; j < score.tracks[i].staves.length; j++) {
      const bars = score.tracks[i].staves[j].bars;
      for (let k = 0; k < bars.length; k++) {
        bars[k].keySignature = transposeKeySignature(
          originalKeySignatures[i][j][k],
          transposeSemitones,
        );
      }
    }
  }
}

// 演奏のTransposeは Midy 側の MIDI を差し替えて行う (alphaTab 内蔵シンセの changeTrackTranspositionPitch は使わない)
// Playback中・Paused中でも位置を保って差し替え、Playback中なら続けてPlaybackする (osmd-player の swapMidi と同じ方針)
async function swapMidi(midiBytes) {
  if (!midy || !midiPlayer) return;
  const wasPlaying = midy.isPlaying;
  const wasActive = wasPlaying || midy.isPaused;
  const savedMs = positionMs;
  suppressStopReset = true;
  try {
    if (wasActive) {
      if (midy.isPlaying && midiPlayer.handleStop) {
        await midiPlayer.handleStop();
      } else if (typeof midy.stop === "function") await midy.stop();
    }
    await midiPlayer.loadMIDI(midiBytes);
    currentTotalTime = mediaDurationMs();
  } finally {
    suppressStopReset = false;
  }
  if (!wasActive) {
    pendingStartMs = 0;
    positionMs = 0;
    showPlayerPosition(0);
    return;
  }
  // start は先頭から始まるので、位置を覚えておいて started 後に適用する
  pendingStartMs = savedMs;
  if (wasPlaying) {
    startPlayback();
  } else {
    seekMidy(savedMs);
    showPlayerPosition(savedMs);
  }
}

async function changeTransposition(semitones) {
  transposeSemitones = semitones;
  if (!api || !api.score) return;
  applyTrackTransposition(api.score);
  api.updateSettings();
  api.render();
  // LayoutTransposeは displayTranspositionPitches のみなので、MIDI は別途半音シフトする
  if (api.isReadyForPlayback && midyReady) {
    try {
      const { bytes, tickShift, tickLookup } = createMidiBytes();
      const tempoMap = readTempoMap(bytes);
      midiTempoMap = tempoMap;
      midiTickShift = tickShift;
      midiTickLookup = tickLookup;
      metronomeBeats = buildMetronomeBeats(api.score, tempoMap, tickShift);
      if (!metronomeBeats.length) ensureMetronomeBeatsFallback();
      const midiBytes = transposeSemitones !== 0
        ? transposeMidiBytes(bytes, transposeSemitones)
        : bytes;
      await swapMidi(midiBytes);
      emit("midiloaded");
    } catch (err) {
      console.error("changeTransposition: MIDI reload failed", err);
      updateStatus("error", msg("failedTransposeAudio"));
    }
  }
}

// ---- Print ----
// LayoutしているScore (Tracksの絞り込み・Transpose・Lyrics・Note names・ZoomのSettingsをそのまま反映) を、A4縦のページに分けてPrintする。
// Print幅に合わせてScoreを組み直し (段の折り返しが変わる)、段の切れ目でページを分けてPrint用の領域に並べてから、Printダイアログを開く。
// 画面のLayoutをそのまま複製して切り分けるので、Note namesやLyricsもそのままPrintされる。Cursorや演奏中の色は含めない。
const PRINT_WIDTH_PX = 703; // A4縦から余白12mmずつを引いた幅 (96dpi)
const PRINT_HEIGHT_PX = 960; // 余白・プリンタ誤差を見込んで余裕を持たせる
const PRINT_LABEL_PAD = 14; // 段の上にはみ出すNote namesなどのための余白
const printRoot = document.createElement("div");
printRoot.id = "printRoot";
document.body.appendChild(printRoot);
let printing = false;

// source (Layout中のScoreの要素) を複製して、段の切れ目でページに分ける。systems は source 内での各段の { top, bottom }
// (Lyricsを含む)。contentLeft は source 内でのScoreの左端、cleanCopy は複製からPrintに要らないもの (Cursorなど) を取り除く関数
// alphaTab の段は position:absolute なので、1枚の長い紙では2ページ目以降が印刷で欠ける。
// 段の切れ目でページに分け、各ページに overflow:hidden + top オフセットで切り出す。
function measureSystemsFromDom() {
  const surfaceEl = alphaTabContainer.querySelector(".at-surface");
  const systems = [];
  if (!surfaceEl) return systems;
  const kids = surfaceEl.children;
  for (let i = 0; i < kids.length; i++) {
    const el = kids[i];
    // フッター (rendered by alphaTab) など高さの小さい末尾は段として扱わないこともあるが、含めてよい
    const top = parseFloat(el.style.top);
    const h = el.offsetHeight || parseFloat(el.style.height) || 0;
    if (!Number.isFinite(top) || h <= 0) continue;
    systems.push({ top, bottom: top + h, el });
  }
  systems.sort((a, b) => a.top - b.top);
  return systems;
}

function measureScoreHeight(systems) {
  let contentHeight = 0;
  if (systems && systems.length) {
    contentHeight = systems[systems.length - 1].bottom;
  }
  const surfaceEl = alphaTabContainer.querySelector(".at-surface");
  if (surfaceEl) {
    contentHeight = Math.max(
      contentHeight,
      surfaceEl.scrollHeight || 0,
      surfaceEl.offsetHeight || 0,
    );
  }
  const lookup = api.renderer && api.renderer.boundsLookup;
  if (lookup && lookup.staffSystems) {
    for (const staffSystem of lookup.staffSystems) {
      const vb = staffSystem.realBounds || staffSystem.visualBounds;
      if (vb) {
        contentHeight = Math.max(contentHeight, vb.y + vb.h + PRINT_LABEL_PAD);
      }
    }
  }
  return Math.max(
    contentHeight,
    alphaTabContainer.scrollHeight || 0,
    alphaTabContainer.offsetHeight || 0,
    1,
  );
}

function paginateForPrint(source, systems, contentHeight, cleanCopy) {
  const totalH = Math.max(contentHeight || 0, 1);
  const totalW = Math.max(source.offsetWidth || 0, PRINT_WIDTH_PX);

  // 段の境目 (前段の下と次段の上の中間)。先頭は 0
  const breaks = [0];
  for (let i = 1; i < systems.length; i++) {
    const gapStart = systems[i - 1].bottom;
    const gapEnd = systems[i].top;
    breaks.push(gapStart <= gapEnd ? (gapStart + gapEnd) / 2 : gapStart);
  }

  // PRINT_HEIGHT を超えない範囲で段の境目にページを切る
  const starts = [0];
  let pageStart = 0;
  for (let i = 1; i < breaks.length; i++) {
    const nextBreak = i + 1 < breaks.length ? breaks[i + 1] : totalH;
    // この段を含めた終端
    if (nextBreak - pageStart > PRINT_HEIGHT_PX && breaks[i] > pageStart) {
      starts.push(breaks[i]);
      pageStart = breaks[i];
    }
  }
  // 段が取れないときは固定高で短冊分割
  if (systems.length === 0 && totalH > PRINT_HEIGHT_PX) {
    for (let y = PRINT_HEIGHT_PX; y < totalH; y += PRINT_HEIGHT_PX) {
      starts.push(y);
    }
  }

  const fragment = document.createDocumentFragment();
  for (let i = 0; i < starts.length; i++) {
    const end = i + 1 < starts.length ? starts[i + 1] : totalH;
    const sliceH = Math.max(1, end - starts[i]);
    // 1段が用紙より高くても切らない。サブピクセル欠け防止で少し余白
    const pageH = sliceH + 4;
    const page = document.createElement("div");
    page.className = "print-page";
    const fit = totalW > PRINT_WIDTH_PX + 0.5 ? PRINT_WIDTH_PX / totalW : 1;
    const pageHFit = fit < 1 ? Math.max(1, (end - starts[i]) * fit + 4) : pageH;
    page.style.cssText =
      `position:relative;overflow:hidden;background:#fff;width:${PRINT_WIDTH_PX}px;height:${pageHFit}px;`;
    const copy = source.cloneNode(true);
    copy.removeAttribute("id");
    if (fit < 1) {
      // scale 後に starts[i] がページ上端に来るよう top も scale する
      copy.style.cssText = `position:absolute;margin:0;left:0;top:${
        -starts[i] * fit
      }px;width:${totalW}px;height:${totalH}px;overflow:visible;text-align:left;transform:scale(${fit});transform-origin:top left;`;
    } else {
      copy.style.cssText = `position:absolute;margin:0;left:0;top:${-starts[
        i
      ]}px;width:${totalW}px;height:${totalH}px;overflow:visible;text-align:left;`;
    }
    const surface = copy.querySelector(".at-surface");
    if (surface) {
      surface.style.overflow = "visible";
      surface.style.width = totalW + "px";
      surface.style.height = totalH + "px";
      surface.style.position = "relative";
    }
    cleanCopy(copy);
    // ページ外の音名を除去
    const labels = copy.querySelectorAll(".note-name");
    for (let j = 0; j < labels.length; j++) {
      const y = parseFloat(labels[j].style.top);
      if (Number.isFinite(y) && (y < starts[i] - 8 || y > end + 8)) {
        labels[j].remove();
      }
    }
    page.appendChild(copy);
    fragment.appendChild(page);
  }
  return fragment;
}

function startPrint(pages, restore) {
  printRoot.textContent = "";
  printRoot.appendChild(pages);
  const toolbarEl = document.getElementById("toolbar");
  if (toolbarEl) {
    const inst = Offcanvas.getInstance(toolbarEl);
    if (inst) inst.hide();
  }
  document.querySelectorAll(".offcanvas-backdrop").forEach((el) => el.remove());
  document.body.classList.remove("offcanvas-backdrop", "modal-open");
  document.body.style.removeProperty("overflow");
  document.body.style.removeProperty("padding-right");
  document.body.classList.add("printing");
  void printRoot.offsetHeight;
  const cleanup = () => {
    document.body.classList.remove("printing");
    printRoot.textContent = "";
    restore();
    printing = false;
  };
  globalThis.addEventListener("afterprint", cleanup, { once: true });
  setTimeout(() => {
    if (printing) cleanup();
  }, 60000);
  requestAnimationFrame(() => {
    setTimeout(() => globalThis.print(), 100);
  });
}

function removeAll(root, selector) {
  const elements = root.querySelectorAll(selector);
  for (let i = 0; i < elements.length; i++) elements[i].remove();
}

function renderAndWait() {
  return new Promise((resolve) => {
    const unsubscribe = api.postRenderFinished.on(() => {
      unsubscribe();
      resolve();
    });
    api.render();
  });
}

async function renderForPrint() {
  await renderAndWait();
  if (alphaTabViewport) {
    const prevTop = alphaTabViewport.scrollTop;
    alphaTabViewport.scrollTop = alphaTabViewport.scrollHeight;
    await new Promise((resolve) => setTimeout(resolve, 80));
    alphaTabViewport.scrollTop = 0;
    await new Promise((resolve) => setTimeout(resolve, 80));
    alphaTabViewport.scrollTop = prevTop;
  }
  let lastCount = -1;
  let lastHeight = -1;
  for (let attempt = 0; attempt < 80; attempt++) {
    const surface = alphaTabContainer.querySelector(".at-surface");
    const count = surface ? surface.querySelectorAll("svg").length : 0;
    const height = surface
      ? (surface.scrollHeight || surface.offsetHeight || 0)
      : 0;
    const lookupReady = !!(api.renderer && api.renderer.boundsLookup &&
      api.renderer.boundsLookup.isFinished);
    // 幅は PRINT_WIDTH ぴったり、または収めるために縮小した幅でもよい
    const ready = surface !== null &&
      surface.offsetWidth > 0 &&
      count > 0 &&
      count === lastCount &&
      height > 0 &&
      height === lastHeight &&
      lookupReady;
    if (ready) return;
    lastCount = count;
    lastHeight = height;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function printScore() {
  if (printing || !api.score) return;
  printing = true;
  const previousLayout = api.settings.display.layoutMode;
  if (previousLayout !== alphaTab.LayoutMode.Page) {
    api.settings.display.layoutMode = alphaTab.LayoutMode.Page;
    api.updateSettings();
  }
  const previousLazyLoading = api.settings.core.enableLazyLoading;
  const previousScale = api.settings.display.scale;
  api.settings.core.enableLazyLoading = false;
  api.settings.display.scale = currentZoom;
  api.updateSettings();
  alphaTabContainer.style.width = PRINT_WIDTH_PX + "px";
  alphaTabContainer.style.maxWidth = PRINT_WIDTH_PX + "px";
  const prevViewportOverflow = alphaTabViewport
    ? alphaTabViewport.style.overflow
    : "";
  const prevViewportHeight = alphaTabViewport
    ? alphaTabViewport.style.height
    : "";
  if (alphaTabViewport) {
    alphaTabViewport.style.overflow = "visible";
    alphaTabViewport.style.height = "auto";
  }
  const restore = () => {
    if (alphaTabViewport) {
      alphaTabViewport.style.overflow = prevViewportOverflow;
      alphaTabViewport.style.height = prevViewportHeight;
    }
    alphaTabContainer.style.width = "";
    alphaTabContainer.style.maxWidth = "";
    api.settings.core.enableLazyLoading = previousLazyLoading;
    api.settings.display.scale = previousScale;
    if (previousLayout !== alphaTab.LayoutMode.Page) {
      api.settings.display.layoutMode = previousLayout;
    }
    api.updateSettings();
    api.render();
  };
  try {
    await renderForPrint();
    // はみ出す場合はスケールを落として幅に収める
    const surface = alphaTabContainer.querySelector(".at-surface");
    let contentW = 0;
    if (surface) {
      contentW = Math.max(surface.scrollWidth || 0, surface.offsetWidth || 0);
      const svgs = surface.querySelectorAll("svg");
      for (let i = 0; i < svgs.length; i++) {
        contentW = Math.max(contentW, svgs[i].getBoundingClientRect().width);
      }
    }
    if (contentW > PRINT_WIDTH_PX + 0.5) {
      const fitScale = currentZoom * (PRINT_WIDTH_PX / contentW) * 0.98;
      api.settings.display.scale = fitScale;
      api.updateSettings();
      await renderForPrint();
    }
    // 印刷レイアウトに合わせて音名を付け直す
    drawNoteNames();
    const systems = measureSystemsFromDom();
    const contentHeight = measureScoreHeight(systems);
    const pages = paginateForPrint(
      alphaTabContainer,
      systems,
      contentHeight,
      (copy) => {
        removeAll(copy, ".at-cursors, .at-selection");
        const highlighted = copy.querySelectorAll(".at-highlight");
        for (let i = 0; i < highlighted.length; i++) {
          highlighted[i].classList.remove("at-highlight");
        }
      },
    );
    startPrint(pages, restore);
  } catch (err) {
    console.error("printScore failed", err);
    restore();
    printing = false;
  }
}

// ---- Lyrics ----
// LyricsのないScoreではチェックボックスを無効にする。オン/オフのSettingsはScoreを切り替えても保つ (api.settings に残る)
function scoreHasLyrics(score) {
  for (let t = 0; t < score.tracks.length; t++) {
    const staves = score.tracks[t].staves;
    for (let s = 0; s < staves.length; s++) {
      const bars = staves[s].bars;
      for (let b = 0; b < bars.length; b++) {
        const voices = bars[b].voices;
        for (let v = 0; v < voices.length; v++) {
          const beats = voices[v].beats;
          for (let k = 0; k < beats.length; k++) {
            if (beats[k].lyrics && beats[k].lyrics.length > 0) return true;
          }
        }
      }
    }
  }
  return false;
}

function updateLyricsAvailability(score) {
  const hasLyrics = scoreHasLyrics(score);
  chkLyrics.disabled = !hasLyrics;
  lyricsLabel.classList.toggle("opacity-50", !hasLyrics);
  lyricsLabel.title = hasLyrics
    ? "Show lyrics"
    : "このScoreにLyricsはありません";
}

// ---- Tracks名の補完 ----
// MusicXMLで楽器名が非表示 (print-object="no") だったり空だったりしても、名前を補って表示する。
// 優先順位: part-name > part-name-display > instrument-name > MIDIプログラム名 > "Part N"
// GM の音色名は、多言語化のため HTML の <template id="midi-instrument"> に書いてある (番号順に 128 個)
function readGmProgramNames() {
  const template = document.querySelector("#midi-instrument");
  const options = template.content.querySelectorAll("option");
  const names = [];
  for (let i = 0; i < options.length; i++) {
    names.push(options[i].textContent);
  }
  return names;
}
const GM_PROGRAM_NAMES = readGmProgramNames();

function firstText(parent, selectors) {
  for (let i = 0; i < selectors.length; i++) {
    const element = parent.querySelector(selectors[i]);
    const text = element ? element.textContent.replace(/\s+/g, " ").trim() : "";
    if (text) return text;
  }
  return "";
}

// MusicXML (テキスト) の score-part ごとの { name, abbreviation }。読めなければ空配列
function readPartNames(xmlText) {
  if (typeof xmlText !== "string" || !xmlText.trimStart().startsWith("<")) {
    return [];
  }
  const doc = new DOMParser().parseFromString(xmlText, "application/xml");
  if (doc.querySelector("parsererror")) return [];
  const scoreParts = doc.querySelectorAll("part-list > score-part");
  const names = [];
  for (let i = 0; i < scoreParts.length; i++) {
    const part = scoreParts[i];
    let name = firstText(part, [
      "part-name",
      "part-name-display display-text",
      "score-instrument > instrument-name",
    ]);
    if (!name) {
      const program = parseInt(
        firstText(part, ["midi-instrument > midi-program"]),
        10,
      );
      if (program >= 1 && program <= 128) name = GM_PROGRAM_NAMES[program - 1];
    }
    const abbreviation = firstText(part, [
      "part-abbreviation",
      "part-abbreviation-display display-text",
    ]);
    names.push({ name, abbreviation });
  }
  return names;
}

let lastPartNames = []; // 読み込んだMusicXMLのTracks名 (テキストで読めた場合のみ)

// MusicXML の credit-words 配置に合わせる。
// alphaTab の MusicXML importer は:
//   credit-type/composer  → score.artist (既定は中央)
//   credit-type/lyricist  → score.words  (既定は左・"Words by …")
// osmd と同様、作詞は左・作曲表記は右に出す。
function applyHeaderFooterLayout(score) {
  const model = alphaTab.model;
  const TextAlign = alphaTab.platform.TextAlign;
  if (!score.style) score.style = new model.ScoreStyle();
  const hf = score.style.headerAndFooter;
  hf.set(
    model.ScoreSubElement.Title,
    new model.HeaderFooterStyle("%TITLE%", true, TextAlign.Center),
  );
  // 「スコットランド民謡」などは artist に入る
  hf.set(
    model.ScoreSubElement.Artist,
    new model.HeaderFooterStyle("%ARTIST%", true, TextAlign.Right),
  );
  hf.set(
    model.ScoreSubElement.Words,
    new model.HeaderFooterStyle("%WORDS%", true, TextAlign.Left),
  );
  hf.set(
    model.ScoreSubElement.Music,
    new model.HeaderFooterStyle("%MUSIC%", true, TextAlign.Right),
  );
}

function fillTrackNames(score) {
  for (let i = 0; i < score.tracks.length; i++) {
    const track = score.tracks[i];
    if (track.name && track.name.trim()) continue;
    const given = lastPartNames[i];
    if (given && given.name) {
      track.name = given.name;
    } else {
      track.name = track.isPercussion
        ? "Percussion"
        : GM_PROGRAM_NAMES[track.playbackInfo.program] ?? `Part ${i + 1}`;
    }
    if (
      given && given.abbreviation &&
      !(track.shortName && track.shortName.trim())
    ) track.shortName = given.abbreviation;
  }
}

// ---- LayoutするTracksの選択 ----
// Layoutだけを切り替える。演奏は常に全Tracks (alphaTabはスコア全体のMIDIを生成する)
function trackName(track) {
  return track.name || `Part ${track.index + 1}`;
}

function selectedTracks() {
  const tracks = [];
  const boxes = trackList.querySelectorAll("input[type=checkbox]");
  for (let i = 0; i < boxes.length; i++) {
    if (boxes[i].checked) {
      tracks.push(api.score.tracks[Number(boxes[i].dataset.index)]);
    }
  }
  return tracks;
}

function updateTrackLabel() {
  const total = api.score.tracks.length;
  const shown = selectedTracks().length;
  tracksLabel.textContent = shown === total
    ? `${msg("instruments")} (${total})`
    : `${msg("instruments")} (${shown}/${total})`;
  // 最後の1つは外せない
  const boxes = trackList.querySelectorAll("input[type=checkbox]");
  for (let i = 0; i < boxes.length; i++) {
    boxes[i].disabled = shown === 1 && boxes[i].checked;
  }
}

function applyTrackSelection() {
  const tracks = selectedTracks();
  if (tracks.length === 0) return;
  updateTrackLabel();
  emit("tracks");
  api.renderTracks(tracks);
}

function buildTrackSelector(score) {
  trackList.textContent = "";
  for (let i = 0; i < score.tracks.length; i++) {
    const label = document.createElement("label");
    label.className = "d-flex align-items-center gap-2 py-1 check-label";
    const box = document.createElement("input");
    box.type = "checkbox";
    box.className = "form-check-input m-0 flex-shrink-0";
    box.checked = true;
    box.dataset.index = String(score.tracks[i].index);
    box.addEventListener("change", applyTrackSelection);
    const text = document.createElement("span");
    text.textContent = trackName(score.tracks[i]);
    label.append(box, text);
    trackList.appendChild(label);
  }
  updateTrackLabel();
}

// イベントリスナーのセットアップ
function setupEventListeners() {
  const soundFontModalEl = document.getElementById("soundFontModal");
  if (soundFontModalEl) {
    Modal.getOrCreateInstance(soundFontModalEl);
    soundFontModalEl.addEventListener("show.bs.modal", loadSoundFontList);
  }
  setupNoteNameSystems(noteNameSystemSelect);
  btnPrint.addEventListener("click", printScore);
  setupTransposeSelect(transposeSelect);
  transposeSelect.addEventListener(
    "change",
    () => changeTransposition(parseInt(transposeSelect.value, 10)),
  );
  if (speedSelect) {
    speedSelect.addEventListener("change", (e) => {
      const speed = parseFloat(e.target.value);
      if (midy) midy.tempo = speed;
      if (api) {
        syncAlphaTab(() => {
          api.playbackSpeed = speed;
        });
      }
    });
  }
  // Cursor / Measure / Notes — osmd-player と同じ項目・色
  const cursorStyle = document.querySelector("#cursorStyle");

  // osmd 相当:
  //   smooth = 細い縦線 + 次の拍まで滑らかに移動 (enableAnimatedBeatCursor)
  //   thin   = 細い縦線 + 拍ごとにスナップ
  //   band   = 音符幅の帯 + 拍ごとにスナップ (color #2563eb alpha 0.35)
  function makeOsmdLikeCursorHandler(style) {
    const isBand = style === "band";
    const isSmooth = style === "smooth";
    return {
      onAttach() {},
      onDetach() {},
      placeBarCursor(barCursor, beatBounds) {
        const barBounds = beatBounds.barBounds.masterBarBounds.visualBounds;
        barCursor.setBounds(barBounds.x, barBounds.y, barBounds.w, barBounds.h);
      },
      placeBeatCursor(beatCursor, beatBounds, startBeatX) {
        const barBounds = beatBounds.barBounds.masterBarBounds.visualBounds;
        const x =
          (typeof startBeatX === "number" && Number.isFinite(startBeatX))
            ? startBeatX
            : beatBounds.onNotesX;
        const y = barBounds.y;
        const h = barBounds.h;
        let w;
        if (isBand) {
          const notesW =
            (beatBounds.visualBounds && beatBounds.visualBounds.w) ||
            (beatBounds.realBounds && beatBounds.realBounds.w) ||
            0;
          w = Math.max(notesW, 12);
        } else {
          w = 1;
        }
        beatCursor.transitionToX(0, x);
        beatCursor.setBounds(x, y, w, h);
      },
      transitionBeatCursor(
        beatCursor,
        beatBounds,
        startBeatX,
        nextBeatX,
        duration,
        _cursorMode,
      ) {
        const barBounds = beatBounds.barBounds.masterBarBounds.visualBounds;
        const y = barBounds.y;
        const h = barBounds.h;
        let w;
        if (isBand) {
          const notesW =
            (beatBounds.visualBounds && beatBounds.visualBounds.w) ||
            (beatBounds.realBounds && beatBounds.realBounds.w) ||
            0;
          w = Math.max(notesW, 12);
        } else {
          w = 1;
        }
        if (
          isSmooth && duration > 0 && typeof nextBeatX === "number" &&
          Number.isFinite(nextBeatX)
        ) {
          // startDelay 経過後にだけ Playing になるので、ここでの transition は音と同期する
          beatCursor.setBounds(startBeatX, y, w, h);
          beatCursor.transitionToX(duration, nextBeatX);
        } else {
          const x =
            (typeof startBeatX === "number" && Number.isFinite(startBeatX))
              ? startBeatX
              : beatBounds.onNotesX;
          beatCursor.transitionToX(0, x);
          beatCursor.setBounds(x, y, w, h);
        }
      },
    };
  }

  // Notes は osmd と同様、音符の色付けだけ。カーソルの太さには影響しない
  function applyNotesHighlight() {
    if (!api || !alphaTabContainer) return;
    const on = !!(chkNotes && chkNotes.checked);
    alphaTabContainer.classList.toggle("no-highlight", !on);
    try {
      api.settings.player.enableElementHighlighting = on;
      api.updateSettings();
    } catch (err) {
      console.warn("applyNotesHighlight failed", err);
    }
  }

  function applyCursorStyle() {
    if (!api || !alphaTabContainer) return;
    const style = (cursorStyle && cursorStyle.value) || "smooth";
    const showCursor = !chkCursor || chkCursor.checked;
    const showMeasure = !chkMeasure || chkMeasure.checked;
    // alphaTab は enableCursor で beat/bar 両方の更新を止める。
    // Measure 色 (bar cursor) は Cursor の ON/OFF と独立させたいので、どちらか一方でも要るなら有効にする。
    const needCursorSystem = showCursor || showMeasure;
    if (cursorStyle) cursorStyle.disabled = !showCursor;

    alphaTabContainer.classList.toggle("no-cursor", !showCursor);
    alphaTabContainer.classList.toggle("no-bar", !showMeasure);
    alphaTabContainer.classList.toggle(
      "cursor-band",
      showCursor && style === "band",
    );
    // thin / smooth ともに細い縦線 (CSS は band 以外で同じ)
    alphaTabContainer.classList.toggle(
      "cursor-thin",
      showCursor && (style === "thin" || style === "smooth"),
    );

    try {
      api.settings.player.enableCursor = needCursorSystem;
      // smooth のときだけ alphaTab 側のビート間アニメを有効にする
      // (api.play は startDelay 後に限るので、開始直後の先走りを抑える)
      api.settings.player.enableAnimatedBeatCursor = showCursor &&
        style === "smooth";
      api.customCursorHandler = needCursorSystem
        ? makeOsmdLikeCursorHandler(style)
        : undefined;
      api.updateSettings();
      if (typeof api.timePosition === "number") {
        const t = api.timePosition;
        api.timePosition = t;
      }
    } catch (err) {
      console.warn("applyCursorStyle failed", err);
    }
  }

  chkCursor.addEventListener("change", () => applyCursorStyle());
  if (cursorStyle) {
    cursorStyle.addEventListener("change", () => applyCursorStyle());
  }
  chkMeasure.addEventListener("change", () => applyCursorStyle());
  chkNotes.addEventListener("change", () => applyNotesHighlight());
  applyCursorStyle();
  applyNotesHighlight();
  chkNoteNames.addEventListener("change", drawNoteNames);
  noteNameSystemSelect.addEventListener("change", drawNoteNames);
  chkLyrics.addEventListener("change", () => {
    api.settings.notation.elements.set(
      alphaTab.NotationElement.EffectLyrics,
      chkLyrics.checked,
    );
    api.updateSettings();
    api.render();
  });

  btnShowAllTracks.addEventListener("click", () => {
    const boxes = trackList.querySelectorAll("input[type=checkbox]");
    for (let i = 0; i < boxes.length; i++) boxes[i].checked = true;
    applyTrackSelection();
  });

  // Playback・Stopped・ループ・シークは #player の midi-player が担当
  // (速度の change は上で1回だけ登録済み)
  if (volumeSlider) {
    volumeSlider.addEventListener("input", (e) => {
      const vol = parseFloat(e.target.value) / 100;
      applyMidyVolume(vol);
      if (api) api.masterVolume = vol;
      updateVolumeIcon(vol);
    });
  }
  if (btnMute) {
    btnMute.addEventListener("click", () => {
      if (!volumeSlider) return;
      const cur = parseFloat(volumeSlider.value) / 100;
      if (cur > 0) {
        volumeSlider.dataset.prev = String(volumeSlider.value);
        volumeSlider.value = 0;
        applyMidyVolume(0);
        if (api) api.masterVolume = 0;
        updateVolumeIcon(0);
      } else {
        const prev = parseFloat(volumeSlider.dataset.prev || "80");
        volumeSlider.value = String(prev);
        applyMidyVolume(prev / 100);
        if (api) api.masterVolume = prev / 100;
        updateVolumeIcon(prev / 100);
      }
    });
  }

  function updateVolumeIcon(vol) {
    if (vol === 0) {
      setIcon(volumeIcon, "volume-mute-fill", "text-danger");
    } else if (vol < 0.5) {
      setIcon(volumeIcon, "volume-down-fill");
    } else {
      setIcon(volumeIcon, "volume-up-fill");
    }
  }

  // Zoom操作
  btnZoomIn.addEventListener("click", () => {
    if (currentZoom < 2.0) {
      currentZoom = Math.min(2.0, Math.round((currentZoom + 0.1) * 10) / 10);
      applyZoom();
    }
  });

  btnZoomOut.addEventListener("click", () => {
    if (currentZoom > 0.5) {
      currentZoom = Math.max(0.5, Math.round((currentZoom - 0.1) * 10) / 10);
      applyZoom();
    }
  });

  function applyZoom() {
    if (!api) return;
    zoomLevelLabel.textContent = `${Math.round(currentZoom * 100)}%`;
    api.settings.display.scale = currentZoom;
    api.updateSettings();
    api.render();
  }

  // レイアウト変更: ページLayout
  btnLayoutPage.addEventListener("click", () => {
    if (!api) return;
    btnLayoutPage.classList.add("active");
    btnLayoutHorizontal.classList.remove("active");

    api.settings.display.layoutMode = alphaTab.LayoutMode.Page;
    api.updateSettings();
    api.render();
  });

  // レイアウト変更: Horizontal scroll
  btnLayoutHorizontal.addEventListener("click", () => {
    if (!api) return;
    btnLayoutHorizontal.classList.add("active");
    btnLayoutPage.classList.remove("active");

    api.settings.display.layoutMode = alphaTab.LayoutMode.Horizontal;
    api.updateSettings();
    api.render();
  });

  // Stave style切り替え
  staveProfileSelect.addEventListener("change", (e) => {
    if (!api) return;
    const val = e.target.value;
    switch (val) {
      case "score":
        api.settings.display.staveProfile = alphaTab.StaveProfile.Score;
        break;
      case "scoreTab":
        api.settings.display.staveProfile = alphaTab.StaveProfile.ScoreTab;
        break;
      case "tab":
        api.settings.display.staveProfile = alphaTab.StaveProfile.Tab;
        break;
      default:
        api.settings.display.staveProfile = alphaTab.StaveProfile.Default;
        break;
    }
    api.updateSettings();
    api.render();
  });

  // ローカルファイル選択 (<input type="file">)
  fileInput.addEventListener("change", (e) => {
    const file = e.target.files[0];
    if (!file) return;
    processFile(file);
  });

  // ドラッグ＆ドロップ・貼り付け (Ctrl+V): 画面のどこでも、ScoreのファイルかScoreのテキストを開ける
  const SCORE_TEXT_PATTERN = /<(?:score-partwise|score-timewise)[\s>]/;
  const ALPHATEX_PATTERN =
    /^\s*\\(?:title|subtitle|artist|album|words|music|copyright|tempo|tuning|instrument|track|staff|clef|ts|ks|capo|chord|lyrics)\b/m;

  function looksLikeScore(text) {
    if (!text) return false;
    const head = text.trimStart().slice(0, 4000);
    return (head.startsWith("<") && SCORE_TEXT_PATTERN.test(head)) ||
      ALPHATEX_PATTERN.test(head);
  }

  // ファイルがあればファイルを、なければScoreのテキストとして開く。開けたら true
  function openFromTransfer(transfer) {
    if (transfer.files && transfer.files.length > 0) {
      processFile(transfer.files[0]);
      return true;
    }
    const text = transfer.getData("text/plain");
    if (looksLikeScore(text)) {
      processText(text, "貼り付けたScore");
      return true;
    }
    return false;
  }

  // ファイルか文字列を運んでいるドラッグだけを扱う (それ以外はブラウザの動きに任せる)
  function carriesScore(e) {
    const types = e.dataTransfer ? e.dataTransfer.types : [];
    for (let i = 0; i < types.length; i++) {
      if (types[i] === "Files" || types[i] === "text/plain") return true;
    }
    return false;
  }

  let dragDepth = 0; // 子要素をまたぐたびに dragenter / dragleave が出るので、深さを数える
  globalThis.addEventListener("dragenter", (e) => {
    if (!carriesScore(e)) return;
    e.preventDefault();
    dragDepth++;
    viewportContainer.classList.add("drag-over");
  });
  globalThis.addEventListener("dragover", (e) => {
    if (!carriesScore(e)) return;
    e.preventDefault(); // これが無いと drop が発生しない
    e.dataTransfer.dropEffect = "copy";
  });
  globalThis.addEventListener("dragleave", (e) => {
    if (!carriesScore(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) viewportContainer.classList.remove("drag-over");
  });
  globalThis.addEventListener("drop", (e) => {
    if (!carriesScore(e)) return;
    e.preventDefault(); // ブラウザがファイルを開いてしまうのを防ぐ
    dragDepth = 0;
    viewportContainer.classList.remove("drag-over");
    openFromTransfer(e.dataTransfer);
  });

  globalThis.addEventListener("paste", (e) => {
    const target = e.target;
    if (
      target instanceof HTMLTextAreaElement ||
      (target instanceof HTMLInputElement && target.type === "text") ||
      target.isContentEditable
    ) return;
    if (e.clipboardData && openFromTransfer(e.clipboardData)) {
      e.preventDefault();
    }
  });

  // Scoreのテキスト (貼り付け・ドロップされたもの) を開く
  function processText(text, title) {
    loadMusicXmlData(text, title);
  }

  // ---- .mxl (圧縮 MusicXML = ZIP) — osmd-player と同じく fflate ----
  const MXL_CONTAINER_PATH = "META-INF/container.xml";

  function listZipNames(bytes) {
    const names = [];
    unzipSync(bytes, {
      filter: (file) => {
        names.push(file.name);
        return false;
      },
    });
    return names;
  }

  function extractMusicXmlFromMxl(bytes) {
    const names = listZipNames(bytes);
    let rootFilePath = null;
    if (names.includes(MXL_CONTAINER_PATH)) {
      const container = unzipSync(bytes, {
        filter: (file) => file.name === MXL_CONTAINER_PATH,
      });
      const doc = new DOMParser().parseFromString(
        strFromU8(container[MXL_CONTAINER_PATH]),
        "application/xml",
      );
      const rootfile = doc.querySelector("rootfile");
      if (rootfile) rootFilePath = rootfile.getAttribute("full-path");
    }
    if (!rootFilePath || !names.includes(rootFilePath)) {
      rootFilePath = null;
      for (let i = 0; i < names.length; i++) {
        if (names[i].endsWith(".xml") && !names[i].startsWith("META-INF")) {
          rootFilePath = names[i];
          break;
        }
      }
    }
    if (!rootFilePath) {
      throw new Error(msg("mxlNoXml"));
    }
    const files = unzipSync(bytes, {
      filter: (file) => file.name === rootFilePath,
    });
    return files[rootFilePath];
  }

  // ファイルの読み込み処理（.mxl のZIP解凍もサポート）
  async function processFile(file) {
    const fileName = file.name;
    const ext = fileName.split(".").pop().toLowerCase();

    if (ext === "mxl") {
      try {
        updateStatus("loading", msg("unpackingMxl"));
        loadingOverlay.classList.remove("d-none", "opacity-0");
        loadingTitle.textContent = msg("unpackingMxlTitle");

        const arrayBuffer = await file.arrayBuffer();
        const xmlBytes = extractMusicXmlFromMxl(new Uint8Array(arrayBuffer));
        loadMusicXmlData(xmlBytes, fileName);
      } catch (err) {
        console.error("Failed to extract MXL:", err);
        alert(msg("mxlFailed", { message: err.message }));
        loadingOverlay.classList.add("d-none");
      }
    } else {
      // 通常の .musicxml / .xml
      const reader = new FileReader();
      reader.onload = (event) => {
        loadMusicXmlData(new Uint8Array(event.target.result), fileName);
      };
      reader.readAsArrayBuffer(file);
    }
  }

  // キーボードショートカット
  globalThis.addEventListener("keydown", (e) => {
    // テキスト入力中は無効
    if (
      e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA" ||
      e.target.tagName === "SELECT"
    ) {
      return;
    }

    switch (e.code) {
      case "Space":
        e.preventDefault();
        if (!midy || !midiPlayer) break;
        if (midy.isPlaying) midiPlayer.handlePause();
        else startPlayback();
        break;
      case "Home":
      case "Digit0":
        e.preventDefault();
        if (!midy || !midiPlayer) break;
        (async () => {
          suppressStopReset = true;
          try {
            if (midy.isPlaying) await midiPlayer.handleStop();
            else if (midy.isPaused) await midy.stop();
          } finally {
            suppressStopReset = false;
          }
          resetPlayback();
        })();
        break;
      case "KeyL":
        e.preventDefault();
        if (!midy) break;
        midy.loop = !midy.loop;
        if (api) api.isLooping = midy.loop;
        break;
      case "KeyM":
        e.preventDefault();
        setMetronome(!metronomeOn);
        break;
      case "ArrowLeft":
        e.preventDefault();
        if (midy && currentTotalTime > 0) {
          seekMidy(Math.max(0, positionMs - 5000));
        }
        break;
      case "ArrowRight":
        e.preventDefault();
        if (midy && currentTotalTime > 0) {
          seekMidy(Math.min(currentTotalTime, positionMs + 5000));
        }
        break;
    }
  });
}

/**
 * 再生順 (リピートは展開済み) の音符の一覧。採点など、音符を「いつ・どの高さで」で扱うアプリ用。
 * 時刻 sec は、テンポ 1.0 (楽譜どおり) の秒で、Midy の currentTime() と同じ単位。
 * 移調 (設定の移調) の分は pitch に含まれる。詳しくは played-notes.js。
 * MIDI を作る前 (midiloaded の前) は空を返す。
 * @param {object[]} [tracks] 対象の Track。省略時は、いま表示している Track
 * @returns {import("./played-notes.js").PlayedNote[]}
 */
export function listPlayedNotes(tracks) {
  if (!api || !api.score || !midiTickLookup || !midiTempoMap) return [];
  const targets = tracks ?? selectedTracks();
  const trackIndexes = new Set();
  for (let i = 0; i < targets.length; i++) trackIndexes.add(targets[i].index);
  return collectPlayedNotes({
    score: api.score,
    tickLookup: midiTickLookup,
    tickShift: midiTickShift,
    toSeconds: (tick) => ticksToSeconds(tick, midiTempoMap),
    trackIndexes,
    transpose: transposeSemitones,
    graceTypeNone: alphaTab.model.GraceType.None,
  });
}

/**
 * いまの状態 (getter なので、読むたびに最新)。まだできていないものは null。
 */
export const player = {
  get api() {
    return api;
  },
  get midy() {
    return midy;
  },
  get midiPlayer() {
    return midiPlayer;
  },
  get audioContext() {
    return audioContext;
  },
  /** 楽譜の入れ物 (#alphaTab)。音符の座標は、この要素が基準 */
  get container() {
    return alphaTabContainer;
  },
  /** 楽譜と読み込み表示を載せた枠 (#viewportContainer)。画面の中央に出すものの置き場 */
  get viewport() {
    return viewportContainer;
  },
  get transposeSemitones() {
    return transposeSemitones;
  },
  msg,
};

// ページロード時に初期化実行 (type=module は defer 相当なので readyState を見る)
function boot() {
  const darkBtn = document.getElementById("toggleDarkMode");
  if (darkBtn) {
    darkBtn.onclick = () => {
      toggleDarkMode();
      darkBtn.blur();
    };
  }
  const langSelect = document.getElementById("lang");
  if (langSelect) {
    langSelect.addEventListener("change", () => {
      // このアプリの置き場所 (/alphatab-player/ や、import して使うアプリの場所) を保ったまま、言語だけ変える
      const base = location.pathname.replace(
        /(?:(?:en|ja)\/)?(?:index\.html)?$/,
        "",
      );
      location.href = `${base}${langSelect.value}/`;
    });
  }

  setupEventListeners();
  const btnSettings = document.getElementById("btnSettings");
  if (btnSettings) {
    btnSettings.addEventListener("click", () => btnSettings.blur());
  }
  const settingsPanel = document.getElementById("toolbar");
  const appHeader = document.querySelector("header");
  if (settingsPanel && appHeader) {
    const place = () => {
      settingsPanel.style.top = `${appHeader.getBoundingClientRect().bottom}px`;
    };
    settingsPanel.addEventListener("show.bs.offcanvas", place);
    globalThis.addEventListener("resize", place);
    place();
  }
  // iOS: 幅 0 のまま init/render すると真っ白固定になるので、レイアウト待ち
  whenScoreViewportReady(() => initAlphaTab());
}
if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", boot);
} else {
  boot();
}
