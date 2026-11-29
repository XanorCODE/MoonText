const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const lyrics = require('../main/lrclib');

test('a lookup finishing after an edit keeps the saved lyrics and their shift', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'moontext-cache-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const track = { artist: 'Test artist', title: 'Test track' };
  let reply;
  lyrics.init(dir, () => new Promise(resolve => { reply = resolve; }));

  const pending = lyrics.getLyrics(track);
  await new Promise(resolve => setImmediate(resolve));
  lyrics.saveEdited({ ...track, lines: [[1, 'My lyrics', [1, 1.5]]] });
  lyrics.setShift(track.artist, track.title, 250);
  reply(new Response(JSON.stringify({ syncedLyrics: '[00:01.00] Fetched lyrics' })));

  const result = await pending;
  assert.equal(result.edited, true);
  assert.deepEqual(result.lines, [[1, 'My lyrics', [1, 1.5]]]);
  assert.equal(result.shift, 250);
  assert.deepEqual(lyrics.readCached(track.artist, track.title), result);
});
