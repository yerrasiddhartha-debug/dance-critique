/* Exporter: bakes freeze-frame comments into a video, fully client side.
   Pipeline: mp4box (demux) -> VideoDecoder -> canvas (rotate, scale, overlay)
   -> VideoEncoder (H.264) + AudioEncoder (AAC) -> mp4-muxer -> Blob.        */
(function () {
  const FREEZE_STEP = 0.1; // seconds between repeated frames during a freeze

  function autoDuration(text) {
    const n = (text || '').trim().length;
    return Math.min(15, Math.round((2.5 + n / 12) * 10) / 10);
  }

  async function capabilities() {
    const r = { webcodecs: typeof VideoEncoder !== 'undefined' && typeof VideoDecoder !== 'undefined', audioEncoder: typeof AudioEncoder !== 'undefined', h264: false, aac: false };
    try {
      if (r.webcodecs) {
        const s = await VideoEncoder.isConfigSupported({ codec: 'avc1.64002A', width: 1280, height: 720, bitrate: 4e6, avc: { format: 'avc' } });
        r.h264 = !!s.supported;
      }
      if (r.audioEncoder) {
        const s = await AudioEncoder.isConfigSupported({ codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000 });
        r.aac = !!s.supported;
      }
    } catch (e) {}
    return r;
  }

  // ---------- demux ----------
  function boxDescription(mp4, trackId) {
    const trak = mp4.getTrackById(trackId);
    for (const entry of trak.mdia.minf.stbl.stsd.entries) {
      const box = entry.avcC || entry.hvcC || entry.vpcC || entry.av1C;
      if (box) {
        const ds = new MP4Box.DataStream(undefined, 0, MP4Box.Endianness ? MP4Box.Endianness.BIG_ENDIAN : MP4Box.DataStream.BIG_ENDIAN);
        box.write(ds);
        return new Uint8Array(ds.buffer, 8); // strip 8 byte box header
      }
    }
    return undefined;
  }

  function rotationFromMatrix(m) {
    if (!m || m.length < 2) return 0;
    const a = m[0] / 65536, b = m[1] / 65536;
    let deg = Math.round((Math.atan2(b, a) * 180) / Math.PI);
    deg = ((deg % 360) + 360) % 360;
    return [0, 90, 180, 270].includes(deg) ? deg : 0;
  }

  function parseFile(buf) {
    return new Promise((resolve, reject) => {
      const mp4 = MP4Box.createFile(true);
      mp4.onError = (e) => reject(new Error('Could not read this video (' + e + ')'));
      mp4.onReady = (info) => resolve({ mp4, info });
      try {
        let ab = buf;
        if (MP4Box.MP4BoxBuffer && MP4Box.MP4BoxBuffer.fromArrayBuffer) ab = MP4Box.MP4BoxBuffer.fromArrayBuffer(buf, 0);
        else ab.fileStart = 0;
        mp4.appendBuffer(ab);
        mp4.flush();
      } catch (e) { reject(e); }
    });
  }

  // ---------- overlay ----------
  function wrapLines(ctx, text, maxW) {
    const out = [];
    for (const para of String(text).split(/\n/)) {
      let line = '';
      for (const w of para.split(/\s+/).filter(Boolean)) {
        const test = line ? line + ' ' + w : w;
        if (ctx.measureText(test).width > maxW && line) { out.push(line); line = w; } else line = test;
      }
      out.push(line);
    }
    return out;
  }

  function makeOverlay(W, H, text, index, total) {
    const c = document.createElement('canvas');
    c.width = W; c.height = H;
    const ctx = c.getContext('2d');
    const short = Math.min(W, H);
    const fs = Math.max(26, Math.round(short * (W < H ? 0.062 : 0.052)));
    const pad = Math.round(fs * 0.7);
    const maxW = Math.round(W * 0.9) - pad * 2;
    ctx.font = '600 ' + fs + 'px -apple-system, "Helvetica Neue", Arial, sans-serif';
    let lines = wrapLines(ctx, text, maxW);
    const lh = Math.round(fs * 1.28);
    const small = Math.round(fs * 0.62);
    const maxLines = Math.floor((H * 0.5 - pad * 2 - small * 1.6) / lh);
    if (lines.length > maxLines) { lines = lines.slice(0, Math.max(1, maxLines)); lines[lines.length - 1] += '…'; }
    const boxW = Math.round(W * 0.9);
    const boxH = pad * 2 + Math.round(small * 1.6) + lines.length * lh;
    const x = Math.round((W - boxW) / 2);
    const y = Math.round(H - boxH - H * 0.05);
    ctx.fillStyle = 'rgba(0,0,0,0.78)';
    const r = Math.round(fs * 0.5);
    ctx.beginPath();
    if (ctx.roundRect) ctx.roundRect(x, y, boxW, boxH, r); else ctx.rect(x, y, boxW, boxH);
    ctx.fill();
    ctx.textBaseline = 'top';
    ctx.fillStyle = '#ffd24a';
    ctx.font = '700 ' + small + 'px -apple-system, "Helvetica Neue", Arial, sans-serif';
    ctx.fillText('Note ' + index + ' of ' + total, x + pad, y + pad);
    ctx.fillStyle = '#ffffff';
    ctx.font = '600 ' + fs + 'px -apple-system, "Helvetica Neue", Arial, sans-serif';
    let ty = y + pad + Math.round(small * 1.6);
    for (const l of lines) { ctx.fillText(l, x + pad, ty); ty += lh; }
    return c;
  }

  // ---------- main ----------
  async function exportVideo(opts) {
    const { file, comments, onProgress = () => {}, maxLongEdge = 1920, bitrate = 6e6, allowFallback = false } = opts;
    const prog = (p, msg) => onProgress(Math.max(0, Math.min(1, p)), msg);
    const caps = await capabilities();
    if (!caps.webcodecs) throw new Error('This browser cannot export video (no WebCodecs). Update iOS and try again.');

    prog(0, 'Reading video');
    const buf = await file.arrayBuffer();
    const { mp4, info } = await parseFile(buf);
    const vt = info.videoTracks[0];
    if (!vt) throw new Error('No video track found');
    const at = info.audioTracks[0];
    const rot = rotationFromMatrix(vt.matrix);
    const codedW = vt.video.width, codedH = vt.video.height;
    const dispW0 = rot % 180 ? codedH : codedW, dispH0 = rot % 180 ? codedW : codedH;
    const sc = Math.min(1, maxLongEdge / Math.max(dispW0, dispH0));
    const W = Math.max(2, Math.round((dispW0 * sc) / 2) * 2), H = Math.max(2, Math.round((dispH0 * sc) / 2) * 2);

    // collect samples
    const samples = [], aSamples = [];
    const SR_TABLE = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000];
    const passthrough = !!(at && /^mp4a\.40\.2$/.test(at.codec) && at.audio && (at.audio.channel_count === 1 || at.audio.channel_count === 2) && SR_TABLE.indexOf(at.audio.sample_rate) >= 0);
    mp4.onSamples = (id, user, ss) => { const dst = id === vt.id ? samples : aSamples; for (const s of ss) dst.push(s); };
    mp4.setExtractionOptions(vt.id, null, { nbSamples: 500 });
    if (passthrough) mp4.setExtractionOptions(at.id, null, { nbSamples: 5000 });
    mp4.start();
    mp4.flush();
    if (!samples.length) throw new Error('No video frames found');
    const ts = samples[0].timescale;
    let minCts = Infinity;
    for (const s of samples) minCts = Math.min(minCts, s.cts);
    const t0 = minCts / ts;
    const durationSrc = vt.movie_duration ? vt.movie_duration / vt.movie_timescale : info.duration / info.timescale;
    const frameDurAvg = durationSrc / samples.length || 1 / 30;

    // codecs
    let vCodecStr = 'avc1.64002A', muxV = 'avc';
    let encCfg = { codec: vCodecStr, width: W, height: H, bitrate, framerate: Math.min(60, Math.round(1 / frameDurAvg)) || 30, avc: { format: 'avc' }, latencyMode: 'quality' };
    let vs = await VideoEncoder.isConfigSupported(encCfg);
    if (!vs.supported && allowFallback) {
      encCfg = { codec: 'vp09.00.40.08', width: W, height: H, bitrate, framerate: encCfg.framerate };
      muxV = 'vp9';
      vs = await VideoEncoder.isConfigSupported(encCfg);
    }
    if (!vs.supported) throw new Error('H.264 encoding is not available in this browser.');

    const vdesc = boxDescription(mp4, vt.id);
    const decCfg = { codec: vt.codec, codedWidth: codedW, codedHeight: codedH, description: vdesc };
    const ds = await VideoDecoder.isConfigSupported(decCfg);
    if (!ds.supported) throw new Error('This video format cannot be decoded here (' + vt.codec + ').');

    // audio plan
    let audioMode = 'none', muxA = null, aEncCfg = null, aCh = 2, aSr = 48000;
    if (at && passthrough) {
      audioMode = 'passthrough'; muxA = 'aac'; aCh = at.audio.channel_count; aSr = at.audio.sample_rate;
    } else if (at) {
      if (caps.audioEncoder) {
        aEncCfg = { codec: 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000 };
        let as = await AudioEncoder.isConfigSupported(aEncCfg);
        if (as.supported) { muxA = 'aac'; audioMode = 'ok'; }
        else if (allowFallback) {
          aEncCfg = { codec: 'opus', sampleRate: 48000, numberOfChannels: 2, bitrate: 128000 };
          as = await AudioEncoder.isConfigSupported(aEncCfg);
          if (as.supported) { muxA = 'opus'; audioMode = 'ok'; }
        }
      }
      if (audioMode !== 'ok') audioMode = 'unsupported (' + (at.codec || '?') + ')';
    }

    const { Muxer, ArrayBufferTarget } = Mp4Muxer;
    const target = new ArrayBufferTarget();
    const muxer = new Muxer({
      target,
      video: { codec: muxV, width: W, height: H },
      audio: muxA ? { codec: muxA, numberOfChannels: muxA === 'aac' && passthrough ? aCh : 2, sampleRate: muxA === 'aac' && passthrough ? aSr : 48000 } : undefined,
      fastStart: 'in-memory',
      firstTimestampBehavior: 'offset',
    });

    let fatal = null;
    const venc = new VideoEncoder({
      output: (chunk, meta) => muxer.addVideoChunk(chunk, meta),
      error: (e) => { fatal = e; },
    });
    venc.configure(encCfg);

    // decoder + frame queue
    const q = [];
    let wake = null;
    const poke = () => { if (wake) { const w = wake; wake = null; w(); } };
    const dec = new VideoDecoder({ output: (f) => { q.push(f); poke(); }, error: (e) => { fatal = e; poke(); } });
    dec.configure(decCfg);

    let fedAll = false;
    const feeder = (async () => {
      for (let i = 0; i < samples.length; i++) {
        while ((dec.decodeQueueSize > 8 || q.length > 6) && !fatal) await new Promise((r) => setTimeout(r, 2));
        if (fatal) return;
        const s = samples[i];
        dec.decode(new EncodedVideoChunk({ type: (s.is_sync ?? s.is_rap) ? 'key' : 'delta', timestamp: Math.round((s.cts / ts) * 1e6), duration: Math.round((s.duration / ts) * 1e6), data: s.data }));
        s.data = null;
      }
      await dec.flush();
      fedAll = true;
      poke();
    })();

    async function nextFrame() {
      while (true) {
        if (fatal) throw fatal;
        if (q.length) return q.shift();
        if (fedAll) return null;
        await new Promise((r) => { wake = r; });
      }
    }

    // canvas
    const canvas = document.createElement('canvas');
    canvas.width = W; canvas.height = H;
    const ctx = canvas.getContext('2d');
    const angle = (rot * Math.PI) / 180;
    const sw = rot % 180 ? H : W, sh = rot % 180 ? W : H;
    function drawBase(frame) {
      ctx.save();
      ctx.clearRect(0, 0, W, H);
      ctx.translate(W / 2, H / 2);
      ctx.rotate(angle);
      ctx.drawImage(frame, -sw / 2, -sh / 2, sw, sh);
      ctx.restore();
    }

    const cs = comments.map((c) => ({ ...c, dur: c.dur || autoDuration(c.text) })).sort((a, b) => a.t - b.t);
    cs.forEach((c) => { c.t = Math.max(0, c.t); });
    const totalNotes = cs.length;
    let ci = 0, offset = 0, lastKeyUs = -1e9;
    const freezes = []; // {srcEnd, dur}
    let outFrames = 0;

    async function pushCanvas(tOut, dur, forceKey) {
      while (venc.encodeQueueSize > 6 && !fatal) await new Promise((r) => setTimeout(r, 2));
      if (fatal) throw fatal;
      const tsUs = Math.round(tOut * 1e6);
      const vf = new VideoFrame(canvas, { timestamp: tsUs, duration: Math.max(1, Math.round(dur * 1e6)) });
      const key = forceKey || tsUs - lastKeyUs > 2e6;
      if (key) lastKeyUs = tsUs;
      venc.encode(vf, { keyFrame: key });
      vf.close();
      outFrames++;
    }

    async function boundary(prev, nextPts, limit) {
      const pend = [];
      while (ci < cs.length && cs[ci].t < limit - 0.002) pend.push(cs[ci++]);
      drawBase(prev.frame);
      const frameDur = Math.max(1 / 120, nextPts - prev.pts);
      if (!pend.length) { await pushCanvas(prev.pts + offset, frameDur, false); return; }
      const baseImg = ctx.getImageData ? null : null; // (kept simple: redraw below)
      let cur = prev.pts + offset;
      for (let k = 0; k < pend.length; k++) {
        const c = pend[k];
        const ov = makeOverlay(W, H, c.text, ci - pend.length + k + 1, totalNotes);
        drawBase(prev.frame);
        ctx.drawImage(ov, 0, 0);
        const span = c.dur + (k === 0 ? frameDur : 0);
        let t = 0, first = true;
        while (t < span - 1e-6) {
          const step = Math.min(FREEZE_STEP, span - t);
          await pushCanvas(cur + t, step, first);
          first = false;
          t += step;
        }
        cur += span;
        offset += c.dur;
        freezes.push({ srcEnd: nextPts, dur: c.dur });
      }
    }

    // main loop
    let prev = null, framesSeen = 0;
    while (true) {
      const f = await nextFrame();
      if (!f) break;
      const pts = f.timestamp / 1e6 - t0;
      if (prev) { await boundary(prev, pts, pts); prev.frame.close(); }
      prev = { frame: f, pts };
      framesSeen++;
      if (framesSeen % 15 === 0) prog(0.05 + 0.8 * Math.min(1, pts / durationSrc), 'Rendering video');
    }
    if (prev) {
      await boundary(prev, prev.pts + frameDurAvg, Infinity);
      prev.frame.close();
    }
    await feeder;
    await venc.flush();
    if (fatal) throw fatal;
    const totalOut = durationSrc + offset;

    // audio
    let audioNote = audioMode;
    if (audioMode === 'passthrough') {
      try {
        prog(0.9, 'Copying audio');
        if (!aSamples.length) throw new Error('no audio samples');
        const aTs = aSamples[0].timescale;
        let mediaTime = 0;
        for (const e of at.edits || []) { if (e.media_time >= 0) { mediaTime = e.media_time / (at.timescale || aTs); break; } }
        const SIL = aCh === 1 ? Uint8Array.from([0x01, 0x18, 0x20, 0x07]) : Uint8Array.from([0x21, 0x10, 0x04, 0x60, 0x8c, 0x1c]);
        const srIdx = SR_TABLE.indexOf(aSr);
        const asc = Uint8Array.from([(2 << 3) | (srIdx >> 1), ((srIdx & 1) << 7) | (aCh << 3)]);
        const fdur = 1024 / aSr;
        let first = true, outT = 0, fi = 0, offsetCum = 0;
        const fr = freezes.slice().sort((a, b) => a.srcEnd - b.srcEnd);
        const add = (data, tSec) => {
          muxer.addAudioChunkRaw(data, 'key', Math.round(tSec * 1e6), Math.round(fdur * 1e6),
            first ? { decoderConfig: { codec: 'mp4a.40.2', numberOfChannels: aCh, sampleRate: aSr, description: asc } } : undefined);
          first = false;
        };
        const fillSilence = () => {
          offsetCum += fr[fi].dur;
          const target = fr[fi].srcEnd + offsetCum;
          while (outT + fdur / 2 <= target) { add(SIL, outT); outT += fdur; }
          fi++;
        };
        for (const s of aSamples) {
          const st = s.cts / aTs - mediaTime;
          const d = s.duration / aTs;
          if (st + d <= 0) continue;
          while (fi < fr.length && st >= fr[fi].srcEnd - 1e-6) fillSilence();
          add(new Uint8Array(s.data), outT); outT += d;
          s.data = null;
        }
        while (fi < fr.length) fillSilence();
        audioNote = 'ok';
      } catch (e) {
        audioNote = 'failed: ' + ((e && e.message) || e);
      }
    } else if (audioMode === 'ok') {
      try {
        prog(0.87, 'Processing audio');
        const actx = new OfflineAudioContext(2, 48000, 48000);
        const ab = await actx.decodeAudioData(buf.slice(0));
        const sr = 48000;
        const outLen = Math.ceil(totalOut * sr) + sr;
        const L = new Float32Array(outLen), R = new Float32Array(outLen);
        const srcL = ab.getChannelData(0), srcR = ab.numberOfChannels > 1 ? ab.getChannelData(1) : srcL;
        let sPos = 0, oPos = 0;
        const fr = freezes.slice().sort((a, b) => a.srcEnd - b.srcEnd);
        for (const f of fr) {
          const upTo = Math.min(srcL.length, Math.round(f.srcEnd * sr));
          if (upTo > sPos) { L.set(srcL.subarray(sPos, upTo), oPos); R.set(srcR.subarray(sPos, upTo), oPos); oPos += upTo - sPos; sPos = upTo; }
          oPos += Math.round(f.dur * sr); // silence
        }
        if (sPos < srcL.length) { const n = Math.min(srcL.length - sPos, outLen - oPos); L.set(srcL.subarray(sPos, sPos + n), oPos); R.set(srcR.subarray(sPos, sPos + n), oPos); oPos += n; }
        const aenc = new AudioEncoder({ output: (chunk, meta) => muxer.addAudioChunk(chunk, meta), error: (e) => { fatal = e; } });
        aenc.configure(aEncCfg);
        const CH = 48000;
        for (let p = 0; p < oPos; p += CH) {
          const n = Math.min(CH, oPos - p);
          const data = new Float32Array(n * 2);
          data.set(L.subarray(p, p + n), 0);
          data.set(R.subarray(p, p + n), n);
          const ad = new AudioData({ format: 'f32-planar', sampleRate: sr, numberOfFrames: n, numberOfChannels: 2, timestamp: Math.round((p / sr) * 1e6), data });
          aenc.encode(ad);
          ad.close();
          while (aenc.encodeQueueSize > 8) await new Promise((r) => setTimeout(r, 2));
        }
        await aenc.flush();
        if (fatal) throw fatal;
        audioNote = 'ok';
      } catch (e) {
        audioNote = 'failed: ' + (e && e.message || e);
        if (muxA) { /* audio track declared but empty: muxer finalize still fine */ }
      }
    }

    prog(0.97, 'Finishing file');
    muxer.finalize();
    const blob = new Blob([target.buffer], { type: 'video/mp4' });
    prog(1, 'Done');
    return { blob, info: { width: W, height: H, rotation: rot, srcDuration: durationSrc, outDuration: totalOut, freezes: freezes.length, outFrames, audio: audioNote, vcodec: muxV, acodec: muxA, audioMode } };
  }

  window.Exporter = { exportVideo, capabilities, autoDuration };
})();
