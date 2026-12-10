// API del aula privada (detrás de CloudFront, en /api/*).
//  - Cada integrante entra con una clave personal: «usuario-XXXX-XXXX-XXXX». En la tabla solo se guarda su SHA-256.
//  - Al entrar recibe dos cookies firmadas (HMAC): «aula_s» (sesión, 30 días, solo para la API) y «aula_c»
//    (pase de 12 h que revisa CloudFront antes de servir cualquier archivo). El pase se renueva solo mientras
//    la sesión siga vigente; al desactivar a alguien deja de renovarse.
//  - Guarda el avance (lecciones terminadas, segundos vistos, intentos de quiz) y da el resumen a quien administra.
import { createHmac, createHash, timingSafeEqual, randomInt } from 'node:crypto';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient, GetCommand, PutCommand, UpdateCommand, QueryCommand, ScanCommand, BatchWriteCommand,
} from '@aws-sdk/lib-dynamodb';
import { S3Client, PutObjectCommand, ListObjectsV2Command, DeleteObjectsCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

const { TABLA, BUCKET, SECRETO, ORIGEN, ADMIN_USUARIO, ADMIN_NOMBRE = 'Admin', ADMIN_HASH } = process.env;
const db = DynamoDBDocumentClient.from(new DynamoDBClient({}), { marshallOptions: { removeUndefinedValues: true } });
// Sin sumas de verificación automáticas: los enlaces firmados para subir deben aceptar el archivo tal cual
const s3 = new S3Client({ requestChecksumCalculation: 'WHEN_REQUIRED' });

const DIA = 86400;
const SESION_S = 30 * DIA;   // la sesión dura 30 días
const PASE_S = 12 * 3600;    // el pase al contenido, 12 horas (se renueva solo)
const MAX_FALLOS = 8;        // intentos fallidos por perfil antes de bloquearlo un rato
const BLOQUEO_S = 15 * 60;
const RE_USUARIO = /^[a-z0-9]{2,20}$/;
const RE_LLAVE = /^(v|t|kc|lab|quiz|read):[A-Za-z0-9_-]{1,40}$/;
const ALFABETO = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // sin 0/O, 1/I/L: se dictan sin confusiones

const ahora = () => Math.floor(Date.now() / 1000);
const iso = () => new Date().toISOString();
const sha = (t) => createHash('sha256').update(t).digest('hex');
const firmar = (t) => createHmac('sha256', SECRETO).update(t).digest('base64url');
const iguales = (a, b) => {
  const x = Buffer.from(String(a)), y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
};
const espera = (ms) => new Promise((r) => setTimeout(r, ms));
const normalizar = (clave) => String(clave || '').trim().toLowerCase().replace(/\s+/g, '');
const num = (v, min, max) => Math.min(max, Math.max(min, Math.round(Number(v) || 0)));

const paseContenido = (u) => { const exp = ahora() + PASE_S; return `${u}.${exp}.${firmar(`c|${u}.${exp}`)}`; };
const paseSesion = (u, ver) => { const exp = ahora() + SESION_S; return `${u}.${exp}.${ver}.${firmar(`s|${u}.${exp}.${ver}`)}`; };
const cookie = (n, v, ruta, seg) => `${n}=${v}; Path=${ruta}; Max-Age=${seg}; HttpOnly; Secure; SameSite=Lax`;
const cookiesDe = (u, ver, conSesion) => [
  cookie('aula_c', paseContenido(u), '/', PASE_S),
  ...(conSesion ? [cookie('aula_s', paseSesion(u, ver), '/api', SESION_S)] : []),
];
const sinCookies = [cookie('aula_c', '', '/', 0), cookie('aula_s', '', '/api', 0)];

const responder = (estado, cuerpo, cookies) => ({
  statusCode: estado,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  ...(cookies ? { cookies } : {}),
  body: JSON.stringify(cuerpo),
});
const error = (estado, mensaje, cookies) => responder(estado, { error: mensaje }, cookies);

const perfilDe = async (u) => (await db.send(new GetCommand({ TableName: TABLA, Key: { pk: `U#${u}`, sk: 'PERFIL' } }))).Item;

function nuevaClave(u) {
  const grupo = () => Array.from({ length: 4 }, () => ALFABETO[randomInt(ALFABETO.length)]).join('');
  return `${u}-${grupo()}-${grupo()}-${grupo()}`;
}

// Lee la cookie de sesión y confirma en la tabla que el perfil sigue activo y con la misma versión de clave.
async function sesion(event) {
  const cruda = (event.cookies || []).map((c) => c.trim()).find((c) => c.startsWith('aula_s='));
  if (!cruda) return null;
  const [u, exp, ver, firma] = cruda.slice(7).split('.');
  if (!u || !exp || !firma || !RE_USUARIO.test(u)) return null;
  if (!iguales(firmar(`s|${u}.${exp}.${ver}`), firma) || Number(exp) < ahora()) return null;
  const perfil = await perfilDe(u);
  if (!perfil || !perfil.activo || String(perfil.ver) !== ver) return null;
  return perfil;
}

// ---------------------------------------------------------------- entrar / salir
async function entrar(datos) {
  const clave = normalizar(datos.clave);
  const u = clave.split('-')[0];
  const mal = async () => { await espera(350); return error(401, 'Esa clave no es válida. Revisa que esté completa.'); };
  if (!RE_USUARIO.test(u) || clave.length > 60) return mal();

  const fallos = (await db.send(new GetCommand({ TableName: TABLA, Key: { pk: `U#${u}`, sk: 'INTENTOS' } }))).Item;
  if (fallos && fallos.n >= MAX_FALLOS && fallos.expira > ahora()) {
    return error(429, 'Demasiados intentos. Espera unos minutos y vuelve a probar.');
  }

  let perfil = await perfilDe(u);
  const esAdmin = u === ADMIN_USUARIO;
  const esperado = esAdmin ? ADMIN_HASH : perfil?.hash;
  if (!esperado || !iguales(sha(clave), esperado) || (perfil && !perfil.activo)) {
    const vence = fallos && fallos.expira > ahora() ? fallos.expira : ahora() + BLOQUEO_S;
    const n = fallos && fallos.expira > ahora() ? fallos.n + 1 : 1;
    await db.send(new PutCommand({ TableName: TABLA, Item: { pk: `U#${u}`, sk: 'INTENTOS', n, expira: vence } }));
    return mal();
  }

  if (!perfil) { // primera vez de quien administra
    perfil = { pk: `U#${u}`, sk: 'PERFIL', usuario: u, nombre: ADMIN_NOMBRE, rol: 'admin', activo: true, ver: 1, creado: iso(), accesos: 0 };
    await db.send(new PutCommand({ TableName: TABLA, Item: perfil }));
  }
  await db.send(new UpdateCommand({
    TableName: TABLA, Key: { pk: `U#${u}`, sk: 'PERFIL' },
    UpdateExpression: 'SET ultimoAcceso = :a ADD accesos :uno',
    ExpressionAttributeValues: { ':a': iso(), ':uno': 1 },
  }));
  if (fallos) await db.send(new PutCommand({ TableName: TABLA, Item: { pk: `U#${u}`, sk: 'INTENTOS', n: 0, expira: ahora() } }));
  return responder(200, { usuario: u, nombre: perfil.nombre, rol: perfil.rol }, cookiesDe(u, perfil.ver, true));
}

// ---------------------------------------------------------------- avance propio
async function yo(perfil) {
  const u = perfil.usuario;
  const progreso = {};
  let desde;
  do {
    const r = await db.send(new QueryCommand({
      TableName: TABLA, KeyConditionExpression: 'pk = :p AND begins_with(sk, :s)',
      ExpressionAttributeValues: { ':p': `U#${u}`, ':s': 'P#' }, ExclusiveStartKey: desde,
    }));
    for (const i of r.Items) progreso[i.sk.slice(2)] = { h: !!i.hecho, pos: i.pos || 0, visto: i.visto || 0, mejor: i.mejor, de: i.de, n: i.intentos || 0, ult: i.ultimo };
    desde = r.LastEvaluatedKey;
  } while (desde);
  return responder(200, { usuario: u, nombre: perfil.nombre, rol: perfil.rol, progreso, paso: perfil.paso ?? null },
    cookiesDe(u, perfil.ver, false));
}

async function guardarProgreso(perfil, datos) {
  const u = perfil.usuario, pk = `U#${u}`, cuando = iso();
  const eventos = Array.isArray(datos.ev) ? datos.ev.slice(0, 60) : [];
  for (const e of eventos) {
    if (!e || !RE_LLAVE.test(e.k)) continue;
    const Key = { pk, sk: `P#${e.k}` };
    if (e.t === 'v') { // latido del video: posición, duración y segundos vistos desde el latido anterior
      await db.send(new UpdateCommand({
        TableName: TABLA, Key,
        UpdateExpression: 'SET pos = :p, dur = :d, act = :a, primera = if_not_exists(primera, :a) ADD visto :v',
        ExpressionAttributeValues: { ':p': num(e.pos, 0, 86400), ':d': num(e.dur, 0, 86400), ':a': cuando, ':v': num(e.d, 0, 180) },
      }));
    } else if (e.t === 'h') { // marcada (o desmarcada) como terminada
      await db.send(new UpdateCommand({
        TableName: TABLA, Key,
        UpdateExpression: 'SET hecho = :h, act = :a, primera = if_not_exists(primera, :a), hechoEn = :e',
        ExpressionAttributeValues: { ':h': !!e.v, ':a': cuando, ':e': e.v ? cuando : null },
      }));
    } else if (e.t === 'q') { // intento de quiz
      const ok = num(e.ok, 0, 200), de = num(e.de, 1, 200);
      await db.send(new PutCommand({ TableName: TABLA, Item: { pk, sk: `Q#${e.k}#${cuando}`, ok, de, cuando } }));
      await db.send(new UpdateCommand({
        TableName: TABLA, Key,
        UpdateExpression: 'SET act = :a, primera = if_not_exists(primera, :a), de = :de, ultimo = :ok ADD intentos :uno',
        ExpressionAttributeValues: { ':a': cuando, ':de': de, ':ok': ok, ':uno': 1 },
      }));
      await db.send(new UpdateCommand({
        TableName: TABLA, Key, UpdateExpression: 'SET mejor = :ok',
        ConditionExpression: 'attribute_not_exists(mejor) OR mejor < :ok', ExpressionAttributeValues: { ':ok': ok },
      })).catch((err) => { if (err.name !== 'ConditionalCheckFailedException') throw err; });
    }
  }
  const paso = Number.isInteger(datos.paso) && datos.paso >= 0 && datos.paso < 1000 ? datos.paso : null;
  const llave = RE_LLAVE.test(datos.pasoLlave || '') ? datos.pasoLlave : null;
  await db.send(new UpdateCommand({
    TableName: TABLA, Key: { pk, sk: 'PERFIL' },
    UpdateExpression: `SET ultimaActividad = :a${paso === null ? '' : ', paso = :p'}${llave ? ', pasoLlave = :l' : ''}`,
    ExpressionAttributeValues: { ':a': cuando, ...(paso === null ? {} : { ':p': paso }), ...(llave ? { ':l': llave } : {}) },
  }));
  return responder(200, { ok: true }, cookiesDe(u, perfil.ver, false));
}

// ---------------------------------------------------------------- administración
async function todo() {
  const items = [];
  let desde;
  do {
    const r = await db.send(new ScanCommand({ TableName: TABLA, ExclusiveStartKey: desde }));
    items.push(...r.Items);
    desde = r.LastEvaluatedKey;
  } while (desde);
  return items;
}

async function resumen() {
  const perfiles = {};
  const de = (u) => (perfiles[u] ||= { usuario: u, progreso: {}, intentos: [] });
  for (const i of await todo()) {
    const u = i.pk.slice(2);
    if (i.sk === 'PERFIL') {
      Object.assign(de(u), {
        nombre: i.nombre, rol: i.rol, activo: i.activo, creado: i.creado, accesos: i.accesos || 0,
        ultimoAcceso: i.ultimoAcceso || null, ultimaActividad: i.ultimaActividad || null, pasoLlave: i.pasoLlave || null,
      });
    } else if (i.sk.startsWith('P#')) {
      de(u).progreso[i.sk.slice(2)] = {
        h: !!i.hecho, pos: i.pos || 0, dur: i.dur || 0, visto: i.visto || 0, act: i.act || null,
        hechoEn: i.hechoEn || null, intentos: i.intentos || 0, mejor: i.mejor ?? null, ultimo: i.ultimo ?? null, de: i.de ?? null,
      };
    } else if (i.sk.startsWith('Q#')) {
      de(u).intentos.push({ k: i.sk.slice(2, i.sk.lastIndexOf('#')), ok: i.ok, de: i.de, cuando: i.cuando });
    }
  }
  return responder(200, { generado: iso(), perfiles: Object.values(perfiles).filter((p) => p.nombre) });
}

async function borrarDe(u) {
  let desde;
  do {
    const r = await db.send(new QueryCommand({
      TableName: TABLA, KeyConditionExpression: 'pk = :p', ExpressionAttributeValues: { ':p': `U#${u}` },
      ProjectionExpression: 'pk, sk', ExclusiveStartKey: desde,
    }));
    for (let i = 0; i < r.Items.length; i += 25) {
      await db.send(new BatchWriteCommand({
        RequestItems: { [TABLA]: r.Items.slice(i, i + 25).map((Key) => ({ DeleteRequest: { Key } })) },
      }));
    }
    desde = r.LastEvaluatedKey;
  } while (desde);
}

async function usuarios(datos) {
  const u = normalizar(datos.usuario);
  if (!RE_USUARIO.test(u)) return error(400, 'El identificador solo lleva letras minúsculas y números (2 a 20).');
  const Key = { pk: `U#${u}`, sk: 'PERFIL' };
  const perfil = await perfilDe(u);
  const nombre = String(datos.nombre || '').trim().slice(0, 60);

  if (datos.accion === 'crear') {
    if (perfil) return error(409, 'Ya existe un perfil con ese identificador.');
    if (u === ADMIN_USUARIO) return error(400, 'Ese identificador está reservado.');
    if (!nombre) return error(400, 'Falta el nombre.');
    const clave = nuevaClave(u);
    await db.send(new PutCommand({
      TableName: TABLA, ConditionExpression: 'attribute_not_exists(pk)',
      Item: { ...Key, usuario: u, nombre, rol: 'miembro', activo: true, ver: 1, hash: sha(normalizar(clave)), creado: iso(), accesos: 0 },
    }));
    return responder(200, { usuario: u, nombre, clave });
  }
  if (!perfil) return error(404, 'No existe ese perfil.');
  const propio = u === ADMIN_USUARIO;

  if (datos.accion === 'renombrar') {
    if (!nombre) return error(400, 'Falta el nombre.');
    await db.send(new UpdateCommand({ TableName: TABLA, Key, UpdateExpression: 'SET nombre = :n', ExpressionAttributeValues: { ':n': nombre } }));
    return responder(200, { ok: true });
  }
  if (propio) return error(400, 'El perfil de administración se cambia desde el despliegue, no desde aquí.');

  if (datos.accion === 'regenerar') { // clave nueva: la anterior y sus sesiones dejan de servir
    const clave = nuevaClave(u);
    await db.send(new UpdateCommand({
      TableName: TABLA, Key, UpdateExpression: 'SET #h = :h, activo = :si ADD ver :uno',
      ExpressionAttributeNames: { '#h': 'hash' },
      ExpressionAttributeValues: { ':h': sha(normalizar(clave)), ':si': true, ':uno': 1 },
    }));
    return responder(200, { usuario: u, nombre: perfil.nombre, clave });
  }
  if (datos.accion === 'desactivar' || datos.accion === 'activar') {
    await db.send(new UpdateCommand({
      TableName: TABLA, Key, UpdateExpression: 'SET activo = :a ADD ver :uno',
      ExpressionAttributeValues: { ':a': datos.accion === 'activar', ':uno': 1 },
    }));
    return responder(200, { ok: true });
  }
  if (datos.accion === 'borrar') {
    await borrarDe(u);
    return responder(200, { ok: true });
  }
  return error(400, 'Acción desconocida.');
}

const rutaValida = (r) => typeof r === 'string' && r.length > 0 && r.length < 300 && !r.startsWith('/') &&
  !r.split('/').some((p) => p === '' || p === '.' || p === '..') && /^[\w./ ()&,+=@-]+$/.test(r);

// Enlaces firmados para subir contenido al bucket (los usa el script local de quien administra)
async function subir(datos) {
  const archivos = Array.isArray(datos.archivos) ? datos.archivos.slice(0, 40) : [];
  const salida = [];
  for (const a of archivos) {
    if (!rutaValida(a.ruta)) return error(400, `Ruta no válida: ${a.ruta}`);
    const url = await getSignedUrl(s3, new PutObjectCommand({ Bucket: BUCKET, Key: a.ruta }), { expiresIn: 3600 });
    salida.push({ ruta: a.ruta, url });
  }
  return responder(200, { archivos: salida });
}

async function archivos() {
  const lista = [];
  let token;
  do {
    const r = await s3.send(new ListObjectsV2Command({ Bucket: BUCKET, ContinuationToken: token }));
    for (const o of r.Contents || []) lista.push({ ruta: o.Key, tam: o.Size });
    token = r.NextContinuationToken;
  } while (token);
  return responder(200, { archivos: lista });
}

async function quitar(datos) {
  const rutas = (Array.isArray(datos.rutas) ? datos.rutas : []).filter(rutaValida).slice(0, 500);
  if (rutas.length) await s3.send(new DeleteObjectsCommand({ Bucket: BUCKET, Delete: { Objects: rutas.map((Key) => ({ Key })) } }));
  return responder(200, { quitados: rutas.length });
}

// ---------------------------------------------------------------- entrada
export const handler = async (event) => {
  try {
    if (!ORIGEN || !iguales(event.headers?.['x-aula-origen'] || '', ORIGEN)) return error(403, 'Prohibido.');
    const metodo = event.requestContext.http.method;
    const ruta = event.rawPath.replace(/\/+$/, '');
    let datos = {};
    if (metodo === 'POST') {
      // La cabecera propia obliga a que la petición venga del JavaScript de la página (no de un formulario ajeno)
      if (event.headers['x-aula'] !== '1') return error(400, 'Falta la cabecera de la página.');
      const cuerpo = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString() : event.body || '';
      if (cuerpo.length > 200000) return error(413, 'Demasiado grande.');
      try { datos = cuerpo ? JSON.parse(cuerpo) : {}; } catch { return error(400, 'JSON no válido.'); }
      if (!datos || typeof datos !== 'object') return error(400, 'JSON no válido.');
    }

    if (metodo === 'POST' && ruta === '/api/entrar') return await entrar(datos);
    if (metodo === 'POST' && ruta === '/api/salir') return responder(200, { ok: true }, sinCookies);

    const perfil = await sesion(event);
    if (!perfil) return error(401, 'Tu sesión terminó. Entra de nuevo con tu clave.', sinCookies);

    if (metodo === 'GET' && ruta === '/api/yo') return await yo(perfil);
    if (metodo === 'POST' && ruta === '/api/progreso') return await guardarProgreso(perfil, datos);

    if (ruta.startsWith('/api/admin/')) {
      if (perfil.rol !== 'admin') return error(403, 'Solo para quien administra.');
      if (metodo === 'GET' && ruta === '/api/admin/resumen') return await resumen();
      if (metodo === 'POST' && ruta === '/api/admin/usuarios') return await usuarios(datos);
      if (metodo === 'POST' && ruta === '/api/admin/subir') return await subir(datos);
      if (metodo === 'GET' && ruta === '/api/admin/archivos') return await archivos();
      if (metodo === 'POST' && ruta === '/api/admin/quitar') return await quitar(datos);
    }
    return error(404, 'No existe.');
  } catch (err) {
    console.error(err);
    return error(500, 'Algo falló de nuestro lado. Intenta de nuevo.');
  }
};
