// MIDI (SMF) のテンポ情報を読み、tick を秒に直す。DOM にも alphaTab にも依存しない純粋な関数。
// index.js (メトロノーム・拍の位置) と played-notes.js の利用側 (採点など) が使う。

export function readTempoMap(bytes) {
  const ticksPerQuarter = (bytes[12] << 8) | bytes[13];
  const tempos = [];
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
      if (status === 0xff) {
        const type = bytes[index + 1];
        let length = 0;
        let next = index + 2;
        while (bytes[next] & 0x80) {
          length = length * 128 + (bytes[next++] & 0x7f);
        }
        length = length * 128 + bytes[next++];
        if (type === 0x51 && length === 3) {
          tempos.push({
            tick,
            microsPerQuarter: (bytes[next] << 16) | (bytes[next + 1] << 8) |
              bytes[next + 2],
          });
        }
        index = next + length;
      } else if (status === 0xf0 || status === 0xf7) {
        let length = 0;
        let next = index + 1;
        while (bytes[next] & 0x80) {
          length = length * 128 + (bytes[next++] & 0x7f);
        }
        length = length * 128 + bytes[next++];
        index = next + length;
      } else {
        if (status & 0x80) {
          running = status;
          index++;
        }
        index += (running & 0xf0) === 0xc0 || (running & 0xf0) === 0xd0 ? 1 : 2;
      }
    }
    position = trackEnd;
  }
  tempos.sort((a, b) => a.tick - b.tick);
  if (tempos.length === 0 || tempos[0].tick > 0) {
    tempos.unshift({ tick: 0, microsPerQuarter: 500000 });
  }
  return { ticksPerQuarter, tempos };
}

export function ticksToSeconds(tick, tempoMap) {
  let seconds = 0;
  for (let i = 0; i < tempoMap.tempos.length; i++) {
    const start = tempoMap.tempos[i].tick;
    if (start >= tick) break;
    const end = i + 1 < tempoMap.tempos.length
      ? Math.min(tempoMap.tempos[i + 1].tick, tick)
      : tick;
    seconds += (end - start) / tempoMap.ticksPerQuarter *
      tempoMap.tempos[i].microsPerQuarter / 1e6;
  }
  return seconds;
}
