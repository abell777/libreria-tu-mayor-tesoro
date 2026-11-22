// ============================================================================
// seo.js — textos de SEO de las páginas de categoría y de autor.
//
// Lo usan DOS cosas (por eso vive aparte, en un solo sitio):
//   · functions/index.js → "categoriaMeta" (título, descripción y datos
//     estructurados de cada página de categoría/autor que ve Google)
//   · scripts/generar-seo.js → sitemap.xml y feed de Google Merchant
//
// Para que una categoría o un autor tenga su propia página en Google:
//   1. Añádelo aquí con su título y descripción (único y con palabras que la
//      gente busca: "Biblias Reina-Valera", "libros de Elena G. White"…).
//   2. Despliega (firebase deploy): el sitemap se regenera solo.
// ============================================================================

// Los títulos (sin la marca) conviene que no pasen de ~38 caracteres: Google corta a ~60 con "| Librería tu mayor tesoro".
// Clave = valor de ?cat= en la URL (el mismo que usa el menú).
// "h1" debe ser igual que CATEGORY_LABELS de js/pages/shop.js (si no, el título parpadea al cargar).
const CATEGORIAS_SEO = {
  "biblias": {
    h1: "Biblias",
    title: "Biblias Reina-Valera 1960 y bilingües",
    desc: "Biblias en español Reina-Valera 1960, bilingües RVR/NKJV, de apuntes y compactas, en tapa dura y con distintos colores y cierres. Ediciones de Sociedades Bíblicas Unidas con envío a toda España.",
  },
  "elena-white": {
    h1: "Elena G. White",
    title: "Libros de Elena G. White en español",
    desc: "Obras de Elena G. White en español: El Conflicto de los Siglos, El Deseado de Todas las Gentes, El Camino a Cristo y colecciones completas. Tapa blanda y tapa dura, con envío a toda España.",
  },
  "infantil": {
    h1: "Infantil y juvenil",
    title: "Libros infantiles y juveniles cristianos",
    desc: "Libros cristianos para niños y jóvenes: historias bíblicas ilustradas y lecturas para compartir en familia. Envío a toda España.",
  },
  "doctrina": {
    h1: "Doctrina y creencias",
    title: "Libros de doctrina y vida cristiana",
    desc: "Clásicos de la fe cristiana y de la teología adventista: El progreso del peregrino, Cristo y Su justicia, Spurgeon, Tomás de Kempis y más. Compra online con envío a toda España.",
  },
  "otros-idiomas": {
    h1: "Otros idiomas",
    title: "Libros cristianos en inglés",
    desc: "Libros cristianos en inglés: Steps to Christ, The Desire of Ages, Morning and Evening de Spurgeon y más. Ediciones cuidadas con envío a España y a toda Europa.",
  },
  "novedades": {
    h1: "Novedades",
    title: "Novedades en libros cristianos",
    desc: "Los últimos libros que han llegado a Librería tu mayor tesoro: Biblias, obras de Elena G. White y literatura cristiana recién añadidas al catálogo.",
  },
};

// Clave = valor de ?autor= en la URL (el "authorSlug" de books-data.js). Solo sirve si ese autor
// tiene casilla en el filtro de autores de categoria-app.html (name="author").
// "nombres" = cómo aparece el autor escrito en el catálogo (puede haber varias grafías).
const AUTORES_SEO = {
  "elena-g-white": {
    nombre: "Elena G. White",
    nombres: ["Elena G. White", "Ellen G. White"],
    title: "Libros de Elena G. White",
    desc: "Todas las obras de Elena G. White disponibles: El Conflicto de los Siglos, El Deseado de Todas las Gentes, El Camino a Cristo y más, en español e inglés. Tapa blanda y tapa dura con envío a toda España.",
  },
  "sociedades-biblicas-unidas": {
    nombre: "Sociedades Bíblicas Unidas",
    nombres: ["Sociedades Bíblicas Unidas"],
    title: "Biblias de Sociedades Bíblicas Unidas",
    desc: "Biblias de Sociedades Bíblicas Unidas: Reina-Valera 1960, bilingües, de apuntes y compactas, en varios colores y cierres. Envío a toda España.",
  },
};

module.exports = { CATEGORIAS_SEO, AUTORES_SEO };
