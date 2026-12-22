// ==========================================================================
// Panel de cuenta: pestañas login/registro, Google, y el panel completo
// tras iniciar sesión (resumen, pedidos, datos, direcciones, seguridad).
// ==========================================================================
(function () {
  // ---- Pestañas login / registro (sin sesión) -----------------------------
  var tabs = document.querySelectorAll('[data-auth-tab]');
  var panels = document.querySelectorAll('.auth-form[data-panel]');

  tabs.forEach(function (tab) {
    tab.addEventListener('click', function () {
      tabs.forEach(function (t) { t.classList.remove('is-active'); });
      tab.classList.add('is-active');
      var target = tab.getAttribute('data-auth-tab');
      panels.forEach(function (p) {
        p.hidden = p.getAttribute('data-panel') !== target;
      });
    });
  });

  function traducirErrorFirebase(err) {
    var code = err && err.code;
    var mapa = {
      'auth/email-already-in-use': 'Ese correo ya tiene una cuenta. Prueba a iniciar sesión.',
      'auth/invalid-email': 'El correo electrónico no es válido.',
      'auth/weak-password': 'La contraseña debe tener al menos 6 caracteres.',
      'auth/wrong-password': 'Contraseña incorrecta.',
      'auth/user-not-found': 'No existe ninguna cuenta con ese correo.',
      'auth/invalid-credential': 'Correo o contraseña incorrectos.',
      'auth/popup-closed-by-user': 'Se cerró la ventana antes de terminar. Inténtalo de nuevo.',
      'auth/popup-blocked': 'Tu navegador ha bloqueado la ventana emergente. Permítela para esta web e inténtalo de nuevo.',
      'auth/account-exists-with-different-credential': 'Ya existe una cuenta con ese correo que usa otra forma de acceso (contraseña, Google…). Entra con esa y no tendrás que hacer nada más.',
      'auth/operation-not-allowed': 'Esta forma de acceso todavía no está activada. Usa otra o escríbenos.',
      'auth/unauthorized-domain': 'Este dominio no está autorizado para iniciar sesión (Firebase → Authentication → Configuración → Dominios autorizados).',
      'auth/invalid-action-code': 'Este enlace ya se usó o ha caducado. Pide uno nuevo.',
      'auth/expired-action-code': 'Este enlace ha caducado. Pide uno nuevo.',
      'auth/user-disabled': 'Esta cuenta está desactivada. Escríbenos y lo revisamos.',
      'auth/requires-recent-login': 'Por seguridad, cierra sesión y vuelve a entrar antes de repetir esta acción.',
      'auth/no-user': 'No hay ninguna sesión activa.',
      'auth/too-many-requests': 'Demasiados intentos. Espera unos minutos antes de volver a intentarlo.',
      'auth/network-request-failed': 'No se ha podido conectar. Comprueba tu conexión a internet.'
    };
    // Los errores de las Cloud Functions (código de verificación, etc.) ya
    // traen su mensaje en español.
    if (code && String(code).indexOf('functions/') === 0 && err.message) return err.message;
    return mapa[code] || 'Ha ocurrido un error. Inténtalo de nuevo.';
  }

  function mostrarError(el, err) {
    if (!el) return;
    el.textContent = traducirErrorFirebase(err);
    el.hidden = false;
  }

  function mostrarExito(el, ms) {
    if (!el) return;
    el.hidden = false;
    setTimeout(function () { el.hidden = true; }, ms || 2500);
  }

  var loginForm = document.getElementById('loginForm');
  if (loginForm) {
    loginForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var fd = new FormData(loginForm);
      var errorEl = document.getElementById('loginError');
      errorEl.hidden = true;
      window.authLogin(fd.get('email'), fd.get('password')).catch(function (err) {
        mostrarError(errorEl, err);
      });
    });
  }

  // ---- "¿Olvidaste tu contraseña?" ------------------------------------------
  var forgotBtn = document.getElementById('forgotPasswordBtn');
  if (forgotBtn && loginForm) {
    forgotBtn.addEventListener('click', function () {
      var email = (loginForm.elements.email.value || '').trim();
      var errorEl = document.getElementById('loginError');
      var successEl = document.getElementById('resetSuccess');
      if (errorEl) errorEl.hidden = true;
      if (!email) {
        if (errorEl) {
          errorEl.textContent = 'Escribe tu correo electrónico arriba y vuelve a pulsar el enlace.';
          errorEl.hidden = false;
        }
        loginForm.elements.email.focus();
        return;
      }
      forgotBtn.disabled = true;
      window.authResetPassword(email).then(function () {
        mostrarExito(successEl, 6000);
      }).catch(function (err) {
        // Por privacidad, Firebase a veces indica que el correo no existe;
        // no distinguimos ese caso para no revelar qué correos están
        // registrados en la tienda.
        if (err && err.code === 'auth/user-not-found') {
          mostrarExito(successEl, 6000);
        } else {
          mostrarError(errorEl, err);
        }
      }).then(function () {
        forgotBtn.disabled = false;
      });
    });
  }

  var registerForm = document.getElementById('registerForm');
  if (registerForm) {
    registerForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var fd = new FormData(registerForm);
      var errorEl = document.getElementById('registerError');
      errorEl.hidden = true;
      window.authRegister(fd.get('nombre'), fd.get('email'), fd.get('password')).catch(function (err) {
        mostrarError(errorEl, err);
      });
    });
  }

  // ---- Otras formas de entrar: Google, Facebook, Apple, Microsoft y enlace por
  // correo. Solo se muestran las activadas en js/core/config.js ("metodosAcceso").
  // Ojo: antes esta variable se llamaba igual que el id="authProviders" del
  // HTML (la caja que envuelve los botones); en algunos navegadores eso
  // puede hacer que "window.authProviders" apunte al <div> en vez de a la
  // configuración, dejando el formulario de enlace por correo sin
  // comportamiento (se ve la caja pero vacía). Con nombres distintos no hay
  // ambigüedad posible.
  var proveedoresActivos = window.metodosAcceso || { google: true };
  var providersBox = document.getElementById('authProviders');
  var providerError = document.getElementById('providerError');
  var emailLinkForm = document.getElementById('emailLinkForm');
  var authTabsBox = document.querySelector('.auth-tabs');
  var algunProveedor = false;

  var panelPrevio = 'login';
  function mostrarPaneles(mostrarFormEmailLink) {
    if (mostrarFormEmailLink) {
      panels.forEach(function (p) {
        if (!p.hidden) panelPrevio = p.getAttribute('data-panel');
        p.hidden = true;
      });
    } else {
      panels.forEach(function (p) { p.hidden = p.getAttribute('data-panel') !== panelPrevio; });
    }
    if (authTabsBox) authTabsBox.hidden = mostrarFormEmailLink;
    if (providersBox) providersBox.hidden = mostrarFormEmailLink || !algunProveedor;
    if (emailLinkForm) emailLinkForm.hidden = !mostrarFormEmailLink;
  }

  document.querySelectorAll('[data-provider]').forEach(function (btn) {
    var nombre = btn.getAttribute('data-provider');
    if (!proveedoresActivos[nombre]) return;
    btn.hidden = false;
    algunProveedor = true;
    btn.addEventListener('click', function () {
      if (providerError) providerError.hidden = true;
      if (nombre === 'emailLink') {
        var escrito = loginForm ? loginForm.querySelector('input[name="email"]') : null;
        var campo = emailLinkForm ? emailLinkForm.querySelector('input[name="email"]') : null;
        if (campo && escrito && escrito.value && !campo.value) campo.value = escrito.value;
        mostrarPaneles(true);
        return;
      }
      btn.disabled = true;
      window.authProviderLogin(nombre).catch(function (err) {
        console.error('Error al iniciar sesión con ' + nombre, err);
        if (err && err.code === 'auth/cancelled-popup-request') return;
        mostrarError(providerError, err);
      }).then(function () { btn.disabled = false; });
    });
  });
  if (providersBox) providersBox.hidden = !algunProveedor;

  if (emailLinkForm) {
    emailLinkForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var email = emailLinkForm.querySelector('input[name="email"]').value.trim();
      var errorEl = document.getElementById('emailLinkError');
      var okEl = document.getElementById('emailLinkSuccess');
      var boton = emailLinkForm.querySelector('button[type="submit"]');
      errorEl.hidden = true;
      okEl.hidden = true;
      boton.disabled = true;
      window.authSendEmailLink(email).then(function () {
        okEl.textContent = 'Te hemos enviado un enlace a ' + email + '. Ábrelo desde este mismo dispositivo para entrar. Si no lo ves, mira en la carpeta de spam.';
        okEl.hidden = false;
      }).catch(function (err) {
        console.error('Error al enviar el enlace', err);
        mostrarError(errorEl, err);
      }).then(function () { boton.disabled = false; });
    });
    var volver = document.getElementById('emailLinkBack');
    if (volver) volver.addEventListener('click', function () { mostrarPaneles(false); });
  }

  // Con acceso por ventana emergente el resultado llega al momento; con la
  // redirección o el enlace por correo, un posible error llega después de volver
  // a esta página (ver auth.js).
  if (window.authGoogleRedirectError) {
    mostrarError(providerError || document.getElementById('loginError'), window.authGoogleRedirectError);
    if (providerError) providersBox.hidden = false;
    window.authGoogleRedirectError = null;
  }
  window.onGoogleRedirectError = function (err) {
    mostrarError(providerError || document.getElementById('loginError'), err);
    if (providersBox) providersBox.hidden = false;
  };

  var logoutBtn = document.getElementById('logoutBtn');
  if (logoutBtn) {
    logoutBtn.addEventListener('click', function () {
      window.authLogout();
    });
  }

  // ---- Navegación por pestañas del panel de cuenta -------------------------
  var navBtns = document.querySelectorAll('[data-account-panel]');
  var accountPanels = document.querySelectorAll('.account-panel[data-panel]');
  navBtns.forEach(function (btn) {
    btn.addEventListener('click', function () {
      navBtns.forEach(function (b) { b.classList.remove('is-active'); });
      btn.classList.add('is-active');
      var target = btn.getAttribute('data-account-panel');
      accountPanels.forEach(function (p) {
        p.hidden = p.getAttribute('data-panel') !== target;
        if (p.getAttribute('data-panel') === target) p.classList.add('is-active');
        else p.classList.remove('is-active');
      });
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  function capitaliza(s) { return s ? s.charAt(0).toUpperCase() + s.slice(1) : s; }

  function pedidoCardHTML(pedido, docId) {
    var fecha = pedido.createdAt && pedido.createdAt.toDate
      ? pedido.createdAt.toDate().toLocaleDateString('es-ES')
      : '';
    var items = (pedido.items || []).map(function (it) {
      // Si el libro sigue en el catálogo, el título lleva al libro (con la
      // portada que se pidió). Las líneas de extras de regalo no enlazan.
      var enCatalogo = it.id && String(it.id).indexOf('extra-') !== 0 &&
        window.BooksCatalog && window.BooksCatalog.getById(it.id);
      var titulo = enCatalogo
        ? '<a href="producto.html?id=' + encodeURIComponent(it.id) +
          (it.portada ? '&portada=' + encodeURIComponent(it.portada) : '') + '">' + escapeHTML(it.titulo) + '</a>'
        : escapeHTML(it.titulo);
      return '<li>' + it.cantidad + ' × ' + titulo + (window.portadaMiniaturaHTML ? window.portadaMiniaturaHTML(it, escapeHTML) : '') + '</li>';
    }).join('');
    var total = (pedido.total || 0).toFixed(2).replace('.', ',');

    // "He recibido mi pedido": solo tiene sentido ofrecerlo mientras está
    // en "enviado" y todavía no se ha confirmado. Una vez confirmado, se
    // deja constancia en vez del botón (ver activarConfirmarRecibido, que
    // sustituye este bloque por la invitación a valorar nada más pulsarlo).
    var bloqueRecibido = '';
    if ((pedido.estado === 'enviado' || pedido.estado === 'en_reparto') && !pedido.confirmadoCliente) {
      bloqueRecibido = '<div class="order-confirm-receipt" data-confirm-receipt>' +
        '<button type="button" class="btn btn--outline btn--sm" data-confirmar-recibido>He recibido mi pedido</button>' +
        '</div>';
    } else if (pedido.confirmadoCliente) {
      bloqueRecibido = '<p class="order-date">✓ Marcaste este pedido como recibido</p>';
    }

    return (
      '<article class="order-card" data-order-id="' + docId + '">' +
        '<div class="order-card-head">' +
          '<span class="order-number">Pedido #' + (pedido.numero || docId.slice(0, 6).toUpperCase()) + '</span>' +
          '<span class="order-status order-status--' + (pedido.estado || 'pendiente') + '">' + capitaliza(pedido.estado || 'pendiente').replace('_', ' ') + '</span>' +
        '</div>' +
        '<p class="order-date">' + fecha + '</p>' +
        '<ul class="order-items">' + items + '</ul>' +
        '<p class="order-total">Total: ' + total + '&nbsp;€</p>' +
        bloqueRecibido +
        (pedido.facturaNumero || pedido.pagado ? '<button type="button" class="btn btn--outline btn--sm" data-factura="' + docId + '">Descargar factura</button>' : '') +
      '</article>'
    );
  }

  // ---- Confirmar recepción + invitación a valorar (dentro de la web) ----
  // Se llama una vez por cada tarjeta insertada (lista completa y el
  // resumen de "Tu último pedido"), pasándole el pedido ya conocido para no
  // tener que volver a leerlo de Firestore.
  document.addEventListener('click', function (e) {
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

  function activarConfirmarRecibido(article, pedido, docId) {
    var btn = article.querySelector('[data-confirmar-recibido]');
    if (!btn) return;
    btn.addEventListener('click', function () {
      var user = window.fbAuth ? window.fbAuth.currentUser : null;
      if (!user || !window.fbDb) return;
      btn.disabled = true;
      btn.textContent = 'Guardando…';

      window.fbDb.collection('pedidos').doc(docId).update({
        confirmadoCliente: true,
        confirmadoClienteEn: firebase.firestore.FieldValue.serverTimestamp()
      }).then(function () {
        var libros = (pedido.items || []).filter(function (it) {
          return it.id && String(it.id).indexOf('extra-') !== 0 &&
            window.BooksCatalog && window.BooksCatalog.getById(it.id);
        });
        var enlaces = libros.map(function (it) {
          return '<li><a href="producto.html?id=' + encodeURIComponent(it.id) + '#opiniones">Valorar «' + escapeHTML(it.titulo) + '»</a></li>';
        }).join('');

        var bloque = article.querySelector('[data-confirm-receipt]');
        if (bloque) {
          bloque.outerHTML = '<div class="order-review-invite">' +
            '<p>¡Gracias por confirmarlo! Si tienes un momento, cuéntanos qué te han parecido estos libros:</p>' +
            (enlaces ? '<ul>' + enlaces + '</ul>' : '') +
          '</div>';
        }
      }).catch(function (err) {
        console.error('No se pudo confirmar la recepción del pedido', err);
        btn.disabled = false;
        btn.textContent = 'He recibido mi pedido';
      });
    });
  }

  // ---- Carga de pedidos: alimenta "Mis pedidos", "Resumen" y las estadísticas ----
  function cargarPedidos(uid) {
    var list = document.getElementById('ordersList');
    var empty = document.getElementById('ordersEmpty');
    var lastPreview = document.getElementById('lastOrderPreview');
    var lastEmpty = document.getElementById('lastOrderEmpty');
    var statPedidos = document.getElementById('statPedidos');
    var statTotal = document.getElementById('statTotal');
    if (!list || !window.fbDb) return;

    window.fbDb.collection('pedidos')
      .where('uid', '==', uid)
      .orderBy('createdAt', 'desc')
      .get()
      .then(function (snapshot) {
        list.querySelectorAll('.order-card').forEach(function (n) { n.remove(); });
        if (lastPreview) lastPreview.innerHTML = '';

        if (snapshot.empty) {
          if (empty) empty.hidden = false;
          if (lastEmpty) lastEmpty.hidden = false;
          if (statPedidos) statPedidos.textContent = '0';
          if (statTotal) statTotal.textContent = '0,00\u00A0€';
          return;
        }
        if (empty) empty.hidden = true;
        if (lastEmpty) lastEmpty.hidden = true;

        var totalGastado = 0;
        var primero = true;
        snapshot.forEach(function (doc) {
          var pedido = doc.data();
          totalGastado += pedido.total || 0;

          list.insertAdjacentHTML('beforeend', pedidoCardHTML(pedido, doc.id));
          activarConfirmarRecibido(list.lastElementChild, pedido, doc.id);

          if (primero && lastPreview) {
            lastPreview.insertAdjacentHTML('beforeend', pedidoCardHTML(pedido, doc.id));
            activarConfirmarRecibido(lastPreview.lastElementChild, pedido, doc.id);
            primero = false;
          }
        });

        if (statPedidos) statPedidos.textContent = String(snapshot.size);
        if (statTotal) statTotal.textContent = totalGastado.toFixed(2).replace('.', ',') + '\u00A0€';
      })
      .catch(function (err) {
        console.error('Error al cargar los pedidos', err);
      });
  }

  // ---- Datos personales -----------------------------------------------------
  function cargarPerfil(user) {
    var nombreInput = document.getElementById('datosNombre');
    var emailInput = document.getElementById('datosEmail');
    if (emailInput) emailInput.value = user.email || '';
    if (nombreInput) nombreInput.value = user.displayName || '';

    if (!window.fbDb) return;
    window.fbDb.collection('usuarios').doc(user.uid).get().then(function (doc) {
      var data = doc.exists ? doc.data() : {};
      var telefonoInput = document.getElementById('datosTelefono');
      if (telefonoInput) telefonoInput.value = data.telefono || '';
      cargarDirecciones(data.direcciones || []);
    }).catch(function (err) {
      console.error('Error al cargar el perfil', err);
      cargarDirecciones([]);
    });
  }

  var datosForm = document.getElementById('datosForm');
  if (datosForm) {
    datosForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var user = window.fbAuth ? window.fbAuth.currentUser : null;
      if (!user) return;
      var fd = new FormData(datosForm);
      var nombre = fd.get('nombre');
      var telefono = fd.get('telefono');
      var errorEl = document.getElementById('datosError');
      var successEl = document.getElementById('datosSuccess');
      errorEl.hidden = true;

      Promise.all([
        window.authUpdateProfileName(nombre),
        window.fbDb ? window.fbDb.collection('usuarios').doc(user.uid).set({ nombre: nombre, telefono: telefono }, { merge: true }) : Promise.resolve()
      ]).then(function () {
        document.getElementById('accountName').textContent = nombre;
        document.getElementById('accountNameHead').textContent = nombre;
        setAvatarInitial(nombre);
        mostrarExito(successEl);
      }).catch(function (err) {
        mostrarError(errorEl, err);
      });
    });
  }

  // ---- Direcciones ------------------------------------------------------------
  var direccionesActuales = [];

  function guardarDirecciones(uid, direcciones) {
    return window.fbDb.collection('usuarios').doc(uid).set({ direcciones: direcciones }, { merge: true });
  }

  var NOMBRES_PAIS = { ES: 'España', PT: 'Portugal', FR: 'Francia', DE: 'Alemania', NL: 'Países Bajos', GB: 'Reino Unido' };
  function addressCardHTML(dir) {
    return (
      '<article class="address-card' + (dir.predeterminada ? ' is-default' : '') + '" data-id="' + escapeHTML(dir.id) + '">' +
        (dir.predeterminada ? '<span class="address-badge">Predeterminada</span>' : '') +
        '<p class="address-label">' + escapeHTML(dir.etiqueta) + '</p>' +
        '<p class="address-details">' + escapeHTML(dir.nombre) + '<br>' + escapeHTML(dir.direccion) + '<br>' + escapeHTML(dir.cp) + ' ' + escapeHTML(dir.ciudad) + '<br>' + escapeHTML(NOMBRES_PAIS[dir.pais] || NOMBRES_PAIS.ES) + '<br>' + escapeHTML(dir.telefono) + '</p>' +
        '<div class="address-actions">' +
          '<button type="button" data-edit-address>Editar</button>' +
          (dir.predeterminada ? '' : '<button type="button" data-set-default>Predeterminada</button>') +
          '<button type="button" class="address-delete" data-delete-address>Eliminar</button>' +
        '</div>' +
      '</article>'
    );
  }

  function cargarDirecciones(direcciones) {
    direccionesActuales = direcciones || [];
    var list = document.getElementById('addressList');
    var empty = document.getElementById('addressEmpty');
    if (!list) return;
    list.innerHTML = direccionesActuales.map(addressCardHTML).join('');
    if (empty) empty.hidden = direccionesActuales.length > 0;

    list.querySelectorAll('[data-edit-address]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.closest('.address-card').dataset.id;
        abrirFormularioDireccion(direccionesActuales.filter(function (d) { return d.id === id; })[0]);
      });
    });
    list.querySelectorAll('[data-set-default]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.closest('.address-card').dataset.id;
        var user = window.fbAuth ? window.fbAuth.currentUser : null;
        if (!user) return;
        direccionesActuales.forEach(function (d) { d.predeterminada = d.id === id; });
        guardarDirecciones(user.uid, direccionesActuales).then(function () { cargarDirecciones(direccionesActuales); });
      });
    });
    list.querySelectorAll('[data-delete-address]').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var id = btn.closest('.address-card').dataset.id;
        var user = window.fbAuth ? window.fbAuth.currentUser : null;
        if (!user || !confirm('¿Eliminar esta dirección guardada?')) return;
        direccionesActuales = direccionesActuales.filter(function (d) { return d.id !== id; });
        guardarDirecciones(user.uid, direccionesActuales).then(function () { cargarDirecciones(direccionesActuales); });
      });
    });
  }

  function generarId() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  }

  var addressForm = document.getElementById('addressForm');
  var addAddressBtn = document.getElementById('addAddressBtn');
  var cancelAddressBtn = document.getElementById('cancelAddressBtn');

  function abrirFormularioDireccion(direccion) {
    if (!addressForm) return;
    addressForm.reset();
    addressForm.hidden = false;
    addressForm.elements.addressId.value = direccion ? direccion.id : '';
    if (direccion) {
      addressForm.elements.etiqueta.value = direccion.etiqueta || '';
      addressForm.elements.nombre.value = direccion.nombre || '';
      addressForm.elements.direccion.value = direccion.direccion || '';
      addressForm.elements.ciudad.value = direccion.ciudad || '';
      addressForm.elements.cp.value = direccion.cp || '';
      if (addressForm.elements.pais) addressForm.elements.pais.value = NOMBRES_PAIS[direccion.pais] ? direccion.pais : 'ES';
      addressForm.elements.telefono.value = direccion.telefono || '';
      addressForm.elements.predeterminada.checked = !!direccion.predeterminada;
    }
    addressForm.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }

  if (addAddressBtn) {
    addAddressBtn.addEventListener('click', function () { abrirFormularioDireccion(null); });
  }
  if (cancelAddressBtn) {
    cancelAddressBtn.addEventListener('click', function () {
      addressForm.hidden = true;
      addressForm.reset();
    });
  }
  if (addressForm) {
    addressForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var user = window.fbAuth ? window.fbAuth.currentUser : null;
      if (!user || !window.fbDb) return;
      var fd = new FormData(addressForm);
      var id = fd.get('addressId') || generarId();
      var esPredeterminada = fd.get('predeterminada') === 'on';
      var nueva = {
        id: id,
        etiqueta: fd.get('etiqueta'),
        nombre: fd.get('nombre'),
        direccion: fd.get('direccion'),
        ciudad: fd.get('ciudad'),
        cp: fd.get('cp'),
        pais: NOMBRES_PAIS[fd.get('pais')] ? fd.get('pais') : 'ES',
        telefono: fd.get('telefono'),
        predeterminada: esPredeterminada
      };

      var siguientes = direccionesActuales.filter(function (d) { return d.id !== id; });
      if (esPredeterminada) siguientes.forEach(function (d) { d.predeterminada = false; });
      if (siguientes.length === 0) nueva.predeterminada = true;
      siguientes.push(nueva);

      guardarDirecciones(user.uid, siguientes).then(function () {
        cargarDirecciones(siguientes);
        addressForm.hidden = true;
        addressForm.reset();
      }).catch(function (err) {
        mostrarError(document.getElementById('addressError'), err);
      });
    });
  }

  // ---- Seguridad: cambiar contraseña y eliminar cuenta ----------------------
  var passwordForm = document.getElementById('passwordForm');
  if (passwordForm) {
    passwordForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var fd = new FormData(passwordForm);
      var errorEl = document.getElementById('passwordError');
      var successEl = document.getElementById('passwordSuccess');
      errorEl.hidden = true;
      window.authChangePassword(fd.get('actual'), fd.get('nueva')).then(function () {
        passwordForm.reset();
        mostrarExito(successEl);
      }).catch(function (err) {
        mostrarError(errorEl, err);
      });
    });
  }

  var deleteAccountBtn = document.getElementById('deleteAccountBtn');
  if (deleteAccountBtn) {
    deleteAccountBtn.addEventListener('click', function () {
      var user = window.fbAuth ? window.fbAuth.currentUser : null;
      if (!user) return;
      if (!confirm('Esta acción es permanente. ¿Seguro que quieres eliminar tu cuenta?')) return;

      // Con contraseña: se pide para confirmar (déjala en blanco si entras
      // siempre por enlace de correo). Con Google/Facebook/Apple/Microsoft se
      // confirma en su propia ventana.
      var password = null;
      if (window.authHasPassword(user)) {
        password = prompt('Confirma tu contraseña actual para continuar (déjala en blanco si entras siempre con un enlace por correo):');
        if (password === null) return;
      }

      window.authDeleteAccount(password).then(function () {
        window.location.href = 'index.html';
      }).catch(function (err) {
        alert(traducirErrorFirebase(err));
      });
    });
  }

  // ---- Lista de deseos --------------------------------------------------------
  function fmtPrice(n) { return n.toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }

  function wishlistCardHTML(book) {
    return (
      '<article class="book-card" data-product-id="' + book.id + '">' +
        '<a href="producto.html?id=' + book.id + '" class="book-cover book-cover--photo">' +
          '<img src="' + toWebp(book.cover) + '" onerror="this.onerror=null;this.src=\'' + book.cover + '\'" alt="Portada de «' + escapeHTML(book.title) + '», de ' + escapeHTML(book.author) + '" loading="lazy" decoding="async">' +
        '</a>' +
        '<button type="button" class="book-fav is-active" data-fav-toggle data-id="' + book.id + '" aria-pressed="true" aria-label="Quitar de mi lista de deseos">' +
          '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2"><path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 21l7.8-7.6 1-1a5.5 5.5 0 0 0 0-7.8z"/></svg>' +
        '</button>' +
        '<div class="book-info">' +
          '<span class="book-category">' + escapeHTML(book.categoryLabel) + '</span>' +
          '<h3 class="book-title"><a href="producto.html?id=' + book.id + '">' + escapeHTML(book.title) + '</a></h3>' +
          '<p class="book-author">' + escapeHTML(book.author) + '</p>' +
          '<div class="book-footer">' +
            (window.isComingSoon(book) ? '<span class="book-price book-price--soon">Consultar</span>' : '<span class="book-price">' + fmtPrice(book.price) + '&nbsp;€<small>' + escapeHTML(book.priceNote) + '</small></span>') +
            (window.isComingSoon(book) ? '<a class="btn btn--outline btn--sm" href="consultar.html?id=' + encodeURIComponent(book.id) + '">Consultar</a>' : '<button class="btn btn--primary btn--sm" data-add-to-cart data-id="' + book.id + '" data-title="' + escapeHTML(book.title) + '" data-author="' + escapeHTML(book.author) + '" data-price="' + book.price + '" data-format="' + escapeHTML(book.format) + '" data-cover="' + book.cover + '">Añadir</button>') +
          '</div>' +
        '</div>' +
      '</article>'
    );
  }

  function renderWishlist() {
    var grid = document.getElementById('wishlistGrid');
    var empty = document.getElementById('wishlistEmpty');
    if (!grid || !window.Wishlist || !window.BooksCatalog) return;
    var error = window.Wishlist.hasError && window.Wishlist.hasError();
    if (error) {
      grid.innerHTML = '';
      if (empty) {
        empty.hidden = false;
        empty.textContent = 'No se ha podido cargar tu lista de deseos (error: ' + error + '). Revisa que las reglas de Firestore permitan LEER la colección "deseos" al propio usuario.';
      }
      return;
    }
    var books = window.Wishlist.getIds().map(function (id) { return window.BooksCatalog.getById(id); }).filter(Boolean);
    grid.innerHTML = books.map(wishlistCardHTML).join('');
    if (empty) {
      empty.hidden = books.length > 0;
      empty.textContent = 'Todavía no has guardado ningún libro. Pulsa el corazón de un libro para añadirlo aquí.';
    }
  }
  document.addEventListener('wishlist:change', renderWishlist);
  renderWishlist();

  // ---- Verificación del correo con código -------------------------------------
  var verifyForm = document.getElementById('verifyForm');
  var verifyError = document.getElementById('verifyError');
  var verifyInfo = document.getElementById('verifyInfo');
  var verifyResend = document.getElementById('verifyResend');
  var cuentaAtras = null;

  function bloquearReenvio(segundos) {
    if (!verifyResend) return;
    clearInterval(cuentaAtras);
    var resto = segundos;
    verifyResend.disabled = true;
    verifyResend.textContent = 'Reenviar código (' + resto + ' s)';
    cuentaAtras = setInterval(function () {
      resto--;
      if (resto <= 0) {
        clearInterval(cuentaAtras);
        verifyResend.disabled = false;
        verifyResend.textContent = 'Reenviar código';
      } else {
        verifyResend.textContent = 'Reenviar código (' + resto + ' s)';
      }
    }, 1000);
  }

  function enviarCodigo(user, avisar) {
    if (verifyError) verifyError.hidden = true;
    return window.authSendVerificationCode().then(function () {
      bloquearReenvio(60);
      if (verifyInfo) {
        verifyInfo.textContent = 'Te hemos enviado un código nuevo a ' + user.email + '.';
        verifyInfo.hidden = !avisar;
      }
    }).catch(function (err) {
      console.error('No se pudo enviar el código', err);
      mostrarError(verifyError, err);
    });
  }

  function prepararVerificacion(user) {
    var intro = document.getElementById('verifyIntro');
    if (intro) {
      intro.textContent = 'Hemos enviado un código de 6 dígitos a ' + user.email +
        '. Escríbelo aquí para activar tu cuenta: así nos aseguramos de que el correo está bien escrito.';
    }
    // Un código automático por cuenta y sesión (al registrarse o al volver a
    // entrar sin haber verificado). Después, con el botón "Reenviar".
    var clave = 'verif_enviado_' + user.uid;
    var yaEnviado = false;
    try { yaEnviado = !!window.sessionStorage.getItem(clave); } catch (e) {}
    if (!yaEnviado) {
      try { window.sessionStorage.setItem(clave, '1'); } catch (e) {}
      enviarCodigo(user, false);
    }
  }

  if (verifyForm) {
    verifyForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var codigo = verifyForm.querySelector('input[name="codigo"]').value.replace(/\D/g, '');
      var boton = verifyForm.querySelector('button[type="submit"]');
      if (verifyError) verifyError.hidden = true;
      if (verifyInfo) verifyInfo.hidden = true;
      if (codigo.length !== 6) {
        mostrarError(verifyError, { code: 'functions/invalid-argument', message: 'El código tiene 6 dígitos.' });
        return;
      }
      boton.disabled = true;
      window.authVerifyCode(codigo).then(function () {
        verifyForm.reset();
        window.onAuthReady(window.fbAuth.currentUser);
      }).catch(function (err) {
        console.error('Código incorrecto', err);
        mostrarError(verifyError, err);
      }).then(function () { boton.disabled = false; });
    });
  }
  if (verifyResend) {
    verifyResend.addEventListener('click', function () {
      var user = window.fbAuth ? window.fbAuth.currentUser : null;
      if (user) enviarCodigo(user, true);
    });
  }
  var verifyWrong = document.getElementById('verifyWrongEmail');
  if (verifyWrong) {
    verifyWrong.addEventListener('click', function () {
      var user = window.fbAuth ? window.fbAuth.currentUser : null;
      if (!user) return;
      if (!confirm('Vamos a borrar esta cuenta sin verificar para que puedas crearla de nuevo con el correo correcto. ¿Continuar?')) return;
      user.delete().then(function () {
        window.location.reload();
      }).catch(function () {
        // Si Firebase pide un acceso reciente, basta con salir y volver a registrarse.
        window.authLogout().then(function () { window.location.reload(); });
      });
    });
  }
  var verifyLogout = document.getElementById('verifyLogout');
  if (verifyLogout) verifyLogout.addEventListener('click', function () { window.authLogout(); });

  // ---- Estado general del panel ----------------------------------------------
  function setAvatarInitial(nombre) {
    var avatar = document.getElementById('accountAvatar');
    if (avatar) avatar.textContent = (nombre || '?').trim().charAt(0).toUpperCase();
  }

  window.onAuthReady = function (user) {
    var loggedOut = document.getElementById('authLoggedOut');
    var loggedIn = document.getElementById('authLoggedIn');
    var pageContainer = document.querySelector('.account-page');
    var verifyBox = document.getElementById('authVerify');
    if (!loggedOut || !loggedIn) return;

    // Cuenta con correo y contraseña sin verificar: primero el código.
    if (user && window.authNeedsEmailVerification && window.authNeedsEmailVerification(user)) {
      loggedOut.hidden = true;
      loggedIn.hidden = true;
      if (verifyBox) verifyBox.hidden = false;
      if (pageContainer) pageContainer.classList.remove('account-page--dashboard');
      prepararVerificacion(user);
      return;
    }
    if (verifyBox) verifyBox.hidden = true;

    if (user) {
      loggedOut.hidden = true;
      loggedIn.hidden = false;
      if (pageContainer) pageContainer.classList.add('account-page--dashboard');

      var nombre = user.displayName || 'cliente';
      document.getElementById('accountName').textContent = nombre;
      document.getElementById('accountNameHead').textContent = nombre;
      document.getElementById('accountEmail').textContent = user.email || '';
      setAvatarInitial(nombre);

      var statDesde = document.getElementById('statDesde');
      if (statDesde && user.metadata && user.metadata.creationTime) {
        var fechaAlta = new Date(user.metadata.creationTime);
        statDesde.textContent = fechaAlta.toLocaleDateString('es-ES', { month: 'long', year: 'numeric' });
      }

      var sinPassword = !window.authHasPassword(user);
      var passwordBlock = document.getElementById('passwordBlock');
      var googleNotice = document.getElementById('googleAccountNotice');
      if (passwordBlock) passwordBlock.hidden = sinPassword;
      if (googleNotice) googleNotice.hidden = !sinPassword;

      cargarPerfil(user);
      cargarPedidos(user.uid);
    } else {
      loggedOut.hidden = false;
      loggedIn.hidden = true;
      if (pageContainer) pageContainer.classList.remove('account-page--dashboard');
    }
  };
})();
