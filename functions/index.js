// ==========================================================================
// Cloud Functions — Librería tu mayor tesoro
//
// "crearPedido" es la ÚNICA forma de crear un pedido a partir de ahora.
// El cliente (js/pages/checkout.js) ya no escribe directamente en Firestore:
// solo manda el id y la cantidad de cada libro, y esta función recalcula
// el precio real desde el catálogo de aquí abajo. Así da igual lo que
// alguien manipule en la consola del navegador — el importe que se
// guarda y el que se cobra son siempre el real.
//
// 👉 IMPORTANTE: si añades, quitas o cambias el precio de un libro en
// js/data/books-data.js, actualiza también el objeto CATALOGO de aquí abajo.
// Son dos copias de la misma información a propósito (una para pintar la
// tienda rápido sin depender de la red, otra para que el servidor pueda
// confiar en sí mismo). Si algún día te cansas de mantener las dos, se
// puede mover el catálogo entero a Firestore — dímelo y lo hacemos.
// ==========================================================================
const { onCall, onRequest, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onDocumentCreated, onDocumentDeleted, onDocumentUpdated } = require("firebase-functions/v2/firestore");
const { setGlobalOptions } = require("firebase-functions/v2");
const { defineSecret } = require("firebase-functions/params");
// firebase-admin v14 ya NO trae la API "con espacios de nombres" (la de
// toda la vida, con un solo require de "firebase-admin"): ahora hay que
// importar cada servicio por separado. Con v14, el arranque anterior
// fallaba al desplegar con "TypeError: ... is not a function".
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { getAuth } = require("firebase-admin/auth");
const { hasEWPrintOptions, resolverImpresion } = require("./ew-pricing");
const ShippingRates = require("./shipping-rates");
const stock = require("./stock");

initializeApp();
const db = getFirestore();

setGlobalOptions({ region: "us-central1", maxInstances: 10 });

// ==========================================================================
// APP CHECK — el interruptor que frena a bots y scripts
// --------------------------------------------------------------------------
// La web ya envía el «sello» de App Check (js/core/auth.js + APPCHECK_SITE_KEY).
// Con EXIGIR_APPCHECK = true, TODAS las funciones que llama la web
// (crearPedido, validarPromo, pagos, seguimiento, códigos de verificación…)
// rechazan cualquier petición que no venga de tu web real: un script que las
// llame directamente (spam de pedidos, fuerza bruta de códigos…) ya no pasa.
//
// CÓMO ACTIVARLO SIN BLOQUEAR CLIENTES:
//   1. Firebase Console → App Check → mira «Cloud Functions»: la columna
//      «Verificadas» debe ser ~100 % durante 1-2 días de tráfico real.
//   2. Entonces pon  EXIGIR_APPCHECK = true  y haz  firebase deploy --only functions.
//   3. Haz un pedido de prueba. Si algo fallara, vuelve a false y despliega.
// ==========================================================================
const EXIGIR_APPCHECK = false;
const OPCIONES_LLAMADA = { enforceAppCheck: EXIGIR_APPCHECK };

// URL pública del sitio (se usa aquí y también más abajo en "productoMeta").
const SITE_URL = "https://libreriatumayortesoro.com";

// Claves de Stripe: NUNCA se escriben aquí. Se guardan de forma cifrada con
// "firebase functions:secrets:set STRIPE_SECRET_KEY" (y STRIPE_WEBHOOK_SECRET),
// y solo se leen dentro de la función en el momento de usarlas.
const STRIPE_SECRET_KEY = defineSecret("STRIPE_SECRET_KEY");
const STRIPE_WEBHOOK_SECRET = defineSecret("STRIPE_WEBHOOK_SECRET");

// Credenciales de Gmail para el correo de "carrito abandonado" (más abajo).
// Igual que las de Stripe, NUNCA se escriben aquí, solo se leen en el
// momento de usarlas:
//   firebase functions:secrets:set GMAIL_USER
//   firebase functions:secrets:set GMAIL_APP_PASSWORD
// GMAIL_USER es la dirección de Gmail que envía el correo (puede ser
// libreriamayortesoro@gmail.com); GMAIL_APP_PASSWORD es una "contraseña de
// aplicación" de 16 caracteres que genera Google — NUNCA la contraseña
// normal de la cuenta (ver el mensaje que te doy con los pasos exactos).
const GMAIL_USER = defineSecret("GMAIL_USER");
const GMAIL_APP_PASSWORD = defineSecret("GMAIL_APP_PASSWORD");

// ---- Extras de regalo ("Regala con propósito") -------------------------
// Copia de servidor de js/core/gift-options.js. SI CAMBIAS UN PRECIO ALLÍ,
// cámbialo también aquí: esta tabla es la que se cobra de verdad.
//   precio  → euros
//   porUnidad → true: se cobra por ejemplar del libro; false: una sola vez
//   texto   → true: el cliente escribe algo (dedicatoria, nombre…)
const EXTRAS_REGALO = {
  envoltorio: { titulo: "Envoltorio de regalo", precio: 3.5, porUnidad: true },
  dedicatoria: { titulo: "Tarjeta con dedicatoria", precio: 0, porUnidad: false, texto: true, maxTexto: 300 },
  exlibris: { titulo: "Exlibris personalizado", precio: 2.9, porUnidad: true, texto: true, maxTexto: 60 },
  funda: { titulo: "Funda de tela para el libro", precio: 9.9, porUnidad: true },
};

// Convierte el "regalo" que manda el navegador en líneas de pedido ya
// validadas y valoradas con la tabla de arriba. Todo lo que no esté en la
// tabla se ignora, y los textos se recortan a su longitud máxima.
function lineasDeRegalo(regalo, cantidadLibro, tituloLibro) {
  if (!regalo || typeof regalo !== "object") return [];
  const lineas = [];
  for (const slug of Object.keys(EXTRAS_REGALO)) {
    const extra = EXTRAS_REGALO[slug];
    const valor = regalo[slug];
    let texto = "";
    if (extra.texto) {
      if (typeof valor !== "string" || !valor.trim()) continue;
      texto = valor.trim().slice(0, extra.maxTexto);
    } else if (!valor) {
      continue;
    }
    const unidades = extra.porUnidad ? cantidadLibro : 1;
    lineas.push({
      id: "extra-" + slug,
      titulo: extra.titulo,
      formato: "Para «" + tituloLibro + "»" + (texto ? ": " + texto : ""),
      precio: extra.precio,
      cantidad: unidades,
      envioGratis: true,
      esExtra: true,
    });
  }
  return lineas;
}

// ---- Portadas válidas (deben coincidir con COVER_STYLES de js/data/books-data.js) ----
// Algunos libros existen con dos diseños de cubierta (el mismo libro, el
// mismo precio). El navegador puede decir cuál quiere el cliente, pero solo
// se acepta si está en esta lista: así nadie puede colar texto arbitrario
// en el pedido.
const PORTADAS_VALIDAS = {
  ilustrada: "Portada ilustrada",
  tipografica: "Portada tipográfica",
  "tipografica-clara": "Portada tipográfica clara",
  "tipografica-oscura": "Portada tipográfica oscura",
  clasica: "Portada clásica",
  fotografica: "Portada fotográfica (cordero)",
};

// ---- Catálogo oficial (debe coincidir con js/data/books-data.js) ----
// Incluye también description/cover/category/author porque "productoMeta"
// (más abajo) los necesita para escribir los metadatos de cada ficha de
// producto ANTES de que llegue al navegador — así WhatsApp, Facebook y
// Twitter muestran el título, la portada y el resumen reales del libro al
// compartir un enlace, en vez de los genéricos de la home.
// Títulos que NO se venden directamente en la tienda por ahora. Aunque sigan
// en el CATALOGO de abajo (por si se reactivan), el servidor no acepta pedidos
// de ellos: así un carrito antiguo o una petición manual tampoco los compra.
const NO_DISPONIBLES = new Set([
  "a-fin-de-conocerle",
  "alza-tus-ojos",
  "cada-dia-con-dios",
  "cartas-a-jovenes-enamorados",
  "coleccion-kress",
  "coleccion-las-bellas-historias-de-la-biblia",
  "conduccion-del-nino",
  "conflicto-y-valor",
  "consejos-para-la-iglesia",
  "consejos-sobre-la-mayordomia-cristiana",
  "consejos-sobre-la-obra-de-escuela-sabatica",
  "consejos-sobre-la-obra-de-la-escuela-sabatica",
  "consejos-sobre-mayordomia-cristiana",
  "creencias-de-los-adventistas-del-septimo-dia",
  "cristo-en-su-santuario",
  "de-la-ciudad-al-campo",
  "desde-el-corazon",
  "dios-nos-cuida",
  "edificacion-del-caracter",
  "el-buey-adventista",
  "el-colportor-evangelico",
  "el-conflicto-inminente",
  "el-cristo-triunfante",
  "el-evangelismo",
  "el-hogar-cristiano",
  "el-ministerio-de-la-bondad",
  "el-ministerio-de-publicaciones",
  "el-ministerio-medico",
  "el-ministerio-pastoral",
  "el-otro-poder",
  "el-poder-de-la-oracion",
  "el-santuario-y-su-servicio",
  "en-el-desierto-de-la-tentacion",
  "en-los-lugares-celestiales",
  "eventos-de-los-ultimos-dias",
  "exaltad-a-jesus",
  "fe-y-obras",
  "hijas-de-dios",
  "hijos-e-hijas-de-dios",
  "joyas-de-los-testimonios-1",
  "joyas-de-los-testimonios-2",
  "joyas-de-los-testimonios-3",
  "la-fe-por-la-cual-vivo",
  "la-historia-de-la-redencion",
  "la-iglesia-remanente",
  "la-maravillosa-gracia-de-dios",
  "la-musica",
  "la-oracion",
  "la-segunda-venida-y-el-cielo",
  "la-temperancia",
  "la-unica-esperanza",
  "la-verdad-acerca-de-los-angeles",
  "la-voz-su-educacion-y-uso-correcto",
  "las-bellas-historias-de-la-biblia-1",
  "las-bellas-historias-de-la-biblia-10",
  "las-bellas-historias-de-la-biblia-2",
  "las-bellas-historias-de-la-biblia-3",
  "las-bellas-historias-de-la-biblia-4",
  "las-bellas-historias-de-la-biblia-5",
  "las-bellas-historias-de-la-biblia-6",
  "las-bellas-historias-de-la-biblia-7",
  "las-bellas-historias-de-la-biblia-8",
  "las-bellas-historias-de-la-biblia-9",
  "leyes-de-la-salud",
  "leyes-sobre-el-regimen-alimenticio",
  "liderazgo-cristiano",
  "maranatha-el-senor-viene",
  "mensajes-para-los-jovenes",
  "mensajes-selectos-tomo-i",
  "mensajes-selectos-tomo-ii",
  "mensajes-selectos-tomo-iii",
  "mente-caracter-y-personalidad-1",
  "mente-caracter-y-personalidad-2",
  "mi-vida-hoy",
  "nuestra-elevada-vocacion",
  "oscuridad-antes-del-amanecer",
  "reavivamientos-modernos",
  "recibireis-poder",
  "reflejemos-a-jesus",
  "review-and-herald",
  "ser-semejante-a-jesus",
  "sermones-escogidos-1",
  "sermones-escogidos-2",
  "servicio-cristiano",
  "testimonios-conducta-sexual-adulterio-divorcio",
  "testimonios-para-los-ministros",
  "testimonios-selectos-tomo-i",
  "testimonios-selectos-tomo-ii",
  "testimonios-selectos-tomo-iii",
  "testimonios-selectos-tomo-iv",
  "testimonios-selectos-tomo-v",
  "un-llamado-a-ser-diferente",
  "un-soldado-sin-descanso",
  "un-viaje-a-lo-sobrenatural"
]);

const CATALOGO = {
  "en-morning-and-evening-readings": {
      "title": "Morning and Evening Readings",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 14.4,
      "author": "Charles Haddon Spurgeon",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-morning-and-evening-readings.jpg",
      "description": "Charles Haddon Spurgeon's classic devotional: a short reading for the morning and another for the evening, to start and end each day in the company of the Bible."
  },
  "imitacion-de-cristo": {
      "title": "Imitación de Cristo",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 10.81,
      "author": "Tomás de Kempis",
      "category": "doctrina",
      "categoryLabel": "Doctrina y creencias",
      "cover": "img/imitacion-de-cristo.jpg",
      "description": "El clásico devocional de Tomás de Kempis: pensamientos breves y sencillos para una vida interior humilde, tranquila y centrada en seguir a Jesús."
  },
  "el-santuario-y-su-servicio": {
      "title": "El Santuario y su servicio",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 12.15,
      "author": "M. L. Andreasen",
      "category": "doctrina",
      "categoryLabel": "Doctrina y creencias",
      "cover": "img/el-santuario-y-su-servicio.jpg",
      "description": "M. L. Andreasen explica el santuario del Antiguo Testamento, sus servicios y su significado, y cómo todo ello señala a la obra de Cristo. Una guía clara para entender uno de los temas centrales de la Biblia."
  },
  "daniel-y-el-apocalipsis": {
      "title": "Daniel y el Apocalipsis",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 13.82,
      "author": "Urías Smith",
      "category": "doctrina",
      "categoryLabel": "Doctrina y creencias",
      "cover": "img/daniel-y-el-apocalipsis.jpg",
      "description": "La obra clásica de Urías Smith que recorre las profecías de Daniel y del Apocalipsis, explicadas con detalle y con el texto bíblico siempre delante. Para quien quiere estudiar la profecía a fondo."
  },
  "el-libro-de-los-martires": {
      "title": "El libro de los mártires",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 12.2,
      "author": "Juan Fox",
      "category": "doctrina",
      "categoryLabel": "Doctrina y creencias",
      "cover": "img/el-libro-de-los-martires.jpg",
      "description": "El clásico de Juan Fox sobre la fe y el valor de los cristianos que atravesaron la persecución a lo largo de los siglos. Historias reales que sacuden y animan a mantenerse firme."
  },
  "el-tesoro-de-david": {
      "title": "El tesoro de David: Devocional sobre los Salmos",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 16.18,
      "author": "Charles Spurgeon",
      "category": "doctrina",
      "categoryLabel": "Doctrina y creencias",
      "cover": "img/el-tesoro-de-david.jpg",
      "description": "Charles Spurgeon acompaña al lector por los Salmos con reflexiones devocionales que consuelan, animan y llevan a la oración. Una obra para leer con calma, salmo a salmo."
  },
  "el-progreso-del-peregrino": {
      "title": "El progreso del peregrino",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 11.37,
      "author": "Juan Bunyan",
      "category": "doctrina",
      "categoryLabel": "Doctrina y creencias",
      "cover": "img/el-progreso-del-peregrino.jpg",
      "description": "La gran alegoría de Juan Bunyan: el viaje de Cristiano desde la Ciudad de Destrucción hasta la Ciudad Celestial, con sus tentaciones, sus amigos y sus pruebas. Un clásico de la fe que se lee como una aventura."
  },
  "cristo-y-su-justicia": {
      "title": "Cristo y Su justicia",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 10.36,
      "author": "E. J. Waggoner",
      "category": "doctrina",
      "categoryLabel": "Doctrina y creencias",
      "cover": "img/cristo-y-su-justicia.jpg",
      "description": "Un texto breve y directo de E. J. Waggoner sobre la justicia que viene por la fe en Cristo. Una lectura corta, pensada para detenerse en cada página y volver sobre ella."
  },
  "cristo-justicia-nuestra": {
      "title": "Cristo, justicia nuestra",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 11.15,
      "author": "Arthur G. Daniells",
      "category": "doctrina",
      "categoryLabel": "Doctrina y creencias",
      "cover": "img/cristo-justicia-nuestra.jpg",
      "description": "Arthur G. Daniells recorre el mensaje de la justicia de Cristo y de la justificación por la fe: qué significa que Cristo sea nuestra justicia y cómo ese mensaje cambia la vida cotidiana del creyente."
  },
  "en-the-spirit-of-prophecy-vol-4": {
      "title": "The Spirit of Prophecy, Vol. 4",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 14.13,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-the-spirit-of-prophecy-vol-4.jpg",
      "description": "Volume 4 of the four-volume work on the great controversy between Christ and Satan (first edition 1884): from the destruction of Jerusalem to the end of the great controversy and the new earth."
  },
  "en-the-spirit-of-prophecy-vol-3": {
      "title": "The Spirit of Prophecy, Vol. 3",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 13.17,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-the-spirit-of-prophecy-vol-3.jpg",
      "description": "Volume 3 of the four-volume work on the great controversy between Christ and Satan (first edition 1878): the death, resurrection and ascension of Jesus, and the early church to the time of Paul and Silas."
  },
  "en-the-spirit-of-prophecy-vol-2": {
      "title": "The Spirit of Prophecy, Vol. 2",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 13.22,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-the-spirit-of-prophecy-vol-2.jpg",
      "description": "Volume 2 of the four-volume work on the great controversy between Christ and Satan (first edition 1877): the life, teachings and miracles of Jesus, from His first advent to the entry into Jerusalem."
  },
  "en-the-spirit-of-prophecy-vol-1": {
      "title": "The Spirit of Prophecy, Vol. 1",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 13.35,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-the-spirit-of-prophecy-vol-1.jpg",
      "description": "Volume 1 of the four-volume work on the great controversy between Christ and Satan (first edition 1870): from creation to the time of Solomon."
  },
  "en-sketches-from-the-life-of-paul": {
      "title": "Sketches from the Life of Paul",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 12.68,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-sketches-from-the-life-of-paul.jpg",
      "description": "A portrait of the apostle Paul — his conversion, journeys, letters and imprisonment — written as a study of devotion and character."
  },
  "en-the-sanctified-life": {
      "title": "The Sanctified Life",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 10.66,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-the-sanctified-life.jpg",
      "description": "A short book on what it means to live a holy life day by day through the grace of Christ."
  },
  "en-historical-sketches-of-the-foreign-missions": {
      "title": "Historical Sketches of the Foreign Missions of the Seventh-day Adventists",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 12.34,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-historical-sketches-of-the-foreign-missions.jpg",
      "description": "An 1886 history of the first foreign missions of the Seventh-day Adventist Church, with contributions by Ellen G. White."
  },
  "en-the-colporteur-evangelist": {
      "title": "The Colporteur Evangelist",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 10.72,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-the-colporteur-evangelist.jpg",
      "description": "Counsel on the work of the book evangelist, with encouragement for those who share the printed page."
  },
  "en-manual-for-canvassers": {
      "title": "Manual for Canvassers",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 10.51,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-manual-for-canvassers.jpg",
      "description": "Practical counsel for canvassers and colporteurs, the people who carry books from door to door."
  },
  "en-messages-to-young-people": {
      "title": "Messages to Young People",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 13.79,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-messages-to-young-people.jpg",
      "description": "Counsel for young people on character, friendships, habits, study, work and Christian service, drawn from her writings."
  },
  "en-counsels-to-parents-teachers-and-students": {
      "title": "Counsels to Parents, Teachers, and Students",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 14.55,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-counsels-to-parents-teachers-and-students.jpg",
      "description": "Counsel on Christian education in the home, the school and the church, with practical guidance for parents, teachers and students."
  },
  "en-education": {
      "title": "Education",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 12.46,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-education.jpg",
      "description": "A landmark work on the harmonious development of mind, body and spirit, which sees education as preparation for service in this world and the next."
  },
  "en-christian-education": {
      "title": "Christian Education",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 11.95,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-christian-education.jpg",
      "description": "Counsel on the purpose and principles of true education, for parents, teachers and church schools."
  },
  "en-christian-temperance-and-bible-hygiene": {
      "title": "Christian Temperance and Bible Hygiene",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 11.22,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-christian-temperance-and-bible-hygiene.jpg",
      "description": "Early health and temperance counsel on diet, healthful living, self-control and the care of the body, drawing on Scripture and on her earlier writings."
  },
  "en-an-appeal-to-the-youth": {
      "title": "An Appeal to the Youth",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 10.53,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-an-appeal-to-the-youth.jpg",
      "description": "A pamphlet of counsel and encouragement for young people on character, conduct and faith, published in 1864."
  },
  "en-an-appeal-to-mothers": {
      "title": "An Appeal to Mothers",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 10.38,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-an-appeal-to-mothers.jpg",
      "description": "A short 1864 appeal to parents on the physical, mental and moral wellbeing of their children."
  },
  "en-spiritual-gifts-vol-2": {
      "title": "Spiritual Gifts, Vol. 2",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 12.42,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-spiritual-gifts-vol-2.jpg",
      "description": "My Christian Experience, Views and Labours in Connection with the Rise and Progress of the Third Angel's Message: her own story of the early years of the movement."
  },
  "en-a-sketch-of-the-christian-experience-and-views": {
      "title": "A Sketch of the Christian Experience and Views of Ellen G. White",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 10.39,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-a-sketch-of-the-christian-experience-and-views.jpg",
      "description": "Her first published pamphlet (1851), recounting her early Christian experience and the first visions she received."
  },
  "en-christian-experience-and-teachings-of-ellen-g-white": {
      "title": "Christian Experience and Teachings of Ellen G. White",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 12.05,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-christian-experience-and-teachings-of-ellen-g-white.jpg",
      "description": "An introduction to the life, experience and teachings of Ellen G. White in her own words, a good starting point for understanding her ministry."
  },
  "en-life-sketches-of-ellen-g-white": {
      "title": "Life Sketches of Ellen G. White",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 13.91,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-life-sketches-of-ellen-g-white.jpg",
      "description": "The 1915 account of the life and labors of Ellen G. White, from her childhood and the Advent movement to her work in America, Europe and Australia."
  },
  "en-early-writings": {
      "title": "Early Writings",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 12.42,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-early-writings.jpg",
      "description": "Ellen G. White's earliest visions and experiences, recounting the beginnings of the Advent movement and glimpses of heaven, earth's history and the future of the church."
  },
  "en-the-story-of-jesus": {
      "title": "The Story of Jesus",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 11.42,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-the-story-of-jesus.jpg",
      "description": "The life of Jesus told in simple language, adapted from The Desire of Ages for younger readers and for anyone meeting the Gospel story for the first time."
  },
  "en-thoughts-from-the-mount-of-blessing": {
      "title": "Thoughts from the Mount of Blessing",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 11.14,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-thoughts-from-the-mount-of-blessing.jpg",
      "description": "A short, devotional commentary on the Sermon on the Mount, from the Beatitudes to the call to build on the rock, with practical guidance for a life of true discipleship."
  },
  "en-christs-object-lessons": {
      "title": "Christ's Object Lessons",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 13.41,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-christs-object-lessons.jpg",
      "description": "A study of the parables of Jesus, unfolding the spiritual truths He drew from seeds, sowers, treasure, pearls and everyday life, and how to apply them to daily Christian living."
  },
  "en-the-acts-of-the-apostles": {
      "title": "The Acts of the Apostles",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 15.2,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-the-acts-of-the-apostles.jpg",
      "description": "The story of the early Christian church, from Pentecost through the missionary journeys of Paul and the other apostles, with inspiring lessons for mission and service today."
  },
  "en-prophets-and-kings": {
      "title": "Prophets and Kings",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 16.05,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-prophets-and-kings.jpg",
      "description": "The history of Israel's kings and prophets, from Solomon through the captivity in Babylon and the restoration, to the close of the Old Testament, with lessons for the church today."
  },
  "en-patriarchs-and-prophets": {
      "title": "Patriarchs and Prophets",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 16.31,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-patriarchs-and-prophets.jpg",
      "description": "The Bible story from the creation and the fall through the patriarchs, the exodus and the wilderness years, to the reign of King David, told as part of the great conflict between good and evil."
  },
  "en-the-desire-of-ages": {
      "title": "The Desire of Ages",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 16.91,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-the-desire-of-ages.jpg",
      "description": "A devotional and historical portrait of the life of Jesus, from His birth in Bethlehem to His resurrection and ascension, drawing the reader into the Gospel story chapter by chapter."
  },
  "en-steps-to-christ": {
      "title": "Steps to Christ",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 11.14,
      "author": "Ellen G. White",
      "category": "otros-idiomas",
      "categoryLabel": "Otros idiomas",
      "cover": "img/en-steps-to-christ.jpg",
      "description": "Ellen G. White's best-loved little book: a warm, simple guide to knowing Jesus, from the first desire to draw near to God to a steady life of faith, prayer and trust. The ideal place to begin reading her work."
  },
  "un-soldado-sin-descanso": {
      "title": "Un Soldado sin Descanso",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 10.85,
      "author": "Walter C. Utt y Helen Godfrey Pyke",
      "category": "doctrina",
      "categoryLabel": "Doctrina y creencias",
      "cover": "img/un-soldado-sin-descanso.jpg",
      "description": "Una historia épica de fe y coraje a pesar de la persecución. Un clásico de la aventura, de la colección «Clásicos de la aventura», para lectores que disfrutan de relatos intensos con trasfondo histórico."
  },
  "el-buey-adventista": {
      "title": "El Buey Adventista",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 10.23,
      "author": "Bradley Booth",
      "category": "doctrina",
      "categoryLabel": "Doctrina y creencias",
      "cover": "img/el-buey-adventista.jpg",
      "description": "Mis otros relatos de milagros en Rusia: nuevas historias reales, contadas por el propio autor, de cómo Dios obró de maneras inesperadas en medio de las pruebas y de la fe de personas sencillas."
  },
  "un-viaje-a-lo-sobrenatural": {
      "title": "Un Viaje a lo Sobrenatural",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 9.52,
      "author": "Roger J. Morneau",
      "category": "doctrina",
      "categoryLabel": "Doctrina y creencias",
      "cover": "img/un-viaje-a-lo-sobrenatural.jpg",
      "description": "El relato autobiográfico de un hombre que participó en el espiritismo y el ocultismo antes de su conversión, y el testimonio de cómo encontró la fe cristiana."
  },
  // ---- Libros añadidos automáticamente desde js/data/books-data.js (ver verificar-catalogo.js) ----
  "consejos-sobre-la-obra-de-la-escuela-sabatica": {
      "title": "Consejos sobre la Obra de la Escuela Sabática",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/consejos-sobre-la-obra-de-la-escuela-sabatica-clasica.jpg",
      "description": "Orientación práctica para quienes enseñan y organizan la escuela sabática, con principios sobre cómo preparar la clase y acompañar el estudio de la Biblia en la iglesia."
  },
  "consejos-sobre-mayordomia-cristiana": {
      "title": "Consejos sobre Mayordomía Cristiana",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/consejos-sobre-mayordomia-cristiana-clasica.jpg",
      "description": "Principios sobre el manejo cristiano del tiempo, los talentos y los recursos materiales, entendidos como algo confiado por Dios y no como una posesión absoluta."
  },
  "la-temperancia": {
      "title": "La Temperancia",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 8.94,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/la-temperancia.jpg",
      "description": "Una recopilación de consejos sobre el dominio propio, la alimentación y los hábitos de vida saludables, entendidos como parte del desarrollo espiritual y del testimonio cristiano."
  },
  "la-unica-esperanza": {
      "title": "La Única Esperanza",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 7.38,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/la-unica-esperanza-tipografica.jpg",
      "description": "Una presentación breve y directa de Jesucristo como único camino de salvación, pensada tanto para el estudio personal como para compartir con quien busca respuestas."
  },
  "la-voz-su-educacion-y-uso-correcto": {
      "title": "La Voz, su Educación y Uso Correcto",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 9.25,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/la-voz-su-educacion-y-uso-correcto.jpg",
      "description": "Consejos prácticos sobre el cuidado y el uso correcto de la voz al hablar, enseñar o predicar, junto con principios sobre el dominio propio y la manera en que hablamos a los demás."
  },
  "los-hechos-de-los-apostoles": {
      "title": "Los Hechos de los Apóstoles",
      "format": "Tapa dura, 155 x 235 mm",
      "price": 16.9,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/los-hechos-de-los-apostoles.jpg",
      "description": "El relato de los primeros años de la iglesia cristiana, desde Pentecostés hasta el ministerio de Pablo, con enseñanzas sobre la misión y el crecimiento de la obra evangélica. Edición en tapa dura, ideal para regalo o biblioteca personal."
  },
  "palabras-de-vida-del-gran-maestro": {
      "title": "Palabras de Vida del Gran Maestro",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 9,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/palabras-de-vida-del-gran-maestro.jpg",
      "description": "Un recorrido por las parábolas y enseñanzas de Jesús, explicando su sentido espiritual y su aplicación práctica para la vida cristiana de cada día."
  },
  "primeros-escritos": {
      "title": "Primeros Escritos",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 9.18,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/primeros-escritos.jpg",
      "description": "Reúne las primeras visiones y escritos de la autora, publicados en sus años iniciales de ministerio, con relatos sobre la experiencia del pueblo adventista en sus comienzos."
  },
  "testimonios-para-la-iglesia-tomo-2": {
      "title": "Testimonios para la Iglesia, Tomo 2",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 12.2,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/testimonios-para-la-iglesia.jpg",
      "description": "Segundo tomo de la serie de consejos y mensajes dirigidos a la iglesia, con orientación práctica sobre la vida cristiana, la familia y el trabajo de la congregación."
  },
  "testimonios-para-la-iglesia-tomo-3": {
      "title": "Testimonios para la Iglesia, Tomo 3",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 10.3,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/testimonios-para-la-iglesia.jpg",
      "description": "Tercer tomo de la serie de consejos y mensajes dirigidos a la iglesia, con orientación práctica sobre la vida cristiana, la familia y el trabajo de la congregación."
  },
  "testimonios-para-la-iglesia-tomo-4": {
      "title": "Testimonios para la Iglesia, Tomo 4",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 12.11,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/testimonios-para-la-iglesia.jpg",
      "description": "Cuarto tomo de la serie de consejos y mensajes dirigidos a la iglesia, con orientación práctica sobre la vida cristiana, la familia y el trabajo de la congregación."
  },
  "testimonios-para-la-iglesia-tomo-6": {
      "title": "Testimonios para la Iglesia, Tomo 6",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 10.33,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/testimonios-para-la-iglesia.jpg",
      "description": "Sexto tomo de la serie de consejos y mensajes dirigidos a la iglesia, con orientación práctica sobre la vida cristiana, la familia y el trabajo de la congregación."
  },
  "testimonios-para-la-iglesia-tomo-7": {
      "title": "Testimonios para la Iglesia, Tomo 7",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 8.98,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/testimonios-para-la-iglesia.jpg",
      "description": "Séptimo tomo de la serie de consejos y mensajes dirigidos a la iglesia, con orientación práctica sobre la vida cristiana, la familia y el trabajo de la congregación."
  },
  "testimonios-para-la-iglesia-tomo-8": {
      "title": "Testimonios para la Iglesia, Tomo 8",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 9.3,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/testimonios-para-la-iglesia.jpg",
      "description": "Octavo tomo de la serie de consejos y mensajes dirigidos a la iglesia, con orientación práctica sobre la vida cristiana, la familia y el trabajo de la congregación."
  },
  "testimonios-para-la-iglesia-tomo-9": {
      "title": "Testimonios para la Iglesia, Tomo 9",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 8.69,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/testimonios-para-la-iglesia.jpg",
      "description": "Noveno y último tomo de la serie de consejos y mensajes dirigidos a la iglesia, con orientación práctica sobre la vida cristiana, la familia y el trabajo de la congregación."
  },
  "eventos-de-los-ultimos-dias": {
      "title": "Eventos de los Últimos Días",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 8.37,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/eventos-de-los-ultimos-dias.jpg",
      "description": "Una selección de escritos sobre las señales de los tiempos finales y los acontecimientos que, según la autora, precederán a la segunda venida de Cristo."
  },
  "testimonios-selectos-tomo-i": {
      "title": "Testimonios Selectos, Tomo I",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 8.18,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/testimonios-selectos.jpg",
      "description": "Una selección de consejos y mensajes sobre la vida cristiana, la familia y el carácter, pensada como introducción más breve a la serie de Testimonios."
  },
  "testimonios-selectos-tomo-ii": {
      "title": "Testimonios Selectos, Tomo II",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/testimonios-selectos.jpg",
      "description": "Segundo tomo de la selección de consejos y mensajes sobre la vida cristiana, la familia y el carácter, pensada como introducción a la serie de Testimonios."
  },
  "testimonios-selectos-tomo-iii": {
      "title": "Testimonios Selectos, Tomo III",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/testimonios-selectos.jpg",
      "description": "Tercer tomo de la selección de consejos y mensajes sobre la vida cristiana, la familia y el carácter, pensada como introducción a la serie de Testimonios."
  },
  "testimonios-selectos-tomo-iv": {
      "title": "Testimonios Selectos, Tomo IV",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/testimonios-selectos.jpg",
      "description": "Cuarto tomo de la selección de consejos y mensajes sobre la vida cristiana, la familia y el carácter, pensada como introducción a la serie de Testimonios."
  },
  "testimonios-selectos-tomo-v": {
      "title": "Testimonios Selectos, Tomo V",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/testimonios-selectos.jpg",
      "description": "Quinto tomo de la selección de consejos y mensajes sobre la vida cristiana, la familia y el carácter, pensada como introducción a la serie de Testimonios."
  },
  "testimonios-para-la-iglesia-tomo-1": {
      "title": "Testimonios para la Iglesia, Tomo 1",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 11.6,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/testimonios-para-la-iglesia.jpg",
      "description": "Primer tomo de la serie de consejos y mensajes dirigidos a la iglesia, con orientación práctica sobre la vida cristiana, la familia y el trabajo de la congregación."
  },
  "testimonios-para-la-iglesia-tomo-5": {
      "title": "Testimonios para la Iglesia, Tomo 5",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 11.58,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/testimonios-para-la-iglesia.jpg",
      "description": "Quinto tomo de la serie de consejos y mensajes dirigidos a la iglesia, con orientación práctica sobre la vida cristiana, la familia y el trabajo de la congregación."
  },
  "testimonios-conducta-sexual-adulterio-divorcio": {
      "title": "Testimonios acerca de Conducta Sexual, Adulterio y Divorcio",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/testimonios-conducta-sexual-adulterio-divorcio.jpg",
      "description": "Una recopilación de consejos sobre la pureza en la conducta sexual, la fidelidad matrimonial y los principios cristianos frente al adulterio y el divorcio."
  },
  "ser-semejante-a-jesus": {
      "title": "Ser Semejante a Jesús",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/ser-semejante-a-jesus.jpg",
      "description": "Una recopilación de pensamientos devocionales breves sobre el carácter cristiano, animando a reflejar cada día el ejemplo de Cristo en la vida diaria."
  },
  "liderazgo-cristiano": {
      "title": "Liderazgo Cristiano",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 7.27,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/liderazgo-cristiano.jpg",
      "description": "Principios sobre el carácter, el servicio y la responsabilidad de quienes ejercen algún tipo de liderazgo dentro de la iglesia y la comunidad cristiana."
  },
  "mensajes-selectos-tomo-i": {
      "title": "Mensajes Selectos, Tomo I",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 9.86,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/mensajes-selectos.jpg",
      "description": "Primer tomo de una serie de mensajes y comentarios de la autora sobre cuestiones doctrinales, con aclaraciones y consejos dirigidos a la iglesia de su tiempo."
  },
  "mensajes-selectos-tomo-ii": {
      "title": "Mensajes Selectos, Tomo II",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 10.63,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/mensajes-selectos.jpg",
      "description": "Segundo tomo de una serie de mensajes y comentarios de la autora sobre cuestiones doctrinales, con aclaraciones y consejos dirigidos a la iglesia de su tiempo."
  },
  "mensajes-selectos-tomo-iii": {
      "title": "Mensajes Selectos, Tomo III",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 10.14,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/mensajes-selectos.jpg",
      "description": "Tercer tomo de una serie de mensajes y comentarios de la autora sobre cuestiones doctrinales, con aclaraciones y consejos dirigidos a la iglesia de su tiempo."
  },
  "discurso-maestro-de-jesucristo": {
      "title": "El Discurso Maestro de Jesucristo",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 7.34,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/discurso-maestro-de-jesucristo.jpg",
      "description": "Un estudio detallado del Sermón del Monte, con reflexiones sobre las bienaventuranzas y las enseñanzas de Jesús a sus discípulos y a la multitud."
  },
  "el-camino-a-cristo": {
      "title": "El Camino a Cristo",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 6.15,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/el-camino-a-cristo.jpg",
      "description": "El libro más leído de Elena G. White: una invitación sencilla y cercana a conocer a Cristo, paso a paso, desde el primer deseo de acercarse a Dios hasta una vida de fe firme. Un clásico ideal para regalar o para empezar a leer a la autora."
  },
  "desde-el-corazon": {
      "title": "Desde el Corazón",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/desde-el-corazon.jpg",
      "description": "Una selección de lecturas breves escritas con un tono íntimo y personal, pensadas para el momento devocional diario. Cada página invita a detenerse, reflexionar y acercarse a Dios con sinceridad."
  },
  "leyes-de-la-salud": {
      "title": "Leyes de la Salud",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/leyes-de-la-salud.jpg",
      "description": "Un repaso claro de los principios que sostienen una vida sana —descanso, aire puro, ejercicio, agua, luz solar y confianza en Dios—, explicados de forma práctica para aplicarlos en el día a día."
  },
  "leyes-sobre-el-regimen-alimenticio": {
      "title": "Leyes sobre el Régimen Alimenticio",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/leyes-sobre-el-regimen-alimenticio.jpg",
      "description": "Consejos concretos sobre la alimentación y su relación con el bienestar físico y espiritual: qué comer, cómo comer y por qué la mesa también forma parte de una vida equilibrada."
  },
  "conflicto-y-valor": {
      "title": "Conflicto y Valor",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/conflicto-y-valor-tipografica.jpg",
      "description": "Un devocional que recorre las grandes historias de la Biblia día a día, mostrando la valentía de quienes confiaron en Dios en medio de la lucha. Lecturas breves, una para cada jornada del año."
  },
  "conduccion-del-nino": {
      "title": "Conducción del Niño",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/conduccion-del-nino.jpg",
      "description": "Una guía completa para padres y educadores sobre la formación del carácter desde los primeros años: disciplina con afecto, hábitos, ejemplo en el hogar y educación espiritual."
  },
  "coleccion-kress": {
      "title": "Colección Kress",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/coleccion-kress.jpg",
      "description": "Reúne las cartas y consejos dirigidos al doctor Kress y a su esposa, con orientaciones muy prácticas sobre salud, tratamiento de enfermos y equilibrio en el trabajo médico y misionero."
  },
  "cartas-a-jovenes-enamorados": {
      "title": "Cartas a Jóvenes Enamorados",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/cartas-a-jovenes-enamorados.jpg",
      "description": "Cartas escritas a parejas jóvenes con consejos honestos sobre el noviazgo, la elección de pareja y la preparación para el matrimonio. Una lectura breve y directa, muy útil para regalar."
  },
  "hijas-de-dios": {
      "title": "Hijas de Dios",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/hijas-de-dios.jpg",
      "description": "Una recopilación de consejos y meditaciones dirigidos especialmente a la mujer cristiana: su valor a los ojos de Dios, su influencia en el hogar y en la iglesia, y el ánimo que necesita en cada etapa de la vida."
  },
  "en-el-desierto-de-la-tentacion": {
      "title": "En el Desierto de la Tentación",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/en-el-desierto-de-la-tentacion-tipografica.jpg",
      "description": "Un estudio del relato de las tentaciones de Jesús en el desierto y de lo que enseña sobre nuestras propias luchas: cómo resistir, dónde está la fuerza real y por qué la victoria de Cristo también es nuestra."
  },
  "el-ministerio-de-curacion": {
      "title": "El Ministerio de Curación",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 8.46,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/el-ministerio-de-curacion.jpg",
      "description": "Uno de los libros más apreciados de la autora: une el cuidado del cuerpo y del alma, con capítulos sobre la labor del médico y la enfermera, el hogar, la alimentación, la mente y el trato con el enfermo."
  },
  "el-cristo-triunfante": {
      "title": "El Cristo Triunfante",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/el-cristo-triunfante.jpg",
      "description": "Devocional de lecturas diarias centrado en la victoria de Cristo: desde su papel en la creación hasta su triunfo final, pasando por la cruz y su ministerio a favor nuestro."
  },
  "la-oracion": {
      "title": "La Oración",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/la-oracion-tipografica.jpg",
      "description": "Una recopilación de los escritos de la autora sobre el privilegio de la oración: cómo orar, qué esperar de la oración y por qué es el aliento de la vida cristiana."
  },
  "la-educacion-cristiana": {
      "title": "La Educación Cristiana",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 9.18,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/la-educacion-cristiana.jpg",
      "description": "Principios para una enseñanza que forme el carácter además de la mente, dirigidos a padres, maestros y a todo el que acompaña a un joven en su formación."
  },
  "joyas-de-los-testimonios-1": {
      "title": "Joyas de los Testimonios 1",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/joyas-de-los-testimonios.jpg",
      "description": "Primer volumen de la selección de los pasajes más útiles de los Testimonios para la Iglesia, ordenados por temas para consultarlos con facilidad."
  },
  "joyas-de-los-testimonios-2": {
      "title": "Joyas de los Testimonios 2",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/joyas-de-los-testimonios.jpg",
      "description": "Segundo volumen de la selección de los Testimonios para la Iglesia, con consejos sobre la vida práctica, el hogar, la salud y la obra de la iglesia."
  },
  "joyas-de-los-testimonios-3": {
      "title": "Joyas de los Testimonios 3",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/joyas-de-los-testimonios.jpg",
      "description": "Tercer volumen de la selección de los Testimonios para la Iglesia, centrado en la preparación del creyente y en los últimos acontecimientos."
  },
  "mente-caracter-y-personalidad-1": {
      "title": "Mente, Carácter y Personalidad 1",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/mente-caracter-y-personalidad.jpg",
      "description": "Primer tomo de una compilación sobre la formación del carácter y la personalidad, con principios prácticos para el desarrollo mental y espiritual."
  },
  "mente-caracter-y-personalidad-2": {
      "title": "Mente, Carácter y Personalidad 2",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/mente-caracter-y-personalidad.jpg",
      "description": "Segundo tomo de esta compilación sobre la mente, el carácter y la personalidad, con consejos prácticos para el crecimiento personal y espiritual."
  },
  "mi-vida-hoy": {
      "title": "Mi Vida Hoy",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/mi-vida-hoy.jpg",
      "description": "Un devocional de lecturas breves para cada día del año, pensado para acompañar el estudio personal con una reflexión diaria."
  },
  "notas-biograficas-de-elena-g-de-white": {
      "title": "Notas biográficas de Elena G. de White",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 8.85,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/notas-biograficas-de-elena-g-de-white.jpg",
      "description": "Un recorrido por la vida de la autora, desde su infancia hasta sus últimos años, que ayuda a entender el contexto detrás de sus escritos."
  },
  "nuestra-elevada-vocacion": {
      "title": "Nuestra Elevada Vocación",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/nuestra-elevada-vocacion.jpg",
      "description": "Meditaciones diarias centradas en el llamado del creyente a una vida de consagración y servicio, pensadas para el devocional personal."
  },
  "obreros-evangelicos": {
      "title": "Obreros Evangélicos",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": 9.27,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/obreros-evangelicos.jpg",
      "description": "Un manual de consejos prácticos para quienes se dedican al trabajo evangelístico y misionero, sobre el carácter y los métodos del obrero cristiano."
  },
  "oscuridad-antes-del-amanecer": {
      "title": "Oscuridad antes del Amanecer",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/oscuridad-antes-del-amanecer.jpg",
      "description": "Un relato histórico sobre los siglos de persecución que precedieron a la Reforma protestante, y la lucha por preservar la fe frente a la oscuridad espiritual."
  },
  "reavivamientos-modernos": {
      "title": "Reavivamientos Modernos",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/reavivamientos-modernos.jpg",
      "description": "Un repaso a los grandes movimientos de reavivamiento espiritual de los últimos siglos, con reflexiones sobre lo que distingue un avivamiento genuino."
  },
  "recibireis-poder": {
      "title": "Recibiréis Poder",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/recibireis-poder.jpg",
      "description": "Una colección de meditaciones sobre la obra del Espíritu Santo en la vida del creyente, pensada para fortalecer la fe en el día a día."
  },
  "reflejemos-a-jesus": {
      "title": "Reflejemos a Jesús",
      "format": "Tapa blanda, 148 x 210 mm",
      "price": null,
      "author": "Elena G. White",
      "category": "elena-white",
      "categoryLabel": "Elena G. White",
      "cover": "img/reflejemos-a-jesus.jpg",
      "description": "Un devocional de lecturas breves centradas en el carácter de Cristo, pensado para inspirar al lector a reflejarlo en su propia vida diaria."
  },
  // Colección Las Bellas Historias de la Biblia (10 tomos infantiles) y sus tomos sueltos.
  // Sin formato bolsillo. Precios en functions/ew-pricing.js (misma fórmula que la web).
  "coleccion-las-bellas-historias-de-la-biblia": {
    title: "Colección Las Bellas Historias de la Biblia",
    format: "Colección de 10 tomos, tapa blanda A5",
    price: 99.87,
    author: "Arthur S. Maxwell",
    category: "infantil",
    categoryLabel: "Infantil y juvenil",
    cover: "img/coleccion-las-bellas-historias-de-la-biblia.jpg",
    description: "Los diez tomos de «Las Bellas Historias de la Biblia», de Arthur S. Maxwell, reunidos en una sola colección de historias bíblicas para niños. Precio = suma de los 10 tomos × 0,69 (descuento por colección).",
  },
  "las-bellas-historias-de-la-biblia-1": {
    title: "Las Bellas Historias de la Biblia, Tomo 1",
    format: "Tapa blanda, A5",
    price: 14.31,
    author: "Arthur S. Maxwell",
    category: "infantil",
    categoryLabel: "Infantil y juvenil",
    cover: "img/las-bellas-historias-de-la-biblia-1.jpg",
    description: "Tomo 1 de los 10 que forman «Las Bellas Historias de la Biblia», de Arthur S. Maxwell: relatos bíblicos contados con un lenguaje sencillo y cercano, pensados para que los niños los lean o los escuchen en voz alta en familia. Cada tomo se puede comprar suelto o dentro de la colección completa.",
  },
  "las-bellas-historias-de-la-biblia-2": {
    title: "Las Bellas Historias de la Biblia, Tomo 2",
    format: "Tapa blanda, A5",
    price: 14.46,
    author: "Arthur S. Maxwell",
    category: "infantil",
    categoryLabel: "Infantil y juvenil",
    cover: "img/las-bellas-historias-de-la-biblia-2.jpg",
    description: "Tomo 2 de los 10 que forman «Las Bellas Historias de la Biblia», de Arthur S. Maxwell: relatos bíblicos contados con un lenguaje sencillo y cercano, pensados para que los niños los lean o los escuchen en voz alta en familia. Cada tomo se puede comprar suelto o dentro de la colección completa.",
  },
  "las-bellas-historias-de-la-biblia-3": {
    title: "Las Bellas Historias de la Biblia, Tomo 3",
    format: "Tapa blanda, A5",
    price: 14.47,
    author: "Arthur S. Maxwell",
    category: "infantil",
    categoryLabel: "Infantil y juvenil",
    cover: "img/las-bellas-historias-de-la-biblia-3.jpg",
    description: "Tomo 3 de los 10 que forman «Las Bellas Historias de la Biblia», de Arthur S. Maxwell: relatos bíblicos contados con un lenguaje sencillo y cercano, pensados para que los niños los lean o los escuchen en voz alta en familia. Cada tomo se puede comprar suelto o dentro de la colección completa.",
  },
  "las-bellas-historias-de-la-biblia-4": {
    title: "Las Bellas Historias de la Biblia, Tomo 4",
    format: "Tapa blanda, A5",
    price: 14.48,
    author: "Arthur S. Maxwell",
    category: "infantil",
    categoryLabel: "Infantil y juvenil",
    cover: "img/las-bellas-historias-de-la-biblia-4.jpg",
    description: "Tomo 4 de los 10 que forman «Las Bellas Historias de la Biblia», de Arthur S. Maxwell: relatos bíblicos contados con un lenguaje sencillo y cercano, pensados para que los niños los lean o los escuchen en voz alta en familia. Cada tomo se puede comprar suelto o dentro de la colección completa.",
  },
  "las-bellas-historias-de-la-biblia-5": {
    title: "Las Bellas Historias de la Biblia, Tomo 5",
    format: "Tapa blanda, A5",
    price: 14.48,
    author: "Arthur S. Maxwell",
    category: "infantil",
    categoryLabel: "Infantil y juvenil",
    cover: "img/las-bellas-historias-de-la-biblia-5.jpg",
    description: "Tomo 5 de los 10 que forman «Las Bellas Historias de la Biblia», de Arthur S. Maxwell: relatos bíblicos contados con un lenguaje sencillo y cercano, pensados para que los niños los lean o los escuchen en voz alta en familia. Cada tomo se puede comprar suelto o dentro de la colección completa.",
  },
  "las-bellas-historias-de-la-biblia-6": {
    title: "Las Bellas Historias de la Biblia, Tomo 6",
    format: "Tapa blanda, A5",
    price: 14.48,
    author: "Arthur S. Maxwell",
    category: "infantil",
    categoryLabel: "Infantil y juvenil",
    cover: "img/las-bellas-historias-de-la-biblia-6.jpg",
    description: "Tomo 6 de los 10 que forman «Las Bellas Historias de la Biblia», de Arthur S. Maxwell: relatos bíblicos contados con un lenguaje sencillo y cercano, pensados para que los niños los lean o los escuchen en voz alta en familia. Cada tomo se puede comprar suelto o dentro de la colección completa.",
  },
  "las-bellas-historias-de-la-biblia-7": {
    title: "Las Bellas Historias de la Biblia, Tomo 7",
    format: "Tapa blanda, A5",
    price: 14.48,
    author: "Arthur S. Maxwell",
    category: "infantil",
    categoryLabel: "Infantil y juvenil",
    cover: "img/las-bellas-historias-de-la-biblia-7.jpg",
    description: "Tomo 7 de los 10 que forman «Las Bellas Historias de la Biblia», de Arthur S. Maxwell: relatos bíblicos contados con un lenguaje sencillo y cercano, pensados para que los niños los lean o los escuchen en voz alta en familia. Cada tomo se puede comprar suelto o dentro de la colección completa.",
  },
  "las-bellas-historias-de-la-biblia-8": {
    title: "Las Bellas Historias de la Biblia, Tomo 8",
    format: "Tapa blanda, A5",
    price: 14.48,
    author: "Arthur S. Maxwell",
    category: "infantil",
    categoryLabel: "Infantil y juvenil",
    cover: "img/las-bellas-historias-de-la-biblia-8.jpg",
    description: "Tomo 8 de los 10 que forman «Las Bellas Historias de la Biblia», de Arthur S. Maxwell: relatos bíblicos contados con un lenguaje sencillo y cercano, pensados para que los niños los lean o los escuchen en voz alta en familia. Cada tomo se puede comprar suelto o dentro de la colección completa.",
  },
  "las-bellas-historias-de-la-biblia-9": {
    title: "Las Bellas Historias de la Biblia, Tomo 9",
    format: "Tapa blanda, A5",
    price: 14.48,
    author: "Arthur S. Maxwell",
    category: "infantil",
    categoryLabel: "Infantil y juvenil",
    cover: "img/las-bellas-historias-de-la-biblia-9.jpg",
    description: "Tomo 9 de los 10 que forman «Las Bellas Historias de la Biblia», de Arthur S. Maxwell: relatos bíblicos contados con un lenguaje sencillo y cercano, pensados para que los niños los lean o los escuchen en voz alta en familia. Cada tomo se puede comprar suelto o dentro de la colección completa.",
  },
  "las-bellas-historias-de-la-biblia-10": {
    title: "Las Bellas Historias de la Biblia, Tomo 10",
    format: "Tapa blanda, A5",
    price: 14.62,
    author: "Arthur S. Maxwell",
    category: "infantil",
    categoryLabel: "Infantil y juvenil",
    cover: "img/las-bellas-historias-de-la-biblia-10.jpg",
    description: "Tomo 10 de los 10 que forman «Las Bellas Historias de la Biblia», de Arthur S. Maxwell: relatos bíblicos contados con un lenguaje sencillo y cercano, pensados para que los niños los lean o los escuchen en voz alta en familia. Cada tomo se puede comprar suelto o dentro de la colección completa.",
  },
  // Colección Tesoros de Vida: precio = suma de los 5 libros × 1,3047 (79,99 € en tapa
  // blanda A5, brillo, offset; ver EW_COLLECTION_FACTOR). Sin configurador de impresión.
  "coleccion-tesoros-de-vida": {
    title: "Colección Tesoros de Vida",
    format: "Colección de 5 libros, tapa blanda A5",
    price: 79.99,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/coleccion-tesoros-de-vida.jpg",
    description: "Los cinco grandes libros de Elena G. White reunidos en una sola colección: Patriarcas y Profetas, Profetas y Reyes, El Deseado de todas las gentes, Hechos de los apóstoles y El conflicto de los siglos. Tapa blanda A5, papel blanco offset.",
  },
  "el-conflicto-de-los-siglos": {
    title: "El Conflicto de los Siglos",
    format: "Tapa dura",
    price: 20.04,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/el-conflicto-de-los-siglos.jpg",
    description: "Un recorrido por la gran lucha entre el bien y el mal a través de la historia, desde la destrucción de Jerusalén hasta la restauración final de la tierra. Un clásico de la literatura devocional, con un lenguaje claro pensado tanto para el estudio personal como para el regalo.",
  },
  "el-deseado-de-todas-las-gentes": {
    title: "El Deseado de Todas las Gentes",
    format: "Tapa blanda, A5",
    price: 14.7,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/el-deseado-de-todas-las-gentes.jpg",
    description: "Una mirada cercana a la vida de Jesús, desde su nacimiento hasta su ascensión, que combina el relato de la Biblia con reflexiones devocionales. Uno de los libros más leídos de Elena G. White, en una edición manejable de tamaño A5.",
  },
  "historia-de-los-patriarcas-y-profetas": {
    title: "Historia de los Patriarcas y Profetas",
    format: "Edición tapa dura",
    price: 26.7,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/historia-de-los-patriarcas-y-profetas.jpg",
    description: "Repasa los grandes relatos del Antiguo Testamento, desde la creación hasta el rey David, iluminando el carácter de Dios a través de la vida de los patriarcas y los primeros profetas. Edición en tapa dura, pensada para durar en tu biblioteca.",
  },
  "profetas-y-reyes": {
    title: "Profetas y Reyes",
    format: "Edición tapa blanda",
    price: 12.33,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/profetas-y-reyes.jpg",
    description: "Continúa el relato de la Biblia a través de los reinos de Israel y Judá, la obra de Elías, Eliseo, Isaías y los profetas mayores, hasta el regreso del cautiverio babilónico. Una edición cuidada, ideal para el estudio diario.",
  },
  "la-fe-por-la-cual-vivo": {
    title: "La Fe por la Cual Vivo",
    format: "Tapa blanda, 148 x 210 mm",
    price: 9.64,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/la-fe-por-la-cual-vivo.jpg",
    description: "Un repaso claro y ordenado de las creencias fundamentales que fundamentan la fe cristiana, escrito para fortalecer la confianza del lector en las promesas de Dios. Ideal como libro de estudio personal o para compartir con quien empieza a explorar la fe.",
  },
  "la-educacion": {
    title: "La Educación",
    format: "Tapa blanda, 148 x 210 mm",
    price: 8.55,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/la-educacion.jpg",
    description: "Un clásico sobre el propósito real de la enseñanza: formar el carácter, no solo llenar la mente de datos. Plantea un modelo educativo que integra mente, cuerpo y espíritu, con ideas tan vigentes hoy como cuando se escribieron.",
  },
  "edificacion-del-caracter": {
    title: "Edificación del Carácter",
    format: "Tapa blanda, 148 x 210 mm",
    price: 7.02,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/edificacion-del-caracter.jpg",
    description: "Una guía práctica para crecer, paso a paso, en las virtudes cristianas: fe, virtud, conocimiento, templanza, paciencia, piedad, amor fraternal y caridad. Cada capítulo invita a examinar la propia vida y avanzar hacia un carácter más firme.",
  },
  "hijos-e-hijas-de-dios": {
    title: "Hijos e Hijas de Dios",
    format: "Tapa blanda, 148 x 210 mm",
    price: 9.71,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/hijos-e-hijas-de-dios.jpg",
    description: "Una colección de meditaciones breves sobre la identidad del creyente como hijo de Dios, pensada para el devocional diario. Anima a vivir con la seguridad de quien sabe a quién pertenece.",
  },
  "exaltad-a-jesus": {
    title: "Exaltad a Jesús",
    format: "Tapa blanda, 148 x 210 mm",
    price: 9.72,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/exaltad-a-jesus.jpg",
    description: "Un devocional centrado por completo en la persona de Cristo: su carácter, su amor y su obra de salvación. Cada lectura busca acercar al lector a una relación más cercana con Jesús.",
  },
  "en-los-lugares-celestiales": {
    title: "En los Lugares Celestiales",
    format: "Tapa blanda, 148 x 210 mm",
    price: 9.62,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/en-los-lugares-celestiales.jpg",
    description: "Meditaciones diarias inspiradas en la idea de que el creyente ya vive, en cierto sentido, en comunión con el cielo. Un libro pensado para empezar el día con una mirada puesta en lo eterno.",
  },
  "fe-y-obras": {
    title: "Fe y Obras",
    format: "Tapa blanda, 148 x 210 mm",
    price: 7.25,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/fe-y-obras.jpg",
    description: "Explora la relación entre la fe que salva y las obras que la acompañan, un tema clásico del cristianismo. Ayuda a entender que una fe viva se traduce siempre en una vida transformada.",
  },
  "el-otro-poder": {
    title: "El Otro Poder",
    format: "Tapa blanda, 148 x 210 mm",
    price: 7.53,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/el-otro-poder.jpg",
    description: "Reflexiona sobre el poder del amor, el hogar y la influencia personal frente a otras formas de poder más visibles. Un libro sobre cómo las decisiones cotidianas moldean el carácter y la familia.",
  },
  "el-ministerio-pastoral": {
    title: "El Ministerio Pastoral",
    format: "Tapa blanda, 148 x 210 mm",
    price: 9.07,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/el-ministerio-pastoral.jpg",
    description: "Dirigido a pastores y líderes de iglesia, reúne consejos prácticos sobre el cuidado de la congregación, la predicación y el ejemplo personal. Un manual de referencia para quienes ejercen el ministerio.",
  },
  "el-ministerio-de-publicaciones": {
    title: "El Ministerio de Publicaciones",
    format: "Tapa blanda, 148 x 210 mm",
    price: 9.64,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/el-ministerio-de-publicaciones.jpg",
    description: "Reúne consejos sobre la obra de impresión y distribución de literatura cristiana, un pilar histórico de la difusión del mensaje. De interés especial para quienes trabajan en editoriales o en la venta de libros religiosos.",
  },
  "el-ministerio-de-la-bondad": {
    title: "El Ministerio de la Bondad",
    format: "Tapa blanda, 148 x 210 mm",
    price: 8.73,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/el-ministerio-de-la-bondad.jpg",
    description: "Un llamado a vivir el evangelio a través de actos concretos de bondad y ayuda al necesitado. Muestra cómo la compasión práctica abre puertas que la sola predicación no siempre alcanza.",
  },
  "el-ministerio-medico": {
    title: "El Ministerio Médico",
    format: "Tapa blanda, 148 x 210 mm",
    price: 11.44,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/el-ministerio-medico.jpg",
    description: "Aborda la relación entre la salud física y la obra evangélica, con consejos sobre el cuidado del cuerpo como parte del mensaje cristiano integral. Un referente para quienes trabajan en el área de la salud desde la fe.",
  },
  "el-hogar-cristiano": {
    title: "El Hogar Cristiano",
    format: "Tapa blanda, 148 x 210 mm",
    price: 10.18,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/el-hogar-cristiano.jpg",
    description: "Un manual clásico sobre la vida familiar: el matrimonio, la crianza de los hijos y la atmósfera del hogar. Sigue siendo, décadas después, una de las obras más consultadas sobre la familia cristiana.",
  },
  "el-evangelismo": {
    title: "El Evangelismo",
    format: "Tapa blanda, 148 x 210 mm",
    price: 11.26,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/el-evangelismo.jpg",
    description: "Reúne principios y métodos para compartir la fe de forma eficaz, con énfasis en el amor y el respeto hacia quien escucha el mensaje. Un recurso práctico para quienes participan en la obra misionera de la iglesia.",
  },
  "el-conflicto-inminente": {
    title: "El Conflicto Inminente",
    format: "Tapa blanda, 148 x 210 mm",
    price: 7.34,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/el-conflicto-inminente.jpg",
    description: "Analiza los grandes acontecimientos finales descritos en la profecía de la Biblia y su relevancia para la vida cristiana actual. Un libro de estudio para quienes se interesan por la escatología bíblica.",
  },
  "el-colportor-evangelico": {
    title: "El Colportor Evangélico",
    format: "Tapa blanda, 148 x 210 mm",
    price: 7.99,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/el-colportor-evangelico.jpg",
    description: "Dirigido a quienes se dedican a la venta y distribución de literatura cristiana puerta a puerta, con consejos prácticos y motivación para esa labor. Un clásico dentro de la tradición del colportaje.",
  },
  "dios-nos-cuida": {
    title: "Dios Nos Cuida",
    format: "Tapa blanda, 148 x 210 mm",
    price: 9.81,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/dios-nos-cuida.jpg",
    description: "Un devocional matutino breve, pensado para leer cada mañana y empezar el día recordando el cuidado providencial de Dios. Fácil de intercalar en cualquier rutina, aunque sea apretada.",
  },
  "de-la-ciudad-al-campo": {
    title: "De la Ciudad al Campo",
    format: "Tapa blanda, 148 x 210 mm",
    price: 7.13,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/de-la-ciudad-al-campo.jpg",
    description: "Reflexiona sobre las ventajas de la vida sencilla en contacto con la naturaleza frente al ritmo agitado de la ciudad. Un libro que insta a repensar el estilo de vida desde una perspectiva cristiana.",
  },
  "la-pasion-del-amor": {
    title: "La Pasión del Amor",
    format: "Tapa blanda, 148 x 210 mm",
    price: 8.51,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/la-pasion-del-amor.jpg",
    description: "Una meditación sobre el amor de Dios manifestado en la cruz, y lo que ese amor significa para la vida diaria del creyente. Un libro breve pensado para la reflexión personal.",
  },
  "cristo-nuestro-salvador": {
    title: "Cristo Nuestro Salvador",
    format: "Tapa blanda, 148 x 210 mm",
    price: 7.43,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/cristo-nuestro-salvador.jpg",
    description: "Una introducción sencilla y accesible a la vida y la obra de Jesús, pensada tanto para nuevos creyentes como para quienes desean repasar lo esencial del evangelio. Ideal como primer libro de estudio sobre la persona de Cristo.",
  },
  "cristo-en-su-santuario": {
    title: "Cristo en Su Santuario",
    format: "Tapa blanda, 148 x 210 mm",
    price: 7.43,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/cristo-en-su-santuario.jpg",
    description: "Explica el simbolismo del santuario de la Biblia y su cumplimiento en la obra de Cristo. Un libro de estudio para profundizar en la doctrina del santuario.",
  },
  "consejos-sobre-la-mayordomia-cristiana": {
    title: "Consejos sobre la Mayordomía Cristiana",
    format: "Tapa blanda, 148 x 210 mm",
    price: 9.01,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/consejos-sobre-la-mayordomia-cristiana.jpg",
    description: "Reúne principios sobre el uso responsable del tiempo, el dinero y los talentos como parte de la vida de fe. Plantea la mayordomía no como obligación, sino como una forma de vivir con propósito.",
  },
  "consejos-sobre-la-obra-de-escuela-sabatica": {
    title: "Consejos sobre la Obra de Escuela Sabática",
    format: "Tapa blanda, 148 x 210 mm",
    price: 8.19,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/consejos-sobre-la-obra-de-escuela-sabatica.jpg",
    description: "Dirigido a maestros y líderes de Escuela Sabática, ofrece orientación práctica para enseñar la Biblia de forma clara y relevante a todas las edades. Un recurso de referencia para quienes sirven en esa área de la iglesia.",
  },
  "consejos-para-los-maestros": {
    title: "Consejos para los Maestros",
    format: "Tapa blanda, 148 x 210 mm",
    price: 10.15,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/consejos-para-los-maestros.jpg",
    description: "Consejos prácticos sobre la vocación docente desde una perspectiva cristiana, con énfasis en la formación del carácter tanto como del intelecto. Útil para educadores en escuelas de la iglesia y también para padres.",
  },
  "consejos-para-la-iglesia": {
    title: "Consejos para la Iglesia",
    format: "Tapa blanda, 148 x 210 mm",
    price: 10.46,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/consejos-para-la-iglesia.jpg",
    description: "Una recopilación de consejos sobre la vida y la organización de la congregación local, pensada para líderes y miembros comprometidos con la salud espiritual de su iglesia.",
  },
  "mensajes-para-los-jovenes": {
    title: "Mensajes para los Jóvenes",
    format: "Tapa blanda, 148 x 210 mm",
    price: null,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/mensajes-para-los-jovenes.jpg",
    description: "Una selección de consejos dirigidos especialmente a los jóvenes, sobre el carácter, las amistades, el estudio y el propósito de vida a la luz de la fe.",
  },
  "testimonios-para-los-ministros": {
    title: "Testimonios para los Ministros",
    format: "Tapa blanda, 148 x 210 mm",
    price: null,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/testimonios-para-los-ministros.jpg",
    description: "Consejos y mensajes dirigidos especialmente a los pastores y obreros evangélicos, sobre el carácter, el estudio y la vida devocional del ministro.",
  },
  "servicio-cristiano": {
    title: "Servicio Cristiano",
    format: "Tapa blanda, 148 x 210 mm",
    price: null,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/servicio-cristiano.jpg",
    description: "Principios sobre el servicio abnegado al prójimo y la obra misionera práctica, como expresión natural de una fe viva.",
  },
  "un-llamado-a-ser-diferente": {
    title: "Un Llamado a Ser Diferente",
    format: "Tapa blanda, 148 x 210 mm",
    price: null,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/un-llamado-a-ser-diferente.jpg",
    description: "Una llamada a vivir un carácter y un estilo de vida distintos a los del mundo, marcados por los principios cristianos en cada aspecto de la vida diaria.",
  },
  "sermones-escogidos-1": {
    title: "Sermones Escogidos 1",
    format: "Tapa blanda, 148 x 210 mm",
    price: null,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/sermones-escogidos.jpg",
    description: "Primer volumen de una selección de sermones predicados por la autora, con mensajes sobre la fe, el carácter cristiano y la esperanza del evangelio.",
  },
  "sermones-escogidos-2": {
    title: "Sermones Escogidos 2",
    format: "Tapa blanda, 148 x 210 mm",
    price: null,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/sermones-escogidos.jpg",
    description: "Segundo volumen de una selección de sermones predicados por la autora, con mensajes sobre la fe, el carácter cristiano y la esperanza del evangelio.",
  },
  "maranatha-el-senor-viene": {
    title: "Maranatha, el Señor Viene",
    format: "Tapa blanda, 148 x 210 mm",
    price: 9.71,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/maranatha-el-senor-viene.jpg",
    description: "Un devocional de lecturas breves centradas en la esperanza de la segunda venida de Cristo, pensado para acompañar el estudio personal día a día.",
  },
  "cada-dia-con-dios": {
    title: "Cada Día con Dios",
    format: "Tapa blanda, 148 x 210 mm",
    price: 9.63,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/cada-dia-con-dios.jpg",
    description: "Un devocional diario, con una lectura breve para cada mañana del año, pensado para acompañar el tiempo personal de oración y estudio.",
  },
  "creencias-de-los-adventistas-del-septimo-dia": {
    title: "Creencias de los Adventistas del Séptimo Día",
    format: "Tapa blanda, 148 x 210 mm",
    price: null,
    author: "Iglesia Adventista del Séptimo Día",
    category: "doctrina",
    categoryLabel: "Doctrina y creencias",
    cover: "img/creencias-de-los-adventistas-del-septimo-dia.jpg",
    description: "Una exposición clara de las doctrinas fundamentales de la Iglesia Adventista del Séptimo Día, pensada tanto para miembros como para quienes se acercan por primera vez a estas creencias.",
  },
  "el-poder-de-la-oracion": {
    title: "El Poder Increíble de la Oración",
    format: "Tapa blanda, 148 x 210 mm",
    price: 7.26,
    author: "Roger J. Morneau",
    category: "doctrina",
    categoryLabel: "Doctrina y creencias",
    cover: "img/el-poder-de-la-oracion.jpg",
    description: "Una recopilación de experiencias reales de oraciones respondidas, relatadas por el propio autor, sobre cómo la oración sostiene, sana y acompaña en los momentos más difíciles de la vida.",
  },
  "alza-tus-ojos": {
    title: "Alza Tus Ojos",
    format: "Tapa blanda, 148 x 210 mm",
    price: 9.62,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/alza-tus-ojos.jpg",
    description: "Un devocional que invita a mirar más allá de las circunstancias diarias hacia la esperanza cristiana, con lecturas breves pensadas para el ánimo y la reflexión.",
  },
  "a-fin-de-conocerle": {
    title: "A Fin de Conocerle",
    format: "Tapa blanda, 148 x 210 mm",
    price: 9.7,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/a-fin-de-conocerle.jpg",
    description: "Un devocional centrado en el deseo de conocer más profundamente el carácter de Cristo a través de la lectura diaria y la meditación.",
  },
  "review-and-herald": {
    title: "Review and Herald",
    format: "Tapa dura, 155 x 235 mm",
    price: null,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/review-and-herald.jpg",
    description: "Una recopilación de artículos publicados originalmente en la histórica revista Review and Herald, con reflexiones sobre la fe, la iglesia y la misión.",
  },
  "la-verdad-acerca-de-los-angeles": {
    title: "La Verdad Acerca de los Ángeles",
    format: "Tapa blanda, 148 x 210 mm",
    price: 8.4,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/la-verdad-acerca-de-los-angeles.jpg",
    description: "Reúne lo que la Biblia y los escritos de la autora enseñan sobre la existencia y la obra de los ángeles, su desempeño en la historia y en la vida del creyente hoy.",
  },
  "la-historia-de-la-redencion": {
    title: "La Historia de la Redención",
    format: "Tapa blanda, 148 x 210 mm",
    price: 10.36,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/la-historia-de-la-redencion.jpg",
    description: "Un recorrido por el gran plan de salvación desde la caída hasta la restauración final, contado como una sola historia continua. Edición en tapa blanda con acabado brillo, pensada para el estudio personal y para regalar.",
  },
  "la-iglesia-remanente": {
    title: "La Iglesia Remanente",
    format: "Tapa blanda, 148 x 210 mm",
    price: 6.98,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/la-iglesia-remanente.jpg",
    description: "Una reflexión sobre la identidad y la misión del pueblo de Dios en el tiempo del fin, a partir de los escritos de la autora. Edición en tapa blanda con acabado brillo, ideal para el estudio personal.",
  },
  "la-maravillosa-gracia-de-dios": {
    title: "La Maravillosa Gracia de Dios",
    format: "Tapa blanda, 148 x 210 mm",
    price: 9.65,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/la-maravillosa-gracia-de-dios.jpg",
    description: "Un compendio devocional sobre la gracia de Dios y su obra en la vida del creyente, con lecturas breves pensadas para acompañar el día a día. Edición en tapa blanda con acabado brillo.",
  },
  "la-musica": {
    title: "La Música",
    format: "Tapa blanda, 148 x 210 mm",
    price: 6.94,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/la-musica.jpg",
    description: "Una recopilación de los escritos de la autora sobre el lugar de la música en el culto y en la vida cristiana. Edición en tapa blanda con acabado brillo, cuidada y de fácil lectura.",
  },
  "la-segunda-venida-y-el-cielo": {
    title: "La Segunda Venida y el Cielo",
    format: "Tapa blanda, 148 x 210 mm",
    price: 7.55,
    author: "Elena G. White",
    category: "elena-white",
    categoryLabel: "Elena G. White",
    cover: "img/la-segunda-venida-y-el-cielo.jpg",
    description: "Una mirada esperanzadora a las promesas de la Biblia sobre el regreso de Cristo y la vida eterna, explicadas con un lenguaje claro y devocional.",
  },
  "biblia-bilingue-rvr-nkjv-marron": {
    title: "Biblia Bilingüe RVR/NKJV, Marrón",
    format: "Tapa dura entelada, dos tonos",
    price: 42.49,
    freeShipping: true,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/biblia-bilingue-rvr-nkjv-marron.jpg",
    description: "Biblia bilingüe con el texto de la Reina Valera Revisada y la New King James Version en columnas, cubierta en dos tonos de marrón. Pensada tanto para el estudio comparado como para practicar inglés junto a la lectura bíblica.",
  },
  "biblia-compacta-fucsia-floral-cierre": {
    title: "Biblia Compacta Letra Grande, Fucsia Floral con Cremallera",
    format: "Tapa blanda, cierre de cremallera",
    price: 31.49,
    freeShipping: true,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/biblia-compacta-fucsia-floral-cierre.jpg",
    description: "Reina-Valera 1960 en formato compacto y letra grande (11 puntos), con cubierta floral en tono fucsia, cremallera e índice lateral. Ideal para llevar cada día.",
  },
  "biblia-apuntes-rosa-floreada": {
    title: "Biblia de Apuntes Tapa Dura Entelada, Rosa Floreada",
    format: "Tapa dura entelada, con banda elástica",
    price: 42.49,
    freeShipping: true,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/biblia-apuntes-rosa-floreada.jpg",
    description: "Reina-Valera 1960, letra de 8,5 puntos, en edición de apuntes: márgenes amplios para anotar, cubierta entelada floral en tono rosa y cierre con banda elástica.",
  },
  "biblia-apuntes-negro": {
    title: "Biblia de Apuntes Tapa Dura, Negro",
    format: "Tapa dura, con banda elástica",
    price: 41.54,
    freeShipping: true,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/biblia-apuntes-negro.jpg",
    description: "Reina-Valera 1960, letra de 8,5 puntos, en edición de apuntes: márgenes amplios para anotar, cubierta lisa en negro y cierre con banda elástica.",
  },
  "biblia-apuntes-negro-oro": {
    title: "Biblia de Apuntes Tapa Dura, Negro/Oro",
    format: "Tapa dura",
    price: 38.70,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/portada-proximamente.jpg",
    description: "Reina-Valera 1960, edición de apuntes con márgenes amplios para anotar, cubierta en negro con detalles dorados.",
  },
  "biblia-apuntes-blanco-negro-floral": {
    title: "Biblia de Apuntes Tapa Dura, Blanco/Negro Floral",
    format: "Tapa dura",
    price: 37.74,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/portada-proximamente.jpg",
    description: "Reina-Valera 1960, edición de apuntes con márgenes amplios para anotar, cubierta floral en blanco y negro.",
  },
  "biblia-apuntes-azul-oscuro-floral": {
    title: "Biblia de Apuntes Tapa Dura, Azul Oscuro Floral",
    format: "Tapa dura",
    price: 37.70,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/portada-proximamente.jpg",
    description: "Reina-Valera 1960, edición de apuntes con márgenes amplios para anotar, cubierta floral en azul oscuro.",
  },
  "biblia-apuntes-azul-celeste-floral": {
    title: "Biblia de Apuntes Tapa Dura, Azul Celeste Floral",
    format: "Tapa dura",
    price: 37.70,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/portada-proximamente.jpg",
    description: "Reina-Valera 1960, edición de apuntes con márgenes amplios para anotar, cubierta floral en azul celeste.",
  },
  "biblia-apuntes-rosa-floral": {
    title: "Biblia de Apuntes Tapa Dura, Rosa Floral",
    format: "Tapa dura",
    price: 37.70,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/portada-proximamente.jpg",
    description: "Reina-Valera 1960, edición de apuntes con márgenes amplios para anotar, cubierta floral en tono rosa.",
  },
  "biblia-apuntes-vino-tinto": {
    title: "Biblia de Apuntes Tapa Dura, Vino Tinto",
    format: "Tapa dura",
    price: 37.70,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/portada-proximamente.jpg",
    description: "Reina-Valera 1960, edición de apuntes con márgenes amplios para anotar, cubierta lisa en vino tinto.",
  },
  "biblia-rvr60-cafe": {
    title: "Biblia RVR60 Letra Grande, Café",
    format: "Tapa dura, imitación piel",
    price: 18.74,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/biblia-rvr60-cafe.jpg",
    description: "Reina-Valera 1960, edición de letra grande (11,5 puntos), tamaño manual (22 x 15 x 3 cm). Incluye palabras de Jesús en rojo, concordancia amplia, concordancia de personajes bíblicos, referencias cruzadas y 32 páginas a todo color con ayudas de estudio: versículos clave de cada libro, genealogía de Jesús, fiestas bíblicas, plano del templo, cronología de reyes y profetas, parábolas y milagros de Jesús, plan de salvación, promesas de Dios, plan de lectura en un año y 12 mapas a todo color. Canto dorado. Cubierta en imitación piel dos tonos grabada, color café.",
  },
  "biblia-rvr60-verde-mariposas": {
    title: "Biblia RVR60 Letra Grande, Verde Mariposas",
    format: "Tapa dura, imitación piel",
    price: 18.74,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/biblia-rvr60-verde-mariposas.jpg",
    description: "Reina-Valera 1960, edición de letra grande (11,5 puntos), tamaño manual (22 x 15 x 3 cm). Incluye palabras de Jesús en rojo, concordancia amplia, concordancia de personajes bíblicos, referencias cruzadas y 32 páginas a todo color con ayudas de estudio: versículos clave de cada libro, genealogía de Jesús, fiestas bíblicas, plano del templo, cronología de reyes y profetas, parábolas y milagros de Jesús, plan de salvación, promesas de Dios, plan de lectura en un año y 12 mapas a todo color. Canto dorado. Cubierta en tono verde menta con motivo de mariposas.",
  },
  "biblia-rvr60-negro": {
    title: "Biblia RVR60 Letra Grande, Negro",
    format: "Tapa dura, imitación piel",
    price: 19.70,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/biblia-rvr60-negro.jpg",
    description: "Reina-Valera 1960, edición de letra grande (11,5 puntos), tamaño manual (22 x 15 x 3 cm). Incluye palabras de Jesús en rojo, concordancia amplia, concordancia de personajes bíblicos, referencias cruzadas y 32 páginas a todo color con ayudas de estudio: versículos clave de cada libro, genealogía de Jesús, fiestas bíblicas, plano del templo, cronología de reyes y profetas, parábolas y milagros de Jesús, plan de salvación, promesas de Dios, plan de lectura en un año y 12 mapas a todo color. Incluye introducciones y abreviaturas de C.H. Spurgeon y J.C. Ryle, y concordancia de 120 páginas. Cubierta negra con canto dorado.",
  },
  "biblia-rvr60-marron": {
    title: "Biblia RVR60 Letra Grande, Marrón",
    format: "Tapa dura, imitación piel",
    price: 19.70,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/biblia-rvr60-marron.jpg",
    description: "Reina-Valera 1960, edición de letra grande (11,5 puntos), tamaño manual (22 x 15 x 3 cm). Incluye palabras de Jesús en rojo, concordancia amplia, concordancia de personajes bíblicos, referencias cruzadas y 32 páginas a todo color con ayudas de estudio: versículos clave de cada libro, genealogía de Jesús, fiestas bíblicas, plano del templo, cronología de reyes y profetas, parábolas y milagros de Jesús, plan de salvación, promesas de Dios, plan de lectura en un año y 12 mapas a todo color. Incluye introducciones y abreviaturas de C.H. Spurgeon y J.C. Ryle, y concordancia de 120 páginas. Cubierta marrón dos tonos con canto dorado.",
  },
  "biblia-rvr60-beige": {
    title: "Biblia RVR60 Letra Grande, Beige",
    format: "Tapa dura, imitación piel",
    price: 18.74,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/portada-proximamente.jpg",
    description: "Reina-Valera 1960, edición de letra grande (11,5 puntos), tamaño manual (22 x 15 x 3 cm). Incluye palabras de Jesús en rojo, concordancia amplia, concordancia de personajes bíblicos, referencias cruzadas y 32 páginas a todo color con ayudas de estudio: versículos clave de cada libro, genealogía de Jesús, fiestas bíblicas, plano del templo, cronología de reyes y profetas, parábolas y milagros de Jesús, plan de salvación, promesas de Dios, plan de lectura en un año y 12 mapas a todo color. Incluye introducciones y abreviaturas de C.H. Spurgeon y J.C. Ryle, y concordancia de 120 páginas. Cubierta en tono beige.",
  },
  "biblia-rvr60-amarillo-abejas-cierre": {
    title: "Biblia RVR60 Letra Grande, Amarillo Abejas, con Cierre",
    format: "Tapa dura, con cierre de cremallera",
    price: 23.49,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/biblia-rvr60-amarillo-abejas-cierre.jpg",
    description: "Reina-Valera 1960, edición de letra grande (11,5 puntos), tamaño manual (22 x 15 x 3 cm). Incluye palabras de Jesús en rojo, concordancia amplia, concordancia de personajes bíblicos, referencias cruzadas y 32 páginas a todo color con ayudas de estudio: versículos clave de cada libro, genealogía de Jesús, fiestas bíblicas, plano del templo, cronología de reyes y profetas, parábolas y milagros de Jesús, plan de salvación, promesas de Dios, plan de lectura en un año y 12 mapas a todo color. Con cierre de cremallera. Cubierta amarilla con motivo de panal y abejas.",
  },
  "biblia-rvr60-verde-olivo-cierre": {
    title: "Biblia RVR60 Letra Grande, Verde Olivo, con Cierre",
    format: "Tapa dura, con cierre de cremallera",
    price: 23.49,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/biblia-rvr60-verde-olivo-cierre.jpg",
    description: "Reina-Valera 1960, edición de letra grande (11,5 puntos), tamaño manual (22 x 15 x 3 cm). Incluye palabras de Jesús en rojo, concordancia amplia, concordancia de personajes bíblicos, referencias cruzadas y 32 páginas a todo color con ayudas de estudio: versículos clave de cada libro, genealogía de Jesús, fiestas bíblicas, plano del templo, cronología de reyes y profetas, parábolas y milagros de Jesús, plan de salvación, promesas de Dios, plan de lectura en un año y 12 mapas a todo color. Con cierre de cremallera. Cubierta en tono verde olivo con motivo vegetal.",
  },
  "biblia-rvr60-marron-elegante-cierre": {
    title: "Biblia RVR60 Letra Grande, Marrón Elegante, con Cierre",
    format: "Tapa dura, con cierre de cremallera",
    price: 23.49,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/biblia-rvr60-marron-elegante-cierre.jpg",
    description: "Reina-Valera 1960, edición de letra grande (11,5 puntos), tamaño manual (22 x 15 x 3 cm). Incluye palabras de Jesús en rojo, concordancia amplia, concordancia de personajes bíblicos, referencias cruzadas y 32 páginas a todo color con ayudas de estudio: versículos clave de cada libro, genealogía de Jesús, fiestas bíblicas, plano del templo, cronología de reyes y profetas, parábolas y milagros de Jesús, plan de salvación, promesas de Dios, plan de lectura en un año y 12 mapas a todo color. Con cierre de cremallera. Cubierta en dos tonos de marrón.",
  },
  "biblia-rvr60-cafe-cierre": {
    title: "Biblia RVR60 Letra Grande, Café, con Cierre",
    format: "Tapa dura, con cierre de cremallera",
    price: 23.49,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/biblia-rvr60-cafe-cierre.jpg",
    description: "Reina-Valera 1960, edición de letra grande (11,5 puntos), tamaño manual (22 x 15 x 3 cm). Incluye palabras de Jesús en rojo, concordancia amplia, concordancia de personajes bíblicos, referencias cruzadas y 32 páginas a todo color con ayudas de estudio: versículos clave de cada libro, genealogía de Jesús, fiestas bíblicas, plano del templo, cronología de reyes y profetas, parábolas y milagros de Jesús, plan de salvación, promesas de Dios, plan de lectura en un año y 12 mapas a todo color. Con cierre de cremallera. Cubierta café con bordes ornamentales grabados.",
  },
  "biblia-rvr60-beige-floral-cierre": {
    title: "Biblia RVR60 Letra Grande, Beige Floral, con Cierre",
    format: "Tapa dura, con cierre de cremallera",
    price: 23.49,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/biblia-rvr60-beige-floral-cierre.jpg",
    description: "Reina-Valera 1960, edición de letra grande (11,5 puntos), tamaño manual (22 x 15 x 3 cm). Incluye palabras de Jesús en rojo, concordancia amplia, concordancia de personajes bíblicos, referencias cruzadas y 32 páginas a todo color con ayudas de estudio: versículos clave de cada libro, genealogía de Jesús, fiestas bíblicas, plano del templo, cronología de reyes y profetas, parábolas y milagros de Jesús, plan de salvación, promesas de Dios, plan de lectura en un año y 12 mapas a todo color. Con cierre de cremallera y canto de color. Cubierta beige con motivo de hojas grabado, imitación piel de alta calidad.",
  },
  "biblia-rvr60-morado-flor-dorada-cierre": {
    title: "Biblia RVR60 Letra Grande, Morado con Flor Dorada, con Cierre",
    format: "Tapa dura, con cierre de cremallera",
    price: 23.49,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/biblia-rvr60-morado-flor-dorada-cierre.jpg",
    description: "Reina-Valera 1960, edición de letra grande (11,5 puntos), tamaño manual (22 x 15 x 3 cm). Incluye palabras de Jesús en rojo, concordancia amplia, concordancia de personajes bíblicos, referencias cruzadas y 32 páginas a todo color con ayudas de estudio: versículos clave de cada libro, genealogía de Jesús, fiestas bíblicas, plano del templo, cronología de reyes y profetas, parábolas y milagros de Jesús, plan de salvación, promesas de Dios, plan de lectura en un año y 12 mapas a todo color. Con cierre de cremallera. Cubierta morada con motivo floral en dorado y negro.",
  },
  "biblia-rvr60-rosa-floral-cierre": {
    title: "Biblia RVR60 Letra Grande, Rosa Floral, con Cierre",
    format: "Tapa dura, con cierre de cremallera",
    price: 23.49,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/portada-proximamente.jpg",
    description: "Reina-Valera 1960, edición de letra grande (11,5 puntos), tamaño manual (22 x 15 x 3 cm). Incluye palabras de Jesús en rojo, concordancia amplia, concordancia de personajes bíblicos, referencias cruzadas y 32 páginas a todo color con ayudas de estudio: versículos clave de cada libro, genealogía de Jesús, fiestas bíblicas, plano del templo, cronología de reyes y profetas, parábolas y milagros de Jesús, plan de salvación, promesas de Dios, plan de lectura en un año y 12 mapas a todo color. Con cierre de cremallera. Cubierta rosa con motivo floral.",
  },
  "biblia-rvr60-negro-cierre": {
    title: "Biblia RVR60 Letra Grande, Negro, con Cierre",
    format: "Tapa dura, con cierre de cremallera",
    price: 23.49,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/biblia-rvr60-negro-cierre.jpg",
    description: "Reina-Valera 1960, edición de letra grande (11,5 puntos), tamaño manual (22 x 15 x 3 cm). Incluye palabras de Jesús en rojo, concordancia amplia, concordancia de personajes bíblicos, referencias cruzadas y 32 páginas a todo color con ayudas de estudio: versículos clave de cada libro, genealogía de Jesús, fiestas bíblicas, plano del templo, cronología de reyes y profetas, parábolas y milagros de Jesús, plan de salvación, promesas de Dios, plan de lectura en un año y 12 mapas a todo color. Con cierre de cremallera. Cubierta negra con textura geométrica grabada.",
  },
  "biblia-rvr60-aguila-cierre": {
    title: "Biblia RVR60 Letra Grande, Águila, con Cierre",
    format: "Tapa dura, con cierre de cremallera",
    price: 23.49,
    author: "Sociedades Bíblicas Unidas",
    category: "biblias",
    categoryLabel: "Biblias",
    cover: "img/biblia-rvr60-aguila-cierre.jpg",
    description: "Reina-Valera 1960, edición de letra grande (11,5 puntos), tamaño manual (22 x 15 x 3 cm). Incluye palabras de Jesús en rojo, concordancia amplia, concordancia de personajes bíblicos, referencias cruzadas y 32 páginas a todo color con ayudas de estudio: versículos clave de cada libro, genealogía de Jesús, fiestas bíblicas, plano del templo, cronología de reyes y profetas, parábolas y milagros de Jesús, plan de salvación, promesas de Dios, plan de lectura en un año y 12 mapas a todo color. Con cierre de cremallera. Cubierta marrón grabada con un águila y el texto de Isaías 40:31.",
  }
};

// Libros que contiene cada colección (cuentan como tantos libros para el envío
// y no llevan descuento por cantidad). Debe coincidir con js/core/cart.js.
const LIBROS_POR_COLECCION = {
  "coleccion-tesoros-de-vida": 5,
  "coleccion-las-bellas-historias-de-la-biblia": 10,
};
const MAX_ITEMS = 30;
const MAX_QTY = 600; // por línea del carrito (pedidos grandes: hay tarifas de envío hasta 500+ ejemplares)

// Envío por PAÍS y nº TOTAL de ejemplares del pedido (los extras de regalo no
// cuentan; cada colección cuenta como sus libros: Tesoros de Vida 5, Las Bellas
// Historias 10). Las tarifas viven en shipping-rates.js (idéntico a
// js/data/shipping-rates.js): coste del transportista + 1,10 €.
const MAX_LIBROS_PEDIDO = 1000;
function costeEnvio(pais, numLibros) {
  return ShippingRates.costeEnvio(pais, numLibros);
}
// Descuento por cantidad del MISMO libro y edición (€ por ejemplar).
// Cambia estos números si quieres más/menos margen. Debe coincidir con js/core/cart.js.
function descuentoPorEjemplar(q) {
  if (q >= 10) return 0.5;
  if (q >= 3) return 0.25;
  return 0;
}

function textoValido(v, max) {
  return typeof v === "string" && v.trim().length > 0 && v.trim().length <= max;
}

// ==========================================================================
// Límite de intentos — evita el abuso de las funciones que se pueden llamar
// SIN haber iniciado sesión, o que aceptan datos "adivinables" (código
// promocional, número de pedido). Usa la colección "limites" que ya estaba
// reservada para esto en firestore.rules (con "allow read, write: if false"
// — nadie puede leerla ni tocarla desde el navegador, solo estas funciones
// con el SDK de administrador).
//
// Funciona con una ventana de tiempo deslizante sencilla: cada "clave"
// lleva su propio contador; al superar "maxIntentos" dentro de "ventanaMs"
// se corta con un error claro, y el contador se reinicia solo cuando pasa
// la ventana. Va dentro de una transacción para que dos peticiones que
// lleguen a la vez (a propósito, para intentar saltárselo) no puedan
// colarse las dos a la vez.
// ==========================================================================
async function comprobarLimite(clave, maxIntentos, ventanaMs) {
  const ref = db.collection("limites").doc(clave);
  const ahora = Date.now();
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const datos = snap.exists ? snap.data() : null;
    const inicio = datos && typeof datos.inicio === "number" ? datos.inicio : null;
    const dentroDeVentana = !!inicio && (ahora - inicio) < ventanaMs;
    const intentos = dentroDeVentana ? (datos.intentos || 0) : 0;

    if (intentos >= maxIntentos) {
      throw new HttpsError(
        "resource-exhausted",
        "Demasiados intentos seguidos. Espera unos minutos y vuelve a intentarlo."
      );
    }

    tx.set(ref, {
      intentos: intentos + 1,
      inicio: dentroDeVentana ? inicio : ahora,
      actualizadoEn: FieldValue.serverTimestamp(),
    });
  });
}

// La IP del navegador que llama a la función (usada para limitar por
// origen las funciones que no requieren sesión iniciada). En Cloud
// Functions v2, detrás del balanceador de Google, la IP real del
// visitante va en la cabecera "x-forwarded-for" (la primera de la lista).
//
// OJO: se usa la ÚLTIMA IP de la lista, no la primera. La primera la puede
// escribir el propio atacante (cabecera inventada) y así se saltaría el límite
// de intentos cambiando de «IP» en cada petición; la última la añade Google y
// no se puede falsear.
function ipDesdeCabeceras(req) {
  const cabecera = req && req.headers && req.headers["x-forwarded-for"];
  if (cabecera) {
    const lista = String(cabecera).split(",").map((s) => s.trim()).filter(Boolean);
    if (lista.length) return lista[lista.length - 1];
  }
  return (req && req.ip) || "desconocida";
}
function ipDeLaPeticion(request) {
  return ipDesdeCabeceras(request.rawRequest);
}

exports.crearPedido = onCall(OPCIONES_LLAMADA, async (request) => {
  const auth = request.auth;
  if (!auth) {
    throw new HttpsError("unauthenticated", "Debes iniciar sesión para completar la compra.");
  }

  // Máximo 8 pedidos por hora por cuenta: suficiente para cualquier compra
  // real (incluida gente que corrige y reintenta), pero corta en seco un
  // script que intentara crear pedidos en bucle.
  await comprobarLimite("crearPedido:" + auth.uid, 8, 60 * 60 * 1000);

  // Cuentas nuevas con correo y contraseña: hay que haber verificado el
  // correo con el código que se envía al registrarse (ver más abajo).
  await exigirCorreoVerificado(auth);

  const data = request.data || {};
  const itemsSolicitados = Array.isArray(data.items) ? data.items : [];
  const envio = data.envio || {};

  if (itemsSolicitados.length === 0) {
    throw new HttpsError("invalid-argument", "El carrito está vacío.");
  }
  if (itemsSolicitados.length > MAX_ITEMS) {
    throw new HttpsError("invalid-argument", "Hay demasiados artículos distintos en el pedido.");
  }
  if (
    !textoValido(envio.nombre, 120) ||
    !textoValido(envio.direccion, 200) ||
    !textoValido(envio.ciudad, 120) ||
    !textoValido(envio.cp, 20)
  ) {
    throw new HttpsError("invalid-argument", "Faltan datos de envío, o son demasiado largos.");
  }
  // País de envío (si no llega, se asume España: direcciones guardadas antiguas)
  // y código postal según el país. Cada país tiene su formato; en España solo
  // península y Baleares, en Portugal solo continental y en Francia solo
  // metropolitana (ver js/data/shipping-rates.js).
  const paisEnvio = typeof envio.pais === "string" && envio.pais ? envio.pais.trim().toUpperCase() : "ES";
  if (!ShippingRates.paisValido(paisEnvio)) {
    throw new HttpsError("invalid-argument", "Ahora mismo no enviamos a ese país. Escríbenos a libreriamayortesoro@gmail.com y lo miramos.");
  }
  const resultadoCP = ShippingRates.validarCP(paisEnvio, envio.cp);
  if (!resultadoCP.ok) {
    throw new HttpsError("invalid-argument", resultadoCP.mensaje);
  }
  const cpLimpio = resultadoCP.cp;
  // El teléfono es opcional (así se indica en el formulario): solo se
  // valida su longitud si el cliente ha escrito algo.
  if (envio.telefono && !textoValido(envio.telefono, 40)) {
    throw new HttpsError("invalid-argument", "El teléfono no es válido.");
  }

  // Recalcula CADA artículo contra el catálogo de arriba: precio, título
  // y formato siempre vienen de aquí, nunca de lo que mande el navegador.
  //
  // Lo ÚNICO que se acepta del navegador es la portada elegida, y solo si
  // coincide con uno de los estilos de la lista blanca de aquí abajo: es
  // el mismo libro al mismo precio, así que no afecta al importe — solo
  // queda anotado en el pedido para saber qué cubierta hay que enviar.
  const itemsFinales = [];
  const gruposCantidad = {}; // id|edición -> { q, elegible }
  let numLibros = 0;
  for (const item of itemsSolicitados) {
    const libro = item && CATALOGO[item.id];
    if (!libro) {
      throw new HttpsError("invalid-argument", "Uno de los libros del pedido ya no existe en el catálogo.");
    }
    if (NO_DISPONIBLES.has(item.id)) {
      throw new HttpsError("failed-precondition", "«" + libro.title + "» no está disponible en la tienda ahora mismo. Quítalo del carrito o escríbenos a libreriamayortesoro@gmail.com y te indicamos dónde conseguirlo.");
    }
    if (!(await stock.hayStock(db, item.id))) {
      throw new HttpsError("failed-precondition", "«" + libro.title + "» está agotado en este momento. Quítalo del carrito o escríbenos a libreriamayortesoro@gmail.com.");
    }
    const cantidad = Math.min(MAX_QTY, Math.max(1, parseInt(item.qty, 10) || 1));
    // La portada elegida se guarda SIEMPRE en el pedido. Si es un estilo conocido
    // se usa su nombre bonito; si es uno nuevo que aún no está en PORTADAS_VALIDAS,
    // se guarda igualmente con su código (solo letras minúsculas, números y guiones)
    // para que nunca se pierda la elección del cliente.
    const portadaSolicitada = typeof item.portada === "string" && /^[a-z0-9-]{1,40}$/.test(item.portada) ? item.portada : null;
    const portada = portadaSolicitada && PORTADAS_VALIDAS[portadaSolicitada] ? portadaSolicitada : null;
    const etiquetaPortada = portada ? PORTADAS_VALIDAS[portada] : (portadaSolicitada ? "Portada: " + portadaSolicitada : null);

    // Libros de la colección Elena G. White con configurador de tapa,
    // tamaño, acabado y papel: el precio y el formato SIEMPRE se
    // recalculan aquí contra la tabla del proveedor (ew-pricing.js), a
    // partir de la combinación que mande el navegador en "item.imp". Si
    // falta o no es válida, se usa la combinación ya publicada del libro
    // — nunca se confía en el precio que mande el navegador.
    let tituloFinal = libro.title;
    let formatoFinal = libro.format + (etiquetaPortada ? " · " + etiquetaPortada : "");
    let precioFinal = libro.price;
    let edicionBase = libro.format;

    if (hasEWPrintOptions(item.id)) {
      const resuelto = resolverImpresion(item.id, item.imp);
      if (!resuelto) {
        throw new HttpsError("invalid-argument", "La edición elegida para «" + libro.title + "» no está disponible.");
      }
      formatoFinal = resuelto.formato + (etiquetaPortada ? " · " + etiquetaPortada : "");
      precioFinal = resuelto.precio;
      edicionBase = resuelto.formato;
    }

    // Cinturón de seguridad: nunca se acepta un libro sin precio válido.
    if (!(Number.isFinite(precioFinal) && precioFinal > 0)) {
      throw new HttpsError("failed-precondition", "«" + libro.title + "» no se puede comprar directamente. Consúltanos la disponibilidad.");
    }

    const librosColeccion = LIBROS_POR_COLECCION[item.id] || 0;
    const esColeccion = librosColeccion > 0;
    numLibros += cantidad * (esColeccion ? librosColeccion : 1);
    const claveGrupo = item.id + "|" + edicionBase;
    if (!gruposCantidad[claveGrupo]) {
      gruposCantidad[claveGrupo] = { q: 0, elegible: !esColeccion && !libro.freeShipping };
    }
    gruposCantidad[claveGrupo].q += cantidad;

    itemsFinales.push({
      id: item.id,
      titulo: tituloFinal,
      formato: formatoFinal,
      portada: portada || portadaSolicitada,
      precio: precioFinal,
      cantidad: cantidad,
      envioGratis: !!libro.freeShipping,
    });
    // Extras de regalo de ESTE libro, como líneas aparte del pedido: así el
    // subtotal, el IVA, Stripe y el correo de confirmación funcionan igual
    // que siempre, sin tocar nada más.
    for (const linea of lineasDeRegalo(item.regalo, cantidad, libro.title)) {
      itemsFinales.push(linea);
    }
  }

  if (numLibros > MAX_LIBROS_PEDIDO) {
    throw new HttpsError("invalid-argument", "Un pedido admite como máximo " + MAX_LIBROS_PEDIDO + " libros. Divide el pedido en dos o escríbenos a libreriamayortesoro@gmail.com.");
  }
  const subtotal = itemsFinales.reduce((sum, it) => sum + it.precio * it.cantidad, 0);
  // Descuento por cantidad: solo entre ejemplares del MISMO libro y edición.
  let descuentoCantidad = 0;
  for (const g of Object.values(gruposCantidad)) {
    if (g.elegible) descuentoCantidad += descuentoPorEjemplar(g.q) * g.q;
  }
  descuentoCantidad = Math.round(descuentoCantidad * 100) / 100;
  // Envío gratis solo si TODOS los libros del pedido lo llevan incluido
  // (mismo criterio que en js/core/cart.js); si no, se cobra el envío según país y nº de ejemplares.
  // Solo a España (así se prometió en las fichas): a otros países se cobra la tarifa.
  const todosEnvioGratis = paisEnvio === "ES" && itemsFinales.every((it) => it.envioGratis);
  const gastosEnvio = todosEnvioGratis ? 0 : costeEnvio(paisEnvio, numLibros);
  const subtotalRedondeado = Math.round(subtotal * 100) / 100;

  // Nombre y correo del cliente: se leen de la cuenta autenticada, no del
  // formulario, para que nadie pueda hacerse pasar por otra persona.
  const usuario = await getAuth().getUser(auth.uid);
  // Código de pedido "LT-" + 6 cifras aleatorias, comprobando que no exista ya
  // (antes se usaban los últimos 6 dígitos de la hora: se repetían cada ~16 min
  // y dos pedidos podían acabar con el mismo número).
  let numero = "";
  for (let intento = 0; intento < 8; intento++) {
    const candidato = "LT-" + String(require("crypto").randomInt(0, 1000000)).padStart(6, "0");
    const existe = await db.collection("pedidos").where("numero", "==", candidato).limit(1).get();
    if (existe.empty) { numero = candidato; break; }
  }
  if (!numero) {
    throw new HttpsError("internal", "No se ha podido generar el número de pedido. Inténtalo de nuevo.");
  }
  const ref = db.collection("pedidos").doc();

  // ---- Código promocional (opcional) ------------------------------------
  // Se comprueba y se "gasta" (contador de usos) dentro de la MISMA
  // transacción en la que se guarda el pedido: así, si dos compras con el
  // mismo código de usos limitados llegan a la vez, nunca pueden agotar
  // entre las dos más usos de los que el código permite en realidad.
  const codigoPromo = typeof data.codigoPromo === "string" ? data.codigoPromo.trim().toUpperCase() : "";
  let descuento = 0;
  let promoAplicada = null;

  // Método de pago elegido en el carrito: solo "tarjeta" (Stripe) o "bizum"
  // (pago manual, verificado a mano desde el panel de administración). Si
  // llega cualquier otro valor, se asume "tarjeta" por seguridad.
  const metodoPago = data.metodoPago === "bizum" ? "bizum" : "tarjeta";
  // Bizum solo funciona con cuentas españolas.
  if (metodoPago === "bizum" && paisEnvio !== "ES") {
    throw new HttpsError("invalid-argument", "Bizum solo está disponible para envíos a España. Elige pago con tarjeta.");
  }

  function construirPedido() {
    const total = Math.max(0, Math.round((subtotalRedondeado + gastosEnvio - descuentoCantidad - descuento) * 100) / 100);
    return {
      numero,
      uid: auth.uid,
      clienteNombre: usuario.displayName || envio.nombre.trim(),
      clienteEmail: usuario.email || "",
      envio: {
        nombre: envio.nombre.trim(),
        direccion: envio.direccion.trim(),
        ciudad: envio.ciudad.trim(),
        cp: cpLimpio,
        pais: paisEnvio,
        telefono: envio.telefono ? envio.telefono.trim() : "",
      },
      items: itemsFinales,
      subtotal: subtotalRedondeado,
      gastosEnvio,
      descuentoCantidad,
      descuento,
      promoAplicada,
      total,
      metodoPago,
      estado: "pendiente",
      // "pagado" es independiente de "estado" (que refleja el envío del
      // pedido, no el cobro). Empieza en false y solo lo cambia a true el
      // webhook de Stripe, cuando el pago se ha confirmado de verdad.
      pagado: false,
      createdAt: FieldValue.serverTimestamp(),
    };
  }

  if (codigoPromo) {
    const promoRef = db.collection("promos").doc(codigoPromo);
    const usoRef = promoRef.collection("usos").doc(auth.uid);

    await db.runTransaction(async (tx) => {
      const promoSnap = await tx.get(promoRef);
      if (!promoSnap.exists) {
        throw new HttpsError("failed-precondition", "Ese código promocional no existe.");
      }
      const promo = promoSnap.data();

      if (!promo.activo) {
        throw new HttpsError("failed-precondition", "Ese código promocional ya no está activo.");
      }
      if (promo.caduca && promo.caduca.toMillis() < Date.now()) {
        throw new HttpsError("failed-precondition", "Ese código promocional ha caducado.");
      }
      if (typeof promo.minimoCompra === "number" && subtotalRedondeado < promo.minimoCompra) {
        throw new HttpsError(
          "failed-precondition",
          "Ese código requiere una compra mínima de " + promo.minimoCompra.toFixed(2).replace(".", ",") + " €."
        );
      }
      if (typeof promo.maxUsos === "number" && (promo.usosTotales || 0) >= promo.maxUsos) {
        throw new HttpsError("failed-precondition", "Ese código promocional ha alcanzado su límite de usos.");
      }
      if (typeof promo.usosPorCliente === "number") {
        const usoSnap = await tx.get(usoRef);
        const usosCliente = usoSnap.exists ? (usoSnap.data().veces || 0) : 0;
        if (usosCliente >= promo.usosPorCliente) {
          throw new HttpsError("failed-precondition", "Ya has usado ese código promocional el máximo de veces permitido.");
        }
      }

      const bruto = promo.tipo === "porcentaje" ? (subtotalRedondeado - descuentoCantidad) * (promo.valor / 100) : promo.valor;
      // El descuento nunca puede ser negativo ni superar el propio
      // subtotal, así el pedido nunca puede salir a coste negativo.
      descuento = Math.max(0, Math.min(subtotalRedondeado - descuentoCantidad, Math.round(bruto * 100) / 100));
      promoAplicada = { codigo: codigoPromo, tipo: promo.tipo, valor: promo.valor, descuento };

      tx.update(promoRef, { usosTotales: FieldValue.increment(1) });
      tx.set(
        usoRef,
        { veces: FieldValue.increment(1), ultimoUso: FieldValue.serverTimestamp() },
        { merge: true }
      );
      tx.set(ref, construirPedido());
    });
  } else {
    await ref.set(construirPedido());
  }

  const pedidoFinal = construirPedido();

  // El pedido ya está creado (aunque el pago todavía no se haya confirmado):
  // ya no tiene sentido recordarle a este cliente que "dejó cosas en el
  // carrito", porque ya ha dado el paso de pedir. Si finalmente no paga, el
  // aviso lo manda "recordatorioCarritoAbandonado" más abajo a partir del
  // propio pedido (pagado: false), no de este documento. Es un borrado "a
  // mejor esfuerzo": si falla (por lo que sea) no debe romper la compra.
  await db.collection("carritosAbandonados").doc(auth.uid).delete().catch(() => {});

  // Devolvemos al navegador el pedido ya calculado por el servidor, para
  // que pueda mostrar la confirmación y enviar los correos con estos
  // datos reales (no con los que él mismo había propuesto).
  return {
    id: ref.id,
    numero: pedidoFinal.numero,
    items: pedidoFinal.items,
    subtotal: pedidoFinal.subtotal,
    gastosEnvio: pedidoFinal.gastosEnvio,
    descuentoCantidad: pedidoFinal.descuentoCantidad,
    descuento: pedidoFinal.descuento,
    total: pedidoFinal.total,
    clienteNombre: pedidoFinal.clienteNombre,
    clienteEmail: pedidoFinal.clienteEmail,
    envio: pedidoFinal.envio,
  };
});

// ==========================================================================
// "marcarPedidoPagado" — el admin confirma a mano un pago por Bizum.
// Solo la usa el panel de administración (js/admin/admin.js) para los pedidos con
// metodoPago "bizum": tras comprobar en su propia app de banco que el
// ingreso ha llegado, marca el pedido como pagado. Ni el cliente ni las
// reglas de Firestore pueden tocar "pagado" directamente (ver
// firestore.rules) — este es el único camino, aparte del webhook de
// Stripe, y solo funciona para el UID del administrador.
// ==========================================================================
exports.marcarPedidoPagado = onCall(OPCIONES_LLAMADA, async (request) => {
  const auth = request.auth;
  const ADMIN_UIDS = ["EPkK3ItKBRhA5bNeqs9PKbM0svB3", "RnQM0DI9orPiC66aB1ScrtyBYtA2"];
  if (!auth || !ADMIN_UIDS.includes(auth.uid)) {
    throw new HttpsError("permission-denied", "Solo el administrador puede confirmar un pago.");
  }

  const pedidoId = request.data && request.data.pedidoId;
  if (!pedidoId || typeof pedidoId !== "string") {
    throw new HttpsError("invalid-argument", "Falta el identificador del pedido.");
  }

  const ref = db.collection("pedidos").doc(pedidoId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "Ese pedido no existe.");
  }
  if (snap.data().metodoPago !== "bizum") {
    throw new HttpsError("failed-precondition", "Esta acción es solo para pedidos pagados por Bizum.");
  }

  await ref.update({ pagado: true, confirmadoPorAdminEn: FieldValue.serverTimestamp() });
  return { ok: true };
});

// ==========================================================================
// "validarPromo" — vista previa de un código promocional antes de pagar
// (se llama desde el carrito, según el cliente escribe el código). Solo
// COMPRUEBA si el código es válido y cuánto descuento daría: no gasta
// ningún uso. Eso solo ocurre de verdad dentro de "crearPedido", cuando
// el pedido llega a crearse. Por eso es normal poder "previsualizar" un
// código varias veces sin gastarlo.
//
// El subtotal se recalcula aquí desde el catálogo real (igual que en
// "crearPedido"): nunca nos fiamos de un subtotal que mande el navegador,
// para que la comprobación de "compra mínima" no se pueda falsear.
// ==========================================================================
exports.validarPromo = onCall(OPCIONES_LLAMADA, async (request) => {
  // Máximo 20 códigos probados cada 10 minutos por IP: de sobra para
  // alguien tecleando un código a mano (incluso si se equivoca varias
  // veces), pero frena un intento de "adivinar" códigos por fuerza bruta.
  await comprobarLimite("validarPromo:" + ipDeLaPeticion(request), 20, 10 * 60 * 1000);

  const data = request.data || {};
  const codigo = typeof data.codigo === "string" ? data.codigo.trim().toUpperCase() : "";
  if (!codigo) {
    throw new HttpsError("invalid-argument", "Escribe un código.");
  }

  const itemsSolicitados = Array.isArray(data.items) ? data.items : [];
  let subtotal = 0;
  for (const item of itemsSolicitados) {
    const libro = item && CATALOGO[item.id];
    if (!libro) continue;
    const cantidad = Math.min(MAX_QTY, Math.max(1, parseInt(item.qty, 10) || 1));
    subtotal += libro.price * cantidad;
  }
  subtotal = Math.round(subtotal * 100) / 100;

  const promoRef = db.collection("promos").doc(codigo);
  const promoSnap = await promoRef.get();
  if (!promoSnap.exists) {
    throw new HttpsError("not-found", "Ese código no existe.");
  }
  const promo = promoSnap.data();

  if (!promo.activo) {
    throw new HttpsError("failed-precondition", "Ese código ya no está activo.");
  }
  if (promo.caduca && promo.caduca.toMillis() < Date.now()) {
    throw new HttpsError("failed-precondition", "Ese código ha caducado.");
  }
  if (typeof promo.minimoCompra === "number" && subtotal < promo.minimoCompra) {
    throw new HttpsError(
      "failed-precondition",
      "Ese código requiere una compra mínima de " + promo.minimoCompra.toFixed(2).replace(".", ",") + " €."
    );
  }
  if (typeof promo.maxUsos === "number" && (promo.usosTotales || 0) >= promo.maxUsos) {
    throw new HttpsError("failed-precondition", "Ese código ha alcanzado su límite de usos.");
  }
  if (request.auth && typeof promo.usosPorCliente === "number") {
    const usoSnap = await promoRef.collection("usos").doc(request.auth.uid).get();
    const usosCliente = usoSnap.exists ? (usoSnap.data().veces || 0) : 0;
    if (usosCliente >= promo.usosPorCliente) {
      throw new HttpsError("failed-precondition", "Ya has usado ese código el máximo de veces permitido.");
    }
  }

  const bruto = promo.tipo === "porcentaje" ? subtotal * (promo.valor / 100) : promo.valor;
  const descuento = Math.max(0, Math.min(subtotal, Math.round(bruto * 100) / 100));

  return { codigo, tipo: promo.tipo, valor: promo.valor, descuento, subtotal };
});

// ==========================================================================
// "crearIntentPago" — crea un PaymentIntent en Stripe para procesar
// el cobro nativo dentro de la propia web mediante Stripe Elements.
// ==========================================================================
exports.crearIntentPago = onCall({ ...OPCIONES_LLAMADA, secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  const auth = request.auth;
  if (!auth) {
    throw new HttpsError("unauthenticated", "Debes iniciar sesión para pagar.");
  }

  // Máximo 15 intentos de pago por hora por cuenta: cubre reintentos
  // normales (tarjeta rechazada, red, etc.) sin dejar la puerta abierta a
  // que alguien machaque la API de Stripe desde una sola cuenta.
  await comprobarLimite("crearIntentPago:" + auth.uid, 15, 60 * 60 * 1000);

  const pedidoId = request.data && request.data.pedidoId;
  if (!pedidoId || typeof pedidoId !== "string") {
    throw new HttpsError("invalid-argument", "Falta el identificador del pedido.");
  }

  const ref = db.collection("pedidos").doc(pedidoId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "Ese pedido no existe.");
  }
  const pedido = snap.data();

  if (pedido.uid !== auth.uid) {
    throw new HttpsError("permission-denied", "Este pedido no te pertenece.");
  }
  if (pedido.pagado) {
    throw new HttpsError("failed-precondition", "Este pedido ya está pagado.");
  }

  const stripe = require("stripe")(STRIPE_SECRET_KEY.value().trim());

  try {
    const paymentIntent = await stripe.paymentIntents.create({
      amount: Math.round(pedido.total * 100), // Importe en céntimos
      currency: "eur",
      receipt_email: pedido.clienteEmail || undefined,
      metadata: { pedidoId: pedidoId },
      automatic_payment_methods: { enabled: true },
    });

    return { clientSecret: paymentIntent.client_secret };
  } catch (err) {
    console.error("STRIPE ERROR al crear PaymentIntent:", err.type || "", err.message || err);
    throw new HttpsError("internal", "No se pudo iniciar el proceso de pago seguro.");
  }
});

// ==========================================================================
// "crearSesionPago" — a partir de un pedido ya creado (por "crearPedido"),
// abre una sesión de pago redireccionada en Stripe Checkout. Se conserva
// por compatibilidad con métodos de pago externos si los necesitas.
// ==========================================================================
exports.crearSesionPago = onCall({ ...OPCIONES_LLAMADA, secrets: [STRIPE_SECRET_KEY] }, async (request) => {
  const auth = request.auth;
  if (!auth) {
    throw new HttpsError("unauthenticated", "Debes iniciar sesión para pagar.");
  }

  await comprobarLimite("crearSesionPago:" + auth.uid, 15, 60 * 60 * 1000);

  const pedidoId = request.data && request.data.pedidoId;
  if (!pedidoId || typeof pedidoId !== "string") {
    throw new HttpsError("invalid-argument", "Falta el identificador del pedido.");
  }

  const ref = db.collection("pedidos").doc(pedidoId);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new HttpsError("not-found", "Ese pedido no existe.");
  }
  const pedido = snap.data();

  if (pedido.uid !== auth.uid) {
    throw new HttpsError("permission-denied", "Este pedido no te pertenece.");
  }
  if (pedido.pagado) {
    throw new HttpsError("failed-precondition", "Este pedido ya está pagado.");
  }

  const stripe = require("stripe")(STRIPE_SECRET_KEY.value().trim());

  let lineItems;
  if ((pedido.descuento || 0) + (pedido.descuentoCantidad || 0) > 0) {
    // Con código promocional, Stripe no admite líneas negativas: se cobra
    // UNA línea con el total real del pedido (ya con descuento y envío).
    lineItems = [{
      price_data: {
        currency: "eur",
        unit_amount: Math.round(pedido.total * 100),
        product_data: { name: "Pedido " + (pedido.numero || pedidoId) + " (descuento y envío incluidos)" },
      },
      quantity: 1,
    }];
  } else {
    lineItems = (pedido.items || []).map(function (it) {
      return {
        price_data: {
          currency: "eur",
          unit_amount: Math.round(it.precio * 100),
          product_data: { name: it.titulo + (it.formato ? " (" + it.formato + ")" : "") },
        },
        quantity: it.cantidad,
      };
    });
    if (pedido.gastosEnvio) {
      lineItems.push({
        price_data: {
          currency: "eur",
          unit_amount: Math.round(pedido.gastosEnvio * 100),
          product_data: { name: "Gastos de envío" },
        },
        quantity: 1,
      });
    }
  }

  let session;
  try {
    session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: lineItems,
      customer_email: pedido.clienteEmail || undefined,
      client_reference_id: pedidoId,
      metadata: { pedidoId: pedidoId },
      success_url: SITE_URL + "/carrito.html?pago=exito&pedido=" + encodeURIComponent(pedidoId) + "&session_id={CHECKOUT_SESSION_ID}",
      cancel_url: SITE_URL + "/carrito.html?pago=cancelado&pedido=" + encodeURIComponent(pedidoId),
    });
  } catch (err) {
    console.error("STRIPE ERROR al crear la sesión de pago:", err.type || "", err.message || err);
    throw new HttpsError("internal", "Stripe no ha podido abrir el pago (" + (err.type || "error desconocido") + "). Revisa la clave de Stripe.");
  }

  return { url: session.url };
});

// --- Correos del servidor para pedidos pagados / reembolsos -----------------
function eurES(n) { return Number(n || 0).toFixed(2).replace(".", ",") + " €"; }
function htmlResumenPedido(p) {
  const filas = (p.items || []).map((it) =>
    "<tr><td style=\"padding:6px 8px;border-bottom:1px solid #eee\">" + it.cantidad + " × " + escapeHtml(it.titulo || "") +
    (it.formato ? "<br><small style=\"color:#777\">" + escapeHtml(it.formato) + "</small>" : "") +
    "</td><td style=\"padding:6px 8px;border-bottom:1px solid #eee;text-align:right;white-space:nowrap\">" + eurES(it.precio * it.cantidad) + "</td></tr>"
  ).join("");
  const desc = (p.descuento || 0) + (p.descuentoCantidad || 0);
  return "<table style=\"width:100%;border-collapse:collapse;font-size:14px\">" + filas + "</table>" +
    "<p style=\"text-align:right;margin:10px 0 0\">Subtotal: " + eurES(p.subtotal) + "<br>Envío: " + (p.gastosEnvio ? eurES(p.gastosEnvio) : "Gratis") +
    (desc > 0 ? "<br>Descuentos: -" + eurES(desc) : "") + "<br><strong>Total: " + eurES(p.total) + "</strong></p>";
}
async function enviarCorreosPedidoPagado(p) {
  const transporter = crearTransporterGmail();
  const from = '"Librería tu mayor tesoro" <' + GMAIL_USER.value().trim() + ">";
  const envio = p.envio || {};
  const nombrePais = (ShippingRates.PAISES[envio.pais] || ShippingRates.PAISES.ES).nombre;
  const direccion = escapeHtml([envio.direccion, [envio.cp, envio.ciudad].filter(Boolean).join(" "), nombrePais].filter(Boolean).join(", "));
  const enlace = SITE_URL + "/seguimiento.html?numero=" + encodeURIComponent(p.numero || "");
  const marco = (titulo, cuerpo) =>
    '<div style="font-family:Georgia,serif;max-width:560px;margin:0 auto;color:#2b2b2b"><h2 style="color:#20304f;margin-bottom:4px">' + titulo + "</h2>" + cuerpo +
    '<p style="font-size:0.85em;color:#777">Cualquier duda, escríbenos a <a href="mailto:libreriamayortesoro@gmail.com">libreriamayortesoro@gmail.com</a>.</p></div>';

  await transporter.sendMail({
    from, to: p.clienteEmail,
    subject: "Hemos recibido tu pago — pedido " + (p.numero || ""),
    html: marco("¡Gracias por tu compra!",
      "<p>Hola" + (p.clienteNombre ? ", " + escapeHtml(p.clienteNombre) : "") + ": hemos recibido tu pago del pedido <strong>" + escapeHtml(p.numero || "") + "</strong>. Lo preparamos y te avisaremos cuando salga.</p>" +
      htmlResumenPedido(p) + "<p><strong>Dirección de envío:</strong><br>" + escapeHtml(envio.nombre || "") + "<br>" + direccion + "</p>" +
      '<p style="text-align:center;margin:22px 0"><a href="' + enlace + '" style="background:#20304f;color:#f6efe2;padding:12px 26px;border-radius:6px;text-decoration:none;font-weight:bold">Seguir mi pedido</a></p>'),
  });
  await transporter.sendMail({
    from, to: "libreriamayortesoro@gmail.com",
    subject: "💳 Pedido PAGADO " + (p.numero || "") + " — " + eurES(p.total),
    html: marco("Nuevo pedido pagado con tarjeta",
      "<p><strong>" + escapeHtml(p.numero || "") + "</strong> — " + escapeHtml(p.clienteNombre || "") + " (" + escapeHtml(p.clienteEmail || "") + ")</p>" +
      htmlResumenPedido(p) + "<p><strong>Enviar a:</strong><br>" + escapeHtml(envio.nombre || "") + "<br>" + direccion +
      (envio.telefono ? "<br>Tel: " + escapeHtml(envio.telefono) : "") + "</p>"),
  });
}
async function enviarCorreoReembolso(p, importe, total) {
  const transporter = crearTransporterGmail();
  const from = '"Librería tu mayor tesoro" <' + GMAIL_USER.value().trim() + ">";
  const yaEnviado = p.estado === "enviado" || p.estado === "entregado";
  await transporter.sendMail({
    from, to: "libreriamayortesoro@gmail.com",
    subject: "↩️ Reembolso " + (total ? "TOTAL" : "parcial") + " — pedido " + (p.numero || ""),
    html: "<p>Has reembolsado <strong>" + eurES(importe) + "</strong> del pedido <strong>" + escapeHtml(p.numero || "") + "</strong> (" + escapeHtml(p.clienteEmail || "") + ").</p>" +
      (total ? "<p>El pedido ha quedado marcado como <strong>no pagado / reembolsado</strong>." + (yaEnviado ? " ⚠️ Ya constaba como «" + escapeHtml(p.estado) + "»: revisa si hay que recuperar el paquete." : " Si aún no lo has enviado, no lo envíes.") + "</p>" : ""),
  });
  if (p.clienteEmail) {
    await transporter.sendMail({
      from, to: p.clienteEmail,
      subject: "Reembolso de tu pedido " + (p.numero || ""),
      html: '<div style="font-family:Georgia,serif;max-width:520px;margin:0 auto;color:#2b2b2b"><h2 style="color:#20304f">Reembolso realizado</h2>' +
        "<p>Te hemos reembolsado <strong>" + eurES(importe) + "</strong> del pedido <strong>" + escapeHtml(p.numero || "") + "</strong>. Según tu banco, puede tardar entre 5 y 10 días laborables en verse reflejado en tu cuenta.</p>" +
        '<p style="font-size:0.85em;color:#777">Cualquier duda, escríbenos a <a href="mailto:libreriamayortesoro@gmail.com">libreriamayortesoro@gmail.com</a>.</p></div>',
    }).catch((e) => console.error("Correo de reembolso al cliente:", e));
  }
}

// ==========================================================================
// "stripeWebhook" — Stripe llama aquí cuando un pago se completa de verdad.
// Es la ÚNICA forma en que un pedido pasa a "pagado": nunca se fía de lo
// que diga el navegador (el navegador podría "fingir" haber pagado).
// ==========================================================================
exports.stripeWebhook = onRequest({ secrets: [STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, GMAIL_USER, GMAIL_APP_PASSWORD] }, async (req, res) => {
  const stripe = require("stripe")(STRIPE_SECRET_KEY.value());

  let event;
  try {
    event = stripe.webhooks.constructEvent(req.rawBody, req.headers["stripe-signature"], STRIPE_WEBHOOK_SECRET.value());
  } catch (err) {
    console.error("Firma de webhook de Stripe inválida:", err.message);
    res.status(400).send("Firma inválida");
    return;
  }

  // ---- Pago completado: marcar pagado + correos (cliente y tienda) desde el servidor
  if (event.type === "checkout.session.completed" || event.type === "payment_intent.succeeded") {
    const object = event.data.object;
    const pedidoId = object.metadata && object.metadata.pedidoId;
    if (pedidoId) {
      const ref = db.collection("pedidos").doc(pedidoId);
      const paymentIntentId = event.type === "payment_intent.succeeded" ? object.id : (object.payment_intent || null);
      let pedidoParaCorreo = null;
      try {
        pedidoParaCorreo = await db.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          if (!snap.exists) return null;
          const d = snap.data();
          const cambios = { stripePaymentIntentId: paymentIntentId || d.stripePaymentIntentId || null };
          if (!d.stripePaymentId) cambios.stripePaymentId = object.id;
          if (!d.reembolsado) {
            cambios.pagado = true;
            if (!d.pagoConfirmadoEn) cambios.pagoConfirmadoEn = FieldValue.serverTimestamp();
          }
          // "Reclamamos" el envío del correo dentro de la transacción: si Stripe
          // repite el aviso, solo el primero manda los correos.
          const primeraVez = !d.correoPagoEnviadoEn && !d.reembolsado;
          if (primeraVez) cambios.correoPagoEnviadoEn = FieldValue.serverTimestamp();
          tx.update(ref, cambios);
          return primeraVez ? d : null;
        });
      } catch (err) {
        console.error("No se pudo marcar el pedido " + pedidoId + " como pagado:", err);
        res.status(500).send("error");
        return;
      }
      if (pedidoParaCorreo) {
        try {
          await enviarCorreosPedidoPagado(pedidoParaCorreo);
        } catch (err) {
          console.error("No se pudieron enviar los correos del pedido " + pedidoId + ":", err);
          // Liberamos la marca y respondemos error: Stripe reintentará el aviso.
          await ref.update({ correoPagoEnviadoEn: FieldValue.delete() }).catch(() => {});
          res.status(500).send("error correo");
          return;
        }
      }
    }
  }

  // ---- Reembolso (total o parcial) hecho desde el panel de Stripe
  if (event.type === "charge.refunded") {
    const charge = event.data.object;
    try {
      let doc = null;
      if (charge.payment_intent) {
        const q = await db.collection("pedidos").where("stripePaymentIntentId", "==", charge.payment_intent).limit(1).get();
        if (!q.empty) doc = q.docs[0];
        if (!doc) {
          const q2 = await db.collection("pedidos").where("stripePaymentId", "==", charge.payment_intent).limit(1).get();
          if (!q2.empty) doc = q2.docs[0];
        }
      }
      if (!doc && charge.metadata && charge.metadata.pedidoId) {
        const d0 = await db.collection("pedidos").doc(charge.metadata.pedidoId).get();
        if (d0.exists) doc = d0;
      }
      if (!doc) {
        console.error("charge.refunded: no se encontró el pedido del cobro " + charge.id);
      } else {
        const d = doc.data();
        const reembolsadoCent = charge.amount_refunded || 0;
        const total = reembolsadoCent >= (charge.amount || 0);
        if (Math.round((d.importeReembolsado || 0) * 100) !== reembolsadoCent) {
          const cambios = {
            importeReembolsado: reembolsadoCent / 100,
            reembolsadoEn: FieldValue.serverTimestamp(),
          };
          if (total) { cambios.reembolsado = true; cambios.pagado = false; }
          await doc.ref.update(cambios);
          await enviarCorreoReembolso(d, reembolsadoCent / 100, total);
        }
      }
    } catch (err) {
      console.error("Error procesando el reembolso:", err);
      res.status(500).send("error");
      return;
    }
  }

  // ---- Disputa / contracargo: aviso urgente a la tienda
  if (event.type === "charge.dispute.created") {
    try {
      const disp = event.data.object;
      const transporter = crearTransporterGmail();
      await transporter.sendMail({
        from: '"Librería tu mayor tesoro" <' + GMAIL_USER.value().trim() + ">",
        to: "libreriamayortesoro@gmail.com",
        subject: "⚠️ Disputa abierta en Stripe (contracargo)",
        html: "<p>Un cliente ha abierto una <strong>disputa</strong> por un pago de " + ((disp.amount || 0) / 100).toFixed(2) + " € (motivo: " + escapeHtml(disp.reason || "?") + ").</p>" +
              "<p>Entra en Stripe → Pagos → Disputas y responde con pruebas antes de la fecha límite, o pierdes el importe más una tarifa.</p>",
      });
    } catch (err) {
      console.error("No se pudo avisar de la disputa:", err);
    }
  }

  res.status(200).send("ok");
});

// ==========================================================================
// "buscarPedidoPublico" — seguimiento de pedido sin iniciar sesión
// --------------------------------------------------------------------------
// Página seguimiento.html: el cliente escribe su número de pedido (el que
// recibe por correo, tipo "LT-123456") y el email con el que compró. Esos
// dos datos juntos hacen de "contraseña" del pedido — por eso esta función
// no requiere sesión iniciada (funciona igual para invitados) pero SÍ exige
// que ambos coincidan con el pedido real antes de devolver nada.
// Solo se devuelven los campos necesarios para mostrar el estado: nunca el
// uid del cliente ni nada que no sea de ese pedido en concreto.
// ==========================================================================
exports.buscarPedidoPublico = onCall(OPCIONES_LLAMADA, async (request) => {
  // Esta función no exige sesión iniciada (funciona para invitados), así
  // que sin límite alguien podría probar miles de combinaciones de número
  // de pedido + email por fuerza bruta hasta acertar con una real. Máximo
  // 15 intentos por hora por IP: de sobra para consultar tu propio pedido
  // (incluso si te equivocas escribiendo el correo un par de veces).
  await comprobarLimite("buscarPedidoPublico:" + ipDeLaPeticion(request), 15, 60 * 60 * 1000);

  const data = request.data || {};
  const numero = typeof data.numero === "string" ? data.numero.trim().toUpperCase() : "";
  const email = typeof data.email === "string" ? data.email.trim().toLowerCase() : "";

  if (!numero || !email || numero.length > 40 || email.length > 200) {
    throw new HttpsError("invalid-argument", "Escribe el número de pedido y el correo con el que compraste.");
  }

  const snap = await db.collection("pedidos").where("numero", "==", numero).limit(1).get();
  if (snap.empty) {
    throw new HttpsError("not-found", "No hemos encontrado ningún pedido con ese número.");
  }

  const pedido = snap.docs[0].data();
  if ((pedido.clienteEmail || "").trim().toLowerCase() !== email) {
    // A propósito, el mismo mensaje que "no encontrado": no queremos que
    // alguien pueda usar esto para averiguar si un número de pedido existe.
    throw new HttpsError("not-found", "No hemos encontrado ningún pedido con ese número.");
  }

  const fecha = pedido.createdAt && pedido.createdAt.toDate ? pedido.createdAt.toDate().toISOString() : null;

  return {
    numero: pedido.numero,
    estado: pedido.estado,
    pagado: !!pedido.pagado,
    createdAt: fecha,
    items: (pedido.items || []).map((it) => ({
      titulo: it.titulo, formato: it.formato, cantidad: it.cantidad, precio: it.precio,
    })),
    subtotal: pedido.subtotal,
    gastosEnvio: pedido.gastosEnvio,
    descuento: (pedido.descuento || 0) + (pedido.descuentoCantidad || 0),
    total: pedido.total,
    envio: {
      nombre: (pedido.envio && pedido.envio.nombre) || "",
      direccion: (pedido.envio && pedido.envio.direccion) || "",
      ciudad: (pedido.envio && pedido.envio.ciudad) || "",
      cp: (pedido.envio && pedido.envio.cp) || "",
      pais: (pedido.envio && pedido.envio.pais) || "ES",
    },
  };
});

// ==========================================================================
// SEO — "productoMeta" y "categoriaMeta"
// --------------------------------------------------------------------------
// Google lee el HTML tal cual llega. Estas dos funciones sirven la ficha de
// producto (/producto.html?id=…) y el catálogo (/categoria.html?cat=…) con
// TODO lo importante ya escrito en el HTML: título, descripción, canonical,
// Open Graph, datos estructurados (precio, valoraciones, migas de pan…) y el
// texto principal. Así cada libro y cada categoría se posiciona con su propio
// título, autor y descripción desde el primer instante, sin depender de que
// Google ejecute el JavaScript de la página.
//   · /producto.html  → fichero real: producto-app.html
//   · /categoria.html → fichero real: categoria-app.html
//     (ver firebase.json → rewrites; esos dos .html no se publican tal cual)
// Las respuestas se guardan 1 h en la caché de Firebase (s-maxage), así que
// el coste es mínimo y la web carga igual de rápido.
// Los textos de categorías y autores se editan en functions/seo.js.
// ==========================================================================
const { CATEGORIAS_SEO, AUTORES_SEO } = require("./seo");
const { EW_MERGED_REDIRECTS } = require("./ew-pricing");

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// JSON-LD dentro de <script>: "<" escapado para que ningún texto pueda cerrar la etiqueta.
function jsonLdTag(obj) {
  return '<script type="application/ld+json" data-servidor="1">' + JSON.stringify(obj).replace(/</g, "\\u003c") + "</script>\n";
}

// Precio con el que se muestra la ficha al abrirla (el de impresión por defecto
// si el libro tiene opciones de impresión; si no, el precio fijo del catálogo).
function precioFicha(id, libro) {
  if (!libro) return null;
  try {
    if (hasEWPrintOptions(id)) {
      const r = resolverImpresion(id);
      if (r && typeof r.precio === "number") return r.precio;
    }
  } catch (e) { /* se usa el precio fijo */ }
  return typeof libro.price === "number" ? libro.price : null;
}

function esVendible(id, libro) {
  return !!libro && !NO_DISPONIBLES.has(id) && precioFicha(id, libro) !== null;
}

function formatoPrecio(n) {
  return n.toFixed(2).replace(".", ",") + " €";
}

// Sustituye el contenido de una etiqueta/atributo; si el patrón no existe, no hace nada.
function reemplazar(html, patron, valor) {
  return html.replace(patron, (m, a, b) => a + valor + b);
}

// Valoraciones aprobadas de un libro (las mismas que enseña la ficha).
async function valoracionesDe(id) {
  try {
    const snap = await db.collection("resenas").where("productId", "==", id).limit(100).get();
    const lista = [];
    snap.forEach((d) => {
      const r = d.data();
      const aprobada = r.estado === undefined || r.estado === "aprobada";
      const v = Number(r.valoracion);
      if (aprobada && v >= 1 && v <= 5) {
        lista.push({
          valor: v,
          texto: typeof r.comentario === "string" ? r.comentario.slice(0, 500) : "",
          nombre: typeof r.nombre === "string" && r.nombre.trim() ? r.nombre.trim().slice(0, 60) : "Cliente",
          fecha: r.createdAt && r.createdAt.toDate ? r.createdAt.toDate().toISOString().slice(0, 10) : undefined,
        });
      }
    });
    return lista;
  } catch (err) {
    console.error("productoMeta: no se pudieron leer las valoraciones de " + id, err);
    return [];
  }
}

async function plantillaDesdeWeb(archivo) {
  const respuesta = await fetch(SITE_URL + "/" + archivo);
  if (!respuesta.ok) throw new Error("HTTP " + respuesta.status);
  return respuesta.text();
}

exports.productoMeta = onRequest(async (req, res) => {
  const id = typeof req.query.id === "string" ? req.query.id : "";

  // Ficha antigua fusionada en otra → 301 permanente (Google traspasa el posicionamiento).
  if (EW_MERGED_REDIRECTS[id]) {
    const destino = EW_MERGED_REDIRECTS[id];
    const params = new URLSearchParams(req.query);
    params.set("id", destino.id);
    params.set("tipo", destino.tipo);
    res.redirect(301, "/producto.html?" + params.toString());
    return;
  }

  const libro = CATALOGO[id];

  let html;
  try {
    html = await plantillaDesdeWeb("producto-app.html");
  } catch (err) {
    res.redirect(302, "/producto-app.html" + (id ? "?id=" + encodeURIComponent(id) : ""));
    return;
  }

  if (!libro) {
    // Ficha que no existe: estado 404 + noindex para que Google no la indexe.
    html = html.replace("</head>", '<meta name="robots" content="noindex,follow">\n</head>');
    res.set("Content-Type", "text/html; charset=UTF-8");
    res.set("Cache-Control", "public, max-age=60, s-maxage=300");
    res.status(404).send(html);
    return;
  }

  const pageTitle = libro.title + " — " + libro.author + " | Librería tu mayor tesoro";
  const desc = libro.description.length > 155 ? libro.description.slice(0, 154).replace(/\s+\S*$/, "") + "…" : libro.description;
  const url = SITE_URL + "/producto.html?id=" + id;
  const image = SITE_URL + "/" + libro.cover;
  const precio = precioFicha(id, libro);
  const vendible = esVendible(id, libro);

  html = html
    .replace(/(<title id="pageTitle">)[^<]*(<\/title>)/, (m, a, b) => a + escapeHtml(pageTitle) + b)
    .replace(/(id="metaDescription"[^>]*content=")[^"]*(")/, (m, a, b) => a + escapeHtml(desc) + b)
    .replace(/(id="canonicalLink"[^>]*href=")[^"]*(")/, (m, a, b) => a + url + b)
    .replace(/(id="ogTitle"[^>]*content=")[^"]*(")/, (m, a, b) => a + escapeHtml(pageTitle) + b)
    .replace(/(id="ogDescription"[^>]*content=")[^"]*(")/, (m, a, b) => a + escapeHtml(desc) + b)
    .replace(/(id="ogUrl"[^>]*content=")[^"]*(")/, (m, a, b) => a + url + b)
    .replace(/(id="ogImage"[^>]*content=")[^"]*(")/, (m, a, b) => a + image + b)
    .replace(/(id="twitterTitle"[^>]*content=")[^"]*(")/, (m, a, b) => a + escapeHtml(pageTitle) + b)
    .replace(/(id="twitterDescription"[^>]*content=")[^"]*(")/, (m, a, b) => a + escapeHtml(desc) + b)
    .replace(/(id="twitterImage"[^>]*content=")[^"]*(")/, (m, a, b) => a + image + b);

  // Texto principal ya escrito en el HTML (el JavaScript de la ficha lo vuelve a pintar igual).
  html = reemplazar(html, /(<h1 class="product-title" id="productTitle">)[^<]*(<\/h1>)/, escapeHtml(libro.title));
  html = reemplazar(html, /(<p class="product-author" id="productAuthor">)[^<]*(<\/p>)/, escapeHtml(libro.author));
  html = reemplazar(html, /(<span class="book-category" id="productCategory">)[^<]*(<\/span>)/, escapeHtml(libro.categoryLabel));
  html = reemplazar(html, /(<p class="product-desc" id="productDesc">)[^<]*(<\/p>)/, escapeHtml(libro.description));
  html = reemplazar(html, /(<p id="productDescLong">)[^<]*(<\/p>)/, escapeHtml(libro.description));
  if (vendible) html = reemplazar(html, /(<p class="product-price" id="productPrice">)[^<]*(<small)/, formatoPrecio(precio) + " ");

  // ---- Datos estructurados: Producto + Libro ----
  let tipoLibro;
  try {
    const imp = hasEWPrintOptions(id) ? resolverImpresion(id) : null;
    if (imp) tipoLibro = imp.tipo === "dura" ? "https://schema.org/Hardcover" : "https://schema.org/Paperback";
  } catch (e) { /* sin formato */ }
  if (!tipoLibro && /tapa dura|entelada|piel|cuero/i.test(libro.format)) tipoLibro = "https://schema.org/Hardcover";
  if (!tipoLibro && /tapa blanda|r[uú]stica|bolsillo/i.test(libro.format)) tipoLibro = "https://schema.org/Paperback";

  const jsonLd = {
    "@context": "https://schema.org",
    "@type": ["Product", "Book"],
    "@id": url + "#libro",
    name: libro.title,
    image: [image],
    description: libro.description,
    sku: id,
    url: url,
    author: { "@type": "Person", name: libro.author },
    publisher: { "@type": "Organization", name: "Librería tu mayor tesoro" },
    category: libro.categoryLabel,
  };
  if (libro.category !== "otros-idiomas") jsonLd.inLanguage = "es";
  if (tipoLibro) jsonLd.bookFormat = tipoLibro;

  if (vendible) {
    const envioES = libro.freeShipping ? 0 : ShippingRates.costeEnvio("ES", 1);
    const hoy = new Date();
    jsonLd.offers = {
      "@type": "Offer",
      url: url,
      priceCurrency: "EUR",
      price: precio.toFixed(2),
      priceValidUntil: (hoy.getUTCFullYear() + 1) + "-12-31",
      availability: "https://schema.org/InStock",
      itemCondition: "https://schema.org/NewCondition",
      seller: { "@type": "Organization", name: "Librería tu mayor tesoro" },
      shippingDetails: {
        "@type": "OfferShippingDetails",
        shippingRate: { "@type": "MonetaryAmount", value: String(envioES), currency: "EUR" },
        shippingDestination: { "@type": "DefinedRegion", addressCountry: "ES" },
      },
      hasMerchantReturnPolicy: {
        "@type": "MerchantReturnPolicy",
        applicableCountry: "ES",
        returnPolicyCategory: "https://schema.org/MerchantReturnFiniteReturnWindow",
        merchantReturnDays: 14,
        merchantReturnLink: SITE_URL + "/devoluciones.html",
      },
    };
  }

  // Valoraciones reales (las mismas que ve el cliente en la ficha).
  const valoraciones = await valoracionesDe(id);
  if (valoraciones.length) {
    const media = valoraciones.reduce((s, r) => s + r.valor, 0) / valoraciones.length;
    jsonLd.aggregateRating = {
      "@type": "AggregateRating",
      ratingValue: media.toFixed(1),
      reviewCount: valoraciones.length,
      bestRating: "5",
      worstRating: "1",
    };
    jsonLd.review = valoraciones.filter((r) => r.texto).slice(0, 5).map((r) => {
      const rev = {
        "@type": "Review",
        author: { "@type": "Person", name: r.nombre },
        reviewRating: { "@type": "Rating", ratingValue: String(r.valor), bestRating: "5", worstRating: "1" },
        reviewBody: r.texto,
      };
      if (r.fecha) rev.datePublished = r.fecha;
      return rev;
    });
    if (!jsonLd.review.length) delete jsonLd.review;
  }

  const breadcrumbLd = {
    "@context": "https://schema.org",
    "@type": "BreadcrumbList",
    itemListElement: [
      { "@type": "ListItem", position: 1, name: "Inicio", item: SITE_URL + "/" },
      { "@type": "ListItem", position: 2, name: libro.categoryLabel, item: SITE_URL + "/categoria.html?cat=" + libro.category },
      { "@type": "ListItem", position: 3, name: libro.title, item: url },
    ],
  };
  html = html.replace("</head>", jsonLdTag(jsonLd) + jsonLdTag(breadcrumbLd) + "</head>");

  res.set("Content-Type", "text/html; charset=UTF-8");
  res.set("Cache-Control", "public, max-age=600, s-maxage=3600");
  res.status(200).send(html);
});

exports.categoriaMeta = onRequest(async (req, res) => {
  const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
  const cat = typeof req.query.cat === "string" && CATEGORIAS_SEO[req.query.cat] ? req.query.cat : "";
  const autorSlug = typeof req.query.autor === "string" && AUTORES_SEO[req.query.autor] ? req.query.autor : "";
  const resto = Object.keys(req.query).some((k) => !["cat", "autor", "q"].includes(k));

  let html;
  try {
    html = await plantillaDesdeWeb("categoria-app.html");
  } catch (err) {
    const qs = req.url.indexOf("?") !== -1 ? req.url.slice(req.url.indexOf("?")) : "";
    res.redirect(302, "/categoria-app.html" + qs);
    return;
  }

  // Qué página es y a qué URL «oficial» apunta (canonical).
  //   ?cat=biblias       → su propia página     ?autor=elena-g-white → su propia página
  //   ?q=…  (búsquedas)  → noindex               cualquier otra combinación → catálogo general
  let seo = null, canonical = SITE_URL + "/categoria.html", libros = [], nombreBase = "Catálogo";
  if (cat && !autorSlug && !q && !resto) {
    seo = CATEGORIAS_SEO[cat];
    canonical = SITE_URL + "/categoria.html?cat=" + cat;
    libros = Object.entries(CATALOGO).filter(([bid, b]) => b.category === cat && esVendible(bid, b));
    nombreBase = seo.h1;
  } else if (autorSlug && !cat && !q && !resto) {
    const a = AUTORES_SEO[autorSlug];
    seo = { h1: "Libros de " + a.nombre, title: a.title, desc: a.desc };
    canonical = SITE_URL + "/categoria.html?autor=" + autorSlug;
    libros = Object.entries(CATALOGO).filter(([bid, b]) => a.nombres.includes(b.author) && esVendible(bid, b));
    nombreBase = a.nombre;
  }

  const titulo = (seo ? seo.title : "Catálogo de libros cristianos") + " | Librería tu mayor tesoro";
  const descripcion = seo
    ? seo.desc
    : "Explora el catálogo de Librería tu mayor tesoro: Biblias, obras de Elena G. White y literatura cristiana. Filtra por categoría, precio, formato y autor.";

  html = html
    .replace(/(<title>)[^<]*(<\/title>)/, (m, a, b) => a + escapeHtml(titulo) + b)
    .replace(/(<meta name="description" content=")[^"]*(")/, (m, a, b) => a + escapeHtml(descripcion) + b)
    .replace(/(<link rel="canonical" href=")[^"]*(")/, (m, a, b) => a + canonical + b)
    .replace(/(<meta property="og:title" content=")[^"]*(")/, (m, a, b) => a + escapeHtml(titulo) + b)
    .replace(/(<meta property="og:description" content=")[^"]*(")/, (m, a, b) => a + escapeHtml(descripcion) + b)
    .replace(/(<meta property="og:url" content=")[^"]*(")/, (m, a, b) => a + canonical + b)
    .replace(/(<meta name="twitter:title" content=")[^"]*(")/, (m, a, b) => a + escapeHtml(titulo) + b)
    .replace(/(<meta name="twitter:description" content=")[^"]*(")/, (m, a, b) => a + escapeHtml(descripcion) + b);

  if (seo) {
    html = reemplazar(html, /(data-shop-title>)[^<]*(<\/h1>)/, escapeHtml(seo.h1));
    html = reemplazar(html, /(data-breadcrumb-current>)[^<]*(<\/span>)/, escapeHtml(nombreBase));
  }

  // Migas de pan + lista de libros (Google puede mostrarlos como carrusel).
  const migas = [
    { "@type": "ListItem", position: 1, name: "Inicio", item: SITE_URL + "/" },
    { "@type": "ListItem", position: 2, name: "Catálogo", item: SITE_URL + "/categoria.html" },
  ];
  if (seo) migas.push({ "@type": "ListItem", position: 3, name: nombreBase, item: canonical });
  let bloques = jsonLdTag({ "@context": "https://schema.org", "@type": "BreadcrumbList", itemListElement: migas });
  if (seo && libros.length) {
    bloques += jsonLdTag({
      "@context": "https://schema.org",
      "@type": "CollectionPage",
      name: seo.h1,
      url: canonical,
      description: descripcion,
      mainEntity: {
        "@type": "ItemList",
        numberOfItems: libros.length,
        itemListElement: libros.slice(0, 100).map(([bid, b], i) => ({
          "@type": "ListItem", position: i + 1, url: SITE_URL + "/producto.html?id=" + bid, name: b.title,
        })),
      },
    });
  }
  // Sustituye el bloque de migas fijo de la plantilla por los nuevos.
  html = html.replace(/<script type="application\/ld\+json">[\s\S]*?<\/script>\n?/, bloques);

  // Búsquedas internas: que Google no las indexe.
  if (q) html = html.replace("</head>", '<meta name="robots" content="noindex,follow">\n</head>');

  // Lista de enlaces para quien no tenga JavaScript (y para cualquier rastreador sencillo).
  if (seo && libros.length) {
    const li = libros.map(([bid, b]) =>
      '<li><a href="producto.html?id=' + encodeURIComponent(bid) + '">' + escapeHtml(b.title) + "</a> — " + escapeHtml(b.author) + "</li>").join("");
    html = html.replace("</main>",
      '<noscript><div class="container"><h2>' + escapeHtml(seo.h1) + ": " + libros.length + " libros</h2><ul>" + li + "</ul></div></noscript>\n</main>");
  }

  res.set("Content-Type", "text/html; charset=UTF-8");
  res.set("Cache-Control", "public, max-age=600, s-maxage=3600");
  res.status(200).send(html);
});

// ==========================================================================
// "recordatorioCarritoAbandonado" — avisa por correo a quien deja cosas sin
// comprar. Cubre DOS situaciones distintas, cada una con su propio umbral
// de tiempo y su propia colección:
//
//  1) Añadió libros al carrito pero nunca llegó a pulsar "Finalizar
//     compra" → colección "carritosAbandonados" (la sincroniza
//     js/core/cart.js mientras compras, solo si has iniciado sesión: sin
//     sesión no tenemos email al que escribir).
//  2) Sí llegó a pulsar "Finalizar compra" (existe un pedido real, con
//     dirección de envío) pero el pago con Stripe no se completó → se lee
//     directamente de "pedidos" con pagado: false. No hace falta ninguna
//     colección nueva para este caso: ya tenemos todo lo necesario.
//
// Se ejecuta sola una vez por hora (Cloud Scheduler, incluido en el plan
// Blaze que ya usas — no tiene coste aparte). Nunca la llama el navegador.
//
// Envía el correo con tu propio Gmail (SMTP), usando una "contraseña de
// aplicación" guardada como secreto — igual de protegida que la clave de
// Stripe: nunca se escribe en el código ni queda visible en la consola.
// ==========================================================================
const UMBRAL_CARRITO_MS = 3 * 60 * 60 * 1000; // 3 horas sin tocar el carrito
const UMBRAL_PEDIDO_MS = 2 * 60 * 60 * 1000; // 2 horas sin completar el pago
const UMBRAL_MAX_MS = 14 * 24 * 60 * 60 * 1000; // no avisar de nada más viejo que esto (por si la función estuvo parada)

function crearTransporterGmail() {
  const nodemailer = require("nodemailer");
  return nodemailer.createTransport({
    service: "gmail",
    auth: {
      user: GMAIL_USER.value().trim(),
      pass: GMAIL_APP_PASSWORD.value().trim(),
    },
  });
}

// Plantilla de correo compartida por los dos casos — mismo estilo (navy/
// gold) que el resto de la tienda. "filas" ya viene con el HTML de cada
// línea de artículo construido (ver las dos funciones de abajo).
function plantillaRecordatorio({ nombre, filasHtml, textoIntro, enlace, textoBoton = "Volver a mi carrito", nota = "Si ya has completado tu compra, no hagas caso de este correo. " }) {
  const saludo = nombre ? "Hola, " + escapeHtml(nombre) + ":" : "Hola:";
  return (
    '<div style="font-family:Georgia,serif;max-width:520px;margin:0 auto;color:#2b2b2b">' +
      '<h2 style="color:#20304f;margin-bottom:4px">Librería tu mayor tesoro</h2>' +
      "<p>" + saludo + "</p>" +
      "<p>" + textoIntro + "</p>" +
      '<table style="width:100%;border-collapse:collapse;margin:18px 0">' + filasHtml + "</table>" +
      '<p style="text-align:center;margin:26px 0">' +
        '<a href="' + enlace + '" style="background:#20304f;color:#f6efe2;padding:12px 26px;border-radius:6px;text-decoration:none;font-weight:bold">' + textoBoton + '</a>' +
      "</p>" +
      '<p style="font-size:0.85em;color:#777">' + nota +
      'Cualquier duda, escríbenos a <a href="mailto:libreriamayortesoro@gmail.com">libreriamayortesoro@gmail.com</a>.</p>' +
    "</div>"
  );
}

function filaArticuloHtml(titulo, cantidad, precio) {
  const importe = typeof precio === "number" ? (cantidad * precio).toFixed(2).replace(".", ",") + "\u00A0€" : "";
  return (
    '<tr style="border-bottom:1px solid #e6dfd0">' +
      '<td style="padding:8px 0">' + cantidad + " × " + escapeHtml(titulo) + "</td>" +
      '<td style="padding:8px 0;text-align:right;white-space:nowrap">' + importe + "</td>" +
    "</tr>"
  );
}

// ---- Caso 1: carritos con artículos que nunca llegaron a "Finalizar compra" ----
async function recordarCarritosAbandonados(transporter) {
  const ahora = Date.now();
  const snap = await db.collection("carritosAbandonados").where("recordatorioEnviado", "==", false).get();

  for (const doc of snap.docs) {
    const carrito = doc.data();
    const actualizadoEn = carrito.actualizadoEn && carrito.actualizadoEn.toMillis ? carrito.actualizadoEn.toMillis() : null;
    if (!actualizadoEn) continue;
    const antiguedad = ahora - actualizadoEn;
    if (antiguedad < UMBRAL_CARRITO_MS || antiguedad > UMBRAL_MAX_MS) continue;
    if (!carrito.email || !Array.isArray(carrito.items) || carrito.items.length === 0) continue;

    // El precio de cada línea se recalcula aquí contra el CATALOGO real (lo
    // que mandó el navegador al sincronizar el carrito es solo id + título
    // + cantidad, nunca un precio): así el correo nunca puede mostrar un
    // importe manipulado.
    const filas = carrito.items.map((it) => {
      const libro = it && it.id ? CATALOGO[it.id] : null;
      const titulo = (libro && libro.title) || it.titulo || "Un libro de tu carrito";
      const cantidad = Math.max(1, Math.min(20, parseInt(it.cantidad, 10) || 1));
      return filaArticuloHtml(titulo, cantidad, libro ? libro.price : undefined);
    }).join("");

    const html = plantillaRecordatorio({
      nombre: carrito.nombre,
      filasHtml: filas,
      textoIntro: "Vimos que dejaste estos libros en tu carrito. Siguen disponibles — te los guardamos, pero por si acaso alguno se agota, aquí tienes el enlace para terminar tu compra cuando quieras:",
      enlace: SITE_URL + "/carrito.html",
    });

    try {
      await transporter.sendMail({
        from: '"Librería tu mayor tesoro" <' + GMAIL_USER.value().trim() + ">",
        to: carrito.email,
        subject: "Se te olvidó algo en tu carrito \uD83D\uDCDA",
        html,
      });
      await doc.ref.set({ recordatorioEnviado: true, recordatorioEnviadoEn: FieldValue.serverTimestamp() }, { merge: true });
    } catch (err) {
      console.error("No se pudo enviar el recordatorio de carrito a " + carrito.email, err);
    }
  }
}

// ---- Caso 2: pedidos ya creados (con dirección de envío) que no se pagaron ----
async function recordarPedidosSinPagar(transporter) {
  const ahora = Date.now();
  const snap = await db.collection("pedidos").where("pagado", "==", false).get();

  for (const doc of snap.docs) {
    const pedido = doc.data();
    if (pedido.recordatorioAbandonoEnviado) continue;
    const createdAt = pedido.createdAt && pedido.createdAt.toMillis ? pedido.createdAt.toMillis() : null;
    if (!createdAt) continue;
    const antiguedad = ahora - createdAt;
    if (antiguedad < UMBRAL_PEDIDO_MS || antiguedad > UMBRAL_MAX_MS) continue;
    if (!pedido.clienteEmail || !Array.isArray(pedido.items) || pedido.items.length === 0) continue;

    // Aquí SÍ nos fiamos de "items"/"total": ya vienen del propio pedido,
    // que "crearPedido" ya calculó contra el CATALOGO real al crearlo.
    const filas = pedido.items.map((it) => filaArticuloHtml(it.titulo, it.cantidad, it.precio)).join("");

    const html = plantillaRecordatorio({
      nombre: pedido.clienteNombre,
      filasHtml: filas,
      textoIntro: "Empezaste un pedido (número " + escapeHtml(pedido.numero) + ") pero el pago no llegó a completarse. Tus datos de envío ya están guardados — solo te falta terminar el pago:",
      enlace: SITE_URL + "/carrito.html",
    });

    try {
      await transporter.sendMail({
        from: '"Librería tu mayor tesoro" <' + GMAIL_USER.value().trim() + ">",
        to: pedido.clienteEmail,
        subject: "Tu pedido " + pedido.numero + " está a un paso de completarse",
        html,
      });
      await doc.ref.update({ recordatorioAbandonoEnviado: true, recordatorioAbandonoEnviadoEn: FieldValue.serverTimestamp() });
    } catch (err) {
      console.error("No se pudo enviar el recordatorio de pago a " + pedido.clienteEmail, err);
    }
  }
}

exports.recordatorioCarritoAbandonado = onSchedule(
  { schedule: "every 60 minutes", timeZone: "Europe/Madrid", secrets: [GMAIL_USER, GMAIL_APP_PASSWORD] },
  async () => {
    const transporter = crearTransporterGmail();
    await recordarCarritosAbandonados(transporter);
    await recordarPedidosSinPagar(transporter);
  }
);

// ==========================================================================
// "¿Qué te ha parecido la lectura?" — seguimiento 30 días después
// --------------------------------------------------------------------------
// Una vez al día revisa los pedidos YA PAGADOS que cumplen un mes y manda
// un único correo de seguimiento con el enlace a los recursos de lectura
// (diario de lectura y ficha de síntesis imprimibles). Cada pedido se marca
// para no volver a escribir nunca dos veces al mismo cliente por el mismo
// pedido.
//
// No hace falta configurar nada nuevo: usa las mismas credenciales de Gmail
// (GMAIL_USER / GMAIL_APP_PASSWORD) que los recordatorios de carrito.
// Para cambiar el plazo, edita DIAS_SEGUIMIENTO.
// ==========================================================================
const DIAS_SEGUIMIENTO = 30;
const MS_DIA = 24 * 60 * 60 * 1000;

async function enviarSeguimientoLectura(transporter) {
  const ahora = Date.now();
  const snap = await db.collection("pedidos").where("pagado", "==", true).get();

  for (const doc of snap.docs) {
    const pedido = doc.data();
    if (pedido.seguimientoLecturaEnviado) continue;
    if (!pedido.clienteEmail || !Array.isArray(pedido.items) || pedido.items.length === 0) continue;

    const createdAt = pedido.createdAt && pedido.createdAt.toMillis ? pedido.createdAt.toMillis() : null;
    if (!createdAt) continue;
    const dias = (ahora - createdAt) / MS_DIA;
    // Ventana estrecha: a partir de los 30 días y hasta los 45, para no
    // escribir a pedidos muy antiguos la primera vez que se despliegue esto.
    if (dias < DIAS_SEGUIMIENTO || dias > DIAS_SEGUIMIENTO + 15) continue;

    const libros = pedido.items
      .filter((it) => !it.esExtra)
      .map((it) => filaArticuloHtml(it.titulo, it.cantidad, it.precio))
      .join("");

    const html = plantillaRecordatorio({
      nombre: pedido.clienteNombre,
      filasHtml: libros,
      textoIntro:
        "Hace un mes que recibiste tu pedido. " +
        "Si quieres guardar lo que te ha marcado, hemos preparado un diario de lectura y una ficha de síntesis " +
        "para imprimir y archivar en tu libreta de notas. Son gratuitos:",
      enlace: SITE_URL + "/recursos.html",
      textoBoton: "Descargar los recursos gratuitos",
      nota: "",
    });

    try {
      await transporter.sendMail({
        from: '"Librería tu mayor tesoro" <' + GMAIL_USER.value().trim() + ">",
        to: pedido.clienteEmail,
        subject: "Un diario de lectura para ti",
        html,
      });
      await doc.ref.update({
        seguimientoLecturaEnviado: true,
        seguimientoLecturaEnviadoEn: FieldValue.serverTimestamp(),
      });
    } catch (err) {
      console.error("No se pudo enviar el seguimiento de lectura a " + pedido.clienteEmail, err);
    }
  }
}

exports.seguimientoLectura = onSchedule(
  { schedule: "every day 10:00", timeZone: "Europe/Madrid", secrets: [GMAIL_USER, GMAIL_APP_PASSWORD] },
  async () => {
    const transporter = crearTransporterGmail();
    await enviarSeguimientoLectura(transporter);
  }
);

// ==========================================================================
// suscribirNewsletter — formulario "Novedades y ofertas" del pie de página
// --------------------------------------------------------------------------
// Antes el formulario solo guardaba el correo en Firestore y mostraba
// "¡Listo!": no se enviaba ningún correo a nadie. Ahora esta función (la
// llama js/core/main.js) hace tres cosas:
//   1. Guarda el correo en la colección "newsletter" (una sola vez por correo).
//   2. Envía un correo de bienvenida a quien se ha apuntado.
//   3. Te avisa a ti (a la cuenta de Gmail de la tienda) de la nueva alta.
// Usa el mismo Gmail que el resto de correos (secretos GMAIL_USER y
// GMAIL_APP_PASSWORD), así que no hay nada nuevo que configurar.
//
// Protección: como cualquiera puede escribir un correo ajeno en el formulario,
// solo se envía el correo de bienvenida la PRIMERA vez que se apunta un correo
// y hay un máximo de 5 altas por hora y por IP. Así nadie puede usar tu web
// para llenar de correos la bandeja de otra persona.
// ==========================================================================
const ORIGENES_NEWSLETTER = [
  SITE_URL,
  "https://libreriatumayortesoro.com",
  "https://libreria-tu-mayor-tesoro.web.app",
  "https://libreria-tu-mayor-tesoro.firebaseapp.com",
];

function plantillaBienvenidaNewsletter() {
  return (
    '<div style="font-family:Georgia,serif;max-width:520px;margin:0 auto;color:#2b2b2b">' +
      '<h2 style="color:#20304f;margin-bottom:4px">Librería tu mayor tesoro</h2>' +
      "<p>¡Gracias por apuntarte a <strong>Novedades y ofertas</strong>!</p>" +
      "<p>Te escribiremos solo cuando lleguen títulos nuevos o haya alguna oferta. " +
      "Nada de correos de relleno.</p>" +
      '<p style="text-align:center;margin:26px 0">' +
        '<a href="' + SITE_URL + '/categoria.html" style="background:#20304f;color:#f6efe2;padding:12px 26px;border-radius:6px;text-decoration:none;font-weight:bold">Ver el catálogo</a>' +
      "</p>" +
      '<p style="font-size:0.85em;color:#777">Si no has sido tú quien se ha apuntado, o ya no quieres recibir estos correos, ' +
      'responde a este mensaje y te damos de baja. ' +
      'Cualquier duda, escríbenos a <a href="mailto:libreriamayortesoro@gmail.com">libreriamayortesoro@gmail.com</a>.</p>' +
    "</div>"
  );
}

// ==========================================================================
// "¿Te ha sido útil?" en las opiniones — contador en resenas/{id}.utilesCount
// --------------------------------------------------------------------------
// El navegador (js/pages/product.js) solo crea o borra su propio voto en
// resenas/{resenaId}/utiles/{uid} (un documento vacío, uno por persona).
// Aquí mantenemos al día el contador que se muestra en la tarjeta, sin que
// el cliente pueda escribirlo directamente (evita votos falsos).
// ==========================================================================
exports.sumarVotoUtil = onDocumentCreated("resenas/{resenaId}/utiles/{uid}", async (event) => {
  await db.collection("resenas").doc(event.params.resenaId)
    .update({ utilesCount: FieldValue.increment(1) })
    .catch((err) => console.error("sumarVotoUtil: no se pudo actualizar el contador", err));
});

exports.restarVotoUtil = onDocumentDeleted("resenas/{resenaId}/utiles/{uid}", async (event) => {
  await db.collection("resenas").doc(event.params.resenaId)
    .update({ utilesCount: FieldValue.increment(-1) })
    .catch((err) => console.error("restarVotoUtil: no se pudo actualizar el contador", err));
});

// ==========================================================================
// Aviso para valorar la tienda cuando el CLIENTE confirma que ha recibido
// su pedido ("He recibido mi pedido" en cuenta.html, botón que solo puede
// marcar el propio dueño del pedido — ver firestore.rules, colección
// "pedidos", campo "confirmadoCliente"). Manda un correo por Gmail
// invitando a dejar su opinión sobre los libros del pedido; el aviso
// dentro de la propia web (con enlaces directos a cada ficha) lo muestra
// ya al momento js/pages/account.js, sin esperar a este correo.
// ==========================================================================
exports.avisoPedidoRecibido = onDocumentUpdated(
  { document: "pedidos/{pedidoId}", secrets: [GMAIL_USER, GMAIL_APP_PASSWORD] },
  async (event) => {
    const antes = event.data.before.data();
    const despues = event.data.after.data();
    if (despues.confirmadoCliente !== true || antes.confirmadoCliente === true) return;
    if (despues.avisoEntregadoEn) return; // ya se le pidió la opinión al marcar la entrega
    if (!despues.clienteEmail || !Array.isArray(despues.items)) return;

    const libros = despues.items.filter((it) => !it.esExtra);
    if (!libros.length) return;

    const filasHtml = libros.map((it) => (
      '<li style="margin-bottom:6px">' + escapeHtml(it.titulo) + "</li>"
    )).join("");

    const html = (
      '<div style="font-family:Georgia,serif;max-width:520px;margin:0 auto;color:#2b2b2b">' +
        '<h2 style="color:#20304f;margin-bottom:4px">Librería tu mayor tesoro</h2>' +
        "<p>" + (despues.clienteNombre ? "Hola, " + escapeHtml(despues.clienteNombre) + ":" : "Hola:") + "</p>" +
        "<p>Gracias por confirmarnos que ha llegado bien tu pedido <strong>" + escapeHtml(despues.numero || "") + "</strong>. " +
        "Nos ayudaría muchísimo que dejaras tu opinión sobre estos libros:</p>" +
        '<ul style="padding-left:18px">' + filasHtml + "</ul>" +
        "<p>Puedes valorar cada título con estrellas, dejar un comentario y hasta añadir una foto si quieres " +
        "(por ejemplo si algo llegó en mal estado, o simplemente para que otros lectores lo vean en mano).</p>" +
        '<p style="text-align:center;margin:26px 0">' +
          '<a href="' + SITE_URL + '/cuenta.html#pedidos" style="background:#20304f;color:#f6efe2;padding:12px 26px;border-radius:6px;text-decoration:none;font-weight:bold">Dejar mi opinión</a>' +
        "</p>" +
        parrafoGoogle() +
        '<p style="font-size:0.85em;color:#777">Si algo no llegó como esperabas, respóndenos a este correo y te lo solucionamos. ' +
        'Cualquier duda, escríbenos a <a href="mailto:libreriamayortesoro@gmail.com">libreriamayortesoro@gmail.com</a>.</p>' +
      "</div>"
    );

    try {
      const transporter = crearTransporterGmail();
      await transporter.sendMail({
        from: '"Librería tu mayor tesoro" <' + GMAIL_USER.value().trim() + ">",
        to: despues.clienteEmail,
        subject: "¿Qué te han parecido los libros de tu pedido " + (despues.numero || "") + "?",
        html,
      });
    } catch (err) {
      console.error("avisoPedidoRecibido: no se pudo enviar el correo a " + despues.clienteEmail, err);
    }
  }
);

// ==========================================================================
// "avisoCambioEstado" — cuando TÚ (admin) cambias el pedido a "enviado" o
// "entregado" desde el panel, el cliente recibe un correo. Se manda una sola
// vez por cada estado (marca avisoEnviadoEn / avisoEntregadoEn en el pedido),
// aunque cambies el estado adelante y atrás.
// ==========================================================================
exports.avisoCambioEstado = onDocumentUpdated(
  { document: "pedidos/{pedidoId}", secrets: [GMAIL_USER, GMAIL_APP_PASSWORD] },
  async (event) => {
    const antes = event.data.before.data();
    const despues = event.data.after.data();
    if (antes.estado === despues.estado) return;
    if (!["enviado", "en_reparto", "entregado"].includes(despues.estado)) return;
    if (!despues.clienteEmail) return;

    const marca = { enviado: "avisoEnviadoEn", en_reparto: "avisoRepartoEn", entregado: "avisoEntregadoEn" }[despues.estado];
    if (despues[marca]) return; // ya se avisó de este estado

    const numero = escapeHtml(despues.numero || "");
    const enlace = SITE_URL + "/seguimiento.html?numero=" + encodeURIComponent(despues.numero || "");
    const saludo = despues.clienteNombre ? "Hola, " + escapeHtml(despues.clienteNombre) + ":" : "Hola:";
    const esEnviado = despues.estado === "enviado";
    const enReparto = despues.estado === "en_reparto";
    const cuerpo = enReparto
      ? "<p>Tu pedido <strong>" + numero + "</strong> está <strong>en reparto</strong>. El transportista lo lleva a tu dirección, así que conviene que haya alguien para recogerlo.</p>" +
        '<p style="text-align:center;margin:26px 0"><a href="' + enlace + '" style="background:#20304f;color:#f6efe2;padding:12px 26px;border-radius:6px;text-decoration:none;font-weight:bold">Ver el estado de mi pedido</a></p>'
      : esEnviado
      ? "<p>¡Buenas noticias! Tu pedido <strong>" + numero + "</strong> ya está <strong>enviado</strong>.</p>" +
        '<p style="text-align:center;margin:26px 0"><a href="' + enlace + '" style="background:#20304f;color:#f6efe2;padding:12px 26px;border-radius:6px;text-decoration:none;font-weight:bold">Ver el estado de mi pedido</a></p>' +
        "<p>Cuando lo tengas en tus manos, puedes confirmarlo en <em>Mi cuenta → Mis pedidos</em>.</p>"
      : "<p>Tu pedido <strong>" + numero + "</strong> figura como <strong>entregado</strong>. Esperamos que lo disfrutes.</p>" +
        '<p style="text-align:center;margin:26px 0"><a href="' + SITE_URL + '/cuenta.html#pedidos" style="background:#20304f;color:#f6efe2;padding:12px 26px;border-radius:6px;text-decoration:none;font-weight:bold">Dejar mi opinión</a></p>' +
        parrafoGoogle() +
        "<p>Si algo no llegó como esperabas, respóndenos a este correo y te lo solucionamos.</p>";
    const html =
      '<div style="font-family:Georgia,serif;max-width:520px;margin:0 auto;color:#2b2b2b">' +
        '<h2 style="color:#20304f;margin-bottom:4px">Librería tu mayor tesoro</h2>' +
        "<p>" + saludo + "</p>" + cuerpo +
        '<p style="font-size:0.85em;color:#777">Cualquier duda, escríbenos a <a href="mailto:libreriamayortesoro@gmail.com">libreriamayortesoro@gmail.com</a>.</p>' +
      "</div>";

    try {
      const transporter = crearTransporterGmail();
      await transporter.sendMail({
        from: '"Librería tu mayor tesoro" <' + GMAIL_USER.value().trim() + ">",
        to: despues.clienteEmail,
        subject: enReparto ? "Tu pedido " + (despues.numero || "") + " está en reparto" : esEnviado ? "Tu pedido " + (despues.numero || "") + " ya está en camino" : "Tu pedido " + (despues.numero || "") + " ha sido entregado",
        html,
      });
      await event.data.after.ref.update({ [marca]: FieldValue.serverTimestamp() });
    } catch (err) {
      console.error("avisoCambioEstado: no se pudo enviar el correo a " + despues.clienteEmail, err);
    }
  }
);

exports.suscribirNewsletter = onRequest(
  { cors: ORIGENES_NEWSLETTER, secrets: [GMAIL_USER, GMAIL_APP_PASSWORD] },
  async (req, res) => {
    if (req.method !== "POST") {
      res.status(405).json({ ok: false, error: "Método no permitido." });
      return;
    }

    const body = req.body || {};
    const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
    if (!email || email.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      res.status(400).json({ ok: false, error: "Escribe un correo válido." });
      return;
    }

    const ip = ipDesdeCabeceras(req);
    try {
      await comprobarLimite("newsletter:" + ip, 5, 60 * 60 * 1000);
      // Tope global: aunque alguien reparta el abuso entre muchas IPs, nunca se
      // mandarán más de 100 correos de bienvenida por hora (protege la cuota de Gmail).
      await comprobarLimite("newsletter:global", 100, 60 * 60 * 1000);
    } catch (err) {
      res.status(429).json({ ok: false, error: "Demasiados intentos seguidos. Inténtalo más tarde." });
      return;
    }

    // 1. Guardar (una sola vez por correo)
    try {
      const existente = await db.collection("newsletter").where("email", "==", email).limit(1).get();
      if (!existente.empty) {
        res.json({ ok: true, yaSuscrito: true });
        return;
      }
      await db.collection("newsletter").add({
        email: email,
        createdAt: FieldValue.serverTimestamp(),
        origen: "web",
      });
    } catch (err) {
      console.error("suscribirNewsletter: no se pudo guardar el correo", err);
      res.status(500).json({ ok: false, error: "No se ha podido guardar. Inténtalo de nuevo." });
      return;
    }

    // 2 y 3. Correos. Si fallan, el alta ya está guardada: se anota el error en
    // los registros y no se le enseña ningún fallo a quien se ha apuntado.
    try {
      const transporter = crearTransporterGmail();
      const tienda = GMAIL_USER.value().trim();
      const remitente = '"Librería tu mayor tesoro" <' + tienda + ">";

      await transporter.sendMail({
        from: remitente,
        to: email,
        replyTo: tienda,
        subject: "Ya estás apuntado a Novedades y ofertas",
        html: plantillaBienvenidaNewsletter(),
        text: "¡Gracias por apuntarte a Novedades y ofertas de Librería tu mayor tesoro! " +
          "Te escribiremos solo cuando lleguen títulos nuevos o haya alguna oferta. " +
          "Si no has sido tú, responde a este mensaje y te damos de baja.",
      });

      try {
        await transporter.sendMail({
          from: remitente,
          to: tienda,
          subject: "Nueva suscripción a novedades: " + email,
          text: "Se ha apuntado a Novedades y ofertas: " + email,
        });
      } catch (errAviso) {
        console.error("suscribirNewsletter: no se pudo avisar a la tienda", errAviso);
      }
    } catch (err) {
      console.error("suscribirNewsletter: no se pudo enviar el correo de bienvenida", err);
    }

    res.json({ ok: true });
  }
);


// ==========================================================================
// Verificación del correo con un código de 6 dígitos
// --------------------------------------------------------------------------
// Al crear una cuenta con correo y contraseña se envía un código al correo
// que ha escrito el cliente, y la cuenta no puede comprar hasta que lo
// escribe en la web. Así se evita que alguien se registre (y reciba pedidos y
// avisos) con un correo mal escrito o ajeno.
//   · enviarCodigoVerificacion → genera el código y lo envía por Gmail.
//   · verificarCodigoCorreo    → comprueba el código y marca el correo como
//                                verificado en Firebase Authentication.
// Las cuentas de Google, Facebook, Apple, Microsoft y las de "enlace por
// correo" ya llegan verificadas, así que no pasan por aquí.
// El código no se guarda tal cual: solo un "hash" con sal, en una colección
// que el navegador no puede leer (ver firestore.rules: se deniega por defecto).
// ==========================================================================
const crypto = require("crypto");

// Las cuentas creadas ANTES de esta fecha no están obligadas a verificar (no
// se bloquea a clientes que ya compraban). Las creadas desde esta fecha, sí.
const VERIFICACION_OBLIGATORIA_DESDE = Date.parse("2026-09-21T00:00:00Z");
const CODIGO_CADUCA_MS = 10 * 60 * 1000;      // el código vale 10 minutos
const CODIGO_REENVIO_MS = 60 * 1000;          // 1 minuto entre envíos
const CODIGO_MAX_INTENTOS = 5;                // fallos antes de invalidarlo

async function exigirCorreoVerificado(auth) {
  if (auth.token && auth.token.email_verified) return;
  const usuario = await getAuth().getUser(auth.uid);
  if (usuario.emailVerified) return;
  const tienePassword = usuario.providerData.some((p) => p.providerId === "password");
  if (!tienePassword) return;
  const creada = Date.parse(usuario.metadata && usuario.metadata.creationTime);
  if (creada && creada < VERIFICACION_OBLIGATORIA_DESDE) return;
  throw new HttpsError(
    "failed-precondition",
    "Verifica tu correo electrónico en Mi cuenta antes de comprar: te hemos enviado un código."
  );
}

function hashCodigo(sal, codigo) {
  return crypto.createHash("sha256").update(sal + ":" + codigo).digest("hex");
}

function plantillaCodigoVerificacion(codigo) {
  return (
    '<div style="font-family:Georgia,serif;max-width:520px;margin:0 auto;color:#2b2b2b">' +
      '<h2 style="color:#20304f;margin-bottom:4px">Librería tu mayor tesoro</h2>' +
      "<p>Este es tu código para verificar tu correo y activar tu cuenta:</p>" +
      '<p style="text-align:center;margin:26px 0;font-size:34px;letter-spacing:10px;font-weight:bold;color:#20304f">' + codigo + "</p>" +
      "<p>Escríbelo en la web donde te lo han pedido. Vale durante <strong>10 minutos</strong>.</p>" +
      '<p style="font-size:0.85em;color:#777">Si no has creado tú una cuenta en Librería tu mayor tesoro, ' +
      "puedes ignorar este correo: nadie podrá entrar sin este código. " +
      'Cualquier duda, escríbenos a <a href="mailto:libreriamayortesoro@gmail.com">libreriamayortesoro@gmail.com</a>.</p>' +
    "</div>"
  );
}

exports.enviarCodigoVerificacion = onCall(
  { ...OPCIONES_LLAMADA, secrets: [GMAIL_USER, GMAIL_APP_PASSWORD] },
  async (request) => {
    const auth = request.auth;
    if (!auth) {
      throw new HttpsError("unauthenticated", "Debes iniciar sesión.");
    }
    const usuario = await getAuth().getUser(auth.uid);
    if (usuario.emailVerified) return { yaVerificado: true };
    if (!usuario.email) {
      throw new HttpsError("failed-precondition", "Tu cuenta no tiene un correo asociado.");
    }

    const ref = db.collection("codigosVerificacion").doc(auth.uid);
    const previo = await ref.get();
    const ahora = Date.now();
    if (previo.exists && previo.data().enviadoEn && ahora - previo.data().enviadoEn < CODIGO_REENVIO_MS) {
      throw new HttpsError(
        "resource-exhausted",
        "Ya te hemos enviado un código hace un momento. Revisa tu correo (y la carpeta de spam) o espera un minuto para pedir otro."
      );
    }
    // Como máximo 5 envíos por hora y cuenta.
    await comprobarLimite("codigoVerificacion:" + auth.uid, 5, 60 * 60 * 1000);

    const codigo = String(crypto.randomInt(0, 1000000)).padStart(6, "0");
    const sal = crypto.randomBytes(16).toString("hex");
    await ref.set({
      hash: hashCodigo(sal, codigo),
      sal: sal,
      email: usuario.email,
      expiraEn: ahora + CODIGO_CADUCA_MS,
      intentos: 0,
      enviadoEn: ahora,
    });

    try {
      const transporter = crearTransporterGmail();
      await transporter.sendMail({
        from: '"Librería tu mayor tesoro" <' + GMAIL_USER.value().trim() + ">",
        to: usuario.email,
        subject: "Tu código de verificación: " + codigo,
        html: plantillaCodigoVerificacion(codigo),
        text: "Tu código para verificar tu correo en Librería tu mayor tesoro es " + codigo +
          ". Vale durante 10 minutos. Si no has creado tú la cuenta, ignora este correo.",
      });
    } catch (err) {
      console.error("enviarCodigoVerificacion: no se pudo enviar el correo", err);
      await ref.delete().catch(() => {});
      throw new HttpsError(
        "internal",
        "No hemos podido enviar el correo. Comprueba que está bien escrito e inténtalo de nuevo en unos minutos."
      );
    }

    return { ok: true, email: usuario.email };
  }
);

exports.verificarCodigoCorreo = onCall(OPCIONES_LLAMADA, async (request) => {
  const auth = request.auth;
  if (!auth) {
    throw new HttpsError("unauthenticated", "Debes iniciar sesión.");
  }
  const codigo = request.data && typeof request.data.codigo === "string" ? request.data.codigo.trim() : "";
  if (!/^\d{6}$/.test(codigo)) {
    throw new HttpsError("invalid-argument", "El código tiene 6 dígitos.");
  }
  await comprobarLimite("verificarCodigo:" + auth.uid, 20, 60 * 60 * 1000);

  const usuario = await getAuth().getUser(auth.uid);
  if (usuario.emailVerified) return { ok: true };

  const ref = db.collection("codigosVerificacion").doc(auth.uid);
  const snap = await ref.get();
  if (!snap.exists) {
    throw new HttpsError("failed-precondition", "No hay ningún código activo. Pide uno nuevo.");
  }
  const datos = snap.data();
  if (datos.email !== usuario.email || Date.now() > datos.expiraEn) {
    await ref.delete().catch(() => {});
    throw new HttpsError("deadline-exceeded", "El código ha caducado. Pide uno nuevo.");
  }
  if ((datos.intentos || 0) >= CODIGO_MAX_INTENTOS) {
    await ref.delete().catch(() => {});
    throw new HttpsError("resource-exhausted", "Demasiados intentos. Pide un código nuevo.");
  }

  const esperado = Buffer.from(datos.hash, "hex");
  const recibido = Buffer.from(hashCodigo(datos.sal, codigo), "hex");
  const coincide = esperado.length === recibido.length && crypto.timingSafeEqual(esperado, recibido);
  if (!coincide) {
    await ref.update({ intentos: FieldValue.increment(1) });
    throw new HttpsError("invalid-argument", "Código incorrecto. Revísalo e inténtalo de nuevo.");
  }

  await getAuth().updateUser(auth.uid, { emailVerified: true });
  await ref.delete().catch(() => {});
  return { ok: true };
});

// ---- Reseñas y facturas (ver pedidos-extra.js) ----
const { parrafoGoogle, crearExports } = require("./pedidos-extra");
Object.assign(exports, crearExports({ db, FieldValue, crearTransporterGmail, escapeHtml, SITE_URL, GMAIL_USER, GMAIL_APP_PASSWORD, OPCIONES_LLAMADA }));

// ---- Stock de proveedores (ver stock.js) ----
Object.assign(exports, stock.crearExports({ db, crearTransporterGmail, GMAIL_USER, GMAIL_APP_PASSWORD, OPCIONES_LLAMADA, ADMIN_UIDS: ["EPkK3ItKBRhA5bNeqs9PKbM0svB3", "RnQM0DI9orPiC66aB1ScrtyBYtA2"] }));
