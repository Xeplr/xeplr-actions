// video-compress action — make one video in this company's data folder
// smaller before it is stored (S3, Google Drive): re-encoded with ffmpeg.
//
// A browser's MediaRecorder writes 2–3 Mbit/s whatever is in front of the
// camera — about 1 GB an hour. A person talking to a camera needs far less:
// H.264 at a constant quality (CRF), the picture no taller than 720 lines,
// 24 frames a second and speech-quality audio is a fraction of that, and it
// plays in every browser and on every phone (MP4, the index at the front so
// it starts before it is all downloaded).
//
// IT NEVER MAKES A FILE BIGGER: when the result is not smaller (an already
// small recording), the original is kept and `compressed` is false.
// The original is deleted only when asked (deleteSource) and only after the
// smaller copy is complete.
//
// ffmpeg: the host's `system.ffmpegPath`, else the optional peer
// `ffmpeg-static` (an npm package that downloads a ready-made binary), else
// `ffmpeg` on the PATH. Run without a shell, its arguments a list — nothing
// from input reaches a command line as text. It reads local files only
// (-protocol_whitelist file), so a crafted video cannot make it fetch
// anything. Stopped by system.signal (the process is killed and the half
// written copy removed).

var fs = require('fs');
var path = require('path');
var childProcess = require('child_process');
var dataDir = require('../../dataDir');

// What each quality means. CRF: lower is better and bigger (18 ≈ looks
// lossless, 23 is ffmpeg's default, every +6 about halves the size). CRF
// alone spends what a picture needs — a grainy webcam in a dim room can need
// a lot — so maxKbps is a ceiling on top of it: what an hour can cost is
// known whatever the camera sends (balanced: at most ~350 MB an hour, and a
// still face in good light far less).
var QUALITY = {
  small:    { crf: 32, maxHeight: 480, fps: 24, maxKbps: 350,  audioKbps: 48 },
  balanced: { crf: 28, maxHeight: 720, fps: 24, maxKbps: 700,  audioKbps: 64 },
  clear:    { crf: 24, maxHeight: 720, fps: 30, maxKbps: 1500, audioKbps: 96 }
};
var FORMATS = {
  // H.264 + AAC in MP4: plays everywhere, fast to encode.
  mp4:  { ext: '.mp4',  contentType: 'video/mp4',  video: ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-profile:v', 'high'], audio: ['-c:a', 'aac'], extra: ['-movflags', '+faststart'] },
  // VP9 + Opus in WebM: about a third smaller again, several times slower to encode.
  webm: { ext: '.webm', contentType: 'video/webm', video: ['-c:v', 'libvpx-vp9', '-row-mt', '1', '-deadline', 'good', '-cpu-used', '4'], audio: ['-c:a', 'libopus'], extra: [] }
};
var PRESETS = ['ultrafast', 'superfast', 'veryfast', 'faster', 'fast', 'medium', 'slow'];

function refuse(message, code) {
  var err = new Error(message);
  err.code = code;
  return err;
}

/** Which ffmpeg runs: the host's, the ffmpeg-static package's, or the PATH's. */
function ffmpegPath(system) {
  if (system && system.ffmpegPath) return String(system.ffmpegPath);
  try {
    var bin = require('ffmpeg-static');
    if (bin && fs.existsSync(bin)) return bin;
  } catch (_) { /* not installed: the PATH's */ }
  return 'ffmpeg';
}

/** The settings a run uses: a quality's, with the input's own numbers over them. */
function settingsFor(input) {
  var quality = input.quality || 'balanced';
  if (!QUALITY[quality]) throw refuse('video-compress: quality is "small", "balanced" or "clear", not "' + quality + '".', 'BAD_QUALITY');
  var format = input.format || 'mp4';
  if (!FORMATS[format]) throw refuse('video-compress: format is "mp4" or "webm", not "' + format + '".', 'BAD_FORMAT');
  var preset = input.preset || 'veryfast';
  if (PRESETS.indexOf(preset) === -1) throw refuse('video-compress: preset is one of ' + PRESETS.join(', ') + '.', 'BAD_PRESET');
  var s = Object.assign({}, QUALITY[quality], { quality: quality, format: format, preset: preset });
  if (input.maxHeight != null) s.maxHeight = whole(input.maxHeight, 144, 2160, 'maxHeight');
  if (input.crf != null) s.crf = whole(input.crf, 0, 51, 'crf');
  if (input.fps != null) s.fps = whole(input.fps, 1, 60, 'fps');
  if (input.maxKbps != null) s.maxKbps = whole(input.maxKbps, 100, 20000, 'maxKbps');
  if (input.audioKbps != null) s.audioKbps = whole(input.audioKbps, 16, 320, 'audioKbps');
  s.denoise = input.denoise !== false;
  s.timeoutMs = input.timeoutMs != null ? whole(input.timeoutMs, 1000, 24 * 3600 * 1000, 'timeoutMs') : 2 * 3600 * 1000;
  s.threads = input.threads != null ? whole(input.threads, 0, 64, 'threads') : 2;
  return s;
}

function whole(v, min, max, name) {
  var n = Number(v);
  if (!Number.isInteger(n) || n < min || n > max) throw refuse('video-compress: ' + name + ' is a whole number from ' + min + ' to ' + max + '.', 'BAD_' + name.toUpperCase());
  return n;
}

/** ffmpeg's arguments, as a list. */
function argsFor(source, target, s) {
  var f = FORMATS[s.format];
  // No taller than maxHeight (never enlarged), width kept in proportion and
  // even (both codecs need even sizes); frames no faster than fps.
  // Then a light denoise: a webcam's grain changes on every frame and would
  // take the bits that the face and the words should have.
  var filters = "scale=-2:'min(" + s.maxHeight + ",trunc(ih/2)*2)'" + (s.denoise ? ',hqdn3d=2:1.5:4:3' : '');
  var cap = s.maxKbps + 'k';
  var video = f.video.concat(['-crf', String(s.crf)]);
  // The ceiling: x264 as a rate limit on CRF (maxrate + a buffer), VP9 as
  // constrained quality (its -b:v with a -crf is a ceiling, not a target).
  video = s.format === 'mp4'
    ? video.concat(['-preset', s.preset, '-maxrate', cap, '-bufsize', (s.maxKbps * 2) + 'k'])
    : video.concat(['-b:v', cap]);
  return ['-hide_banner', '-nostdin', '-y', '-loglevel', 'error',
    '-protocol_whitelist', 'file',
    '-i', source,
    // The picture is required (no "?"): bytes ffmpeg can make nothing of
    // as a video fail here, rather than become a "smaller copy" of nothing
    // that would replace the recording. The sound is optional.
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', filters, '-fpsmax', String(s.fps)]
    .concat(video)
    .concat(f.audio, ['-b:a', s.audioKbps + 'k', '-ac', '1'])
    .concat(['-threads', String(s.threads)], f.extra)
    .concat(['-progress', 'pipe:1', '-nostats', target]);
}

/** Runs ffmpeg; resolves when it ends well, else rejects with its last words. */
function run(bin, args, opts) {
  return new Promise(function(resolve, reject) {
    var child;
    try { child = childProcess.spawn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }); } catch (err) { return reject(err); }
    var tail = '';
    var stopped = false;
    var timedOut = false;
    // Its own time limit, the process killed when it runs out (the runner's
    // timeout only stops waiting; ffmpeg would go on).
    var timer = opts.timeoutMs ? setTimeout(function() { timedOut = true; child.kill('SIGKILL'); }, opts.timeoutMs) : null;
    if (timer && timer.unref) timer.unref();
    child.stderr.on('data', function(d) { tail = (tail + d).slice(-4000); });
    var carry = '';
    child.stdout.on('data', function(d) {
      if (!opts.onProgress) return;
      var lines = (carry + d).split('\n');
      carry = lines.pop();
      for (var i = 0; i < lines.length; i++) {
        var m = /^out_time_us=(\d+)/.exec(lines[i]) || /^out_time_ms=(\d+)/.exec(lines[i]);
        if (m) opts.onProgress({ seconds: Math.floor(Number(m[1]) / 1e6) });
      }
    });
    var onAbort = function() { stopped = true; child.kill('SIGKILL'); };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    child.on('error', function(err) {
      if (timer) clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      if (err.code === 'ENOENT') return reject(refuse("video-compress: ffmpeg was not found. Install the 'ffmpeg-static' package (npm install ffmpeg-static) or ffmpeg itself.", 'MISSING_DEPENDENCY'));
      reject(err);
    });
    child.on('close', function(code) {
      if (timer) clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
      if (stopped) return reject(refuse('video-compress: stopped.', 'STOPPED'));
      if (timedOut) return reject(refuse('video-compress: did not finish within ' + Math.round(opts.timeoutMs / 1000) + ' s (timeoutMs).', 'TIMEOUT'));
      if (code === 0) return resolve();
      // In words a person reads: no server paths (file names only).
      var words = tail.trim().split('\n').slice(-3).join(' ');
      (opts.paths || []).forEach(function(p) { words = words.split(p).join(path.basename(p)); });
      if (/0:v:0/.test(words) && /map|matches no streams/i.test(words)) return reject(refuse('video-compress: there is no picture in this file that ffmpeg can read — it is not a video, or it is damaged.', 'NOT_A_VIDEO'));
      reject(refuse('video-compress: ffmpeg could not read or write this video' + (words ? ' — ' + words.slice(0, 300) : '') + '.', 'FFMPEG_FAILED'));
    });
  });
}

/** Where the smaller copy goes: `output` as given, else the source's name with the format's extension (".small" added when that is the source's own name). */
function targetFor(input, file, s) {
  if (input.output) return dataDir.resolve(input.output, 'The compressed file');
  var ext = FORMATS[s.format].ext;
  var base = file.slice(0, file.length - path.extname(file).length);
  var target = base + ext;
  return target === file ? base + '.small' + ext : target;
}

function removeQuietly(file) {
  try { fs.unlinkSync(file); } catch (_) { /* not there */ }
}

module.exports = {
  name: 'video-compress',
  // It writes, so it is never previewed.
  example: { filePath: 'interviews/c1/recording.mp4', contentType: 'video/mp4', compressed: true, bytesBefore: 524288000, bytesAfter: 62914560, ratio: 0.12, seconds: 41, sourceDeleted: true },
  description: 'Make a video in this company\'s data folder smaller before it is stored: H.264 MP4 (or VP9 WebM) at a set quality, no taller than 720 lines, speech-quality audio. Never makes a file bigger. Needs ffmpeg (the ffmpeg-static package, or ffmpeg itself). Returns { filePath, contentType, compressed, bytesBefore, bytesAfter, ratio, seconds, sourceDeleted }.',
  requires: [],   // ffmpeg found at runtime (ffmpegPath)

  inputSchema: [
    { name: 'filePath', type: 'string', required: true, order: 1,
      description: 'The video, in this company\'s data folder.' },
    { name: 'quality', type: 'string', default: 'balanced', order: 2, options: ['small', 'balanced', 'clear'],
      description: 'small: 480 lines, smallest. balanced: 720 lines, a face and words clear. clear: 720 lines, 30 fps, more detail.' },
    { name: 'format', type: 'string', default: 'mp4', order: 3, options: ['mp4', 'webm'],
      description: 'mp4 (H.264): plays everywhere, fast. webm (VP9): smaller still, much slower to make.' },
    { name: 'output', type: 'string', order: 4,
      description: 'Where the smaller copy goes, in the data folder. Default: beside the source, the format\'s extension.' },
    { name: 'deleteSource', type: 'boolean', default: false, order: 5,
      description: 'Delete the original once the smaller copy is complete (never when the original is kept).' },
    { name: 'maxHeight', type: 'number', order: 6, group: 'Fine tuning', description: 'Lines, 144–2160. Default: the quality\'s.' },
    { name: 'crf', type: 'number', order: 7, group: 'Fine tuning', description: '0–51, lower is better and bigger. Default: the quality\'s.' },
    { name: 'fps', type: 'number', order: 8, group: 'Fine tuning', description: 'Frames a second at most. Default: the quality\'s.' },
    { name: 'maxKbps', type: 'number', order: 9, group: 'Fine tuning', description: 'The most the picture may take, in kbit/s, however grainy the camera. Default: the quality\'s (350 / 700 / 1500).' },
    { name: 'denoise', type: 'boolean', default: true, order: 9, group: 'Fine tuning', description: 'Smooth a webcam\'s grain first (it would take the bits otherwise).' },
    { name: 'audioKbps', type: 'number', order: 9, group: 'Fine tuning', description: 'Audio, mono. Default: the quality\'s.' },
    { name: 'preset', type: 'string', default: 'veryfast', order: 10, group: 'Fine tuning', options: PRESETS,
      description: 'mp4 only: slower makes a smaller file at the same quality.' },
    { name: 'threads', type: 'number', default: 2, order: 11, group: 'Fine tuning',
      description: 'CPU threads ffmpeg may use (0 = all), so one video does not take the whole server.' },
    { name: 'timeoutMs', type: 'number', default: 7200000, order: 12, group: 'Fine tuning',
      description: 'Stop (ffmpeg killed, nothing left behind) when it has not finished by then. Default: 2 hours.' }
  ],
  outputSchema: [
    { name: 'filePath', type: 'string' }, { name: 'contentType', type: 'string' }, { name: 'compressed', type: 'boolean' },
    { name: 'bytesBefore', type: 'number' }, { name: 'bytesAfter', type: 'number' }, { name: 'ratio', type: 'number' },
    { name: 'seconds', type: 'number' }, { name: 'sourceDeleted', type: 'boolean' }
  ],

  execute: async function(ctx) {
    var input = ctx.input || {};
    var system = ctx.system || {};
    var file = dataDir.resolve(input.filePath, 'The video');
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) throw refuse('video-compress: "' + input.filePath + '" is not a file that exists.', 'FILE_NOT_FOUND');
    var s = settingsFor(input);
    var target = targetFor(input, file, s);
    if (target === file) throw refuse('video-compress: the output is the video itself — name another file.', 'SAME_FILE');
    var bytesBefore = fs.statSync(file).size;
    var started = Date.now();
    // Written beside the target under another name, then renamed: a copy that
    // exists is always a whole one.
    var partial = target + '.part' + FORMATS[s.format].ext;
    var log = typeof system.log === 'function' ? system.log : function() {};

    try {
      await run(ffmpegPath(system), argsFor(file, partial, s), { signal: system.signal, onProgress: system.onProgress, timeoutMs: s.timeoutMs, paths: [partial, file, dataDir.tenantFolder()] });
    } catch (err) {
      removeQuietly(partial);
      throw err;
    }
    var bytesAfter = fs.statSync(partial).size;
    var seconds = Math.round((Date.now() - started) / 1000);

    if (bytesAfter >= bytesBefore || bytesAfter === 0) {
      removeQuietly(partial);
      log('video-compress: kept the original (' + bytesBefore + ' bytes); a copy was not smaller');
      return { filePath: input.filePath, contentType: null, compressed: false, bytesBefore: bytesBefore, bytesAfter: bytesBefore, ratio: 1, seconds: seconds, sourceDeleted: false };
    }
    fs.renameSync(partial, target);
    var deleted = false;
    if (input.deleteSource === true) {
      fs.unlinkSync(file);
      deleted = true;
    }
    log('video-compress: ' + bytesBefore + ' → ' + bytesAfter + ' bytes in ' + seconds + 's');
    return {
      filePath: path.relative(dataDir.tenantFolder(), target),
      contentType: FORMATS[s.format].contentType,
      compressed: true,
      bytesBefore: bytesBefore,
      bytesAfter: bytesAfter,
      ratio: Math.round((bytesAfter / bytesBefore) * 1000) / 1000,
      seconds: seconds,
      sourceDeleted: deleted
    };
  },

  // For tests.
  _argsFor: argsFor,
  _settingsFor: settingsFor,
  _ffmpegPath: ffmpegPath,
  QUALITY: QUALITY
};
