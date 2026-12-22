// Recordatorio de reseña y factura en PDF por correo.
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onDocumentUpdated } = require("firebase-functions/v2/firestore");
const path = require("path");
const ShippingRates = require("./shipping-rates");

// Pega aquí tu enlace de reseñas de Google (Perfil de Empresa → «Pedir reseñas»).
// Mientras esté vacío, los correos no mencionan Google.
const RESENA_GOOGLE_URL = "";
// Datos del emisor. Rellena la dirección: saldrá en la factura.
const EMISOR = {
  nombre: "Abel Martínez Barbu", comercial: "Librería tu mayor tesoro", nif: "21695846S",
  direccion: "", // calle, número, CP y ciudad
  email: "libreriamayortesoro@gmail.com",
};
const IVA_LIBROS = 4; // libros y su envío
const IVA_EXTRAS = 21; // extras de regalo

function parrafoGoogle() {
  return RESENA_GOOGLE_URL
    ? '<p>Si te apetece, tu opinión en Google también ayuda a que otras personas nos conozcan: <a href="' + RESENA_GOOGLE_URL + '">escribir reseña en Google</a>.</p>'
    : "";
}

const boton = (url, texto) => '<p style="text-align:center;margin:26px 0"><a href="' + url + '" style="background:#20304f;color:#f6efe2;padding:12px 26px;border-radius:6px;text-decoration:none;font-weight:bold">' + texto + "</a></p>";

const eur = (n) => Number(n || 0).toFixed(2).replace(".", ",") + " €";

function pdfFactura(p, numero, fecha) {
  const PDFDocument = require("pdfkit");
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 0 });
    const partes = [];
    doc.on("data", (d) => partes.push(d));
    doc.on("end", () => resolve(Buffer.concat(partes)));
    doc.on("error", reject);
    doc.registerFont("Normal", path.join(__dirname, "fonts", "DejaVuSans.ttf"));
    doc.registerFont("Negrita", path.join(__dirname, "fonts", "DejaVuSans-Bold.ttf"));
    const AZUL = "#12346b", CLARO = "#eaf3fd", ORO = "#d6a843", GRIS = "#66748c", TEXTO = "#1c2638";
    const envio = p.envio || {};
    const txt = (t, x, y, w, { f = "Normal", s = 9.5, c = TEXTO, a = "left" } = {}) =>
      doc.font(f).fontSize(s).fillColor(c).text(String(t), x, y, { width: w, align: a });

    try {
      doc.image(path.join(__dirname, "factura-logo.png"), 45, 32, { fit: [140, 115] });
    } catch (e) { console.error("Factura sin logo:", e.message); } // nunca bloquea la factura
    const dia = (d) => d.toLocaleDateString("es-ES", { timeZone: "Europe/Madrid" });
    const venta = p.pagoConfirmadoEn || p.confirmadoPorAdminEn || p.createdAt;
    const fechaVenta = venta && venta.toDate ? venta.toDate() : null;

    txt("Factura", 300, 45, 250, { f: "Times-Bold", s: 32, c: AZUL, a: "right" });
    txt("Factura simplificada " + numero + "\nFecha: " + fecha.toLocaleDateString("es-ES", { timeZone: "Europe/Madrid" }) +
      // Si la venta fue otro día, la factura debe indicar también esa fecha.
      (fechaVenta && dia(fechaVenta) !== dia(fecha) ? "\nFecha de venta: " + dia(fechaVenta) : "") +
      "\nPedido: " + p.numero + (p.metodoPago ? "\nPago: " + (p.metodoPago === "bizum" ? "Bizum" : "Tarjeta") : ""), 300, 88, 250, { a: "right" });
    doc.rect(45, 160, 505, 2.5).fill(ORO);

    txt("Emisor", 45, 178, 240, { f: "Times-Bold", s: 13, c: AZUL });
    txt([EMISOR.comercial, EMISOR.nombre, "NIF " + EMISOR.nif, EMISOR.direccion, EMISOR.email].filter(Boolean).join("\n"), 45, 196, 240);
    const finEmisor = doc.y;
    txt("Cliente", 310, 178, 240, { f: "Times-Bold", s: 13, c: AZUL });
    txt([envio.nombre || p.clienteNombre, envio.direccion, [envio.cp, envio.ciudad].filter(Boolean).join(" "), (ShippingRates.PAISES[envio.pais] || {}).nombre || envio.pais, p.clienteEmail].filter(Boolean).join("\n"), 310, 196, 240);
    let y = Math.max(finEmisor, doc.y) + 22;

    const COLS = [[53, 290, "left"], [350, 40, "right"], [395, 70, "right"], [470, 72, "right"]];
    const fila = (v, yy, o = {}) => v.forEach((t, i) => txt(t, COLS[i][0], yy, COLS[i][1], { ...o, a: COLS[i][2] }));
    const cabecera = () => {
      doc.rect(45, y, 505, 22).fill(AZUL);
      fila(["Concepto", "Cant.", "Precio", "Importe"], y + 7, { f: "Negrita", c: "#ffffff" });
      y += 22;
    };
    const hueco = (alto) => {
      if (y + alto <= 770) return false;
      doc.addPage(); y = 45; return true;
    };
    cabecera();

    const lineas = (p.items || []).map((it) => ({ ...it, importe: it.precio * it.cantidad, iva: it.esExtra ? IVA_EXTRAS : IVA_LIBROS }));
    const mixto = new Set(lineas.map((l) => l.iva)).size > 1;
    lineas.forEach((l, i) => {
      // El tipo de cada línea solo se indica si la factura mezcla dos tipos.
      const det = [l.formato, mixto ? "IVA " + l.iva + " %" : ""].filter(Boolean).join(" · ");
      const h1 = doc.font("Normal").fontSize(9.5).heightOfString(String(l.titulo || ""), { width: 290 });
      const h2 = det ? doc.fontSize(8.5).heightOfString(det, { width: 290 }) : 0;
      const alto = h1 + h2 + 14;
      if (hueco(alto)) cabecera();
      if (i % 2) doc.rect(45, y, 505, alto).fill(CLARO);
      fila([l.titulo || "", l.cantidad, eur(l.precio), eur(l.importe)], y + 7);
      if (det) txt(det, 53, y + 7 + h1, 290, { s: 8.5, c: GRIS });
      y += alto;
      doc.rect(45, y, 505, 0.5).fill("#dbe4f1");
    });

    // Importes en céntimos; el desglose de IVA siempre suma exactamente el total cobrado.
    const descuento = (p.descuento || 0) + (p.descuentoCantidad || 0);
    const bruto = lineas.reduce((a, l) => a + l.importe, 0);
    const porTipo = {};
    lineas.forEach((l) => {
      porTipo[l.iva] = (porTipo[l.iva] || 0) + Math.round((l.importe - (bruto ? descuento * l.importe / bruto : 0)) * 100);
    });
    if (p.gastosEnvio) porTipo[IVA_LIBROS] = (porTipo[IVA_LIBROS] || 0) + Math.round(p.gastosEnvio * 100);
    const tipos = Object.keys(porTipo);
    const resto = Math.round(p.total * 100) - tipos.reduce((a, t) => a + porTipo[t], 0);
    if (tipos.length) porTipo[tipos[0]] += resto;

    hueco(130); y += 18;
    let yt = y;
    const total = (a, b) => { txt(a, 350, yt, 100); txt(b, 450, yt, 92, { a: "right" }); yt += 17; };
    total("Subtotal", eur(bruto));
    if (descuento) total("Descuento", "-" + eur(descuento));
    total("Envío", p.gastosEnvio ? eur(p.gastosEnvio) : "Gratis");
    doc.rect(342, yt + 2, 208, 32).fill(AZUL);
    doc.rect(342, yt + 34, 208, 2.5).fill(ORO);
    txt("Total", 350, yt + 11, 90, { f: "Times-Bold", s: 16, c: "#ffffff" });
    txt(eur(p.total), 420, yt + 11, 122, { f: "Times-Bold", s: 16, c: "#ffffff", a: "right" });

    // IVA: con un solo tipo basta indicarlo; con dos, la ley pide la base de cada uno.
    const notaIva = tipos.length > 1
      ? "IVA incluido\n" + tipos.map((t) => t + " % sobre una base de " + eur(Math.round(porTipo[t] / (1 + t / 100)) / 100)).join("\n")
      : "IVA incluido (" + (tipos[0] || IVA_LIBROS) + " %)";
    txt(notaIva, 45, y, 280, { s: 9, c: GRIS });

    txt("Gracias por tu compra.\nlibreriatumayortesoro.com", 45, 790, 505, { s: 9, c: GRIS, a: "center" });
    doc.end();
  });
}

function crearExports({ db, FieldValue, crearTransporterGmail, escapeHtml, SITE_URL, GMAIL_USER, GMAIL_APP_PASSWORD, OPCIONES_LLAMADA }) {
  const secrets = [GMAIL_USER, GMAIL_APP_PASSWORD];
  const remitente = () => '"Librería tu mayor tesoro" <' + GMAIL_USER.value().trim() + ">";
  const hola = (p) => "<p>Hola" + (p.clienteNombre ? ", " + escapeHtml(p.clienteNombre) : "") + ":</p>";

  // Asigna el número de factura (correlativo por año) y, si se va a enviar,
  // "reserva" el envío para que nunca salgan dos correos a la vez. Devuelve
  // null si no toca hacer nada.
  async function prepararFactura(ref, paraEnviar) {
    return db.runTransaction(async (tx) => {
      const p = (await tx.get(ref)).data();
      if (!p) return null;
      if (paraEnviar) {
        if (!p.pagado || p.reembolsado || p.facturaEnviadaEn) return null;
        if (p.facturaReclamadaEn && Date.now() - p.facturaReclamadaEn.toMillis() < 10 * 60 * 1000) return null;
      }
      const cambios = paraEnviar ? { facturaReclamadaEn: new Date() } : {};
      let numero = p.facturaNumero;
      let fecha = p.facturaFecha ? p.facturaFecha.toDate() : null;
      if (!numero) {
        if (!p.pagado) return null;
        fecha = new Date();
        const anio = fecha.toLocaleDateString("en-CA", { timeZone: "Europe/Madrid" }).slice(0, 4);
        const cont = db.collection("contadores").doc("facturas-" + anio);
        const n = (((await tx.get(cont)).data() || {}).ultimo || 0) + 1;
        numero = "F" + anio + "-" + String(n).padStart(4, "0");
        tx.set(cont, { ultimo: n });
        Object.assign(cambios, { facturaNumero: numero, facturaFecha: fecha });
      }
      if (Object.keys(cambios).length) tx.update(ref, cambios);
      return { pedido: p, numero, fecha: fecha || new Date() };
    });
  }

  async function enviarFactura(ref) {
    const datos = await prepararFactura(ref, true);
    if (!datos) return;
    const { pedido: p, numero, fecha } = datos;
    try {
      const pdf = await pdfFactura(p, numero, fecha);
      await crearTransporterGmail().sendMail({
        from: remitente(),
        // Sin correo del cliente, la factura llega igualmente a la tienda.
        to: p.clienteEmail || EMISOR.email,
        bcc: p.clienteEmail ? EMISOR.email : undefined,
        subject: "Factura " + numero + " de tu pedido " + p.numero,
        html: hola(p) + "<p>Te adjuntamos la factura de tu pedido <strong>" + escapeHtml(p.numero) + "</strong>. Gracias por confiar en nosotros.</p>" + boton(SITE_URL + "/cuenta.html#pedidos", "Ver mi pedido"),
        attachments: [{ filename: "Factura-" + numero + ".pdf", content: pdf }],
      });
    } catch (e) {
      await ref.update({ facturaReclamadaEn: FieldValue.delete() }).catch(() => {});
      throw e;
    }
    await ref.update({ facturaEnviadaEn: FieldValue.serverTimestamp() });
  }

  const facturaAlPagar = onDocumentUpdated({ document: "pedidos/{pedidoId}", secrets }, async (event) => {
    if (!event.data.after.data().pagado || event.data.before.data().pagado) return;
    await enviarFactura(event.data.after.ref);
  });

  // Red de seguridad: si el envío falló (Gmail caído, error puntual...), se
  // reintenta cada 30 minutos con los pedidos pagados en los últimos 7 días.
  const reintentarFacturas = onSchedule({ schedule: "every 30 minutes", timeZone: "Europe/Madrid", secrets }, async () => {
    const desde = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    for (const campo of ["pagoConfirmadoEn", "confirmadoPorAdminEn"]) { // tarjeta y Bizum
      const snap = await db.collection("pedidos").where(campo, ">=", desde).get();
      for (const d of snap.docs) {
        const p = d.data();
        if (!p.pagado || p.facturaEnviadaEn) continue;
        try {
          await enviarFactura(d.ref);
        } catch (e) { console.error("reintentarFacturas", p.numero, e); }
      }
    }
  });

  // Un solo recordatorio, a los 5 días de la entrega, si no ha opinado.
  const recordatorioResena = onSchedule({ schedule: "every day 11:00", timeZone: "Europe/Madrid", secrets }, async () => {
    const dia = 24 * 60 * 60 * 1000;
    const snap = await db.collection("pedidos")
      .where("avisoEntregadoEn", ">=", new Date(Date.now() - 20 * dia))
      .where("avisoEntregadoEn", "<=", new Date(Date.now() - 5 * dia)).get();
    const transporter = crearTransporterGmail();
    for (const d of snap.docs) {
      const p = d.data();
      if (p.estado !== "entregado" || p.recordatorioResenaEn || !p.clienteEmail) continue;
      const opinadas = await db.collection("resenas").where("uid", "==", p.uid).limit(1).get();
      if (!opinadas.empty) continue;
      try {
        await transporter.sendMail({
          from: remitente(), to: p.clienteEmail,
          subject: "¿Qué tal tu pedido " + p.numero + "?",
          html: hola(p) + "<p>Hace unos días recibiste tu pedido. Cuando tengas un momento, nos gustaría saber qué te ha parecido. Se tarda un minuto y ayuda mucho a otros lectores.</p>" +
            boton(SITE_URL + "/cuenta.html#pedidos", "Dejar mi opinión en la web") + parrafoGoogle() +
            "<p>Si hubo algún problema, responde a este correo y lo resolvemos.</p>",
        });
        await d.ref.update({ recordatorioResenaEn: FieldValue.serverTimestamp() });
      } catch (e) { console.error("recordatorioResena", p.numero, e); }
    }
  });
  // El cliente (o el admin) descarga su factura desde la web.
  const descargarFactura = onCall(OPCIONES_LLAMADA, async (request) => {
    const uid = request.auth && request.auth.uid;
    const id = request.data && request.data.pedidoId;
    if (!uid) throw new HttpsError("unauthenticated", "Inicia sesión para descargar la factura.");
    if (!id || typeof id !== "string") throw new HttpsError("invalid-argument", "Falta el pedido.");
    const p = (await db.collection("pedidos").doc(id).get()).data();
    const admin = ["EPkK3ItKBRhA5bNeqs9PKbM0svB3", "RnQM0DI9orPiC66aB1ScrtyBYtA2"].includes(uid);
    if (!p || (p.uid !== uid && !admin)) throw new HttpsError("not-found", "Ese pedido no existe.");
    const datos = await prepararFactura(db.collection("pedidos").doc(id), false);
    if (!datos) throw new HttpsError("failed-precondition", "La factura estará disponible cuando se confirme el pago.");
    const pdf = await pdfFactura(datos.pedido, datos.numero, datos.fecha);
    return { nombre: "Factura-" + datos.numero + ".pdf", pdf: pdf.toString("base64") };
  });
  return { facturaAlPagar, reintentarFacturas, recordatorioResena, descargarFactura };
}

module.exports = { parrafoGoogle, crearExports, pdfFactura };
