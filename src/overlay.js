/* Страница-оверлей для OBS: получает события от MoonText по SSE и рисует текст. */
const E = window.MoonEngine;
const view = window.MoonOverlay.create(document.getElementById('root'));
const clock = new E.Clock();
let settings = null, track = null, shift = 0;
let nextFrame = 0, nextTick = 0, connected = false;

function applyLyrics(m) {
  if (!track || m.key !== track.key) return;
  shift = m.status === 'ok' ? m.shift || 0 : 0;
  if (m.status === 'ok' && m.synced && m.lines?.length) view.setLyrics(m.lines, 'ok');
  else view.setLyrics(null, m.status === 'loading' ? 'loading' : 'notfound');
}

function onMsg(m) {
  switch (m.type) {
    case 'init':
      connected = true;
      settings = m.settings; view.apply(settings);
      track = m.track || null;
      shift = 0;
      view.setTrack(track);
      view.clearCover();
      clock.pause();
      clock.ready = false; clock.sig = null;
      if (m.cover) view.setCover(m.cover);
      if (m.state) { clock.dur = m.state.dur; clock.update(m.state); }
      if (m.lyrics) applyLyrics(m.lyrics);
      break;
    case 'settings': settings = m.settings; view.apply(settings); break;
    case 'track':
      track = m.track;
      if (!m.keepLyrics) {
        view.clearCover(); shift = 0;
        clock.pause(); clock.ready = false;
      }
      view.setTrack(track, m.keepLyrics);
      break;
    case 'state': clock.dur = m.state.dur; clock.update(m.state); break;
    case 'cover': if (m.cover) view.setCover(m.cover); else view.clearCover(); break;
    case 'lyrics': applyLyrics(m); break;
    case 'shift': shift = m.shift || 0; break;
    case 'none': track = null; shift = 0; clock.pause(); view.setTrack(null); view.clearCover(); break;
  }
}

const es = new EventSource('/events');
es.onmessage = e => {
  try { onMsg(JSON.parse(e.data)); } catch { return; }
  syncPlayback();
};
es.onerror = () => {
  connected = false;
  clock.pause();
  syncPlayback();
};
document.addEventListener('visibilitychange', syncPlayback);

function syncPlayback() {
  const live = connected && !!track && clock.playing;
  view.setPlaying(live && !document.hidden);
  if (live && !document.hidden) {
    if (!nextFrame) {
      nextTick = 0;
      nextFrame = requestAnimationFrame(frame);
    }
  } else if (nextFrame) {
    cancelAnimationFrame(nextFrame);
    nextFrame = 0;
  }
}

function frame(now) {
  if (now >= nextTick) {
    nextTick = nextTick > now - 100 ? nextTick + 1000 / 60 : now + 1000 / 60;
    view.tick(clock.now() + ((settings.offset || 0) + shift) / 1000, track?.dur || clock.dur || 0);
  }
  nextFrame = requestAnimationFrame(frame);
}
