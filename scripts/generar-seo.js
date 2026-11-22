// ============================================================================
// generar-seo.js — genera SOLO el sitemap y el feed de Google Shopping.
//   · sitemap.xml          Lista para Google de TODAS las páginas que deben salir
//                          en el buscador: inicio, guías, categorías, autores y
//                          cada libro a la venta (con su portada, para Google Imágenes).
//   · google-merchant.xml  Catálogo para Google Merchant Center: los libros pueden
//                          aparecer GRATIS en la pestaña Shopping de Google.
// Se ejecuta solo antes de cada «firebase deploy» (firebase.json → predeploy) y
// también a mano:  npm run seo
//
// Cuándo sale un libro en el sitemap: está en js/data/books-data.js, no es
// «próximamente» y no está en NO_DISPONIBLES (functions/index.js).
// «lastmod» (última modificación) es real: se guarda en scripts/sitemap-fechas.json
// y solo cambia cuando cambia de verdad el contenido de esa página/libro.
// ============================================================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const ROOT = path.join(__dirname, '..');
const R = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');
const SITE = 'https://libreriatumayortesoro.com';
global.window = {};
eval(R('js/data/ew-pricing.js')); eval(R('js/data/books-data.js'));
const { CATEGORIAS_SEO, AUTORES_SEO } = require(ROOT + '/functions/seo.js');
const Envios = require(ROOT + '/functions/shipping-rates.js');
const avisos = [];

// ---- libros a la venta -----------------------------------------------------
const nd = R('functions/index.js').match(/const NO_DISPONIBLES = new Set\(\[([\s\S]*?)\]\)/);
const NO_DISPONIBLES = new Set(nd ? [...nd[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]) : []);
if (!nd) avisos.push('No encontré NO_DISPONIBLES en functions/index.js: se tratarán todos los libros con precio como disponibles.');
const vistos = new Set();
const LIBROS = window.BOOKS.filter((b) => { if (vistos.has(b.id)) return false; vistos.add(b.id); return true; });
function precio(b) {
  if (window.hasEWPrintOptions(b.id)) {
    const d = window.EW_BOOK_DEFAULTS[b.id];
    const p = window.getEWPrice(b.id, d.tipo, d.tamano, d.acabado, d.papel);
    if (typeof p === 'number') return p;
  }
  return typeof b.price === 'number' ? b.price : null;
}
const VENDIBLES = LIBROS.filter((b) => !window.isComingSoon(b) && !NO_DISPONIBLES.has(b.id) && precio(b) !== null);

// ---- fechas «lastmod» reales -----------------------------------------------
const hoy = new Date().toLocaleDateString('sv-SE', { timeZone: 'Europe/Madrid' });
const FICHERO_FECHAS = path.join(__dirname, 'sitemap-fechas.json');
let fechas = {};
try { fechas = JSON.parse(fs.readFileSync(FICHERO_FECHAS, 'utf8')); } catch (e) { /* primera vez */ }
const previo = {};
try { for (const m of R('sitemap.xml').matchAll(/<loc>([^<]+)<\/loc>\s*<lastmod>([^<]+)<\/lastmod>/g)) previo[m[1]] = m[2]; } catch (e) { /* sin sitemap previo */ }
const huella = (txt) => crypto.createHash('sha1').update(txt).digest('hex').slice(0, 12);
function lastmod(url, contenido) {
  const h = huella(contenido); const e = fechas[url];
  if (!e) fechas[url] = { hash: h, fecha: previo[url] || hoy };          // se respeta la fecha del sitemap anterior
  else if (e.hash !== h) fechas[url] = { hash: h, fecha: hoy };           // cambió de verdad → hoy
  return fechas[url].fecha;
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// ---- páginas sueltas (.html de la raíz) ------------------------------------
const EXCLUIDAS = new Set(['admin.html', '404.html', 'carrito.html', 'cuenta.html', 'seguimiento.html']);
const PRIORIDAD = { 'index.html': 1.0, 'blog.html': 0.7, 'asistente.html': 0.7, 'consejo.html': 0.6, 'preguntas-frecuentes.html': 0.6,
  'personalizado.html': 0.5, 'confeccion-manual.html': 0.5, 'quienes-somos.html': 0.5, 'envios.html': 0.5, 'devoluciones.html': 0.5,
  'trabaja-con-nosotros.html': 0.3, 'terminos.html': 0.3, 'privacidad.html': 0.3 };
const quitarCabecera = (h) => h.replace(/<ul class="category-list">[\s\S]*?<\/ul>/, '').replace(/<footer class="site-footer">[\s\S]*?<\/footer>/, '');
const urls = [];
fs.readdirSync(ROOT).filter((f) => f.endsWith('.html')).sort().forEach((f) => {
  if (EXCLUIDAS.has(f) || /-app\.html$/.test(f) || f === 'producto.html' || f === 'categoria.html') return;
  const html = R(f);
  if (/<meta name="robots" content="[^"]*noindex/i.test(html)) return;
  const loc = f === 'index.html' ? SITE + '/' : SITE + '/' + f;
  urls.push({ loc, lastmod: lastmod(loc, quitarCabecera(html)), prio: PRIORIDAD[f] !== undefined ? PRIORIDAD[f] : 0.6, freq: 'monthly' });
});

// ---- catálogo, categorías, autores y libros --------------------------------
const catalogoLoc = SITE + '/categoria.html';
urls.push({ loc: catalogoLoc, lastmod: lastmod(catalogoLoc, VENDIBLES.map((b) => b.id + precio(b)).join('|')), prio: 0.9, freq: 'weekly' });
Object.keys(CATEGORIAS_SEO).forEach((cat) => {
  const ids = cat === 'novedades' ? (window.NOVEDADES_IDS || []).filter((id) => VENDIBLES.some((b) => b.id === id))
    : VENDIBLES.filter((b) => b.category === cat).map((b) => b.id);
  if (!ids.length) return;
  const loc = SITE + '/categoria.html?cat=' + cat;
  urls.push({ loc, lastmod: lastmod(loc, ids.join('|') + JSON.stringify(CATEGORIAS_SEO[cat])), prio: 0.85, freq: 'weekly' });
});
Object.keys(AUTORES_SEO).forEach((slug) => {
  const ids = VENDIBLES.filter((b) => AUTORES_SEO[slug].nombres.includes(b.author)).map((b) => b.id);
  if (ids.length < 2) return;
  const loc = SITE + '/categoria.html?autor=' + slug;
  urls.push({ loc, lastmod: lastmod(loc, ids.join('|') + JSON.stringify(AUTORES_SEO[slug])), prio: 0.8, freq: 'weekly' });
});
VENDIBLES.forEach((b) => {
  const loc = SITE + '/producto.html?id=' + encodeURIComponent(b.id);
  const lm = lastmod(loc, JSON.stringify([b.title, b.author, b.format, precio(b), b.description, b.cover]));
  urls.push({ loc, lastmod: lm, prio: b.category === 'biblias' || b.category === 'elena-white' ? 0.8 : 0.7, freq: 'weekly',
    img: SITE + '/' + b.cover, imgTitulo: b.title + ' — ' + b.author });
  if (fs.existsSync(path.join(ROOT, 'img')) && !fs.existsSync(path.join(ROOT, b.cover))) avisos.push('Falta la portada de «' + b.id + '»: ' + b.cover);
});

// páginas que apuntan a un .html que no existe
urls.forEach((u) => {
  const f = u.loc.replace(SITE + '/', '').split('?')[0] || 'index.html';
  if (/\.html$/.test(f) && !/^(producto|categoria)\.html$/.test(f) && !fs.existsSync(path.join(ROOT, f))) avisos.push('El sitemap incluye ' + f + ' y ese archivo no existe.');
});

const xml = '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n' +
  urls.map((u) => '  <url><loc>' + esc(u.loc) + '</loc><lastmod>' + u.lastmod + '</lastmod><changefreq>' + u.freq + '</changefreq><priority>' + u.prio.toFixed(2) + '</priority>' +
    (u.img ? '<image:image><image:loc>' + esc(u.img) + '</image:loc><image:title>' + esc(u.imgTitulo) + '</image:title></image:image>' : '') + '</url>').join('\n') +
  '\n</urlset>\n';
fs.writeFileSync(path.join(ROOT, 'sitemap.xml'), xml);
fs.writeFileSync(FICHERO_FECHAS, JSON.stringify(fechas, null, 1) + '\n');

// ---- feed de Google Merchant Center ----------------------------------------
const limpio = (s, max) => String(s || '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
const items = VENDIBLES.map((b) => {
  const envio = b.freeShipping ? 0 : Envios.costeEnvio('ES', 1);
  return '    <item>\n' +
    '      <g:id>' + esc(b.id) + '</g:id>\n' +
    '      <title>' + esc(limpio(b.title + (b.author ? ' — ' + b.author : ''), 150)) + '</title>\n' +
    '      <description>' + esc(limpio(b.description || b.title, 4900)) + '</description>\n' +
    '      <link>' + esc(SITE + '/producto.html?id=' + encodeURIComponent(b.id)) + '</link>\n' +
    '      <g:image_link>' + esc(SITE + '/' + b.cover) + '</g:image_link>\n' +
    '      <g:availability>in_stock</g:availability>\n' +
    '      <g:price>' + precio(b).toFixed(2) + ' EUR</g:price>\n' +
    '      <g:condition>new</g:condition>\n' +
    '      <g:brand>' + esc(limpio(b.author || 'Librería tu mayor tesoro', 70)) + '</g:brand>\n' +
    '      <g:identifier_exists>no</g:identifier_exists>\n' +
    '      <g:google_product_category>784</g:google_product_category>\n' +
    '      <g:product_type>' + esc(limpio(b.categoryLabel || b.category, 100)) + '</g:product_type>\n' +
    '      <g:shipping><g:country>ES</g:country><g:service>Estándar</g:service><g:price>' + envio.toFixed(2) + ' EUR</g:price></g:shipping>\n' +
    '    </item>';
});
const feed = '<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0" xmlns:g="http://base.google.com/ns/1.0">\n  <channel>\n' +
  '    <title>Librería tu mayor tesoro</title>\n    <link>' + SITE + '</link>\n    <description>Biblias, libros de Elena G. White y literatura cristiana</description>\n' +
  items.join('\n') + '\n  </channel>\n</rss>\n';
fs.writeFileSync(path.join(ROOT, 'google-merchant.xml'), feed);

console.log('✔ SEO generado: sitemap.xml (' + urls.length + ' URLs, ' + VENDIBLES.length + ' libros) y google-merchant.xml (' + items.length + ' productos).');
avisos.forEach((a) => console.log('⚠️  ' + a));
