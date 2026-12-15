// video-compress with a real ffmpeg (skipped when there is none): a recording
// like a browser's (WebM, VP9 + Opus, 1280×720, 2.5 Mbit/s, a noisy picture
// as a webcam gives) made smaller; the result plays (ffprobe reads it back),
// is no taller than asked, is never bigger than the source; refusals; stop.
var assert = require('node:assert');
var { test } = require('node:test');
var fs = require('fs');
var path = require('path');
var childProcess = require('child_process');
var { runAction } = require('../../lib/runner');
var compress = require('../../lib/builtins/file/video-compress');

var root = require('../../lib/dataDir').tenantFolder();
var dir = path.join(root, 'videos');
fs.mkdirSync(dir, { recursive: true });

var BIN = compress._ffmpegPath({});
var PROBE = (function() {
  var probe = path.join(path.dirname(BIN), 'ffprobe');
  return fs.existsSync(probe) ? probe : 'ffprobe';
})();
var have = childProcess.spawnSync(BIN, ['-version']).status === 0 && childProcess.spawnSync(PROBE, ['-version']).status === 0;
// Skipped without ffmpeg — on a person's machine, and in the Release
// workflow, which installs nothing (as the database suites skip there). The
// CI workflow installs ffmpeg and says so with XEPLR_TEST_FFMPEG=1: there a
// missing ffmpeg fails instead, so these tests cannot quietly stop running
// where coverage is measured. (Not process.env.CI: every workflow sets it.)
var skip = have ? false : 'no ffmpeg/ffprobe on this machine';
if (!have && process.env.XEPLR_TEST_FFMPEG === '1') {
  test('ffmpeg is installed where it is promised', function() { assert.fail('XEPLR_TEST_FFMPEG=1 but there is no ffmpeg/ffprobe: install it (.github/workflows/ci.yml), or these tests are skipped'); });
}

function make(name, seconds, opts) {
  var o = opts || {};
  var file = path.join(dir, name);
  var size = o.size || '1280x720';
  var args = ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'lavfi', '-i', 'testsrc2=size=' + size + ':rate=30:duration=' + seconds,
    '-f', 'lavfi', '-i', 'sine=frequency=220:sample_rate=48000:duration=' + seconds,
    // A webcam's picture is never clean: grain on every frame, as a real one has.
    '-vf', 'noise=alls=12:allf=t',
    '-c:v', 'libvpx-vp9', '-b:v', o.bitrate || '2500k', '-deadline', 'realtime', '-cpu-used', '8',
    '-c:a', 'libopus', '-b:a', '128k', file];
  var r = childProcess.spawnSync(BIN, args);
  assert.strictEqual(r.status, 0, String(r.stderr));
  return path.relative(root, file);
}

function probe(rel) {
  var r = childProcess.spawnSync(PROBE, ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,height,width', '-show_entries', 'format=duration', '-of', 'json', path.join(root, rel)]);
  assert.strictEqual(r.status, 0, String(r.stderr));
  return JSON.parse(String(r.stdout));
}

test('a browser-like recording comes out much smaller, as H.264 MP4 no taller than 720 lines, and plays', { skip: skip }, async function() {
  var src = make('browser.webm', 8);
  var before = fs.statSync(path.join(root, src)).size;
  var progress = [];
  var res = await runAction(compress, { filePath: src, deleteSource: true }, { system: { onProgress: function(p) { progress.push(p.seconds); } } });
  assert.strictEqual(res.status, 'success', res.error && res.error.message);
  var out = res.output;
  assert.strictEqual(out.compressed, true);
  assert.strictEqual(out.contentType, 'video/mp4');
  assert.strictEqual(out.filePath, path.join('videos', 'browser.mp4'));
  assert.strictEqual(out.bytesBefore, before);
  assert.ok(out.bytesAfter < before / 3, 'at least 3× smaller: ' + before + ' → ' + out.bytesAfter);
  // The ceiling holds even for a picture this grainy: 700 kbit/s + 64 audio, and a little over for the container.
  assert.ok(out.bytesAfter * 8 / 8 / 1000 < 900, 'within the ceiling: ' + Math.round(out.bytesAfter * 8 / 8 / 1000) + ' kbit/s');
  assert.strictEqual(out.sourceDeleted, true);
  assert.ok(!fs.existsSync(path.join(root, src)), 'the source is gone');
  assert.ok(progress.length > 0, 'progress was reported');
  var p = probe(out.filePath);
  var video = p.streams.find(function(s) { return s.codec_type === 'video'; });
  var audio = p.streams.find(function(s) { return s.codec_type === 'audio'; });
  assert.strictEqual(video.codec_name, 'h264');
  assert.strictEqual(video.height, 720);
  assert.strictEqual(audio.codec_name, 'aac');
  assert.ok(Math.abs(Number(p.format.duration) - 8) < 0.5, 'the whole length is there: ' + p.format.duration);
  assert.ok(!fs.readdirSync(dir).some(function(f) { return /\.part\./.test(f); }), 'no half-written copy left');
});

test('"small" is 480 lines and smaller than "balanced"; never enlarged', { skip: skip }, async function() {
  var src = make('q.webm', 4);
  var balanced = await runAction(compress, { filePath: src, output: 'videos/q-balanced.mp4' });
  var small = await runAction(compress, { filePath: src, quality: 'small', output: 'videos/q-small.mp4' });
  assert.strictEqual(small.status, 'success', small.error && small.error.message);
  assert.ok(small.output.bytesAfter < balanced.output.bytesAfter, small.output.bytesAfter + ' < ' + balanced.output.bytesAfter);
  assert.strictEqual(probe(small.output.filePath).streams.find(function(s) { return s.codec_type === 'video'; }).height, 480);
  assert.ok(fs.existsSync(path.join(root, src)), 'the source stays unless deleteSource');
  // A picture already shorter than maxHeight keeps its own size.
  var low = make('low.webm', 2, { size: '640x360' });
  var res = await runAction(compress, { filePath: low, output: 'videos/low.mp4' });
  assert.strictEqual(probe(res.output.filePath).streams.find(function(s) { return s.codec_type === 'video'; }).height, 360);
});

test('webm (VP9 + Opus) works too', { skip: skip }, async function() {
  var src = make('w.webm', 3);
  var res = await runAction(compress, { filePath: src, format: 'webm', quality: 'small' });
  assert.strictEqual(res.status, 'success', res.error && res.error.message);
  assert.strictEqual(res.output.contentType, 'video/webm');
  assert.strictEqual(res.output.filePath, path.join('videos', 'w.small.webm'), 'its own name is taken by the source');
  assert.strictEqual(probe(res.output.filePath).streams.find(function(s) { return s.codec_type === 'video'; }).codec_name, 'vp9');
});

test('a recording already small is kept as it is, and not deleted', { skip: skip }, async function() {
  var src = make('tiny.webm', 2, { size: '320x240', bitrate: '40k' });
  var res = await runAction(compress, { filePath: src, quality: 'clear', crf: 10, deleteSource: true });
  assert.strictEqual(res.status, 'success', res.error && res.error.message);
  assert.strictEqual(res.output.compressed, false);
  assert.strictEqual(res.output.filePath, src);
  assert.strictEqual(res.output.sourceDeleted, false);
  assert.ok(fs.existsSync(path.join(root, src)));
  assert.ok(!fs.existsSync(path.join(root, 'videos', 'tiny.mp4')));
});

test('stopped: ffmpeg is killed and nothing half-written is left', { skip: skip }, async function() {
  var src = make('long.webm', 20);
  var ac = new AbortController();
  setTimeout(function() { ac.abort(); }, 300);
  var res = await runAction(compress, { filePath: src, preset: 'slow', output: 'videos/long.mp4' }, { system: { signal: ac.signal } });
  assert.strictEqual(res.status, 'failed');
  assert.strictEqual(res.error.code, 'STOPPED');
  assert.ok(!fs.existsSync(path.join(root, 'videos', 'long.mp4')));
  assert.ok(!fs.readdirSync(dir).some(function(f) { return /long\.mp4\.part/.test(f); }));
});

test('out of time: ffmpeg is killed, TIMEOUT, nothing left', { skip: skip }, async function() {
  var src = make('slow.webm', 20);
  var res = await runAction(compress, { filePath: src, preset: 'slow', output: 'videos/slow.mp4', timeoutMs: 1000 });
  assert.strictEqual(res.status, 'failed');
  assert.strictEqual(res.error.code, 'TIMEOUT');
  assert.ok(!fs.readdirSync(dir).some(function(f) { return /^slow\.mp4/.test(f); }));
});

test('refusals: not a video, outside the folder, bad settings, no ffmpeg', async function() {
  fs.writeFileSync(path.join(dir, 'notes.webm'), 'not a video');
  if (have) {
    var bad = await runAction(compress, { filePath: 'videos/notes.webm' });
    assert.ok(['FFMPEG_FAILED', 'NOT_A_VIDEO'].indexOf(bad.error.code) !== -1, bad.error.code);
    assert.ok(bad.error.message.indexOf(root) === -1, 'no server path in the words: ' + bad.error.message);
    // Bytes that are no video at all, but that ffmpeg could read some sound
    // out of: refused, and the file is not deleted.
    fs.writeFileSync(path.join(dir, 'junk.webm'), Buffer.concat([Buffer.alloc(1000, 1), Buffer.alloc(2000, 2), Buffer.alloc(500, 3)]));
    var junk = await runAction(compress, { filePath: 'videos/junk.webm', deleteSource: true });
    assert.strictEqual(junk.status, 'failed');
    assert.strictEqual(junk.error.code, 'NOT_A_VIDEO');
    assert.ok(junk.error.message.indexOf(root) === -1, 'no server path in the words: ' + junk.error.message);
    assert.ok(fs.existsSync(path.join(dir, 'junk.webm')), 'the source is kept');
    assert.ok(!fs.readdirSync(dir).some(function(f) { return /^junk\.mp4/.test(f); }));
    assert.ok(!fs.readdirSync(dir).some(function(f) { return /notes\.mp4/.test(f); }));
  }
  var missing = await runAction(compress, { filePath: 'videos/none.webm' });
  assert.strictEqual(missing.error.code, 'FILE_NOT_FOUND');
  var outside = await runAction(compress, { filePath: '../../etc/passwd' });
  assert.strictEqual(outside.status, 'failed');
  assert.match(outside.error.message, /outside|data folder|not allowed/i);
  var q = await runAction(compress, { filePath: 'videos/notes.webm', quality: 'tiny' });
  assert.match(q.error.message, /quality.*small, balanced, clear/);
  var c = await runAction(compress, { filePath: 'videos/notes.webm', crf: 99 });
  assert.strictEqual(c.error.code, 'BAD_CRF');
  var same = await runAction(compress, { filePath: 'videos/notes.webm', output: 'videos/notes.webm' });
  assert.strictEqual(same.error.code, 'SAME_FILE');
  var none = await runAction(compress, { filePath: 'videos/notes.webm' }, { system: { ffmpegPath: path.join(dir, 'no-such-ffmpeg') } });
  assert.strictEqual(none.error.code, 'MISSING_DEPENDENCY');
  // An ffmpeg that is there but cannot be started (not executable): its own error, not "not found".
  fs.writeFileSync(path.join(dir, 'not-runnable'), 'x', { mode: 0o644 });
  var cannot = await runAction(compress, { filePath: 'videos/notes.webm' }, { system: { ffmpegPath: path.join(dir, 'not-runnable') } });
  assert.strictEqual(cannot.status, 'failed');
  assert.notStrictEqual(cannot.error.code, 'MISSING_DEPENDENCY');
});

test('the command line: a list, local files only, no shell', function() {
  var args = compress._argsFor('/d/in.webm', '/d/out.mp4', compress._settingsFor({}));
  assert.ok(Array.isArray(args));
  assert.strictEqual(args[args.indexOf('-protocol_whitelist') + 1], 'file');
  assert.strictEqual(args[args.indexOf('-crf') + 1], '28');
  assert.strictEqual(args[args.indexOf('-threads') + 1], '2');
  assert.strictEqual(args[args.indexOf('-maxrate') + 1], '700k');
  assert.strictEqual(args[args.length - 1], '/d/out.mp4');
});
