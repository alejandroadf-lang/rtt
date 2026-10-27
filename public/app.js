// The page. Three screens, one at a time:
//   create  - no room in the address: make one (one button, then you are in it)
//   welcome - choose what you speak, read three lines, press Start
//   live    - the room: one status line, the conversation, one microphone button
//
// The token lives in the address fragment because a fragment is never sent to a
// server, so it is not in anyone's access log or a Referer header.
//
// Text is only ever written with textContent: what the other person said, and the
// names of files they attached, are not markup.

const $ = (id) => document.getElementById(id);

// What this browser saw, kept for "Copy diagnostics": connection changes, errors and
// how much audio arrived. No audio and no microphone data is stored.
const clientLog = [];
const note = (event) => {
  clientLog.push({ at: new Date().toISOString().slice(11, 23), ...event });
  if (clientLog.length > 80) clientLog.shift();
};
const audioStats = { chunks: 0, bytes: 0, backgroundChunks: 0 };

const roomId = location.pathname.startsWith('/r/') ? location.pathname.slice(3) : null;
const token = decodeURIComponent(location.hash.slice(1));

async function api(path, options = {}, authToken = token) {
  const res = await fetch(path, { ...options, headers: { 'content-type': 'application/json', 'x-room-token': authToken, ...options.headers } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error || `The server answered ${res.status}.`);
  return body;
}

if (roomId && token) enterRoom();
else showCreate();

// ── Making a room ─────────────────────────────────────────────────────────────

async function showCreate() {
  $('create').hidden = false;
  const status = await api('/api/status').catch((e) => ({ ready: false, missing: [e.message] }));
  if (!status.ready) {
    $('createNote').textContent = `Rooms cannot start yet: the server needs ${status.missing.join(' and ')}.`;
    $('createNote').hidden = false;
    $('start').disabled = true;
  }
  $('codeBox').hidden = !status.needsCode;
  $('start').addEventListener('click', async () => {
    $('start').disabled = true;
    $('createNote').hidden = true;
    try {
      const made = await api('/api/rooms', { method: 'POST', body: '{}', headers: { 'x-access-code': $('code').value } }, '');
      // Straight into the room: the host's link is the address now, and the invite for the
      // other person is one tap inside it.
      location.href = `${location.origin}/r/${made.roomId}#${made.hostToken}`;
    } catch (err) {
      $('createNote').textContent = err.message;
      $('createNote').hidden = false;
      $('start').disabled = false;
    }
  });
}

// ── Words for people ─────────────────────────────────────────────────────────

const names = new Intl.DisplayNames(['en'], { type: 'language' });
const label = (code) => (code ? names.of(code) : 'not chosen yet');

// Technical messages never reach the screen as they are: a person gets a sentence and an
// action; the original goes to the diagnostics, where we can read it.
function plain(message) {
  const text = String(message || '');
  if (/speech-to-text|could not start listening/i.test(text)) return "I'm having trouble hearing you. Mute and unmute the microphone, or reload the page.";
  if (/credit|quota|balance|billing|rate.?limit|too many/i.test(text)) return 'The translation service is busy or unavailable. Try again in a moment.';
  if (/could not speak the translation/i.test(text)) return 'The voice is unavailable, so the translation is shown as text.';
  if (/did not get your last sentence/i.test(text)) return 'The last sentence could not be translated. Please say it again.';
  if (/microphone is blocked/i.test(text)) return 'The microphone is blocked. Allow it for this site in your browser settings, then reload.';
  if (/\b(40\d|50\d)\b|status code|websocket|elevenlabs|anthropic|api|token|unauthori[sz]ed/i.test(text)) return 'Something went wrong. Open Settings, then Something wrong, to copy details.';
  return text;
}

// ── The status line ──────────────────────────────────────────────────────────
//
// One question answered at all times: do I wait, or do I talk? Computed from a few
// facts, in priority order, so exactly one thing is ever shown.

const flags = { starting: true, connected: false, partnerHere: false, micOn: false, you: false, they: false, translating: false, playing: false };
let youTimer = null;
let theyTimer = null;

function renderState() {
  let state = 'turn';
  let text = 'Your turn';
  if (flags.starting) [state, text] = ['waiting', 'Starting...'];
  else if (!flags.connected) [state, text] = ['waiting', 'Connecting...'];
  else if (!flags.partnerHere) [state, text] = ['waiting', 'Waiting for them to join'];
  else if (flags.playing) [state, text] = ['playing', 'Playing the translation'];
  else if (flags.translating) [state, text] = ['translating', 'Translating...'];
  else if (flags.they) [state, text] = ['they', 'They are speaking'];
  else if (flags.you) [state, text] = ['you', 'You are speaking'];
  else if (!flags.micOn) [state, text] = ['muted', 'Your microphone is off'];
  $('state').dataset.state = state;
  $('state').textContent = text;
}

function showProblem(message) {
  if (!message) {
    $('problem').hidden = true;
    return;
  }
  $('problem').textContent = plain(message);
  $('problem').hidden = false;
}

// ── In a room ─────────────────────────────────────────────────────────────────

let ws = null;
let micContext = null;
let micStream = null;
let playContext = null;
let playAt = 0;
let leftover = null;
let info = null;
let hearChosen = false;
const turns = new Map();

async function enterRoom() {
  let status;
  try {
    [info, status] = await Promise.all([api(`/api/rooms/${encodeURIComponent(roomId)}`), api('/api/status')]);
  } catch (err) {
    $('create').hidden = true;
    $('welcome').hidden = true;
    $('live').hidden = false;
    $('state').textContent = 'This link does not work';
    showProblem(`${err.message} Ask for a new link.`);
    $('mic').hidden = true;
    return;
  }

  fillLanguages(status.languages, status.voiceLanguages);
  // First visit: your browser's language. Coming back keeps what the room already has.
  const guess = (navigator.language || 'en').slice(0, 2);
  $('mine').value = info.yourInput || (guess in status.languages ? guess : 'en');
  $('mine2').value = $('mine').value;
  $('hear').value = info.yourOutput || $('mine').value;
  hearChosen = Boolean(info.yourOutput && info.yourOutput !== info.yourInput);
  showTheirs(info.theirInput, info.theirOutput);
  renderDocs(info.documents);
  $('welcome').hidden = false;
  $('begin').addEventListener('click', begin);
}

// One tap does everything that needs a tap: sound on, microphone on, languages saved,
// connection opened. Browsers allow sound and the microphone only after a tap, and asking
// for them one at a time is how people end up with a microphone and no sound.
async function begin() {
  $('begin').disabled = true;
  $('beginNote').hidden = true;
  unlockSound();
  try {
    await saveSettings();
  } catch (err) {
    $('beginNote').textContent = plain(err.message);
    $('beginNote').hidden = false;
    $('begin').disabled = false;
    return;
  }
  await fillVoices(info.yourVoice);
  $('welcome').hidden = true;
  $('live').hidden = false;
  if (info.invite) $('invite').hidden = false;
  updateDocsChip();
  wireControls();
  connect();
  await startMic();
  // Until the microphone has answered (allowed or blocked) the screen says "Starting", so it
  // never flashes "Your microphone is off" at someone whose microphone is about to turn on.
  flags.starting = false;
  renderState();
}

function wireControls() {
  $('mic').addEventListener('click', () => (micStream ? stopMic() : startMic()));
  $('invite').addEventListener('click', invite);
  $('docsChip').addEventListener('click', () => {
    $('settings').open = true;
    $('docsHeading').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  // Changing what you speak keeps what you hear in step, unless you chose them apart.
  $('mine2').addEventListener('change', () => {
    $('mine').value = $('mine2').value;
    if (!hearChosen) $('hear').value = $('mine2').value;
    saveSettings();
  });
  $('hear').addEventListener('change', () => {
    hearChosen = $('hear').value !== $('mine2').value;
    saveSettings();
  });
  $('voice').addEventListener('change', saveSettings);
  $('listen').addEventListener('click', listenToVoice);
  $('bg').addEventListener('input', () => { if (backgroundGain) backgroundGain.gain.value = Number($('bg').value) / 100; });
  $('copyDiag').addEventListener('click', copyDiagnostics);
  $('file').addEventListener('change', async (e) => {
    for (const file of e.target.files) {
      try {
        const out = await api(`/api/rooms/${encodeURIComponent(roomId)}/docs`, { method: 'POST', body: JSON.stringify({ name: file.name, text: await file.text() }) });
        renderDocs(out.documents);
      } catch (err) {
        showProblem(err.message);
      }
    }
    e.target.value = '';
  });
}

function fillLanguages(languages, voiceLanguages) {
  const all = Object.keys(languages).map((code) => new Option(`${label(code)}`, code));
  $('mine').replaceChildren(...all.map((o) => o.cloneNode(true)));
  $('mine2').replaceChildren(...all.map((o) => o.cloneNode(true)));
  // A language without a spoken voice can still be read: it is offered, and marked.
  $('hear').replaceChildren(...Object.keys(languages).map((code) => new Option(`${label(code)}${voiceLanguages.includes(code) ? '' : ' (text only)'}`, code)));
}

// What the room keeps for you. The welcome screen's choice is the one that counts until the
// settings sheet is open; what you hear follows what you speak unless you set them apart.
async function saveSettings() {
  const speak = $('welcome').hidden ? $('mine2').value : $('mine').value;
  const hear = hearChosen ? $('hear').value : speak;
  $('mine').value = $('mine2').value = speak;
  $('hear').value = hear;
  checkSetup();
  await api(`/api/rooms/${encodeURIComponent(roomId)}/me`, { method: 'PUT', body: JSON.stringify({ input: speak, output: hear, voice: $('voice').value || undefined }) });
  renderLangs();
}

let theirInput = null;
let theirOutput = null;

function showTheirs(input, output) {
  theirInput = input;
  theirOutput = output;
  $('theirs').textContent = input ? `They speak ${label(input)} and hear ${label(output)}.` : 'They have not chosen their language yet.';
  renderLangs();
  checkSetup();
}

function renderLangs() {
  const mine = $('mine2').value;
  $('langs').textContent = mine && theirInput ? `You speak ${label(mine)}. They speak ${label(theirInput)}.` : mine ? `You speak ${label(mine)}.` : '';
}

// Only the unusual setups can go wrong now (hearing the other person's language).
function checkSetup() {
  const warnings = [];
  if (theirInput && $('hear').value === theirInput) warnings.push(`You are set to hear ${label(theirInput)}, which is what they speak, so their words are not translated for you.`);
  if (theirOutput && ($('welcome').hidden ? $('mine2').value : $('mine').value) === theirOutput) warnings.push(`They are set to hear ${label(theirOutput)}, which is what you speak, so nothing you say is translated for them.`);
  $('warn').textContent = warnings.join(' ');
  $('warn').hidden = !warnings.length;
}

function renderDocs(files) {
  $('doclist').replaceChildren(...files.map((n) => Object.assign(document.createElement('li'), { textContent: n })));
  updateDocsChip(files.length);
}

function updateDocsChip(count = $('doclist').children.length) {
  $('docsChip').hidden = !count;
  $('docsChip').textContent = `Using ${count} document${count === 1 ? '' : 's'}`;
}

// ── Inviting ─────────────────────────────────────────────────────────────────

async function invite() {
  const url = `${location.origin}/r/${roomId}#${info.invite}`;
  try {
    if (navigator.share) {
      await navigator.share({ title: 'Interpreter Room', text: 'Join my conversation. Each of us speaks and hears our own language.', url });
      return;
    }
    await navigator.clipboard.writeText(url);
    $('invite').textContent = 'Link copied';
  } catch (err) {
    if (err?.name === 'AbortError') return; // They closed the share sheet.
    window.prompt('Copy this link and send it:', url);
  }
  setTimeout(() => { $('invite').textContent = 'Invite'; }, 2500);
}

// ── Voices ───────────────────────────────────────────────────────────────────

// The voice the other person hears when your words are translated. The sample is a
// short recording ElevenLabs hosts for each voice, so listening costs nothing.
let voiceList = [];

async function fillVoices(current) {
  try {
    voiceList = (await api(`/api/voices?room=${encodeURIComponent(roomId)}`)).voices;
  } catch (err) {
    voiceList = [];
    note({ type: 'voice_list_failed', message: err.message });
  }
  const options = voiceList.map((v) => new Option(`${v.name}${v.description ? ` - ${v.description}` : ''}`, v.id));
  // A voice the account's list does not show (the default) is still the current one.
  if (current && !voiceList.some((v) => v.id === current)) options.unshift(new Option('Default voice', current));
  $('voice').replaceChildren(...options);
  if (current) $('voice').value = current;
}

function listenToVoice() {
  const voice = voiceList.find((v) => v.id === $('voice').value);
  if (!voice?.previewUrl) return showProblem('There is no sample for this voice.');
  unlockSound();
  new Audio(voice.previewUrl).play().catch(() => showProblem('The sample could not be played. Tap the page once, then try again.'));
}

async function copyDiagnostics() {
  let server = {};
  try {
    server = await api(`/api/rooms/${encodeURIComponent(roomId)}/diagnostics`);
  } catch (err) {
    server = { error: err.message };
  }
  const report = JSON.stringify({
    when: new Date().toISOString(),
    browser: navigator.userAgent,
    sound: { state: playContext?.state ?? 'not started', sampleRate: playContext?.sampleRate ?? null, ...audioStats },
    microphoneOn: Boolean(micStream),
    socket: ws ? ['connecting', 'open', 'closing', 'closed'][ws.readyState] : 'none',
    pageSettings: { speak: $('mine2').value, hear: $('hear').value, voice: $('voice').value },
    server,
    browserEvents: clientLog.slice(-40),
  }, null, 1);
  $('diagText').hidden = false;
  $('diagText').value = report;
  try {
    await navigator.clipboard.writeText(report);
    $('copyDiag').textContent = 'Copied. Paste it into your message';
  } catch {
    // Some phones refuse clipboard writes: the text is in the box below to select and copy.
    $('diagText').select();
    $('copyDiag').textContent = 'Select the text below and copy it';
  }
}

// ── The connection ───────────────────────────────────────────────────────────

// A phone changes network, locks, or the server restarts: the socket drops without
// anyone doing anything. Reconnect quietly a few times before asking for a reload.
// Codes 4000 and up are the server saying "stop" on purpose (another tab, time used).
let attempts = 0;

function connect() {
  ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws?room=${encodeURIComponent(roomId)}&token=${encodeURIComponent(token)}`);
  ws.binaryType = 'arraybuffer';
  ws.onopen = () => { attempts = 0; flags.connected = true; showProblem(''); note({ type: 'socket_open' }); renderState(); };
  ws.onmessage = (e) => {
    if (typeof e.data === 'string') return onMessage(JSON.parse(e.data));
    // The first byte says what the frame is (see server/app.js): 1 the translation, 2 their own voice.
    const tag = new Uint8Array(e.data, 0, 1)[0];
    if (tag === 1) playPcm(e.data.slice(1));
    else if (tag === 2) playOriginal(e.data.slice(1));
  };
  ws.onclose = (e) => {
    note({ type: 'socket_closed', code: e.code });
    flags.connected = false;
    renderState();
    if (e.code >= 4000) {
      stopMic();
      showProblem(e.code === 4000 ? 'This room is open in another tab.' : e.code === 4002 ? 'This room has used its time. Start a new one.' : 'The room closed the connection.');
    } else if (attempts < 5) {
      attempts += 1;
      showProblem(`Connection lost. Reconnecting (${attempts} of 5)...`);
      setTimeout(connect, 1000 * attempts);
    } else {
      stopMic();
      showProblem('You are disconnected. Reload the page to rejoin.');
    }
  };
}

function onMessage(m) {
  if (['status', 'error', 'text_only', 'audio_start', 'audio_end', 'partner', 'ready', 'translating'].includes(m.type)) note({ type: m.type, message: m.message, id: m.id, language: m.language });
  if (m.type === 'ready') flags.partnerHere = m.partnerHere;
  else if (m.type === 'partner') flags.partnerHere = m.here;
  else if (m.type === 'partner_languages') showTheirs(m.input, m.output);
  else if (m.type === 'translating') flags.translating = true;
  else if (m.type === 'audio_start') { flags.translating = false; flags.playing = true; }
  else if (m.type === 'audio_end') endPlaying();
  else if (m.type === 'text_only') { flags.translating = false; showProblem(`There is no spoken voice for ${label(m.language)} yet, so it arrives as text.`); }
  else if (m.type === 'partial') youSpeaking(m.text);
  else if (m.type === 'turn') showTurn(m);
  else if (m.type === 'translation') {
    const row = turns.get(m.id);
    if (row) row.small.textContent = `They hear (${label(m.language)}): ${m.translated}`;
  } else if (m.type === 'status') showProblem(m.message);
  else if (m.type === 'error') { flags.translating = false; showProblem(m.message); }
  renderState();
}

function youSpeaking(text) {
  $('partial').textContent = text;
  flags.you = Boolean(text);
  clearTimeout(youTimer);
  youTimer = setTimeout(() => { flags.you = false; renderState(); }, 1500);
}

// The server has sent the last of the translation; the speaker is still playing it for a
// moment, and the status stays "Playing" until it is done.
function endPlaying() {
  const left = playContext && playContext.state === 'running' ? Math.max(0, playAt - playContext.currentTime) * 1000 + 150 : 0;
  setTimeout(() => { flags.playing = false; renderState(); }, left);
}

function showTurn(m) {
  $('partial').textContent = '';
  flags.you = false;
  $('empty')?.remove();
  let row = turns.get(m.id);
  if (!row) {
    const el = document.createElement('div');
    const big = document.createElement('span');
    big.className = 'big';
    const small = document.createElement('span');
    small.className = 'small';
    el.append(big, small);
    $('log').append(el);
    row = { el, big, small };
    turns.set(m.id, row);
  }
  // The server sends a turn to the speaker with translated: null and to the listener with
  // the translation. Either way the large text is what THIS person understands.
  if (m.translated !== null && m.translated !== undefined) {
    flags.translating = false;
    row.el.className = 'turn them';
    row.big.textContent = m.translated;
    row.small.textContent = `Original (${label(m.from)}): ${m.original}`;
  } else if (m.error) {
    flags.translating = false;
    row.el.className = 'turn them';
    row.big.textContent = m.original;
    row.small.textContent = plain(m.error);
    row.small.className = 'small bad';
  } else if (!row.el.className) {
    row.el.className = 'turn you';
    row.big.textContent = m.original;
  }
  $('log').scrollTop = $('log').scrollHeight;
}

// ── Microphone ───────────────────────────────────────────────────────────────

async function startMic() {
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } });
  } catch {
    flags.micOn = false;
    showProblem('The microphone is blocked. Allow it for this site in your browser settings, then reload.');
    renderMic();
    return;
  }
  micContext = new AudioContext();
  await micContext.audioWorklet.addModule('/worklet.js');
  const source = micContext.createMediaStreamSource(micStream);
  const node = new AudioWorkletNode(micContext, 'downsampler');
  node.port.onmessage = (e) => ws?.readyState === 1 && ws.send(e.data);
  source.connect(node);
  flags.micOn = true;
  renderMic();
}

function stopMic() {
  micStream?.getTracks().forEach((t) => t.stop());
  micContext?.close();
  micStream = micContext = null;
  flags.micOn = false;
  renderMic();
}

function renderMic() {
  $('mic').textContent = flags.micOn ? 'Mic on' : 'Mic off';
  $('mic').setAttribute('aria-pressed', String(!flags.micOn));
  renderState();
}

// Browsers keep sound off until the person touches the page. The Start button is that
// touch; if sound is still blocked when a translation arrives, the page says so and the
// next tap anywhere turns it on.
function unlockSound() {
  playContext ??= new AudioContext({ sampleRate: 24000 });
  playContext.resume().catch(() => {});
  // iOS only unlocks once something has actually been started in the gesture.
  const silent = playContext.createBufferSource();
  silent.buffer = playContext.createBuffer(1, 1, 24000);
  silent.connect(playContext.destination);
  silent.start();
}

// ── Their own voice, underneath ──────────────────────────────────────────────
//
// The speaker's voice as they say it, 16 kHz, played quietly and at once, so the
// listener knows someone is talking and waits for the translation instead of
// speaking over it. It runs on its own clock because it is live, where the
// translation arrives a moment later in whole sentences.

let backgroundGain = null;
let backgroundAt = 0;

function playOriginal(buffer) {
  // The status line says "They are speaking" even when the slider is at 0 or sound is off.
  flags.they = true;
  clearTimeout(theyTimer);
  theyTimer = setTimeout(() => { flags.they = false; renderState(); }, 900);
  renderState();
  if (!playContext || playContext.state !== 'running') return;
  audioStats.backgroundChunks += 1;
  if (!backgroundGain) {
    backgroundGain = playContext.createGain();
    backgroundGain.connect(playContext.destination);
  }
  backgroundGain.gain.value = Number($('bg').value) / 100;
  const samples = new Int16Array(buffer.slice(0, buffer.byteLength - (buffer.byteLength % 2)));
  if (!samples.length) return;
  const audio = playContext.createBuffer(1, samples.length, 16000);
  const channel = audio.getChannelData(0);
  for (let i = 0; i < samples.length; i += 1) channel[i] = samples[i] / 0x8000;
  const source = playContext.createBufferSource();
  source.buffer = audio;
  source.connect(backgroundGain);
  // A small head start absorbs network jitter; if playback has fallen behind, it
  // restarts from now rather than catching up with old speech.
  if (backgroundAt < playContext.currentTime) backgroundAt = playContext.currentTime + 0.08;
  source.start(backgroundAt);
  backgroundAt += audio.duration;
}

// ── The translation, spoken ──────────────────────────────────────────────────

function playPcm(buffer) {
  audioStats.chunks += 1;
  audioStats.bytes += buffer.byteLength;
  if (audioStats.chunks === 1) note({ type: 'first_audio_chunk', soundState: playContext?.state ?? 'none' });
  playContext ??= new AudioContext({ sampleRate: 24000 });
  if (playContext.state !== 'running') {
    playContext.resume().catch(() => {});
    showProblem('Tap anywhere to turn on sound.');
    document.addEventListener('pointerdown', () => { unlockSound(); showProblem(''); }, { once: true });
  }
  // A network chunk can end in the middle of a 16-bit sample; the odd byte waits for
  // the next chunk.
  let bytes = new Uint8Array(buffer);
  if (leftover !== null) {
    const joined = new Uint8Array(bytes.length + 1);
    joined[0] = leftover;
    joined.set(bytes, 1);
    bytes = joined;
    leftover = null;
  }
  if (bytes.length % 2) {
    leftover = bytes[bytes.length - 1];
    bytes = bytes.subarray(0, bytes.length - 1);
  }
  const samples = new Int16Array(bytes.buffer, bytes.byteOffset, bytes.length / 2);
  if (!samples.length) return;
  const audio = playContext.createBuffer(1, samples.length, 24000);
  const channel = audio.getChannelData(0);
  for (let i = 0; i < samples.length; i += 1) channel[i] = samples[i] / 0x8000;
  const source = playContext.createBufferSource();
  source.buffer = audio;
  source.connect(playContext.destination);
  // Scheduled back to back, so chunks arriving in bursts play without gaps or overlap.
  playAt = Math.max(playAt, playContext.currentTime + 0.05);
  source.start(playAt);
  playAt += audio.duration;
}
