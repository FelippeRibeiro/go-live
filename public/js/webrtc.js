import { pickSource } from './source-picker.js?v=1';

const params = new URLSearchParams(window.location.search);
const roomId = params.get('room') || '';
const role = params.get('role') || 'subscriber';
const password = params.get('password') || '';

const preview = document.getElementById('preview');
const remote = document.getElementById('remote');
const stageFrame = document.getElementById('stage-frame');
const stageHint = document.getElementById('stage-hint');
const btnShare = document.getElementById('btn-share');
const btnStop = document.getElementById('btn-stop');
const btnMic = document.getElementById('btn-mic');
const micLabel = document.getElementById('mic-label');
const viewerCountEl = document.getElementById('viewer-count');
const btnCopyLink = document.getElementById('btn-copy-link');
const btnFullscreen = document.getElementById('btn-fullscreen');
const shareHint = document.getElementById('share-hint');
const statusEl = document.getElementById('room-status');
const errorEl = document.getElementById('room-error');
const roomIdEl = document.getElementById('room-id');
const roomNameEl = document.getElementById('room-name');
const roleBadge = document.getElementById('role-badge');

let currentRole = role;
let copyLinkResetTimer = null;

roomIdEl.textContent = roomId;

function updateRoleUI() {
  roleBadge.textContent = currentRole === 'publisher' ? 'Host' : 'Espectador';
  if (shareHint) {
    shareHint.textContent =
      currentRole === 'publisher'
        ? 'Use “Copiar live” para enviar o link. Use ⛶ ou duplo clique para tela cheia.'
        : 'Você pode transmitir se não houver live ativa. Use ⛶ ou duplo clique para tela cheia.';
  }
}

function viewerShareURL() {
  const q = new URLSearchParams({
    room: roomId,
    role: 'subscriber',
  });
  if (password) q.set('password', password);
  return `${location.origin}/room.html?${q.toString()}`;
}

async function copyLiveLink() {
  const url = viewerShareURL();
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(url);
    } else {
      const ta = document.createElement('textarea');
      ta.value = url;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.left = '-9999px';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    if (btnCopyLink) {
      btnCopyLink.textContent = 'Copiado!';
      clearTimeout(copyLinkResetTimer);
      copyLinkResetTimer = setTimeout(() => {
        btnCopyLink.textContent = 'Copiar live';
      }, 2000);
    }
  } catch (err) {
    setError('Não foi possível copiar o link');
    console.warn('copy failed', err);
  }
}

updateRoleUI();

function setStatus(msg) {
  statusEl.textContent = msg || '';
}

function setError(msg) {
  errorEl.hidden = !msg;
  errorEl.textContent = msg || '';
}

function setHint(visible, text) {
  if (text) stageHint.textContent = text;
  stageHint.style.display = visible ? 'grid' : 'none';
}

if (!roomId || !/^[a-zA-Z0-9-]+$/.test(roomId)) {
  window.location.replace('/?missing=1');
  throw new Error('invalid room');
}

const iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];

/** Bitrate alto para tela local (8 Mbps) — o browser adapta se a rede não aguentar. */
const VIDEO_MAX_BITRATE = 8_000_000;
const VIDEO_MAX_FRAMERATE = 30;
/** Câmera/placa de captura: jogo pede fluidez. */
const DEVICE_MAX_FRAMERATE = 60;
const AUDIO_MAX_BITRATE = 192_000;

let pc = null;
let localStream = null;
let micStream = null;
/** Mixa o som da fonte com o microfone numa única faixa, para ligar/desligar sem renegociar. */
let audioCtx = null;
let audioMix = null;
let micOn = false;
let ws = null;
let publishRequestPending = false;
/** Fonte escolhida, aguardando o servidor liberar a transmissão. */
let pendingSource = null;
const pendingCandidates = [];

function wsURL() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${location.host}/ws`;
}

function send(msg) {
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(msg));
  }
}

/**
 * O Opus do WebRTC é mono por padrão: sem stereo=1 no SDP de quem recebe,
 * o navegador mistura os dois canais.
 */
function withStereoOpus(sdp) {
  const payload = sdp.match(/^a=rtpmap:(\d+) opus\/48000/im)?.[1];
  if (!payload) return sdp;
  return sdp.replace(new RegExp(`^(a=fmtp:${payload} )(.*)$`, 'm'), (_, prefix, value) => {
    const kept = value
      .trim()
      .split(';')
      .filter((p) => p && !/^\s*(stereo|sprop-stereo|maxaveragebitrate)=/.test(p));
    return `${prefix}${[...kept, 'stereo=1', 'sprop-stereo=1', `maxaveragebitrate=${AUDIO_MAX_BITRATE}`].join(';')}`;
  });
}

function dropPendingSource() {
  pendingSource?.stream?.getTracks().forEach((t) => t.stop());
  pendingSource = null;
}

async function ensurePC() {
  if (pc) return pc;
  pc = new RTCPeerConnection({ iceServers });

  pc.onicecandidate = (ev) => {
    if (ev.candidate) {
      send({
        action: 'candidate',
        candidate: {
          candidate: ev.candidate.candidate,
          sdpMid: ev.candidate.sdpMid,
          sdpMLineIndex: ev.candidate.sdpMLineIndex,
        },
      });
    }
  };

  pc.onconnectionstatechange = () => {
    setStatus(`Conexão: ${pc.connectionState}`);
  };

  // SFU dispara ontrack por mídia — monta um MediaStream novo por sessão.
  pc.ontrack = (ev) => {
    let stream = remote.srcObject;
    if (!(stream instanceof MediaStream)) {
      stream = new MediaStream();
      remote.srcObject = stream;
    }
    for (const old of stream.getTracks()) {
      if (old.kind === ev.track.kind) {
        stream.removeTrack(old);
      }
    }
    stream.addTrack(ev.track);
    remote.srcObject = stream;
    setHint(false);
    setStatus('Recebendo transmissão');
    remote.play().catch(() => {});
  };

  return pc;
}

async function flushCandidates() {
  if (!pc?.remoteDescription) return;
  while (pendingCandidates.length) {
    const c = pendingCandidates.shift();
    try {
      await pc.addIceCandidate(c);
    } catch (err) {
      console.warn('ICE candidate error', err);
    }
  }
}

async function handleOffer(sdp) {
  // Offer do SFU após stop/start: PC limpa evita estado SDP quebrado.
  if (pc) {
    pc.close();
    pc = null;
  }
  pendingCandidates.length = 0;
  remote.srcObject = null;

  const peer = await ensurePC();
  await peer.setRemoteDescription({ type: 'offer', sdp });
  await flushCandidates();
  const answer = await peer.createAnswer();
  const answerSdp = withStereoOpus(answer.sdp);
  await peer.setLocalDescription({ type: 'answer', sdp: answerSdp });
  send({ action: 'answer', sdp: answerSdp, type: 'answer' });
}

async function handleAnswer(sdp) {
  if (!pc) return;
  await pc.setRemoteDescription({ type: 'answer', sdp: withStereoOpus(sdp) });
  await flushCandidates();
}

async function handleCandidate(candidate) {
  const init = {
    candidate: candidate.candidate,
    sdpMid: candidate.sdpMid,
    sdpMLineIndex: candidate.sdpMLineIndex,
  };
  if (!pc || !pc.remoteDescription) {
    pendingCandidates.push(init);
    return;
  }
  try {
    await pc.addIceCandidate(init);
  } catch (err) {
    console.warn('ICE candidate error', err);
  }
}

function connect() {
  setStatus('Conectando…');
  ws = new WebSocket(wsURL());

  ws.onopen = () => {
    send({
      action: 'join',
      room_id: roomId,
      password,
      role,
    });
  };

  ws.onmessage = async (ev) => {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }

    switch (msg.action) {
      case 'joined':
        roomNameEl.textContent = msg.name || 'Sala';
        currentRole = msg.role || currentRole;
        updateRoleUI();
        setStatus(currentRole === 'publisher' ? 'Pronto. Clique em Transmitir.' : 'Na sala. Aguardando transmissão…');
        if (currentRole === 'subscriber') setHint(true, 'Aguardando transmissão…');
        break;

      case 'viewers':
        viewerCountEl.textContent = `${msg.count} assistindo`;
        viewerCountEl.hidden = false;
        break;

      case 'offer':
        await handleOffer(msg.sdp);
        break;

      case 'answer':
        await handleAnswer(msg.sdp);
        break;

      case 'candidate':
        if (msg.candidate) await handleCandidate(msg.candidate);
        break;

      case 'ended':
        setHint(true, 'Aguardando transmissão…');
        setStatus(
          currentRole === 'publisher' ? 'Pronto. Clique em Transmitir.' : msg.message === 'stream stopped' ? 'Transmissão pausada — aguardando o host…' : 'Host saiu. A sala continua aberta.',
        );
        clearRemoteMedia();
        break;

      case 'stopped':
        setHint(true, 'Transmissão parada');
        setStatus('Pronto. Clique em Transmitir.');
        break;

      case 'live_active':
        publishRequestPending = false;
        dropPendingSource();
        alert(msg.message || 'Já existe uma transmissão ativa nesta sala.');
        setStatus('Transmissão ativa — aguarde para transmitir.');
        break;

      case 'publish_ok':
        currentRole = 'publisher';
        updateRoleUI();
        publishRequestPending = false;
        if (pendingSource) {
          const source = pendingSource;
          pendingSource = null;
          await startShare(source);
        }
        break;

      case 'error':
        publishRequestPending = false;
        dropPendingSource();
        if (msg.message === 'room not found' || msg.message === 'invalid room_id') {
          window.location.replace('/?missing=1');
          return;
        }
        if (msg.message === 'publisher already connected') {
          window.location.replace(`${location.origin}/room.html?room=${roomId}&role=subscriber`);
          return;
        }
        if (msg.message && (/host/i.test(msg.message) || /publisher/i.test(msg.message))) {
          alert(msg.message);
        }
        setError(msg.message || 'Erro de sinalização');
        break;
    }
  };

  ws.onclose = () => {
    publishRequestPending = false;
    dropPendingSource();
    viewerCountEl.hidden = true;
    setStatus('Desconectado do servidor');
  };

  ws.onerror = () => {
    setError('Falha na conexão WebSocket');
  };
}

function clearRemoteMedia() {
  remote.srcObject = null;
  pendingCandidates.length = 0;
  if (pc) {
    pc.close();
    pc = null;
  }
}

function updateMicUI() {
  micLabel.textContent = micOn ? 'Mutar microfone' : 'Ligar microfone';
  btnMic.classList.toggle('mic-on', micOn);
}

function releaseMic() {
  micStream?.getTracks().forEach((t) => t.stop());
  micStream = null;
  micOn = false;
  updateMicUI();
}

function closeAudioMix() {
  releaseMic();
  audioCtx?.close().catch(() => {});
  audioCtx = null;
  audioMix = null;
}

/** Faixa de áudio enviada na live: som da fonte (se houver) + microfone, que começa desligado. */
function createMixedAudioTrack(stream) {
  closeAudioMix();
  audioCtx = new AudioContext();
  audioMix = audioCtx.createMediaStreamDestination();
  // Silêncio contínuo: sem ele a faixa só envia pacotes ao ligar o microfone, e a
  // renegociação tardia no servidor derruba quem está assistindo.
  const silence = audioCtx.createConstantSource();
  silence.offset.value = 0;
  silence.connect(audioMix);
  silence.start();
  if (stream.getAudioTracks().length) {
    audioCtx.createMediaStreamSource(new MediaStream(stream.getAudioTracks())).connect(audioMix);
  }
  audioCtx.resume().catch(() => {});
  return audioMix.stream.getAudioTracks()[0];
}

async function toggleMic() {
  if (!audioCtx) return;
  setError('');

  if (micStream) {
    micOn = !micOn;
    micStream.getAudioTracks().forEach((t) => (t.enabled = micOn));
    updateMicUI();
    return;
  }

  const ctx = audioCtx;
  btnMic.disabled = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
    // A transmissão pode ter parado enquanto o navegador pedia permissão.
    if (audioCtx !== ctx) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    micStream = stream;
    micOn = true;
    ctx.createMediaStreamSource(stream).connect(audioMix);
    stream.getAudioTracks()[0].onended = () => {
      if (micStream !== stream) return;
      releaseMic();
      setError('O microfone foi desconectado.');
    };
    updateMicUI();
  } catch (err) {
    console.warn('mic failed', err);
    if (audioCtx === ctx) {
      setError(
        err.name === 'NotAllowedError'
          ? 'Permissão negada. Libere o microfone para este site no navegador.'
          : 'Não foi possível ligar o microfone.',
      );
    }
  } finally {
    btnMic.disabled = false;
  }
}

function clearLocalMedia() {
  if (localStream) {
    localStream.getTracks().forEach((t) => t.stop());
    localStream = null;
  }
  closeAudioMix();
  preview.srcObject = null;
  preview.hidden = true;
  remote.hidden = false;
  pendingCandidates.length = 0;
  if (pc) {
    pc.close();
    pc = null;
  }
}

async function tuneVideoSender(peer, { maxFramerate, degradationPreference }) {
  const sender = peer.getSenders().find((s) => s.track?.kind === 'video');
  if (!sender) return;
  const params = sender.getParameters();
  if (!params.encodings || params.encodings.length === 0) {
    params.encodings = [{}];
  }
  params.encodings[0].maxBitrate = VIDEO_MAX_BITRATE;
  params.encodings[0].maxFramerate = maxFramerate;
  params.degradationPreference = degradationPreference;
  try {
    await sender.setParameters(params);
  } catch (err) {
    console.warn('setParameters failed', err);
  }
}

async function captureDisplayWithAudio() {
  const displayStream = await navigator.mediaDevices.getDisplayMedia({
    video: {
      frameRate: { ideal: VIDEO_MAX_FRAMERATE, max: 60 },
      width: { ideal: 1920, max: 1920 },
      height: { ideal: 1080, max: 1080 },
    },
    audio: {
      channelCount: 2,
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      sampleRate: 48000,
    },
    systemAudio: 'include',
    selfBrowserSurface: 'exclude',
  });

  const videoTrack = displayStream.getVideoTracks()[0];
  if (videoTrack) {
    videoTrack.contentHint = 'detail';
  }

  return displayStream;
}

async function startShare(source) {
  setError('');
  try {
    if (pc) {
      pc.close();
      pc = null;
    }
    pendingCandidates.length = 0;

    const fromDevice = source.type === 'device';
    const stream = fromDevice ? source.stream : await captureDisplayWithAudio();
    localStream = stream;
    if (fromDevice) {
      stream.getVideoTracks()[0].contentHint = 'motion';
    }
    preview.srcObject = stream;
    preview.muted = true;
    preview.hidden = false;
    remote.hidden = true;
    setHint(false);

    const peer = await ensurePC();
    const outgoing = new MediaStream([...stream.getVideoTracks(), createMixedAudioTrack(stream)]);
    for (const track of outgoing.getTracks()) {
      peer.addTrack(track, outgoing);
    }
    stream.getVideoTracks()[0].onended = stopShare;

    await tuneVideoSender(
      peer,
      fromDevice
        ? { maxFramerate: DEVICE_MAX_FRAMERATE, degradationPreference: 'balanced' }
        : { maxFramerate: VIDEO_MAX_FRAMERATE, degradationPreference: 'maintain-resolution' },
    );

    const offer = await peer.createOffer();
    await peer.setLocalDescription(offer);
    send({ action: 'offer', sdp: offer.sdp, type: 'offer' });

    btnShare.hidden = true;
    btnStop.hidden = false;
    btnMic.hidden = false;
    setStatus(
      stream.getAudioTracks().length ? 'Transmitindo' : 'Transmitindo sem som — ligue o microfone para falar',
    );
  } catch (err) {
    setError(err.message || 'Não foi possível iniciar a transmissão');
    clearLocalMedia();
    btnShare.hidden = false;
    btnStop.hidden = true;
    btnMic.hidden = true;
  }
}

async function requestShare() {
  setError('');
  if (publishRequestPending) return;
  const source = await pickSource();
  if (!source) return;
  if (ws?.readyState !== WebSocket.OPEN) {
    source.stream?.getTracks().forEach((t) => t.stop());
    setError('Sem conexão com o servidor. Recarregue a página.');
    return;
  }
  if (currentRole === 'publisher') {
    await startShare(source);
    return;
  }
  pendingSource = source;
  publishRequestPending = true;
  setStatus('Verificando se há transmissão ativa…');
  send({ action: 'request_publish' });
}

function stopShare() {
  send({ action: 'stop' });
  clearLocalMedia();
  btnShare.hidden = false;
  btnStop.hidden = true;
  btnMic.hidden = true;
  setHint(true, 'Transmissão parada');
  setStatus('Pronto. Clique em Transmitir.');
}

remote?.addEventListener('click', () => {
  remote.muted = false;
  remote.play().catch(() => {});
});

function isFullscreen() {
  return Boolean(document.fullscreenElement || document.webkitFullscreenElement);
}

async function toggleFullscreen() {
  const el = stageFrame;
  if (!el) return;
  try {
    if (isFullscreen()) {
      if (document.exitFullscreen) await document.exitFullscreen();
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
    } else if (el.requestFullscreen) {
      await el.requestFullscreen();
    } else if (el.webkitRequestFullscreen) {
      el.webkitRequestFullscreen();
    }
  } catch (err) {
    console.warn('fullscreen failed', err);
  }
}

btnFullscreen?.addEventListener('click', (e) => {
  e.stopPropagation();
  toggleFullscreen();
});

stageFrame?.addEventListener('dblclick', toggleFullscreen);

btnShare?.addEventListener('click', requestShare);
btnStop?.addEventListener('click', stopShare);
btnMic?.addEventListener('click', toggleMic);
btnCopyLink?.addEventListener('click', copyLiveLink);

connect();
