// ═══════════════════════════════════════════════════════════════
// api/instagram/dinamicas.js
// Motor aislado de dinámicas de comentarios -> DM en Instagram.
//  - Escucha comentarios de publicaciones/Reels (entry.changes: comments)
//  - Ignora comentarios propios y respuestas anidadas (parent_id)
//  - Registra idempotencia por commentId en MongoDB (dinamicalogs)
//  - Encola envíos con pausa controlada (anti rate-limit)
//  - Responde comentario público (texto rotativo) + 1 Private Reply
//  - Atiende botones postback (prefijo "DINAMICA:") con verificación
//    de seguidor (is_user_follow_business), botón directo al perfil,
//    intentos configurables (estricto o cortesía) y envío secuencial
//    de Paso 6 (principal) -> Paso 7 (podcast) -> Paso 8 (extra libre)
//  - NUNCA toca las sesiones ni los flujos del chatbot Gavi
// ═══════════════════════════════════════════════════════════════
const { almacenDinamicas, normalizarPalabra, DEFAULT_MAX_REINTENTOS } = require('../../db/dinamicas');
const { esRiesgoInmediato } = require('../../utils/validators');
const { DATOS } = require('../../config/datos');

function esCrisisLocal(texto) {
  if (esRiesgoInmediato(texto)) return true;
  const norm = String(texto || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const frases = Array.isArray(DATOS?.palabrasEmergencia) ? DATOS.palabrasEmergencia : [];
  return frases.some((f) => f && norm.includes(f));
}

const GRAPH_VERSION = 'v23.0';
const PREFIJO_POSTBACK = 'DINAMICA:';
const PAUSA_COLA_MS = Number(process.env.IG_DINAMICAS_PAUSA_MS ?? 400);
const PAUSA_ENTRE_DMS_MS = Number(process.env.IG_DINAMICAS_PAUSA_DMS_MS ?? 250);
const CACHE_CUENTA_MS = 60 * 60 * 1000; // 1 hora

let cacheCuenta = { exp: 0, ids: new Set(), username: '' };
let colaPromesa = Promise.resolve();
const intentosMemoria = new Map(); // respaldo en memoria si no existe log reciente

const esperar = (ms) => (ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());

function encolar(tarea) {
  const siguiente = colaPromesa.then(async () => {
    try {
      return await tarea();
    } finally {
      await esperar(PAUSA_COLA_MS);
    }
  });
  colaPromesa = siguiente.catch(() => {});
  return siguiente;
}

// ─── Configuración de Graph API (Instagram Login o Facebook Login) ───
function configGraph() {
  const igToken = (process.env.INSTAGRAM_ACCESS_TOKEN || '').trim();
  if (igToken) {
    return {
      modo: 'instagram_login',
      base: `https://graph.instagram.com/${GRAPH_VERSION}`,
      token: igToken,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${igToken}`,
      },
      urlConToken: (ruta) => `https://graph.instagram.com/${GRAPH_VERSION}${ruta}`,
    };
  }
  const fbToken = (process.env.MESSENGER_PAGE_ACCESS_TOKEN || '').trim();
  return {
    modo: 'facebook_login',
    base: `https://graph.facebook.com/${GRAPH_VERSION}`,
    token: fbToken,
    headers: { 'Content-Type': 'application/json' },
    urlConToken: (ruta) => {
      const sep = ruta.includes('?') ? '&' : '?';
      return `https://graph.facebook.com/${GRAPH_VERSION}${ruta}${sep}access_token=${encodeURIComponent(fbToken)}`;
    },
  };
}

async function fetchMeta(url, opciones = {}) {
  try {
    const r = await fetch(url, opciones);
    const text = await r.text();
    let json = {};
    try { json = JSON.parse(text); } catch { /* sin JSON */ }
    if (!r.ok) {
      console.error('[IG DINAMICAS] Meta respondió error:', r.status, text.slice(0, 300));
    }
    return { ok: r.ok, status: r.status, json };
  } catch (err) {
    console.error('[IG DINAMICAS] Error de red con Meta:', err.message);
    return { ok: false, status: 0, json: {}, error: err.message };
  }
}

// Obtiene y cachea los IDs propios y el @username de la cuenta (evita bucles y arma URL del perfil)
async function obtenerCuentaPropia() {
  const ids = new Set();
  if (process.env.INSTAGRAM_ACCOUNT_ID) ids.add(String(process.env.INSTAGRAM_ACCOUNT_ID).trim());

  if (cacheCuenta.exp > Date.now() && (cacheCuenta.ids.size > 0 || cacheCuenta.username)) {
    cacheCuenta.ids.forEach((id) => ids.add(id));
    return { ids, username: cacheCuenta.username };
  }

  let username = (process.env.INSTAGRAM_USERNAME || '').trim().replace(/^@/, '');
  const cfg = configGraph();
  if (!cfg.token) return { ids, username: username || 'casagaviota' };

  if (cfg.modo === 'instagram_login') {
    const r = await fetchMeta(cfg.urlConToken('/me?fields=user_id,id,username'), { headers: cfg.headers });
    if (r.ok) {
      const perfil = Array.isArray(r.json?.data) ? r.json.data[0] : r.json;
      if (perfil?.user_id) ids.add(String(perfil.user_id));
      if (perfil?.id) ids.add(String(perfil.id));
      if (perfil?.username) username = String(perfil.username).trim().replace(/^@/, '');
    }
  } else {
    const r = await fetchMeta(cfg.urlConToken('/me?fields=instagram_business_account{id,username}'), { headers: cfg.headers });
    const ig = r.ok ? r.json?.instagram_business_account : null;
    if (ig?.id) ids.add(String(ig.id));
    if (ig?.username) username = String(ig.username).trim().replace(/^@/, '');
  }

  if (ids.size > 0 || username) {
    cacheCuenta = { exp: Date.now() + CACHE_CUENTA_MS, ids: new Set(ids), username };
  }
  return { ids, username: username || 'casagaviota' };
}

// ─── Llamadas a Meta: comentario público, DM y verificación de seguidor ───
async function responderComentarioPublico(commentId, mensaje) {
  const cfg = configGraph();
  if (!cfg.token) return false;
  const r = await fetchMeta(cfg.urlConToken(`/${encodeURIComponent(commentId)}/replies`), {
    method: 'POST',
    headers: cfg.headers,
    body: JSON.stringify({ message: String(mensaje).slice(0, 500) }),
  });
  return r.ok;
}

async function enviarDM(recipient, message) {
  const cfg = configGraph();
  if (!cfg.token) return false;
  const r = await fetchMeta(cfg.urlConToken('/me/messages'), {
    method: 'POST',
    headers: cfg.headers,
    body: JSON.stringify({ recipient, message }),
  });
  return r.ok;
}

async function consultarSiSigue(senderId) {
  const cfg = configGraph();
  if (!cfg.token) return { ok: false, sigue: false };
  const r = await fetchMeta(
    cfg.urlConToken(`/${encodeURIComponent(senderId)}?fields=is_user_follow_business`),
    { headers: cfg.headers }
  );
  if (!r.ok) return { ok: false, sigue: false };
  return { ok: true, sigue: Boolean(r.json?.is_user_follow_business) };
}

// ─── Plantillas de botones ───
function plantillaBotones(texto, botones) {
  return {
    attachment: {
      type: 'template',
      payload: {
        template_type: 'button',
        text: String(texto || '').slice(0, 640),
        buttons: botones.slice(0, 3),
      },
    },
  };
}

function plantillaPostback(texto, tituloBoton, payload) {
  return plantillaBotones(texto, [
    {
      type: 'postback',
      title: String(tituloBoton || 'Continuar').slice(0, 20),
      payload: String(payload),
    },
  ]);
}

function plantillaEnlaces(texto, enlaces) {
  return plantillaBotones(
    texto,
    enlaces.slice(0, 3).map((e) => ({
      type: 'web_url',
      url: e.url,
      title: String(e.texto || 'Abrir enlace').slice(0, 20),
    }))
  );
}

function enlacesComoTexto(texto, enlaces) {
  const lineas = (enlaces || []).map((e) => `${e.texto}: ${e.url}`);
  return [texto, ...lineas].filter(Boolean).join('\n\n').slice(0, 1000);
}

// Envía un bloque de mensaje (texto + botones opcionales) respetando los límites de Instagram
async function enviarBloqueMensaje(recipient, textoRaw, enlacesRaw, { esPrivateReplyUnico = false } = {}) {
  const texto = String(textoRaw || '').trim();
  const enlaces = Array.isArray(enlacesRaw) ? enlacesRaw.filter((e) => e?.texto && e?.url) : [];

  if (!texto && !enlaces.length) return false;

  if (!enlaces.length) {
    return enviarDM(recipient, { text: texto.slice(0, 1000) });
  }

  const textoTarjeta = texto || 'Toca el botón para abrir el enlace:';

  // En Private Reply directo (sin follow-gate) Meta solo permite 1 petición por comment_id
  if (esPrivateReplyUnico) {
    const ok = await enviarDM(recipient, plantillaEnlaces(textoTarjeta, enlaces));
    if (ok) return true;
    return enviarDM(recipient, { text: enlacesComoTexto(texto, enlaces) });
  }

  // En ventana de 24 h (después de tocar el botón) podemos enviar texto + tarjetas si excede 640 chars o 3 botones
  if (textoTarjeta.length <= 640 && enlaces.length <= 3) {
    const ok = await enviarDM(recipient, plantillaEnlaces(textoTarjeta, enlaces));
    if (ok) return true;
    return enviarDM(recipient, { text: enlacesComoTexto(texto, enlaces) });
  }

  let enviado = texto ? await enviarDM(recipient, { text: texto.slice(0, 1000) }) : false;
  for (let i = 0; i < enlaces.length; i += 3) {
    const grupo = enlaces.slice(i, i + 3);
    const okGrupo = await enviarDM(recipient, plantillaEnlaces('Aquí tienes los enlaces:', grupo));
    if (!okGrupo) {
      const okTxt = await enviarDM(recipient, { text: enlacesComoTexto('', grupo) });
      if (okTxt) enviado = true;
    } else {
      enviado = true;
    }
  }
  return enviado;
}

// Envía la entrega completa: Paso 6 (obligatorio) -> Paso 7 (podcast, si activo y no vacío) -> Paso 8 (extra, si no vacío)
async function enviarEntregaFinal(recipient, dinamica, { esPrivateReplyUnico = false } = {}) {
  const okPrincipal = await enviarBloqueMensaje(recipient, dinamica.mensajeEntrega, dinamica.enlaces, {
    esPrivateReplyUnico,
  });

  // Sin follow-gate (comment_id), Meta solo permite 1 Private Reply; los pasos 7 y 8 solo aplican en ventana de 24 h
  if (!okPrincipal || esPrivateReplyUnico) {
    return okPrincipal;
  }

  // Paso 7: Podcast (opcional; si está apagado o vacío se omite silenciosamente)
  const enlacesPodcast = Array.isArray(dinamica.enlacesPodcast)
    ? dinamica.enlacesPodcast.filter((e) => e?.texto && e?.url)
    : [];
  const tienePodcast = Boolean(dinamica.podcastActivo)
    && (Boolean(String(dinamica.mensajePodcast || '').trim()) || enlacesPodcast.length > 0);
  if (tienePodcast) {
    await esperar(PAUSA_ENTRE_DMS_MS);
    await enviarBloqueMensaje(recipient, dinamica.mensajePodcast, enlacesPodcast, {
      esPrivateReplyUnico: false,
    });
  }

  // Paso 8: Mensaje extra libre (opcional; si queda vacío se omite silenciosamente)
  const enlacesExtra = Array.isArray(dinamica.enlacesExtra)
    ? dinamica.enlacesExtra.filter((e) => e?.texto && e?.url)
    : [];
  const tieneExtra = Boolean(String(dinamica.mensajeExtra || '').trim()) || enlacesExtra.length > 0;
  if (tieneExtra) {
    await esperar(PAUSA_ENTRE_DMS_MS);
    await enviarBloqueMensaje(recipient, dinamica.mensajeExtra, enlacesExtra, {
      esPrivateReplyUnico: false,
    });
  }

  return true;
}

// ─── Coincidencia de palabras clave ───
function coincideComentario(textoComentario, dinamica) {
  const limpio = normalizarPalabra(textoComentario);
  if (!limpio) return false;
  if (dinamica.modoCoincidencia === 'cualquiera') return true;

  const palabras = Array.isArray(dinamica.palabrasClave) ? dinamica.palabrasClave : [];
  if (!palabras.length) return false;

  if (dinamica.modoCoincidencia === 'exacta') {
    return palabras.includes(limpio);
  }

  const tokens = limpio.split(' ');
  return palabras.some((kw) => (kw.includes(' ') ? limpio.includes(kw) : tokens.includes(kw)));
}

function elegirRespuestaPublica(dinamica) {
  const lista = Array.isArray(dinamica.respuestasComentario)
    ? dinamica.respuestasComentario.filter(Boolean)
    : [];
  if (!lista.length) return '¡Listo! Te envié la información por DM 💙';
  return lista[Math.floor(Math.random() * lista.length)];
}

// ─── 1. Entrada desde webhook: comentario en publicación/Reel ───
async function manejarComentario(value) {
  if (!value || typeof value !== 'object') return { atendido: false, motivo: 'vacio' };

  const commentId = String(value.id || '').trim();
  const mediaId = String(value.media?.id || '').trim();
  const fromId = String(value.from?.id || '').trim();
  const parentId = value.parent_id ? String(value.parent_id).trim() : '';
  const texto = String(value.text || '').trim();

  if (!commentId || !mediaId || !texto) return { atendido: false, motivo: 'incompleto' };

  // Ignorar respuestas anidadas a otros comentarios para no entrar en bucles ni invadir hilos
  if (parentId) return { atendido: false, motivo: 'respuesta_anidada' };

  // Ignorar comentarios hechos por la propia cuenta de Instagram
  const { ids: idsPropios } = await obtenerCuentaPropia();
  if (fromId && idsPropios.has(fromId)) {
    return { atendido: false, motivo: 'comentario_propio' };
  }

  const alm = almacenDinamicas();
  const candidatas = await alm.dinamicas.activasParaMedia(mediaId);
  if (!candidatas.length) return { atendido: false, motivo: 'sin_dinamica' };

  // Prioridad: primero dinámicas específicas de este post, luego globales ('*')
  candidatas.sort((a, b) => (a.mediaId === mediaId ? -1 : b.mediaId === mediaId ? 1 : 0));
  const dinamica = candidatas.find((d) => coincideComentario(texto, d));
  if (!dinamica) return { atendido: false, motivo: 'sin_coincidencia' };

  // Idempotencia persistente: si este commentId ya se procesó, no repetir
  const reg = await alm.logs.registrarComentarioUnico({
    commentId,
    dinamicaId: dinamica.id,
    igUserId: fromId || 'desconocido',
    estado: dinamica.pedirSeguir ? 'pendiente_boton' : 'enviando_directo',
  });
  if (reg.duplicado) return { atendido: false, motivo: 'duplicado' };

  await alm.dinamicas.incrementarStat(dinamica.id, 'comentarios');

  // Encolamos las llamadas a Meta para respetar el rate-limit en posts con muchos comentarios
  await encolar(async () => {
    const respuestaPublica = elegirRespuestaPublica(dinamica);
    await responderComentarioPublico(commentId, respuestaPublica);

    const recipient = { comment_id: commentId };
    let dmOk = false;

    if (dinamica.pedirSeguir) {
      const payload = `${PREFIJO_POSTBACK}CHECK:${dinamica.id}`;
      const msg = plantillaPostback(
        dinamica.mensajeInicialDM || '¡Hola! 💙 Toca el botón de abajo para enviarte la información:',
        dinamica.textoBotonInicial || 'Quiero la info',
        payload
      );
      dmOk = await enviarDM(recipient, msg);
      if (dmOk) {
        await alm.dinamicas.incrementarStat(dinamica.id, 'dmsEnviados');
      } else {
        await alm.logs.actualizarPorComentario(commentId, { estado: 'error_dm' });
      }
    } else {
      dmOk = await enviarEntregaFinal(recipient, dinamica, { esPrivateReplyUnico: true });
      if (dmOk) {
        await alm.dinamicas.incrementarStat(dinamica.id, 'dmsEnviados');
        await alm.dinamicas.incrementarStat(dinamica.id, 'entregas');
        await alm.logs.actualizarPorComentario(commentId, { estado: 'entregado' });
      } else {
        await alm.logs.actualizarPorComentario(commentId, { estado: 'error_dm' });
      }
    }
  });

  return { atendido: true, dinamicaId: dinamica.id };
}

async function enviarMensajeNoSigue(recipient, dinamica, { esReintento = false } = {}) {
  const textoBase = dinamica.mensajeNoSigue
    || '¡Casi listo! Antes de enviarte el enlace, síguenos en @casagaviota y toca aquí para verificar 💜';
  const textoConAviso = esReintento
    ? `${textoBase}\n\n(A veces Instagram tarda unos segundos en actualizarlo; intenta tocar el botón de nuevo.)`
    : textoBase;

  const botonesNoSigue = [];
  if (dinamica.mostrarBotonPerfil !== false) {
    const { username } = await obtenerCuentaPropia();
    botonesNoSigue.push({
      type: 'web_url',
      url: `https://www.instagram.com/${username || 'casagaviota'}/`,
      title: String(dinamica.textoBotonPerfil || 'Ir al perfil 💜').slice(0, 20),
    });
  }
  botonesNoSigue.push({
    type: 'postback',
    title: String(dinamica.textoBotonReintentar || 'Ya los sigo ✅').slice(0, 20),
    payload: `${PREFIJO_POSTBACK}RETRY:${dinamica.id}`,
  });

  return enviarDM(recipient, plantillaBotones(textoConAviso, botonesNoSigue));
}

// ─── 2. Entrada desde webhook: respuesta a una Historia de Instagram ───
async function manejarRespuestaHistoria({ messageId = '', senderId = '', storyId = '', texto = '' } = {}) {
  const uid = String(senderId || '').trim();
  const sid = String(storyId || '').trim();
  const txt = String(texto || '').trim();
  if (!uid || !txt) return { atendido: false, motivo: 'incompleto' };

  // Seguridad Casa Gaviota: cualquier señal de crisis SIEMPRE pasa directo a Gavi
  if (esCrisisLocal(txt)) {
    return { atendido: false, motivo: 'crisis_para_gavi' };
  }

  const alm = almacenDinamicas();
  const candidatas = await alm.dinamicas.activasParaHistoria(sid);
  if (!candidatas.length) return { atendido: false, motivo: 'sin_dinamica', almacen: alm.tipo, storyId: sid || null };

  // Prioridad: primero dinámicas específicas de esta historia, luego globales ('*story')
  candidatas.sort((a, b) => (sid && a.mediaId === sid ? -1 : sid && b.mediaId === sid ? 1 : 0));
  const dinamica = candidatas.find((d) => coincideComentario(txt, d));
  if (!dinamica) return { atendido: false, motivo: 'sin_coincidencia', candidatas: candidatas.length };

  // Idempotencia persistente por messageId (en dinamicalogs con prefijo "story:")
  const logKey = `story:${String(messageId || `${uid}:${sid || 'nostoryid'}:${Date.now()}`)}`;
  const reg = await alm.logs.registrarComentarioUnico({
    commentId: logKey,
    dinamicaId: dinamica.id,
    igUserId: uid,
    estado: dinamica.pedirSeguir ? 'verificando_historia' : 'enviando_directo',
  });
  if (reg.duplicado) return { atendido: true, motivo: 'duplicado' };

  await alm.dinamicas.incrementarStat(dinamica.id, 'comentarios');

  const recipient = { id: uid };
  let entregarAhora = !dinamica.pedirSeguir;

  // Al responder una historia el usuario ya inició el DM -> podemos consultar seguimiento de inmediato
  if (dinamica.pedirSeguir) {
    const verif = await consultarSiSigue(uid);
    entregarAhora = Boolean(verif.ok && verif.sigue);
  }

  if (entregarAhora) {
    const ok = await enviarEntregaFinal(recipient, dinamica, { esPrivateReplyUnico: false });
    if (ok) {
      await alm.dinamicas.incrementarStat(dinamica.id, 'dmsEnviados');
      await alm.dinamicas.incrementarStat(dinamica.id, 'entregas');
      await alm.logs.actualizarPorComentario(logKey, { estado: 'entregado' });
    } else {
      await alm.logs.actualizarPorComentario(logKey, { estado: 'error_dm' });
    }
    return { atendido: true, dinamicaId: dinamica.id, estado: 'entregado' };
  }

  // No nos sigue: enviamos directo "¡Casi listo!" con botón al perfil + "Ya los sigo ✅"
  const okNoSigue = await enviarMensajeNoSigue(recipient, dinamica, { esReintento: false });
  if (okNoSigue) {
    await alm.dinamicas.incrementarStat(dinamica.id, 'dmsEnviados');
    await alm.logs.actualizarPorComentario(logKey, { estado: 'no_sigue', intentosVerificacion: 0 });
  } else {
    await alm.logs.actualizarPorComentario(logKey, { estado: 'error_dm' });
  }
  return { atendido: true, dinamicaId: dinamica.id, estado: 'no_sigue' };
}

// ─── 3. Entrada desde webhook: clic en botón postback de dinámica ───
function esPostbackDinamica(payload) {
  return typeof payload === 'string' && payload.startsWith(PREFIJO_POSTBACK);
}

async function manejarPostbackDinamica(senderId, payload) {
  if (!senderId || !esPostbackDinamica(payload)) return { atendido: false };

  const partes = payload.slice(PREFIJO_POSTBACK.length).split(':');
  const accion = partes[0]; // 'CHECK' | 'RETRY'
  const dinamicaId = partes.slice(1).join(':');
  if (!dinamicaId) return { atendido: false };

  const alm = almacenDinamicas();
  const dinamica = await alm.dinamicas.porId(dinamicaId);
  if (!dinamica) {
    await enviarDM(
      { id: senderId },
      { text: 'Esta dinámica ya no está activa. 💙 Si necesitas información de Casa Gaviota, escribe *menú*.' }
    );
    return { atendido: true, estado: 'no_encontrada' };
  }

  const recipient = { id: senderId };
  const log = await alm.logs.ultimoPorUsuarioYDinamica(senderId, dinamica.id);
  const claveMem = `${senderId}:${dinamica.id}`;
  const yaEntregado = log?.estado === 'entregado' || log?.estado === 'entregado_cortesia';

  const completarEntrega = async (estadoFinal = 'entregado') => {
    const ok = await enviarEntregaFinal(recipient, dinamica, { esPrivateReplyUnico: false });
    if (ok) {
      if (!yaEntregado) await alm.dinamicas.incrementarStat(dinamica.id, 'entregas');
      if (log?.commentId) {
        await alm.logs.actualizarPorComentario(log.commentId, { estado: estadoFinal });
      }
      intentosMemoria.delete(claveMem);
    }
    return { atendido: true, estado: estadoFinal, ok };
  };

  if (!dinamica.pedirSeguir || yaEntregado) {
    return completarEntrega('entregado');
  }

  // En este punto el usuario ya tocó el botón (consentimiento otorgado para consultar perfil)
  const verif = await consultarSiSigue(senderId);
  if (verif.ok && verif.sigue) {
    return completarEntrega('entregado');
  }

  // Intentos configurables por dinámica: 0 = estricto; >0 = entrega de cortesía al N-ésimo reintento
  const maxIntentos = Number.isInteger(dinamica.maxReintentosSeguir)
    ? dinamica.maxReintentosSeguir
    : DEFAULT_MAX_REINTENTOS;

  const previos = Math.max(log?.intentosVerificacion || 0, intentosMemoria.get(claveMem) || 0);
  const intentos = accion === 'RETRY' ? previos + 1 : previos;
  intentosMemoria.set(claveMem, intentos);
  if (intentosMemoria.size > 2000) intentosMemoria.delete(intentosMemoria.keys().next().value);

  if (log?.commentId) {
    await alm.logs.actualizarPorComentario(log.commentId, {
      estado: 'no_sigue',
      intentosVerificacion: intentos,
    });
  }

  if (maxIntentos > 0 && accion === 'RETRY' && intentos >= maxIntentos) {
    return completarEntrega('entregado_cortesia');
  }

  await enviarMensajeNoSigue(recipient, dinamica, { esReintento: accion === 'RETRY' });

  return { atendido: true, estado: 'no_sigue', intentos, maxIntentos };
}

function _resetEstadoInterno() {
  cacheCuenta = { exp: 0, ids: new Set(), username: '' };
  intentosMemoria.clear();
}

module.exports = {
  manejarComentario,
  manejarRespuestaHistoria,
  manejarPostbackDinamica,
  esPostbackDinamica,
  coincideComentario,
  _resetEstadoInterno,
};
