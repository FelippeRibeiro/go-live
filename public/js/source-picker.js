// Seletor de fonte da live. O diálogo nativo (getDisplayMedia) só lista telas,
// janelas e abas; câmeras e placas de captura vêm de getUserMedia.

const DEVICE_MAX_FRAMERATE = 60;
const STORAGE_KEY = 'go-live-capture-devices';

const dialog = document.getElementById('source-dialog');
const btnScreen = document.getElementById('source-screen');
const btnDevice = document.getElementById('source-device');
const btnCancel = document.getElementById('source-cancel');
const btnConfirm = document.getElementById('source-confirm');
const devicePanel = document.getElementById('device-panel');
const devicePreview = document.getElementById('device-preview');
const videoSelect = document.getElementById('device-video');
const audioSelect = document.getElementById('device-audio');
const messageEl = document.getElementById('device-message');

let devices = [];
let stream = null;
let resolveOpen = null;
// Invalida operações assíncronas antigas (troca rápida de dispositivo, diálogo fechado).
let generation = 0;

function setMessage(text) {
  messageEl.textContent = text || '';
}

function stopTracks(s) {
  s?.getTracks().forEach((t) => t.stop());
}

function releasePreview() {
  stopTracks(stream);
  stream = null;
  devicePreview.srcObject = null;
  btnConfirm.disabled = true;
}

function describeError(err) {
  switch (err?.name) {
    case 'NotAllowedError':
      return 'Permissão negada. Libere câmera e microfone para este site no navegador (o som da placa usa a permissão de microfone).';
    case 'NotReadableError':
    case 'AbortError':
      return 'Não foi possível abrir o dispositivo. Feche outros programas que o estejam usando (OBS, app da placa…) e tente de novo.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'Dispositivo não encontrado. Verifique se ele está conectado.';
    default:
      return err?.message || 'Não foi possível abrir o dispositivo.';
  }
}

function loadSaved() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY)) || {};
  } catch {
    return {};
  }
}

function saveSelection() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ video: videoSelect.value, audio: audioSelect.value }));
  } catch {
    /* armazenamento indisponível: só não lembra a escolha */
  }
}

async function listDevices() {
  const all = await navigator.mediaDevices.enumerateDevices();
  // "default" e "communications" são atalhos do Chrome para entradas já listadas.
  return all.filter((d) => /^(video|audio)input$/.test(d.kind) && !['default', 'communications'].includes(d.deviceId));
}

/** Nomes e IDs só aparecem depois da permissão; abre e fecha a mídia para liberá-los. */
async function unlockDevices() {
  const found = await listDevices();
  const locked = (kind) => found.some((d) => d.kind === kind && !d.label);
  const video = locked('videoinput');
  const audio = locked('audioinput');
  if (!video && !audio) return found;

  const temp = [];
  try {
    try {
      temp.push(await navigator.mediaDevices.getUserMedia({ video, audio }));
    } catch (err) {
      if (!(video && audio)) throw err;
      // Um dos dois pode estar ocupado ou negado; tenta em separado.
      temp.push(await navigator.mediaDevices.getUserMedia({ video: true }));
      try {
        temp.push(await navigator.mediaDevices.getUserMedia({ audio: true }));
      } catch (audioErr) {
        console.warn('audio permission failed', audioErr);
      }
    }
    return await listDevices();
  } catch (err) {
    if (err.name === 'NotAllowedError') throw err;
    // O dispositivo padrão pode estar em uso; ainda dá para escolher outro.
    return await listDevices();
  } finally {
    temp.forEach(stopTracks);
  }
}

/** Entrada de áudio do mesmo aparelho, ou '' se não der para saber (nunca chuta um microfone). */
function matchingAudioId(videoId) {
  const video = devices.find((d) => d.kind === 'videoinput' && d.deviceId === videoId);
  if (!video) return '';
  const inputs = devices.filter((d) => d.kind === 'audioinput' && d.deviceId);
  const usbId = (label) => label.match(/\(([0-9a-f]{4}:[0-9a-f]{4})\)/i)?.[1].toLowerCase();
  const match =
    inputs.find((d) => d.groupId && d.groupId === video.groupId) || inputs.find((d) => usbId(d.label) && usbId(d.label) === usbId(video.label));
  return match?.deviceId || '';
}

function fillSelects(preferred) {
  const cams = devices.filter((d) => d.kind === 'videoinput' && d.deviceId);
  const mics = devices.filter((d) => d.kind === 'audioinput' && d.deviceId);

  videoSelect.replaceChildren(...cams.map((d, i) => new Option(d.label || `Câmera ${i + 1}`, d.deviceId)));
  audioSelect.replaceChildren(new Option('Sem áudio', ''), ...mics.map((d, i) => new Option(d.label || `Entrada de áudio ${i + 1}`, d.deviceId)));
  videoSelect.disabled = cams.length === 0;

  const keepsVideo = cams.some((d) => d.deviceId === preferred.video);
  if (keepsVideo) videoSelect.value = preferred.video;
  const keepsAudio = keepsVideo && (preferred.audio === '' || mics.some((d) => d.deviceId === preferred.audio));
  audioSelect.value = keepsAudio ? preferred.audio : matchingAudioId(videoSelect.value);
}

async function openSelected() {
  const gen = ++generation;
  // Placas costumam aceitar um único uso por vez: solta a anterior antes de abrir.
  releasePreview();
  if (!videoSelect.value) {
    setMessage('Nenhuma câmera ou placa de captura encontrada. Conecte o dispositivo e ele aparecerá aqui.');
    return;
  }

  setMessage('Abrindo dispositivo…');
  try {
    const next = await navigator.mediaDevices.getUserMedia({
      video: {
        deviceId: { exact: videoSelect.value },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
        frameRate: { ideal: DEVICE_MAX_FRAMERATE },
      },
      // Som de jogo/filme: os filtros de voz do navegador estragariam o áudio.
      audio: audioSelect.value
        ? {
            deviceId: { exact: audioSelect.value },
            channelCount: { ideal: 2 },
            sampleRate: { ideal: 48000 },
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          }
        : false,
    });
    if (gen !== generation) {
      stopTracks(next);
      return;
    }
    stream = next;
    devicePreview.srcObject = next;
    btnConfirm.disabled = false;

    const { width, height, frameRate } = next.getVideoTracks()[0].getSettings();
    const quality = width && height ? `${width}×${height}${frameRate ? ` a ${Math.round(frameRate)} fps` : ''}. ` : '';
    setMessage(
      quality + (audioSelect.value ? 'A prévia fica sem som para evitar eco.' : 'Sem áudio: para transmitir som, escolha a entrada de áudio da placa.'),
    );
    next.getVideoTracks()[0].onended = () => {
      if (gen !== generation) return;
      releasePreview();
      setMessage('O dispositivo foi desconectado.');
    };
  } catch (err) {
    if (gen === generation) setMessage(describeError(err));
  }
}

async function showDevices() {
  const gen = ++generation;
  releasePreview();
  devicePanel.hidden = false;
  btnConfirm.hidden = false;
  btnDevice.setAttribute('aria-expanded', 'true');
  setMessage('Procurando dispositivos… permita o acesso se o navegador pedir.');
  try {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('O navegador só libera câmeras e placas em HTTPS ou em localhost.');
    }
    const found = await unlockDevices();
    if (gen !== generation) return;
    devices = found;
    fillSelects(loadSaved());
    await openSelected();
  } catch (err) {
    if (gen === generation) setMessage(describeError(err));
  }
}

async function refreshDevices() {
  if (!dialog.open || devicePanel.hidden) return;
  const gen = generation;
  const found = await listDevices();
  if (gen !== generation || !dialog.open) return;
  const before = { video: videoSelect.value, audio: audioSelect.value };
  devices = found;
  fillSelects(before);
  if (!stream || videoSelect.value !== before.video || audioSelect.value !== before.audio) {
    await openSelected();
  }
}

function finish(result) {
  const resolve = resolveOpen;
  resolveOpen = null;
  generation++;
  if (result?.type === 'device') {
    // O stream passa a ser de quem chamou; a prévia só solta a referência.
    stream.getVideoTracks()[0].onended = null;
    stream = null;
  }
  releasePreview();
  if (dialog.open) dialog.close();
  resolve?.(result);
}

/**
 * Pergunta o que transmitir.
 * @returns {Promise<null | {type: 'screen'} | {type: 'device', stream: MediaStream}>} null se cancelado.
 */
export function pickSource() {
  if (dialog.open) return Promise.resolve(null);
  devicePanel.hidden = true;
  btnConfirm.hidden = true;
  btnDevice.setAttribute('aria-expanded', 'false');
  setMessage('');
  dialog.showModal();
  return new Promise((resolve) => {
    resolveOpen = resolve;
  });
}

btnScreen.addEventListener('click', () => finish({ type: 'screen' }));
btnDevice.addEventListener('click', showDevices);
btnCancel.addEventListener('click', () => finish(null));
btnConfirm.addEventListener('click', () => {
  if (!stream) return;
  saveSelection();
  finish({ type: 'device', stream });
});
// Cobre Esc e qualquer outro fechamento; depois de finish() não há mais o que resolver.
dialog.addEventListener('close', () => {
  if (resolveOpen) finish(null);
});
videoSelect.addEventListener('change', () => {
  audioSelect.value = matchingAudioId(videoSelect.value);
  openSelected();
});
audioSelect.addEventListener('change', openSelected);
navigator.mediaDevices?.addEventListener?.('devicechange', refreshDevices);
