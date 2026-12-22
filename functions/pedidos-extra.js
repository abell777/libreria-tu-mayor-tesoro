// Recordatorio de reseña y factura en PDF por correo.
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onDocumentUpdated } = require("firebase-functions/v2/firestore");

// Pega aquí tu enlace de reseñas de Google (Perfil de Empresa → «Pedir reseñas»).
// Mientras esté vacío, los correos no mencionan Google.
const RESENA_GOOGLE_URL = "";
// Datos del emisor. La dirección es opcional en la factura simplificada; nombre y NIF son obligatorios.
const EMISOR = {
  nombre: "Abel Martínez Barbu", comercial: "Librería tu mayor tesoro", nif: "21695846S",
  direccion: "", // calle, número, CP, Alicante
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
    const AZUL = "#12346b", CLARO = "#eaf3fd", ORO = "#d6a843", GRIS = "#66748c", TEXTO = "#1c2638";
    const envio = p.envio || {};
    const txt = (t, x, y, w, { f = "Helvetica", s = 10, c = TEXTO, a = "left" } = {}) =>
      doc.font(f).fontSize(s).fillColor(c).text(String(t), x, y, { width: w, align: a });

    doc.image(require("path").join(__dirname, "factura-logo.png"), 45, 32, { fit: [140, 115] });
    txt("Factura", 300, 45, 250, { f: "Times-Bold", s: 32, c: AZUL, a: "right" });
    txt("Factura simplificada " + numero + "\nFecha: " + fecha.toLocaleDateString("es-ES", { timeZone: "Europe/Madrid" }) +
      "\nPedido: " + p.numero + (p.metodoPago ? "\nPago: " + (p.metodoPago === "bizum" ? "Bizum" : "Tarjeta") : ""), 300, 88, 250, { a: "right" });
    doc.rect(45, 160, 505, 2.5).fill(ORO);

    txt("Emisor", 45, 178, 240, { f: "Times-Bold", s: 13, c: AZUL });
    txt([EMISOR.comercial, EMISOR.nombre, "NIF " + EMISOR.nif, EMISOR.direccion, EMISOR.email].filter(Boolean).join("\n"), 45, 196, 240);
    const finEmisor = doc.y;
    txt("Cliente", 310, 178, 240, { f: "Times-Bold", s: 13, c: AZUL });
    txt([envio.nombre || p.clienteNombre, envio.direccion, [envio.cp, envio.ciudad].filter(Boolean).join(" "), envio.pais, p.clienteEmail].filter(Boolean).join("\n"), 310, 196, 240);
    let y = Math.max(finEmisor, doc.y) + 22;

    const COLS = [[53, 250, "left"], [305, 40, "right"], [350, 65, "right"], [420, 45, "right"], [470, 72, "right"]];
    const fila = (v, yy, o = {}) => v.forEach((t, i) => txt(t, COLS[i][0], yy, COLS[i][1], { ...o, a: COLS[i][2] }));
    const cabecera = () => {
      doc.rect(45, y, 505, 22).fill(AZUL);
      fila(["Concepto", "Cant.", "Precio", "IVA", "Importe"], y + 7, { f: "Helvetica-Bold", c: "#ffffff" });
      y += 22;
    };
    const hueco = (alto) => {
      if (y + alto <= 770) return false;
      doc.addPage(); y = 45; return true;
    };
    cabecera();

    const lineas = (p.items || []).map((it) => ({ ...it, importe: it.precio * it.cantidad, iva: it.esExtra ? IVA_EXTRAS : IVA_LIBROS }));
    lineas.forEach((l, i) => {
      const det = l.formato || "";
      const h1 = doc.font("Helvetica").fontSize(10).heightOfString(String(l.titulo || ""), { width: 250 });
      const h2 = det ? doc.fontSize(8.5).heightOfString(det, { width: 250 }) : 0;
      const alto = h1 + h2 + 14;
      if (hueco(alto)) cabecera();
      if (i % 2) doc.rect(45, y, 505, alto).fill(CLARO);
      fila([l.titulo || "", l.cantidad, eur(l.precio), l.iva + " %", eur(l.importe)], y + 7);
      if (det) txt(det, 53, y + 7 + h1, 250, { s: 8.5, c: GRIS });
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

    const col = (a, b, c, yy, f) => [[a, 53, 45], [b, 100, 90], [c, 195, 70]].forEach(([t, x, w], i) => txt(t, x, yy, w, { f, a: i ? "right" : "left" }));
    doc.rect(45, y - 4, 228, 20).fill(CLARO);
    col("IVA", "Base imponible", "Cuota", y + 2, "Helvetica-Bold");
    tipos.forEach((t, i) => {
      const base = Math.round(porTipo[t] / (1 + t / 100));
      col(t + " %", eur(base / 100), eur((porTipo[t] - base) / 100), y + 23 + i * 17);
    });

    txt("Precios con IVA incluido. Gracias por tu compra.\nlibreriatumayortesoro.com", 45, 790, 505, { s: 9, c: GRIS, a: "center" });
    doc.end();
  });
}

function crearExports({ db, FieldValue, crearTransporterGmail, escapeHtml, SITE_URL, GMAIL_USER, GMAIL_APP_PASSWORD, OPCIONES_LLAMADA }) {
  const secrets = [GMAIL_USER, GMAIL_APP_PASSWORD];
  const remitente = () => '"Librería tu mayor tesoro" <' + GMAIL_USER.value().trim() + ">";
  const hola = (p) => "<p>Hola" + (p.clienteNombre ? ", " + escapeHtml(p.clienteNombre) : "") + ":</p>";

  // Numeración correlativa por año. El número se guarda en el pedido, así
  // que un reintento nunca gasta uno nuevo.
  async function numerarFactura(ref) {
    return db.runTransaction(async (tx) => {
      const p = (await tx.get(ref)).data();
      if (p.facturaNumero) return p.facturaNumero;
      const anio = new Date().getFullYear();
      const cont = db.collection("contadores").doc("facturas-" + anio);
      const n = (((await tx.get(cont)).data() || {}).ultimo || 0) + 1;
      const numero = "F" + anio + "-" + String(n).padStart(4, "0");
      tx.set(cont, { ultimo: n });
      tx.update(ref, { facturaNumero: numero, facturaFecha: FieldValue.serverTimestamp() });
      return numero;
    });
  }

  const facturaAlPagar = onDocumentUpdated({ document: "pedidos/{pedidoId}", secrets }, async (event) => {
    const antes = event.data.before.data();
    const p = event.data.after.data();
    if (!p.pagado || antes.pagado || p.facturaEnviadaEn || !p.clienteEmail) return;
    const numero = await numerarFactura(event.data.after.ref);
    const pdf = await pdfFactura(p, numero, new Date());
    await crearTransporterGmail().sendMail({
      from: remitente(), to: p.clienteEmail, bcc: EMISOR.email,
      subject: "Factura " + numero + " de tu pedido " + p.numero,
      html: hola(p) + "<p>Te adjuntamos la factura de tu pedido <strong>" + escapeHtml(p.numero) + "</strong>. Gracias por confiar en nosotros.</p>" + boton(SITE_URL + "/cuenta.html#pedidos", "Ver mi pedido"),
      attachments: [{ filename: "Factura-" + numero + ".pdf", content: pdf }],
    });
    await event.data.after.ref.update({ facturaEnviadaEn: FieldValue.serverTimestamp() });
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
    if (!p.facturaNumero) throw new HttpsError("failed-precondition", "La factura todavía no está disponible.");
    const fecha = p.facturaFecha ? p.facturaFecha.toDate() : new Date();
    const pdf = await pdfFactura(p, p.facturaNumero, fecha);
    return { nombre: "Factura-" + p.facturaNumero + ".pdf", pdf: pdf.toString("base64") };
  });
  return { facturaAlPagar, recordatorioResena, descargarFactura };
}

module.exports = { parrafoGoogle, crearExports, pdfFactura };
