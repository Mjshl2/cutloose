let timer, warned = false;
async function listen(test) {
  clearInterval(timer); let s;
  try { s = test || await navigator.mediaDevices.getDisplayMedia({ video: { width: 16, height: 16, frameRate: 1 }, audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } }); if (!s.getAudioTracks().length) throw new Error('no sound'); }
  catch (e) { if (!warned) { warned = true; cl.tell('beat', { error: 'Cutloose could not listen to your PC’s sound, so nobody can hear the beat. Check that a speaker or headset is on.' }); } setTimeout(() => listen().catch(() => {}), 15000); return String(e); }
  warned = false; s.getVideoTracks().forEach(t => t.enabled = false);
  const ac = new AudioContext(); await ac.resume(); const an = ac.createAnalyser(); an.fftSize = 1024; an.smoothingTimeConstant = 0; ac.createMediaStreamSource(s).connect(an);
  const F = new Float32Array(an.frequencyBinCount), W = new Float32Array(1024), hz = ac.sampleRate / 1024, edges = [30, 150, 400, 2000, 8000].map(f => Math.max(1, Math.round(f / hz))), B = new Beat(); let last = 0, on = false;
  s.getAudioTracks()[0].onended = () => { clearInterval(timer); ac.close(); listen(); }; // speakers changed
  timer = setInterval(() => {
    an.getFloatFrequencyData(F); an.getFloatTimeDomainData(W); let l = 0; for (const v of W) l += v * v; l = Math.sqrt(l / W.length);
    const b = []; for (let i = 0; i < 4; i++) { let p = 0; for (let k = edges[i]; k < Math.max(edges[i] + 1, edges[i + 1]); k++) p += 10 ** (Math.max(-100, F[k]) / 10); b.push(10 * Math.log10(p + 1e-7)); }
    const t = Date.now() / 1000; B.push(b, t, l);
    if (B.playing !== on || t - last > .5) { last = t; on = B.playing; const r = on && B.find(); cl.tell('beat', on ? { playing: true, period: r ? r.period : 0, anchor: r ? r.anchor - .03 : 0, sure: r ? r.sure : 0 } : { playing: false }); }
  }, 8); return 'ok';
}
