// ==========================================================================
// Panel de administración (admin.html): solo visible para los UID definidos
// en ADMIN_UIDS (js/core/config.js). La seguridad real la dan las reglas de
// Firestore — esta comprobación en el cliente solo controla qué se muestra.
// ==========================================================================
(function () {
  var guard = document.getElementById('adminGuard');
  var dashboard = document.getElementById('adminDashboard');
  if (!guard || !dashboard) return;

  var pedidosCache = [];
  var filtroEstado = 'todos';
  var textoBusqueda = '';

  function fmtEUR(n) {
    return (n || 0).toFixed(2).replace('.', ',') + '\u00A0€';
  }

  function capitaliza(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }

  function normaliza(s) {
    return (s || '').toString().toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  }

  // ---- Renderizado ----------------------------------------------------------
  // Enlaces wa.me con el mensaje ya escrito: tú lo revisas y pulsas enviar.
  var RESENA_GOOGLE_URL = ''; // el mismo enlace que en functions/pedidos-extra.js
  function botonesWhatsApp(pedido) {
    var envio = pedido.envio || {};
    var tel = String(envio.telefono || '').replace(/[^\d+]/g, '').replace(/^00/, '+');
    if (!tel) return '<p class="admin-order-line">Sin teléfono para WhatsApp</p>';
    if (tel.charAt(0) === '+') tel = tel.slice(1);
    else if ((envio.pais || 'ES') === 'ES' && tel.length === 9) tel = '34' + tel;
    var hola = 'Hola' + (pedido.clienteNombre ? ', ' + pedido.clienteNombre : '') + '. Te escribimos de Librería tu mayor tesoro. ';
    function boton(texto, mensaje, saludo) {
      return '<a class="btn btn--outline btn--sm" target="_blank" rel="noopener" href="https://wa.me/' + tel +
        '?text=' + encodeURIComponent((saludo || hola) + mensaje) + '">' + texto + '</a>';
    }
    return boton('WhatsApp: en reparto', 'Tu pedido ' + pedido.numero + ' está en reparto. Conviene que haya alguien en casa para recogerlo.') +
      boton('WhatsApp: pedir reseña', 'Esperamos que estés conforme con tu pedido ' + pedido.numero + '. Si tienes un momento, nos ayudaría mucho conocer tu opinión dejándonos una reseña en nuestra web: https://libreriatumayortesoro.com/cuenta.html#pedidos' +
        (RESENA_GOOGLE_URL ? ' y en Google: ' + RESENA_GOOGLE_URL : '') + ' ¡Muchas gracias! Te deseamos un feliz día en el Señor.',
        'Saludos cordiales' + (pedido.clienteNombre ? ', ' + pedido.clienteNombre : '') + '. Te escribimos de parte de Librería Tu Mayor Tesoro. ');
  }

  function pedidoAdminHTML(pedido) {
    var fecha = pedido.createdAt && pedido.createdAt.toDate
      ? pedido.createdAt.toDate().toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
      : 'Procesando…';
    var envio = pedido.envio || {};
    var items = (pedido.items || []).map(function (it) {
      return '<li>' + it.cantidad + ' × ' + escapeHTML(it.titulo) + (it.formato ? ' (' + escapeHTML(it.formato) + ')' : '') + ' — ' + fmtEUR(it.precio * it.cantidad) + '</li>';
    }).join('');

    return (
      '<details class="admin-order-card" data-id="' + escapeHTML(pedido._id) + '">' +
        '<summary>' +
          '<span class="admin-order-numero">#' + escapeHTML(pedido.numero) + '</span>' +
          '<span class="admin-order-cliente">' + escapeHTML(pedido.clienteNombre || '') + '<small>' + escapeHTML(pedido.clienteEmail || '') + '</small></span>' +
          '<span class="admin-order-fecha">' + fecha + '</span>' +
          '<span class="admin-order-total">' + fmtEUR(pedido.total) + '</span>' +
          '<span class="pay-badge pay-badge--' + (pedido.pagado ? 'ok' : 'pendiente') + '">' + (pedido.pagado ? 'Pagado' : 'Pago pendiente') + '</span>' +
          '<span class="admin-order-metodo">' + (pedido.metodoPago === 'bizum' ? 'Bizum' : 'Tarjeta') + '</span>' +
          '<span class="order-status order-status--' + escapeHTML(pedido.estado) + '">' + capitaliza(pedido.estado).replace('_', ' ') + '</span>' +
        '</summary>' +
        '<div class="admin-order-body">' +
          '<div class="admin-order-col">' +
            '<h4>Artículos</h4>' +
            '<ul class="order-items">' + items + '</ul>' +
            '<p class="admin-order-line">Subtotal: ' + fmtEUR(pedido.subtotal) + '</p>' +
            '<p class="admin-order-line">Envío: ' + (pedido.gastosEnvio ? fmtEUR(pedido.gastosEnvio) : 'Gratis') + '</p>' +
            '<p class="admin-order-line admin-order-line--total">Total: ' + fmtEUR(pedido.total) + '</p>' +
          '</div>' +
          '<div class="admin-order-col">' +
            '<h4>Dirección de envío</h4>' +
            '<p>' + escapeHTML(envio.nombre || '') + '<br>' + escapeHTML(envio.direccion || '') + '<br>' + escapeHTML(envio.cp || '') + ' ' + escapeHTML(envio.ciudad || '') + '<br>' + escapeHTML(({ ES: 'España', PT: 'Portugal', FR: 'Francia', DE: 'Alemania', NL: 'Países Bajos', GB: 'Reino Unido' })[envio.pais || 'ES'] || 'España') + '<br>' + escapeHTML(envio.telefono || '') + '</p>' +
          '</div>' +
          '<div class="admin-order-col admin-order-actions">' +
            '<label>Estado del pedido' +
              '<select data-estado-select data-id="' + pedido._id + '">' +
                '<option value="pendiente"' + (pedido.estado === 'pendiente' ? ' selected' : '') + '>Pendiente</option>' +
                '<option value="enviado"' + (pedido.estado === 'enviado' ? ' selected' : '') + '>Enviado</option>' +
                '<option value="en_reparto"' + (pedido.estado === 'en_reparto' ? ' selected' : '') + '>En reparto</option>' +
                '<option value="entregado"' + (pedido.estado === 'entregado' ? ' selected' : '') + '>Entregado</option>' +
              '</select>' +
            '</label>' +
            (pedido.metodoPago === 'bizum' && !pedido.pagado
              ? '<button type="button" class="btn btn--outline btn--sm" data-marcar-pagado data-id="' + pedido._id + '">Marcar pago Bizum recibido</button>'
              : '') +
            botonesWhatsApp(pedido) +
            (pedido.facturaNumero || pedido.pagado
              ? '<button type="button" class="btn btn--outline btn--sm" data-factura="' + pedido._id + '">Descargar factura</button>'
              : '') +
            '<span class="admin-save-flash" data-save-flash hidden>Guardado ✓</span>' +
          '</div>' +
        '</div>' +
      '</details>'
    );
  }

  function pedidoCoincide(pedido) {
    if (filtroEstado !== 'todos' && pedido.estado !== filtroEstado) return false;
    if (!textoBusqueda) return true;
    var campo = normaliza(pedido.numero + ' ' + pedido.clienteNombre + ' ' + pedido.clienteEmail);
    return campo.indexOf(normaliza(textoBusqueda)) !== -1;
  }

  function renderLista() {
    var list = document.getElementById('adminOrdersList');
    var empty = document.getElementById('adminOrdersEmpty');
    var visibles = pedidosCache.filter(pedidoCoincide);
    list.innerHTML = visibles.map(pedidoAdminHTML).join('');
    empty.hidden = visibles.length > 0;
  }

  function actualizarEstadisticas() {
    var total = pedidosCache.length;
    var ingresos = pedidosCache.reduce(function (acc, p) { return acc + (p.total || 0); }, 0);
    var pendientes = pedidosCache.filter(function (p) { return p.estado === 'pendiente'; }).length;
    document.getElementById('adminStatTotal').textContent = String(total);
    document.getElementById('adminStatIngresos').textContent = fmtEUR(ingresos);
    document.getElementById('adminStatPendientes').textContent = String(pendientes);
  }

  // ---- Carga de pedidos -------------------------------------------------------
  // pedidosCache se comparte con js/admin/admin-stats.js (mismo array, por
  // referencia) a través de window.__adminPedidos + el evento
  // 'admin-pedidos-cargados', para que el panel de estadísticas no tenga
  // que volver a leer Firestore por su cuenta.
  function cargarPedidosAdmin() {
    document.getElementById('adminOrdersList').innerHTML = '<p class="orders-empty">Cargando pedidos…</p>';
    window.fbDb.collection('pedidos').orderBy('createdAt', 'desc').get()
      .then(function (snapshot) {
        pedidosCache = [];
        snapshot.forEach(function (doc) {
          var data = doc.data();
          data._id = doc.id;
          pedidosCache.push(data);
        });
        actualizarEstadisticas();
        renderLista();
        window.__adminPedidos = pedidosCache;
        window.dispatchEvent(new CustomEvent('admin-pedidos-cargados', { detail: pedidosCache }));
      })
      .catch(function (err) {
        console.error('Error al cargar los pedidos', err);
        document.getElementById('adminOrdersList').innerHTML = '<p class="orders-empty">No se han podido cargar los pedidos. Revisa las reglas de Firestore.</p>';
      });
  }

  // ---- Moderación de reseñas -------------------------------------------------
  function estrellas(n) {
    n = Math.round(n || 0);
    return '★★★★★☆☆☆☆☆'.slice(5 - n, 10 - n);
  }

  // Solo se aceptan fotos alojadas en Firebase Storage (https). Cualquier otra
  // cosa guardada en "fotos" (p. ej. "javascript:…") se ignora: evita que una
  // opinión maliciosa ejecute código en la ficha o en el panel de administración.
  function fotoSegura(url) {
    return typeof url === 'string' && url.indexOf('https://firebasestorage.googleapis.com/') === 0;
  }

  function resenaAdminHTML(r) {
    var fecha = r.createdAt && r.createdAt.toDate
      ? r.createdAt.toDate().toLocaleDateString('es-ES', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' })
      : 'Procesando…';
    var fotosHTML = '';
    if (Array.isArray(r.fotos) && r.fotos.length) {
      fotosHTML = '<div class="review-photos-grid">' + r.fotos.filter(fotoSegura).map(function (url) {
        var u = escapeHTML(url);
        return '<a href="' + u + '" target="_blank" rel="noopener noreferrer"><img src="' + u + '" alt="Foto añadida por quien opina" loading="lazy"></a>';
      }).join('') + '</div>';
    }
    return (
      '<details class="admin-order-card" data-id="' + escapeHTML(r._id) + '">' +
        '<summary>' +
          '<span class="admin-order-cliente">' + escapeHTML(r.nombre || 'Cliente') + '<small>' + escapeHTML(r.bookTitle || r.productId || '') + '</small></span>' +
          '<span class="admin-order-fecha">' + fecha + '</span>' +
          '<span class="stars" aria-hidden="true">' + estrellas(r.valoracion) + '</span>' +
        '</summary>' +
        '<div class="admin-order-body">' +
          '<div class="admin-order-col">' +
            '<p class="review-comment">' + escapeHTML(r.comentario || '') + '</p>' +
            fotosHTML +
            (r.productId ? '<p><a href="producto.html?id=' + encodeURIComponent(r.productId) + '" target="_blank" rel="noopener" class="link-inline">Ver ficha del libro</a></p>' : '') +
            '<div class="admin-resena-actions">' +
              '<button type="button" class="btn btn--primary btn--sm" data-resena-aprobar>Aprobar</button>' +
              '<button type="button" class="btn btn--outline btn--sm" data-resena-rechazar>Rechazar</button>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</details>'
    );
  }

  function cargarResenasPendientes() {
    var list = document.getElementById('adminResenasList');
    var empty = document.getElementById('adminResenasEmpty');
    var count = document.getElementById('adminResenasCount');
    if (!list) return;
    list.innerHTML = '<p class="orders-empty">Cargando reseñas…</p>';
    window.fbDb.collection('resenas').where('estado', '==', 'pendiente').orderBy('createdAt', 'desc').get()
      .then(function (snapshot) {
        var resenas = [];
        snapshot.forEach(function (doc) {
          var data = doc.data();
          data._id = doc.id;
          resenas.push(data);
        });
        list.innerHTML = resenas.map(resenaAdminHTML).join('');
        if (empty) empty.hidden = resenas.length > 0;
        if (count) {
          count.hidden = resenas.length === 0;
          count.textContent = resenas.length;
        }
      })
      .catch(function (err) {
        console.error('Error al cargar las reseñas pendientes', err);
        list.innerHTML = '<p class="orders-empty">No se han podido cargar las reseñas. Revisa las reglas de Firestore.</p>';
      });
  }

  var adminResenasListEl = document.getElementById('adminResenasList');
  if (adminResenasListEl) {
    adminResenasListEl.addEventListener('click', function (e) {
      var card = e.target.closest('.admin-order-card');
      var estado = e.target.closest('[data-resena-aprobar]') ? 'aprobada'
        : e.target.closest('[data-resena-rechazar]') ? 'rechazada' : null;
      if (!card || !estado) return;
      var id = card.getAttribute('data-id');
      window.fbDb.collection('resenas').doc(id).update({ estado: estado })
        .then(function () { cargarResenasPendientes(); })
        .catch(function (err) { console.error('Error al moderar la reseña', err); });
    });
  }

  // ---- Interacción: filtros, búsqueda y cambio de estado ----------------------
  document.getElementById('adminFilterTabs').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-status-filter]');
    if (!btn) return;
    document.querySelectorAll('.admin-filter-btn').forEach(function (b) { b.classList.remove('is-active'); });
    btn.classList.add('is-active');
    filtroEstado = btn.getAttribute('data-status-filter');
    renderLista();
  });

  document.getElementById('adminSearch').addEventListener('input', function (e) {
    textoBusqueda = e.target.value;
    renderLista();
  });

  document.getElementById('adminOrdersList').addEventListener('change', function (e) {
    var select = e.target.closest('[data-estado-select]');
    if (!select) return;
    var id = select.getAttribute('data-id');
    var nuevoEstado = select.value;
    var card = select.closest('.admin-order-card');
    var flash = card.querySelector('[data-save-flash]');
    var badge = card.querySelector('.order-status');

    window.fbDb.collection('pedidos').doc(id).update({ estado: nuevoEstado })
      .then(function () {
        var pedido = pedidosCache.filter(function (p) { return p._id === id; })[0];
        if (pedido) pedido.estado = nuevoEstado;
        badge.className = 'order-status order-status--' + nuevoEstado;
        badge.textContent = capitaliza(nuevoEstado).replace('_', ' ');
        actualizarEstadisticas();
        window.dispatchEvent(new CustomEvent('admin-pedidos-cargados', { detail: pedidosCache }));
        if (flash) {
          flash.hidden = false;
          setTimeout(function () { flash.hidden = true; }, 1800);
        }
      })
      .catch(function (err) {
        console.error('Error al actualizar el pedido', err);
        alert('No se ha podido actualizar el estado. Revisa las reglas de Firestore.');
      });
  });

  // Descarga la misma factura en PDF que recibe el cliente.
  document.getElementById('adminOrdersList').addEventListener('click', function (e) {
    var b = e.target.closest('[data-factura]');
    if (!b) return;
    b.disabled = true;
    b.textContent = 'Preparando…';
    firebase.functions().httpsCallable('descargarFactura')({ pedidoId: b.getAttribute('data-factura') }).then(function (r) {
      var a = document.createElement('a');
      a.href = 'data:application/pdf;base64,' + r.data.pdf;
      a.download = r.data.nombre;
      document.body.appendChild(a);
      a.click();
      a.remove();
      b.textContent = 'Descargar factura';
    }).catch(function (err) {
      console.error('No se pudo descargar la factura', err);
      b.textContent = 'No se pudo descargar. Reintentar';
    }).then(function () { b.disabled = false; });
  });

  document.getElementById('adminOrdersList').addEventListener('click', function (e) {
    var btn = e.target.closest('[data-marcar-pagado]');
    if (!btn) return;
    var id = btn.getAttribute('data-id');
    if (!window.confirm('¿Confirmas que el pago por Bizum de este pedido ya ha llegado?')) return;

    btn.disabled = true;
    btn.textContent = 'Confirmando…';

    var marcarPedidoPagadoFn = firebase.functions().httpsCallable('marcarPedidoPagado');
    marcarPedidoPagadoFn({ pedidoId: id })
      .then(function () {
        var pedido = pedidosCache.filter(function (p) { return p._id === id; })[0];
        if (pedido) pedido.pagado = true;
        renderLista();
      })
      .catch(function (err) {
        console.error('Error al confirmar el pago por Bizum', err);
        alert('No se ha podido confirmar el pago. Inténtalo de nuevo.');
        btn.disabled = false;
        btn.textContent = 'Marcar pago Bizum recibido';
      });
  });

  // ---- Comprobación de acceso ---------------------------------------------------
  var logoutBtn = document.getElementById('adminLogoutBtn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', function () {
      window.authLogout();
    });
  }

  // ---- Pestañas "Pedidos" / "Estadísticas" ---------------------------------
  var viewTabs = document.getElementById('adminViewTabs');
  if (viewTabs) {
    viewTabs.addEventListener('click', function (e) {
      var btn = e.target.closest('[data-view-tab]');
      if (!btn) return;
      var vista = btn.getAttribute('data-view-tab');
      viewTabs.querySelectorAll('.admin-view-tab').forEach(function (b) { b.classList.remove('is-active'); });
      btn.classList.add('is-active');
      document.getElementById('adminViewPedidos').hidden = vista !== 'pedidos';
      document.getElementById('adminViewResenas').hidden = vista !== 'resenas';
      document.getElementById('adminViewEstadisticas').hidden = vista !== 'estadisticas';
      document.getElementById('adminViewFacturas').hidden = vista !== 'facturas';
      if (vista === 'facturas' && window.adminFacturas) {
        window.adminFacturas.refrescar();
      }
      if (vista === 'estadisticas' && window.adminStats) {
        window.adminStats.refrescar();
      }
      if (vista === 'resenas') {
        cargarResenasPendientes();
      }
    });
  }

  window.fbAuth.onAuthStateChanged(function (user) {
    var esAdmin = user && typeof ADMIN_UIDS !== 'undefined' && ADMIN_UIDS.indexOf(user.uid) !== -1;
    if (esAdmin) {
      guard.hidden = true;
      dashboard.hidden = false;
      cargarPedidosAdmin();
      cargarResenasPendientes();
    } else {
      guard.hidden = false;
      dashboard.hidden = true;
      guard.innerHTML = user
        ? '<p class="admin-denied">Esta cuenta no tiene permisos de administración. <a href="index.html">Volver a la tienda</a>.</p>'
        : '<p class="admin-denied">Inicia sesión con una cuenta de administrador para continuar. <a href="cuenta.html">Iniciar sesión</a>.</p>';
    }
  });
})();
