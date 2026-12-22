// Recordatorio de reseña y factura en PDF por correo.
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
    const doc = new PDFDocument({ size: "A4", margin: 50 });
    const partes = [];
    doc.on("data", (d) => partes.push(d));
    doc.on("end", () => resolve(Buffer.concat(partes)));
    doc.on("error", reject);
    const envio = p.envio || {};
    doc.font("Helvetica-Bold").fontSize(18).text(EMISOR.comercial);
    doc.font("Helvetica").fontSize(10).text(EMISOR.nombre + " · NIF " + EMISOR.nif);
    if (EMISOR.direccion) doc.text(EMISOR.direccion);
    doc.text(EMISOR.email);
    doc.moveDown().font("Helvetica-Bold").fontSize(13).text("Factura simplificada " + numero);
    doc.font("Helvetica").fontSize(10).text("Fecha: " + fecha.toLocaleDateString("es-ES", { timeZone: "Europe/Madrid" })).text("Pedido: " + p.numero);
    doc.moveDown().text("Cliente: " + (envio.nombre || p.clienteNombre || ""));
    doc.text([envio.direccion, envio.cp, envio.ciudad, envio.pais].filter(Boolean).join(", "));
    doc.moveDown();
    const lineas = (p.items || []).map((it) => ({ t: it.cantidad + " × " + it.titulo, importe: it.precio * it.cantidad, iva: it.esExtra ? IVA_EXTRAS : IVA_LIBROS }));
    const descuento = (p.descuento || 0) + (p.descuentoCantidad || 0);
    const bruto = lineas.reduce((a, l) => a + l.importe, 0);
    const porTipo = {};
    lineas.forEach((l) => {
      doc.text(l.t + "  (IVA " + l.iva + " %)   " + eur(l.importe));
      porTipo[l.iva] = (porTipo[l.iva] || 0) + l.importe - (bruto ? descuento * l.importe / bruto : 0);
    });
    if (descuento) doc.text("Descuento   -" + eur(descuento));
    if (p.gastosEnvio) {
      doc.text("Envío   " + eur(p.gastosEnvio));
      porTipo[IVA_LIBROS] = (porTipo[IVA_LIBROS] || 0) + p.gastosEnvio;
    }
    doc.moveDown();
    Object.keys(porTipo).forEach((tipo) => {
      const base = porTipo[tipo] / (1 + tipo / 100);
      doc.text("Base " + eur(base) + " · IVA " + tipo + " %: " + eur(porTipo[tipo] - base));
    });
    doc.moveDown().font("Helvetica-Bold").fontSize(13).text("Total (IVA incluido): " + eur(p.total));
    doc.end();
  });
}

function crearExports({ db, FieldValue, crearTransporterGmail, escapeHtml, SITE_URL, GMAIL_USER, GMAIL_APP_PASSWORD }) {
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
  return { facturaAlPagar, recordatorioResena };
}

module.exports = { parrafoGoogle, crearExports, pdfFactura };
