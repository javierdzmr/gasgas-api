// Carga semanal de los precios máximos de Gas LP que publica la CNE.
//
// La CNE publica un PDF nuevo cada semana en la página del artículo. El número
// de archivo CAMBIA cada semana (…/file/1122688/… → …/file/1123xxx/…), así que
// NO se puede armar la URL: hay que leer la página y tomar el enlace de ahí.
//
// Uso:
//   node scripts/cargarGasLp.js              → carga la semana publicada
//   node scripts/cargarGasLp.js --todas      → intenta todas las que lista la página
//   node scripts/cargarGasLp.js --simulacro  → analiza y valida, pero NO escribe
//
// Es idempotente: si la semana ya está completa en la base, no hace nada. Por eso
// puede correr a diario sin riesgo, que es más seguro que correr solo el sábado.

const { Pool } = require("pg");

const PAGINA_CNE = process.env.GASLP_PAGINA ||
  "https://www.gob.mx/cne/articulos/precios-maximos-de-gas-lp-399035";

// gob.mx responde 403 a clientes sin User-Agent de navegador.
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
           "(KHTML, like Gecko) Chrome/131.0 Safari/537.36";

// El tope de la base son 60 conexiones y este proceso trabaja en serie.
// Ver el incidente del 10 de agosto de 2026 en CLAUDE.md.
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 2,
  idleTimeoutMillis: 20000,
  connectionTimeoutMillis: 15000
});
pool.on("error", (err) => console.error("Pool de PostgreSQL:", err.message));

// ─────────────────────────────────────────────────────────────────────────────
// Lo que tiene que cumplir un PDF para que lo demos por bueno.
// Si algo se sale de aquí NO se escribe nada: es preferible no cargar la semana
// a cargarla mal, porque un precio equivocado llega al cliente sin que se note.
// ─────────────────────────────────────────────────────────────────────────────
const LIMITES = {
  filasMin: 2300, filasMax: 2700,   // el padrón ronda las 2,478 plazas
  estados: 32,
  kgMin: 10, kgMax: 60,
  litroMin: 5, litroMax: 35,
  // El gas LP pesa ~0.54 kg por litro, así que el precio por kilo siempre es
  // ~1.85 veces el del litro. Un renglón fuera de esta banda significa que las
  // columnas se leyeron cruzadas.
  razonMin: 1.80, razonMax: 1.90,
  sinCvegeoMax: 3                   // plazas nuevas que aceptamos no reconocer
};

// El padrón de gasolineras trae este municipio con una comilla pegada y el
// nombre cortado, así que no empata solo con el del PDF. Es el único caso.
const EQUIVALENCIAS = {
  "Oaxaca|Heroica Villa Tezoatlán de Segura y Luna, Cuna de la Independencia de Oaxaca": "20549"
};

const MESES = ["ENERO","FEBRERO","MARZO","ABRIL","MAYO","JUNIO",
               "JULIO","AGOSTO","SEPTIEMBRE","OCTUBRE","NOVIEMBRE","DICIEMBRE"];

async function bajar(url, comoTexto) {
  const r = await fetch(url, { headers: { "User-Agent": UA }, redirect: "follow" });
  if (!r.ok) throw new Error(`${url} respondió ${r.status}`);
  return comoTexto ? await r.text() : Buffer.from(await r.arrayBuffer());
}

/** Enlaces a los PDF de precios que aparecen en la página, el más nuevo primero. */
function enlacesDelArticulo(html) {
  const vistos = new Set();
  const salida = [];
  const re = /\/cms\/uploads\/attachment\/file\/(\d+)\/([^"'\s>]+\.pdf)/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    const nombre = decodeURIComponent(m[2]);
    if (!/PRECIOS?_MAXIMOS/i.test(nombre)) continue;
    if (vistos.has(m[1])) continue;
    vistos.add(m[1]);
    salida.push({ id: m[1], nombre, url: "https://www.gob.mx" + m[0] });
  }
  return salida;
}

/**
 * Saca la semana del nombre del archivo. La CNE lo escribe de tres formas:
 *   DEL_20_AL_26_DE_DICIEMBRE_DE_2026                    (mismo mes y año)
 *   DEL_29_DE_NOVIEMBRE_AL_5_DE_DICIEMBRE_DE_2026        (cambia el mes)
 *   DEL_27_DE_DICIEMBRE_DE_2026_AL_02_DE_ENERO_DE_2027   (cambia el año)
 * Lo que falta de un lado se toma del otro.
 */
function semanaDeNombre(nombre) {
  const limpio = nombre.replace(/\.pdf$/i, "").replace(/_/g, " ").toUpperCase();
  const corte = limpio.split(/\bAL\b/);
  if (corte.length < 2) return null;
  const lado = (txt) => {
    const dia = (txt.match(/\b(\d{1,2})\b/) || [])[1];
    const mes = MESES.findIndex(x => txt.includes(x));
    const anio = (txt.match(/\b(20\d{2})\b/) || [])[1];
    return { dia: dia && +dia, mes: mes < 0 ? null : mes, anio: anio && +anio };
  };
  const a = lado(corte[0].replace(/.*\bDEL\b/, ""));
  const b = lado(corte.slice(1).join(" "));
  if (!a.dia || !b.dia) return null;
  const mesA = a.mes ?? b.mes, mesB = b.mes ?? a.mes;
  const anioB = b.anio ?? a.anio, anioA = a.anio ?? anioB;
  if (mesA === null || mesB === null || !anioA || !anioB) return null;
  const iso = (y, m, d) => `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  return { inicio: iso(anioA, mesA, a.dia), fin: iso(anioB, mesB, b.dia) };
}

/**
 * Lee la tabla del PDF. Se guía por las COORDENADAS, no por el texto corrido:
 * hay municipios ("Heroica Villa Tezoatlán de Segura y Luna, Cuna de la
 * Independencia de Oaxaca") tan largos que invaden la columna de la entidad, y
 * leyéndolos en orden de izquierda a derecha salen cambiados de lugar. Por eso
 * cada celda se asigna a la columna cuyo encabezado le queda más cerca.
 */
async function analizarPdf(buffer) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await getDocument({ data: new Uint8Array(buffer), useSystemFonts: true }).promise;
  const filas = [];
  const descartadas = [];
  const centro = (c) => c.x + c.w / 2;
  let ref = null;

  for (let n = 1; n <= doc.numPages; n++) {
    const items = (await (await doc.getPage(n)).getTextContent()).items
      .filter(it => it.str.trim())
      .map(it => ({ x: it.transform[4], y: it.transform[5], w: it.width, t: it.str.trim() }))
      .sort((p, q) => q.y - p.y);

    // Agrupar por renglón CON TOLERANCIA. Redondear la coordenada parte en dos
    // los renglones cuyas celdas quedan a medio punto de distancia: así se
    // perdían 32 renglones por PDF, siempre en silencio.
    const renglones = [];
    for (const it of items) {
      const ult = renglones[renglones.length - 1];
      if (ult && Math.abs(ult.y - it.y) <= 3) { ult.celdas.push(it); ult.y = (ult.y + it.y) / 2; }
      else renglones.push({ y: it.y, celdas: [it] });
    }

    // Calibrar con los encabezados de esta página; si no están, usar los de la anterior.
    for (const r of renglones) {
      const ent = r.celdas.find(c => /^Entidad Federativa$/i.test(c.t));
      const mun = r.celdas.find(c => /^Municipio$/i.test(c.t));
      if (ent && mun) { ref = { ent: centro(ent), mun: centro(mun) }; break; }
    }

    for (const r of renglones) {
      const c = r.celdas.sort((a, b) => a.x - b.x);
      if (!/^\d{1,3}$/.test(c[0]?.t)) continue;
      const dinero = c.filter(x => /^\$\s?[\d,]+\.\d{2}$/.test(x.t));
      // "1 de 73" es el pie de página, no un renglón perdido: solo cuenta como
      // ilegible lo que trae importes y aun así no se deja leer.
      if (!dinero.length) continue;
      if (dinero.length !== 2) { descartadas.push({ pag: n, celdas: c.map(x => x.t) }); continue; }
      const texto = c.filter(x => x !== c[0] && !dinero.includes(x));
      if (texto.length !== 2 || !ref) { descartadas.push({ pag: n, celdas: c.map(x => x.t) }); continue; }
      const dEnt = texto.map(x => Math.abs(centro(x) - ref.ent));
      const iEnt = dEnt[0] <= dEnt[1] ? 0 : 1;
      const num = (s) => +s.replace(/[$,\s]/g, "");
      filas.push({
        region: +c[0].t,
        estado: texto[iEnt].t,
        municipio: texto[1 - iEnt].t,
        kg: num(dinero[0].t),
        litro: num(dinero[1].t)
      });
    }
  }
  return { filas, descartadas };
}

/** Revisa que el PDF se haya leído entero y bien. Lanza con el motivo si no. */
function validar({ filas, descartadas }) {
  const prob = [];
  if (descartadas.length)
    prob.push(`${descartadas.length} renglones no se pudieron leer (ej. ${JSON.stringify(descartadas[0])})`);
  if (filas.length < LIMITES.filasMin || filas.length > LIMITES.filasMax)
    prob.push(`salieron ${filas.length} plazas y se esperaban entre ${LIMITES.filasMin} y ${LIMITES.filasMax}`);
  const estados = new Set(filas.map(f => f.estado));
  if (estados.size !== LIMITES.estados)
    prob.push(`salieron ${estados.size} entidades y deben ser ${LIMITES.estados}`);
  const fuera = filas.filter(f =>
    !(f.kg >= LIMITES.kgMin && f.kg <= LIMITES.kgMax) ||
    !(f.litro >= LIMITES.litroMin && f.litro <= LIMITES.litroMax));
  if (fuera.length) prob.push(`${fuera.length} precios fuera de rango (ej. ${JSON.stringify(fuera[0])})`);
  const cruzadas = filas.filter(f => {
    const r = f.kg / f.litro;
    return !(r >= LIMITES.razonMin && r <= LIMITES.razonMax);
  });
  if (cruzadas.length) prob.push(`${cruzadas.length} con kilo y litro descuadrados (ej. ${JSON.stringify(cruzadas[0])})`);
  // Ojo: NO se valida que el nombre de la plaza sea único. Oaxaca tiene
  // municipios distintos con el mismo nombre (dos "San Juan Mixtepec", dos
  // "San Pedro Mixtepec") y a veces con precio distinto. Lo que sí tiene que
  // ser único es la clave del INEGI, y eso se revisa al asignarla.
  if (prob.length) throw new Error("El PDF no pasó la revisión:\n  - " + prob.join("\n  - "));
  return true;
}

const normalizar = (s) => (s || "")
  .normalize("NFD").replace(/[\u0300-\u036f]/g, "")
  .replace(/["']/g, "").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Asigna a cada renglón su clave de municipio del INEGI.
 *
 * El nombre solo no alcanza: Oaxaca tiene dos municipios llamados "San Juan
 * Mixtepec" en regiones distintas y con precio distinto, y dos "San Pedro
 * Mixtepec" en la misma región. Por eso se busca primero con la región incluida
 * y cada clave se entrega UNA sola vez: así dos renglones homónimos reciben las
 * dos claves que les tocan en lugar de pisarse.
 */
async function resolverCvegeo(client, filas) {
  const bolsas = new Map();                       // llave → [claves disponibles]
  const mete = (k, v) => { if (!bolsas.has(k)) bolsas.set(k, []); bolsas.get(k).push(v); };

  // 1) Lo ya cargado antes, que es la fuente más confiable.
  const hist = await client.query(
    `select distinct on (estado, municipio_cne, region, cvegeo)
            estado, municipio_cne, region, cvegeo, municipio_inegi
       from gas_lp_precios
      order by estado, municipio_cne, region, cvegeo, semana_inicio desc`);
  for (const r of hist.rows) {
    const v = { cvegeo: r.cvegeo, inegi: r.municipio_inegi };
    mete(`r|${normalizar(r.estado)}|${normalizar(r.municipio_cne)}|${r.region}`, v);
    mete(`n|${normalizar(r.estado)}|${normalizar(r.municipio_cne)}`, v);
  }

  // 2) El padrón de gasolineras, para plazas que nunca se habían cargado.
  const padron = await client.query(
    `select distinct estado, municipio_real, cvegeo_municipio
       from gas_stations
      where cvegeo_municipio is not null and municipio_real is not null`);
  for (const r of padron.rows)
    mete(`p|${normalizar(r.estado)}|${normalizar(r.municipio_real)}`,
         { cvegeo: r.cvegeo_municipio, inegi: r.municipio_real });

  const usadas = new Set();
  const toma = (llave) => {
    const bolsa = bolsas.get(llave);
    if (!bolsa) return null;
    const libre = bolsa.find(v => !usadas.has(v.cvegeo));
    if (!libre) return null;
    usadas.add(libre.cvegeo);
    return libre;
  };

  const resueltas = [], sin = [];
  for (const f of filas) {
    const e = normalizar(f.estado), m = normalizar(f.municipio);
    const manual = EQUIVALENCIAS[`${f.estado}|${f.municipio}`];
    const hit = toma(`r|${e}|${m}|${f.region}`) || toma(`n|${e}|${m}`) || toma(`p|${e}|${m}`) ||
      (manual && !usadas.has(manual) ? (usadas.add(manual), { cvegeo: manual, inegi: f.municipio }) : null);
    if (hit) resueltas.push({ ...f, cvegeo: hit.cvegeo, inegi: hit.inegi || f.municipio });
    else sin.push(f);
  }

  // Una clave repetida significaría dos plazas compartiendo precio: no puede pasar.
  const claves = new Set(resueltas.map(r => r.cvegeo));
  if (claves.size !== resueltas.length)
    throw new Error(`se repitió la clave de municipio en ${resueltas.length - claves.size} renglón(es)`);

  return { resueltas, sin };
}

async function cargarSemana(client, semana, filas, simulacro) {
  const ya = await client.query(
    "select count(*)::int n from gas_lp_precios where semana_inicio = $1", [semana.inicio]);
  if (ya.rows[0].n >= filas.length) return { estado: "ya-estaba", existentes: ya.rows[0].n };
  if (simulacro) return { estado: "simulacro", existentes: ya.rows[0].n, porInsertar: filas.length - ya.rows[0].n };

  await client.query("BEGIN");
  try {
    const res = await client.query(
      `insert into gas_lp_precios
         (cvegeo, semana_inicio, semana_fin, estado, municipio_cne, municipio_inegi,
          region, precio_kg, precio_litro, cargado_en)
       select * from unnest($1::text[], $2::date[], $3::date[], $4::text[], $5::text[],
                            $6::text[], $7::int[], $8::numeric[], $9::numeric[], $10::timestamptz[])
       on conflict do nothing
       returning 1`,
      [filas.map(f => f.cvegeo),
       filas.map(() => semana.inicio), filas.map(() => semana.fin),
       filas.map(f => f.estado), filas.map(f => f.municipio), filas.map(f => f.inegi),
       filas.map(f => f.region), filas.map(f => f.kg), filas.map(f => f.litro),
       filas.map(() => new Date())]);
    await client.query("COMMIT");
    return { estado: "cargada", insertadas: res.rowCount, existentes: ya.rows[0].n };
  } catch (e) { await client.query("ROLLBACK"); throw e; }
}

/** Correo de aviso, por el mismo camino que las demás alertas. */
async function avisar(titulo, cuerpo) {
  const KEY = process.env.SENDGRID_API_KEY;
  const DE = process.env.CORREO_REMITENTE || "hola@gasgas.com.mx";
  const A = (process.env.ALERTAS_CORREOS || "javier@gasgas.com.mx,cesar@gasgas.com.mx")
    .split(",").map(s => s.trim()).filter(Boolean);
  if (!KEY || !A.length) { console.error("Sin SENDGRID_API_KEY: el aviso no sale por correo."); return false; }
  const texto = `REQUIERE ATENCIÓN\n${titulo}\n\n${cuerpo}\n\n` +
    `No se escribió nada en la base. Si era una semana nueva, los clientes siguen\n` +
    `recibiendo la anterior, marcada como vencida.\n\n` +
    `Página de la CNE: ${PAGINA_CNE}\nTablero: https://gasgas.com.mx/status`;
  try {
    const r = await fetch("https://api.sendgrid.com/v3/mail/send", {
      method: "POST",
      headers: { "Authorization": "Bearer " + KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        personalizations: [{ to: A.map(email => ({ email })) }],
        from: { email: DE, name: "GasGas · Avisos" },
        subject: "⚠️ Gas LP: " + titulo,
        content: [{ type: "text/plain", value: texto }],
        tracking_settings: { click_tracking: { enable: false, enable_text: false } }
      })
    });
    return r.status >= 200 && r.status < 300;
  } catch (e) { console.error("aviso:", e.message); return false; }
}

async function main() {
  const todas = process.argv.includes("--todas");
  const simulacro = process.argv.includes("--simulacro");
  const client = await pool.connect();
  const hechas = [];
  try {
    const html = await bajar(PAGINA_CNE, true);
    let enlaces = enlacesDelArticulo(html);
    if (!enlaces.length) throw new Error("La página de la CNE no trae ningún PDF de precios. ¿Cambió de formato?");
    if (!todas) enlaces = enlaces.slice(0, 1);
    console.log(`${enlaces.length} archivo(s) por revisar.`);

    for (const enlace of enlaces) {
      const semana = semanaDeNombre(enlace.nombre);
      if (!semana) { console.error(`  ✗ no se entendió la semana de "${enlace.nombre}"`); continue; }
      const etiqueta = `${semana.inicio} → ${semana.fin}`;

      const previas = await client.query(
        "select count(*)::int n from gas_lp_precios where semana_inicio = $1", [semana.inicio]);
      const yaEstaba = previas.rows[0].n >= LIMITES.filasMin;
      // Aunque la semana ya esté cargada se vuelve a leer el PDF y se compara
      // contra lo guardado. Cuesta unos segundos al día y es la única forma de
      // enterarse de que la CNE cambió el formato ANTES del sábado, que es
      // cuando hace falta que el lector funcione.
      if (yaEstaba) console.log(`  · ${etiqueta}: ya estaba (${previas.rows[0].n}); se revisa de todos modos`);

      const pdf = await bajar(enlace.url, false);
      const leido = await analizarPdf(pdf);
      validar(leido);
      const { resueltas, sin } = await resolverCvegeo(client, leido.filas);
      if (sin.length > LIMITES.sinCvegeoMax)
        throw new Error(`${etiqueta}: ${sin.length} plazas sin clave de municipio (ej. ${JSON.stringify(sin[0])})`);
      if (sin.length) console.log(`  ! ${etiqueta}: ${sin.length} plaza(s) sin clave, se omiten:`,
        sin.map(f => `${f.estado}/${f.municipio}`).join("; "));

      if (yaEstaba) {
        const cmp = await client.query(
          `select count(*)::int filas,
                  count(*) filter (where (cvegeo, precio_kg, precio_litro) in (
                      select * from unnest($2::text[], $3::numeric[], $4::numeric[]))) ::int iguales
             from gas_lp_precios where semana_inicio = $1`,
          [semana.inicio, resueltas.map(f => f.cvegeo),
           resueltas.map(f => f.kg), resueltas.map(f => f.litro)]);
        const { filas, iguales } = cmp.rows[0];
        const cuadra = filas === resueltas.length && iguales === filas;
        const veredicto = cuadra
          ? "el PDF y lo guardado coinciden"
          : `DISCREPANCIA: en la base ${filas}, en el PDF ${resueltas.length}, coinciden ${iguales}`;
        console.log(`  ${cuadra ? "✓" : "✗"} ${etiqueta}: lei ${leido.filas.length} plazas del PDF. ${veredicto}`);
        // Una diferencia aquí significa que lo que el cliente recibe ya no es lo
        // que publicó la CNE. No se corrige solo: hay que mirarlo.
        if (!cuadra) {
          await avisar("lo guardado no coincide con la publicacion",
            `Semana ${etiqueta}.\n${veredicto}\n\nNo se cambio nada en la base.`);
          process.exitCode = 1;
        }
        hechas.push({ semana: etiqueta, revision: veredicto });
        continue;
      }
      const r = await cargarSemana(client, semana, resueltas, simulacro);
      console.log(`  ✓ ${etiqueta}: ${JSON.stringify(r)}`);
      hechas.push({ semana: etiqueta, ...r });
    }
    console.log("Listo.", JSON.stringify(hechas));
  } catch (e) {
    console.error("FALLÓ:", e.message);
    await avisar("no se pudo cargar la semana", e.message);
    process.exitCode = 1;
  } finally {
    client.release();
    await pool.end();
  }
}

if (require.main === module) main();
module.exports = { enlacesDelArticulo, semanaDeNombre, analizarPdf, validar, LIMITES };
