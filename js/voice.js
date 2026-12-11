/* PaceCoach – Sprachausgabe (Web Speech API, de-DE) */
(function (global) {
  'use strict';

  const synth = global.speechSynthesis || null;
  const LANG = 'de-DE';

  /** 308 → "5 Minuten 8", 390 → "6 Minuten 30", 300 → "5 Minuten", 68 → "1 Minute 8" */
  function formatPaceSpeech(totalSec) {
    const t = Math.max(0, Math.round(Number(totalSec) || 0));
    const m = Math.floor(t / 60);
    const s = t % 60;
    if (m === 0) return s + (s === 1 ? ' Sekunde' : ' Sekunden');
    const minWord = m === 1 ? 'Minute' : 'Minuten';
    return s === 0 ? m + ' ' + minWord : m + ' ' + minWord + ' ' + s;
  }

  /** Gesamtzeiten: ab 1 Stunde "1 Stunde 5 Minuten", sonst wie formatPaceSpeech */
  function formatDurationSpeech(totalSec) {
    const t = Math.max(0, Math.round(Number(totalSec) || 0));
    if (t < 3600) return formatPaceSpeech(t);
    const h = Math.floor(t / 3600);
    const m = Math.floor((t % 3600) / 60);
    const hw = h === 1 ? 'Stunde' : 'Stunden';
    if (m === 0) return h + ' ' + hw;
    return h + ' ' + hw + ' ' + m + (m === 1 ? ' Minute' : ' Minuten');
  }

  /** "5:30" oder Zahl (Sekunden) → Sekunden */
  function toPaceSec(p) {
    if (typeof p === 'number') return p;
    const m = /^(\d+):(\d{1,2})$/.exec(String(p || '').trim());
    return m ? parseInt(m[1], 10) * 60 + parseInt(m[2], 10) : 0;
  }

  function kmSpeech(km) {
    if ((Number(km) || 0) > 0 && Number(km) < 1) return Math.round(Number(km) * 1000) + ' Meter';   // unter 1 km: in Metern ansagen
    let s = (Math.round((Number(km) || 0) * 100) / 100).toString().replace('.', ',');
    return s + ' Kilometer';
  }

  /* Audio-Session auf 'ambient' setzen: Ansagen werden über laufende Musik gelegt,
     statt sie zu unterbrechen (Safari/iOS Audio Session API, 16.4+). */
  function setMixAudio() {
    try {
      if (global.navigator && global.navigator.audioSession) {
        global.navigator.audioSession.type = 'ambient';
      }
    } catch (e) { /* ignorieren */ }
  }
  setMixAudio();


  /* Während einer Ansage 'transient' (iOS: andere Audioquellen werden kurz leiser),
     danach zurück auf 'ambient' (mischt, ohne zu senken). */
  function setSessionType(type) {
    try { if (global.navigator && global.navigator.audioSession) global.navigator.audioSession.type = type; }
    catch (e) { /* ignorieren */ }
  }

  /* ================= Clip-Engine (vorab gerenderte Sprach-Clips) =================
     iOS-Safari-Sprachausgabe (speechSynthesis) belegt eine exklusive Audio-Session und
     würgt laufende Musik ab. Normale Web-Audio-Wiedergabe mit audioSession 'ambient'
     mischt dagegen mit der Musik. Daher: Ansagen aus audio/<key>.m4a zusammensetzen.
     Fehlt ein Clip, fällt alles auf speechSynthesis zurück (alter Weg). */
  const AUDIO_V = '1';
  const GAP_SEC = 0.09;            // Pause zwischen Clips
  let manifest = null;             // { keys:[], phrases:{text:key} }
  let manifestState = 'idle';      // idle | loading | ready | failed
  let ctx = null;
  const buffers = {};
  const loading = {};
  let chain = Promise.resolve();
  let pending = 0;
  let epoch = 0;
  let activeSources = [];

  function getCtx() {
    if (!ctx) {
      const AC = global.AudioContext || global.webkitAudioContext;
      if (!AC) return null;
      setMixAudio();                // VOR dem Erzeugen des Contexts
      try { ctx = new AC(); } catch (e) { ctx = null; }
    }
    return ctx;
  }

  function loadManifest() {
    if (manifestState !== 'idle') return;
    manifestState = 'loading';
    fetch('audio/manifest.json?v=' + AUDIO_V, { cache: 'no-cache' })
      .then(function (r) { if (!r.ok) throw new Error('manifest ' + r.status); return r.json(); })
      .then(function (m) { manifest = m; manifestState = 'ready'; })
      .catch(function (e) { manifestState = 'failed'; console.warn('Audio-Manifest:', e); });
  }

  function hasKey(k) { return !!(manifest && manifest.keys && manifest.keys.indexOf(k) >= 0); }
  function phraseKey(text) { return (manifest && manifest.phrases && manifest.phrases[text]) || null; }

  function loadClip(key) {
    if (buffers[key]) return Promise.resolve(buffers[key]);
    if (loading[key]) return loading[key];
    const c = getCtx();
    if (!c) return Promise.reject(new Error('kein AudioContext'));
    const pr = fetch('audio/' + key + '.m4a?v=' + AUDIO_V)
      .then(function (r) { if (!r.ok) throw new Error('clip ' + key + ' ' + r.status); return r.arrayBuffer(); })
      .then(function (ab) {
        return new Promise(function (res, rej) {
          const p = c.decodeAudioData(ab, res, rej);
          if (p && typeof p.then === 'function') p.then(res, rej);
        });
      })
      .then(function (b) { buffers[key] = b; delete loading[key]; return b; });
    pr.catch(function () { delete loading[key]; });
    loading[key] = pr;
    return pr;
  }

  function preload(keys) { keys.forEach(function (k) { if (hasKey(k)) loadClip(k).catch(function () {}); }); }

  /** Spielt Clip-Folge ab; resolved nach Ende. Rejected, wenn ein Clip fehlt/nicht dekodierbar ist. */
  function playClips(keys, myEpoch) {
    const c = getCtx();
    if (!c) return Promise.reject(new Error('kein AudioContext'));
    return Promise.all(keys.map(loadClip)).then(function (bufs) {
      if (myEpoch !== epoch) return;                       // zwischenzeitlich abgebrochen
      const resume = c.state === 'running' ? Promise.resolve() : Promise.resolve(c.resume());
      return resume.then(function () {
        if (myEpoch !== epoch) return;
        setSessionType('transient');
        let t = c.currentTime + 0.05;
        let lastSrc = null;
        const mine = [];
        bufs.forEach(function (b) {
          const src = c.createBufferSource();
          mine.push(src);
          src.buffer = b;
          src.connect(c.destination);
          src.start(t);
          activeSources.push(src);
          t += b.duration + GAP_SEC;
          lastSrc = src;
        });
        return new Promise(function (resolve) {
          let done = false;
          const finish = function () {
            if (done) return; done = true;
            activeSources = activeSources.filter(function (s) { return mine.indexOf(s) < 0; });
            setTimeout(function () { if (pending <= 1) setSessionType('ambient'); }, 150);   // Musik wieder voll laut
            resolve();
          };
          if (!lastSrc) { finish(); return; }
          lastSrc.onended = finish;
          setTimeout(finish, Math.max(0, (t - c.currentTime) * 1000) + 400);   // Sicherheitsnetz
        });
      });
    });
  }

  function speakTTS(text) {
    if (!synth || !global.SpeechSynthesisUtterance || !text) return;
    setMixAudio();
    try {
      const u = new SpeechSynthesisUtterance(text);
      u.lang = LANG;
      const v = pickVoice();
      if (v) u.voice = v;
      u.rate = 1; u.pitch = 1; u.volume = 1;
      synth.speak(u);
    } catch (e) { console.warn('Speech error', e); }
  }

  function clipsAvailable() { return manifestState === 'ready' && !!(global.AudioContext || global.webkitAudioContext); }

  /** keys: Array von Clip-Keys (oder null, wenn nicht zusammensetzbar). text: Fallback-Text. */
  function say(keys, text) {
    if (manifestState === 'idle' || manifestState === 'loading') {   // Manifest lädt noch → warten statt TTS
      loadManifest();
      let tries = 0;
      const wait = function () {
        if (manifestState === 'ready' || manifestState === 'failed' || tries++ > 40) { say(keys, text); }
        else setTimeout(wait, 100);
      };
      wait();
      return;
    }
    if (clipsAvailable() && keys && keys.length && keys.every(hasKey)) {
      const myEpoch = epoch;
      pending++;
      chain = chain.then(function () {
        if (myEpoch !== epoch) return;
        return playClips(keys, myEpoch).catch(function (e) {
          console.warn('Clip-Wiedergabe fehlgeschlagen, Fallback auf Sprachausgabe:', e);
          if (myEpoch === epoch) speakTTS(text);
        });
      }).then(function () { pending--; }, function () { pending--; });
      return;
    }
    speakTTS(text);
  }

  /* ---- Bausteine: Zahlen / Zeiten → Clip-Keys ---- */
  function numKeys(n) { n = Math.round(Number(n) || 0); return (n >= 0 && n <= 99) ? ['n' + n] : null; }
  function cat() {                       // Arrays verketten; null, sobald ein Teil null ist
    const out = [];
    for (let i = 0; i < arguments.length; i++) {
      if (!arguments[i]) return null;
      Array.prototype.push.apply(out, arguments[i]);
    }
    return out;
  }
  function unitKeys(n, one, many, oneWord) {   // "eine Minute" / "5 Minuten"
    return n === 1 ? [oneWord || 'eine', one] : cat(numKeys(n), [many]);
  }
  function paceKeys(totalSec) {
    const t = Math.max(0, Math.round(Number(totalSec) || 0));
    const m = Math.floor(t / 60), s = t % 60;
    if (m === 0) return unitKeys(s, 'sekunde', 'sekunden');
    const mk = unitKeys(m, 'minute', 'minuten');
    return s === 0 ? mk : cat(mk, numKeys(s));
  }
  function durationKeys(totalSec) {
    const t = Math.max(0, Math.round(Number(totalSec) || 0));
    if (t < 3600) return paceKeys(t);
    const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60);
    const hk = unitKeys(h, 'stunde', 'stunden', 'ein');
    return m === 0 ? hk : cat(hk, unitKeys(m, 'minute', 'minuten'));
  }
  function kmKeys(km) {
    if ((Number(km) || 0) > 0 && Number(km) < 1) {            // unter 1 km: "80 Meter"
      const m = Math.round(Number(km) * 1000);
      return m <= 99 ? cat(numKeys(m), ['meter']) : null;     // sonst TTS-Fallback
    }
    const v = Math.round((Number(km) || 0) * 100) / 100;
    const parts = v.toString().split('.');
    let k = numKeys(parseInt(parts[0], 10));
    if (parts[1]) {
      const f = parts[1];
      const fk = (f.length === 2 && f.charAt(0) === '0') ? cat(['n0'], numKeys(parseInt(f, 10))) : numKeys(parseInt(f, 10));
      k = cat(k, ['komma'], fk);
    }
    return cat(k, ['kilometer']);
  }
  function phraseKeys(text) { const k = phraseKey(text); return k ? [k] : null; }

  setTimeout(loadManifest, 0);

  let cachedVoice = null;
  function pickVoice() {
    if (!synth) return null;
    const voices = synth.getVoices() || [];
    if (cachedVoice && voices.indexOf(cachedVoice) >= 0) return cachedVoice;
    const de = voices.filter(function (v) { return /^de([-_]|$)/i.test(v.lang); });
    cachedVoice = de.find(function (v) { return v.lang.replace('_', '-') === LANG; }) || de[0] || null;
    return cachedVoice;
  }
  if (synth && typeof synth.addEventListener === 'function') {
    synth.addEventListener('voiceschanged', function () { cachedVoice = null; });
  }

  const Voice = {
    enabled: true,
    formatPaceSpeech: formatPaceSpeech,
    formatDurationSpeech: formatDurationSpeech,

    isSupported() { return !!(synth && global.SpeechSynthesisUtterance) || !!(global.AudioContext || global.webkitAudioContext); },
    isBusy() { return pending > 0 || !!(synth && (synth.speaking || synth.pending)); },

    /** Muss innerhalb eines Klicks aufgerufen werden (iOS/Safari verlangt eine Nutzer-Geste). */
    unlock() {
      setMixAudio();
      loadManifest();
      const c = getCtx();
      if (c) {
        try {
          if (c.state !== 'running') c.resume();
          const b = c.createBuffer(1, 1, 22050);          // 1 stummer Sample: schaltet Web Audio frei
          const src = c.createBufferSource();
          src.buffer = b; src.connect(c.destination); src.start(0);
        } catch (e) { /* ignorieren */ }
        const nums = [];
        for (let i = 0; i <= 30; i++) nums.push('n' + i);
        const check = function () {
          if (manifestState === 'ready') {
            preload(nums.concat(['kilometer', 'meter', 'minute', 'minuten', 'sekunde', 'sekunden', 'eine', 'ein', 'komma', 'bei',
              'letzter_split', 'gesamtzeit', 'schnitt', 'du_bist', 'zu_langsam', 'zu_schnell', 'gestartet', 'segment',
              'abgeschlossen', 'jetzt', 'haelfte', 'tempo_passt', 'meter']));
          } else if (manifestState === 'loading' || manifestState === 'idle') setTimeout(check, 200);
        };
        check();
      }
      // Stumme speechSynthesis-Ansage NUR, wenn Clips nicht nutzbar sind — sie würgt auf iOS die Musik ab.
      if (manifestState === 'failed' || !c) {
        if (!synth || !global.SpeechSynthesisUtterance) return;
        try {
          const u = new SpeechSynthesisUtterance(' ');
          u.volume = 0; u.lang = LANG;
          synth.speak(u);
        } catch (e) { /* ignorieren */ }
      }
    },

    speak(text) {
      if (!this.enabled || !text) return;
      say(phraseKeys(text), text);
    },

    cancel() {
      epoch++;
      pending = 0;
      chain = Promise.resolve();
      activeSources.forEach(function (s) { try { s.stop(); } catch (e) { /* */ } });
      activeSources = [];
      setSessionType('ambient');
      if (synth) { try { synth.cancel(); } catch (e) { /* */ } }
    },

    onStart(planName, segment) {
      if (!this.enabled) return;
      const dist = kmSpeech(segment.distance);
      const pace = formatPaceSpeech(Fmt.segPaceSec(segment));
      const text = planName + ' gestartet. Segment 1: ' + segment.name + ', ' + dist + ' bei ' + pace + '.';
      say(cat(phraseKeys(planName), ['gestartet', 'segment', 'n1'], phraseKeys(segment.name),
              kmKeys(segment.distance), ['bei'], paceKeys(Fmt.segPaceSec(segment))), text);
    },

    onGpsReady() {
      if (!this.enabled) return;
      say(phraseKeys('Los geht’s.'), 'Los geht’s.');
    },

    onKm(km, splitSec, totalSec, avgPaceSec) {
      if (!this.enabled) return;
      const text = 'Kilometer ' + km + '. Letzter Split: ' + formatPaceSpeech(splitSec) +
        '. Gesamtzeit: ' + formatDurationSpeech(totalSec) +
        '. Schnitt: ' + formatPaceSpeech(avgPaceSec) + '.';
      say(cat(['kilometer'], numKeys(km), ['letzter_split'], paceKeys(splitSec),
              ['gesamtzeit'], durationKeys(totalSec), ['schnitt'], paceKeys(avgPaceSec)), text);
    },

    onPaceWarning(deltaSec) {
      if (!this.enabled) return;
      // Warnungen nicht stapeln: läuft gerade eine Ansage, entfällt die Warnung
      if (this.isBusy()) return;
      const d = Math.round(Math.abs(deltaSec));
      if (d === 0) return;
      const word = d === 1 ? 'Sekunde' : 'Sekunden';
      const text = 'Du bist ' + d + ' ' + word + (deltaSec > 0 ? ' zu langsam.' : ' zu schnell.');
      say(cat(['du_bist'], unitKeys(d, 'sekunde', 'sekunden'), [deltaSec > 0 ? 'zu_langsam' : 'zu_schnell']), text);
    },

    /** Halbzeit eines Strides: Abweichung des Tempos der ersten Hälfte vom Ziel (s/km, > 0 = zu langsam) */
    onHalfway(deltaSec) {
      if (!this.enabled) return;
      const d = Math.round(Math.abs(deltaSec));
      if (d < 8) { say(['haelfte', 'tempo_passt'], 'Hälfte. Tempo passt.'); return; }
      const word = d === 1 ? 'Sekunde' : 'Sekunden';
      const text = 'Hälfte. Du bist ' + d + ' ' + word + (deltaSec > 0 ? ' zu langsam.' : ' zu schnell.');
      say(cat(['haelfte', 'du_bist'], unitKeys(d, 'sekunde', 'sekunden'), [deltaSec > 0 ? 'zu_langsam' : 'zu_schnell']), text);
    },

    onSegmentChange(oldName, newName, distKm, paceStr) {
      if (!this.enabled) return;
      const text = oldName + ' abgeschlossen. Jetzt: ' + newName + ' — ' + kmSpeech(distKm) +
        ' bei ' + formatPaceSpeech(toPaceSec(paceStr)) + '.';
      say(cat(phraseKeys(oldName), ['abgeschlossen', 'jetzt', 'haelfte', 'tempo_passt', 'meter'], phraseKeys(newName),
              kmKeys(distKm), ['bei'], paceKeys(toPaceSec(paceStr))), text);
    },

    onFinish(totalKm, totalSec, avgPaceSec) {
      if (!this.enabled) return;
      const text = 'Lauf beendet! ' + kmSpeech(totalKm) + ' in ' + formatDurationSpeech(totalSec) +
        '. Durchschnitt ' + formatPaceSpeech(avgPaceSec) + ' pro Kilometer.';
      say(cat(['lauf_beendet'], kmKeys(totalKm), ['in'], durationKeys(totalSec),
              ['durchschnitt'], paceKeys(avgPaceSec), ['pro_kilometer']), text);
    }
  };

  global.Voice = Voice;
})(window);
