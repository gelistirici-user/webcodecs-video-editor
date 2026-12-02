// Kaynak zamanında sekiz saniyelik çözülmüş ses parçaları.
import { Input, UrlSource, ALL_FORMATS, AudioBufferSink } from '../vendor/mediabunny.mjs';

// Dosya başına tek açık çözücü: her parça için dosyayı baştan açmak ~0,3–0,7 sn sürüyordu
const sources = new Map();
function sourceFor(url) {
  if (!sources.has(url)) {
    sources.set(url, (async () => {
      const input = new Input({ source: new UrlSource(url), formats: ALL_FORMATS });
      const tr = await input.getPrimaryAudioTrack();
      if (!tr || !(await tr.canDecode())) throw new Error('Ses izi çözülemiyor');
      return { input, sink: new AudioBufferSink(tr) };
    })().catch((e) => { sources.delete(url); throw e; }));
    while (sources.size > 8) { const [k, p] = sources.entries().next().value; sources.delete(k); p.then((x) => x.input.dispose?.(), () => {}); }
  }
  return sources.get(url);
}
async function decodeRange(url, a, b) {
  const { sink } = await sourceFor(url);
  const parts = [];
  for await (const { buffer, timestamp } of sink.buffers(Math.max(0, a), b)) parts.push({ buffer, timestamp });
  if (!parts.length) return null;
  const sr = parts[0].buffer.sampleRate, nch = parts[0].buffer.numberOfChannels, t0 = parts[0].timestamp;
  const last = parts[parts.length - 1];
  const out = new AudioBuffer({ length: Math.ceil((last.timestamp + last.buffer.duration - t0) * sr) + 1, numberOfChannels: nch, sampleRate: sr });
  for (const { buffer, timestamp } of parts) {
    const off = Math.round((timestamp - t0) * sr);
    for (let ch = 0; ch < nch; ch++) out.copyToChannel(buffer.getChannelData(Math.min(ch, buffer.numberOfChannels - 1)), ch, off);
  }
  out.startTime = t0;
  return out;
}

export const AUDIO_CHUNK = 8;

export class AudioCache {
  constructor(limit = 30) {
    this.limit = limit;
    this.chunks = new Map();
    this.pending = new Map();
    this.failed = new Set();
    this.onFailure = null;
  }

  get(url, idx) {
    const key = `${url}|${idx}`;
    const entry = this.chunks.get(key);
    if (!entry || this.failed.has(url)) return null;
    this.chunks.delete(key);
    this.chunks.set(key, entry);
    return entry;
  }

  load(url, idx) {
    if (this.failed.has(url)) return Promise.resolve(null);
    const entry = this.get(url, idx);
    if (entry) return Promise.resolve(entry);
    const key = `${url}|${idx}`;
    if (this.pending.has(key)) return this.pending.get(key);
    const promise = Promise.resolve().then(() => decodeRange(url, idx * AUDIO_CHUNK, (idx + 1) * AUDIO_CHUNK + 0.05)).then((buffer) => {
      if (!buffer) throw new Error('Ses çözülemedi');
      if (this.failed.has(url)) return null;
      const chunk = { buffer, startTime: buffer.startTime ?? idx * AUDIO_CHUNK };
      this.chunks.set(key, chunk);
      while (this.chunks.size > this.limit) this.chunks.delete(this.chunks.keys().next().value);
      return chunk;
    }).catch(() => {
      if (!this.failed.has(url)) {
        this.failed.add(url);
        for (const k of this.chunks.keys()) if (k.startsWith(`${url}|`)) this.chunks.delete(k);
        this.onFailure?.(url);
      }
      return null;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, promise);
    return promise;
  }

  prefetch(url, srcFrom, srcTo) {
    const from = Math.max(0, Math.min(srcFrom, srcTo));
    const to = Math.max(from, srcFrom, srcTo);
    const first = Math.floor(from / AUDIO_CHUNK);
    const last = Math.max(first, Math.ceil(to / AUDIO_CHUNK) - 1);
    const loads = [];
    for (let idx = first; idx <= last; idx++) loads.push(this.load(url, idx));
    return Promise.all(loads);
  }
}
