// Revisión de stock en las tiendas proveedoras.
// Regla de oro: solo se vende si la tienda confirma que hay. Ante la duda, no.
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onCall, HttpsError } = require("firebase-functions/v2/https");

const HORA = 3600e3, VALIDEZ = 12 * HORA;
const D = "disponible", A = "agotado", X = "desconocido";

const texto = (h) => h.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
// Solo la ficha principal: los "productos relacionados" también dicen "Sin stock".
function ficha(html, fin) {
  const i = html.search(/<h1[\s>]/i), j = html.search(fin);
  return i >= 0 && j > i ? html.slice(i, j) : null;
}

const TIENDAS = {
  "mitiendaevangelica.com": (html, u) => {
    const f = ficha(html, /Otros t(í|&iacute;)tulos del autor|Opiniones de clientes/i);
    if (!f) return X;
    if (/sin stock/i.test(texto(f))) return A;
    return f.includes("/comprar/" + u.pathname.split("/").pop()) ? D : X;
  },
  "libreriacristianaelrenuevo.es": (html) => {
    const f = ficha(html, /Art(í|&iacute;)culos relacionados|Otros libros del autor|tabsinopsis"[\s>]/i);
    if (!f) return X;
    const t = texto(f);
    if (/sin stock|bajo pedido|agotado|descatalogado/i.test(t)) return A;
    return /\ben stock\b/i.test(t) ? D : X;
  },
  "casacristiana.com": (html) => {
    const m = html.match(/<meta[^>]+product:availability["'][^>]+content=["']([^"']+)/i);
    const v = m ? m[1].toLowerCase().replace(/[\s_-]/g, "") : "";
    return v === "instock" ? D : v === "outofstock" ? A : X;
  },
  "todobiblia.com": (html) => {
    const f = ficha(html, /Productos relacionados/i);
    if (!f) return X;
    if (/no disponible|agotado/i.test(texto(f))) return A;
    return f.includes("product-addtocart-button") ? D : X;
  },
  "troa.es": (html) => {
    const f = ficha(html, /Otros libros del autor|Art(í|&iacute;)culos relacionados/i);
    if (!f) return X;
    const t = texto(f);
    if (/no disponible|sin stock|agotado|descatalogado/i.test(t)) return A;
    return /\bdisponible\b\s*Entrega estimada/i.test(t) ? D : X;
  },
  "librerialabuenasemilla.es": (html) => {
    const tag = (html.match(/<div[^>]*(id=["']product-\d+["']|data-elementor-type=["']product["'])[^>]*>/i) || [""])[0];
    if (/\b(outofstock|onbackorder)\b/.test(tag)) return A;
    if (/product-type-variable/.test(tag)) return X; // varias opciones: no sabemos cuál hay
    return /\binstock\b/.test(tag) ? D : X;
  },
  "vidalibros.es": null, // Shopify: se consulta su ficha en formato de datos
};

async function descargar(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(12000), headers: { "User-Agent": "Mozilla/5.0 (revisor de stock LibreriaTuMayorTesoro)", "Cache-Control": "no-cache" } });
  if (r.status === 404 || r.status === 410) return null;
  if (!r.ok) throw new Error("HTTP " + r.status);
  return r.text();
}

async function comprobar(url, bajar = descargar) {
  try {
    const u = new URL(url), host = u.hostname.replace(/^www\./, "");
    if (u.protocol !== "https:" || !Object.hasOwn(TIENDAS, host)) return X;
    if (host === "vidalibros.es") {
      const m = u.pathname.match(/\/products\/([^/]+)/);
      if (!m) return X;
      const j = await bajar(u.origin + "/products/" + m[1] + ".js");
      if (j === null) return A;
      const p = JSON.parse(j), id = u.searchParams.get("variant");
      const ok = id ? p.variants.find((v) => String(v.id) === id)?.available : p.available;
      return ok === true ? D : ok === false ? A : X;
    }
    const html = await bajar(u.href);
    return html === null ? A : TIENDAS[host](html, u);
  } catch (e) {
    return X;
  }
}

// ¿Se puede vender? Un fallo puntual respeta una confirmación reciente (máx. 12 h).
function decidir(antes, estado, ahora) {
  const confirmado = estado === D ? ahora : estado === A ? 0 : (antes.confirmado || 0);
  return { estado, confirmado, revisado: ahora, vendible: ahora - confirmado < VALIDEZ };
}

async function revisar(db, id, datos) {
  const nuevo = decidir(datos, await comprobar(datos.url), Date.now());
  await db.collection("proveedores").doc(id).set(nuevo, { merge: true });
  await db.collection("stock_publico").doc(id).set({ agotado: !nuevo.vendible, revisado: nuevo.revisado });
  return nuevo;
}

function crearExports({ db, crearTransporterGmail, GMAIL_USER, GMAIL_APP_PASSWORD, OPCIONES_LLAMADA, ADMIN_UIDS }) {
  async function revisarTodo() {
    const avisos = [];
    for (const doc of (await db.collection("proveedores").get()).docs) {
      const antes = doc.data();
      if (!antes.url) { await db.collection("stock_publico").doc(doc.id).delete(); continue; }
      const n = await revisar(db, doc.id, antes);
      if (n.vendible !== antes.vendible || (n.estado === X && antes.estado !== X)) {
        avisos.push(`${doc.id}: ${n.estado} -> ${n.vendible ? "A LA VENTA" : "VENTA PAUSADA"}\n${antes.url}`);
      }
    }
    if (avisos.length) {
      await crearTransporterGmail().sendMail({ from: GMAIL_USER.value(), to: GMAIL_USER.value(), subject: `Stock: ${avisos.length} cambio(s)`, text: avisos.join("\n\n") });
    }
  }
  const secrets = [GMAIL_USER, GMAIL_APP_PASSWORD];
  return {
    revisarStock: onSchedule({ schedule: "every 3 hours", timeZone: "Europe/Madrid", timeoutSeconds: 540, secrets }, revisarTodo),
    revisarStockAhora: onCall({ ...OPCIONES_LLAMADA, timeoutSeconds: 540, secrets }, async (req) => {
      if (!req.auth || !ADMIN_UIDS.includes(req.auth.uid)) throw new HttpsError("permission-denied", "Solo administración.");
      await revisarTodo();
      return { ok: true };
    }),
  };
}

// Se llama al crear el pedido: vuelve a mirar la tienda en ese momento.
async function hayStock(db, id) {
  const doc = await db.collection("proveedores").doc(String(id)).get();
  if (!doc.exists || !doc.data().url) return true; // sin proveedor apuntado: como hasta ahora
  return (await revisar(db, doc.id, doc.data())).vendible;
}

module.exports = { comprobar, decidir, crearExports, hayStock };

// Prueba manual:  node stock.js URL1 URL2 ...
if (require.main === module) {
  (async () => { for (const u of process.argv.slice(2)) console.log(await comprobar(u), u); })();
}
