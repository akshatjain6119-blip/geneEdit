import test from 'node:test';
import assert from 'node:assert/strict';
import { outputSize, buildFfmpeg } from '../server/render.js';

test('output size follows ratio and resolution', () => {
  assert.deepEqual(outputSize('16:9', '720p'), [1280, 720]);
  assert.deepEqual(outputSize('9:16', '1080p'), [1080, 1920]);
  assert.deepEqual(outputSize('1:1', '4K'), [2160, 2160]);
});

test('filter graph places clips in time and mixes audio', () => {
  const assets = { v: { path: '/x/v.mp4', type: 'video', hasAudio: true }, a: { path: '/x/a.mp3', type: 'audio', hasAudio: true } };
  const tl = { ratio: '16:9', preview: { w: 480, h: 270 }, volume: 0.5, clips: [
    { track: 'main', assetId: 'v', startMs: 2000, durMs: 5000 },
    { track: 'audio', assetId: 'a', startMs: 0, durMs: 7000 },
  ] };
  const { args, duration } = buildFfmpeg(tl, assets, '720p', '/tmp/o.mp4', '/tmp');
  const graph = args[args.indexOf('-filter_complex') + 1];
  assert.equal(duration, 7);
  assert.match(graph, /overlay=x=0:y=0:enable='between\(t,2\.000,7\.000\)'/);
  assert.match(graph, /adelay=2000\|2000/);
  assert.match(graph, /amix=inputs=2/);
  assert.match(graph, /volume=0\.5/);
});

test('empty timeline is rejected', () => {
  assert.throws(() => buildFfmpeg({ clips: [] }, {}, '720p', '/tmp/o.mp4', '/tmp'), /empty/i);
});

test('text longer than the media is trimmed to the media length', () => {
  const assets = { v: { path: '/x/v.mp4', type: 'video', hasAudio: false } };
  const tl = { ratio: '16:9', preview: { w: 480 }, clips: [
    { track: 'main', assetId: v0(), startMs: 0, durMs: 4000 },
    { track: 'text', startMs: 0, durMs: 30000, text: 'hi', x: 0, y: 0, w: 50, h: 20 },
  ] };
  const { duration, args } = buildFfmpeg(tl, assets, '720p', '/tmp/o.mp4', '/tmp');
  assert.equal(duration, 4);
  assert.match(args[args.indexOf('-filter_complex') + 1], /between\(t,0\.000,4\.000\)/);
});

test('inMs adds -ss before video and audio inputs', () => {
  const assets = { v: { path: '/x/v.mp4', type: 'video', hasAudio: true }, a: { path: '/x/a.mp3', type: 'audio', hasAudio: true } };
  const tl = { ratio: '16:9', preview: { w: 480 }, clips: [
    { track: 'main', assetId: 'v', startMs: 0, durMs: 3000, inMs: 3500 },
    { track: 'audio', assetId: 'a', startMs: 1000, durMs: 2000, inMs: 1250 },
  ] };
  const { args } = buildFfmpeg(tl, assets, '720p', '/tmp/o.mp4', '/tmp');
  const vIdx = args.indexOf('/x/v.mp4');
  const aIdx = args.indexOf('/x/a.mp3');
  assert.deepEqual(args.slice(vIdx - 7, vIdx), ['-ss', '3.500', '-stream_loop', '-1', '-t', '3.000', '-i']);
  assert.deepEqual(args.slice(aIdx - 5, aIdx), ['-ss', '1.250', '-t', '2.000', '-i']);
});
function v0() { return 'v'; }
