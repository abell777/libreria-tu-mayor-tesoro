// ==========================================================================
// Facturas (admin.html → pestaña "Facturas").
// Usa los pedidos que ya carga js/admin/admin.js (window.__adminPedidos).
// El reparto de IVA es el mismo que el de functions/pedidos-extra.js: si
// cambias uno, cambia el otro.
// ==========================================================================
(function () {
  var cont = document.getElementById('adminViewFacturas');
  if (!cont) return;
  var $ = function (id) { return document.getElementById(id); };
  var pedidos = window.__adminPedidos || [];

  function esc(s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function fecha(v) { return v && v.toDate ? v.toDate() : null; }
  // La fecha de venta manda para saber en qué trimestre se declara.
  function fechaVenta(p) { return fecha(p.pagoConfirmadoEn) || fecha(p.confirmadoPorAdminEn) || fecha(p.createdAt); }
  function dia(d) { return d ? d.toLocaleDateString('es-ES', { timeZone: 'Europe/Madrid' }) : '—'; }
  function eur(c) { return (c / 100).toFixed(2).replace('.', ',') + '\u00A0€'; }

  // Todo en céntimos. Devuelve base y cuota de cada tipo.
  function desglose(p) {
    var lineas = (p.items || []).map(function (it) { return { importe: it.precio * it.cantidad, iva: it.esExtra ? 21 : 4 }; });
    var descuento = (p.descuento || 0) + (p.descuentoCantidad || 0);
    var bruto = lineas.reduce(function (a, l) { return a + l.importe; }, 0);
    var porTipo = {};
    lineas.forEach(function (l) {
      porTipo[l.iva] = (porTipo[l.iva] || 0) + Math.round((l.importe - (bruto ? descuento * l.importe / bruto : 0)) * 100);
    });
    if (p.gastosEnvio) porTipo[4] = (porTipo[4] || 0) + Math.round(p.gastosEnvio * 100);
    var tipos = Object.keys(porTipo);
    var total = Math.round((p.total || 0) * 100);
    if (tipos.length) porTipo[tipos[0]] += total - tipos.reduce(function (a, t) { return a + porTipo[t]; }, 0);
    var r = { base4: 0, iva4: 0, base21: 0, iva21: 0, total: total };
    [4, 21].forEach(function (t) {
      var conIva = porTipo[t] || 0, base = Math.round(conIva / (1 + t / 100));
      r['base' + t] = base;
      r['iva' + t] = conIva - base;
    });
    return r;
  }

  function enPeriodo(p) {
    var d = fechaVenta(p), anio = $('facAnio').value, per = $('facPeriodo').value;
    if (!d) return true;
    var partes = d.toLocaleDateString('en-CA', { timeZone: 'Europe/Madrid' }).split('-');
    if (anio && partes[0] !== anio) return false;
    if (!per) return true;
    var mes = Number(partes[1]);
    return per.charAt(0) === 'T' ? Math.ceil(mes / 3) === Number(per.slice(1)) : mes === Number(per);
  }

  function conFactura() {
    return pedidos.filter(function (p) { return p.facturaNumero && enPeriodo(p); })
      .sort(function (a, b) { return a.facturaNumero.localeCompare(b.facturaNumero); });
  }

  // Números que faltan en la serie de cada año.
  function huecos() {
    var series = {};
    pedidos.forEach(function (p) {
      var m = /^F(\d{4})-(\d+)$/.exec(p.facturaNumero || '');
      if (m) (series[m[1]] = series[m[1]] || {})[Number(m[2])] = true;
    });
    var faltan = [];
    Object.keys(series).forEach(function (anio) {
      var max = Math.max.apply(null, Object.keys(series[anio]).map(Number));
      for (var i = 1; i <= max; i++) if (!series[anio][i]) faltan.push('F' + anio + '-' + String(i).padStart(4, '0'));
    });
    return faltan;
  }

  function fila(p) {
    var d = p.facturaNumero ? desglose(p) : null;
    return '<tr' + (p.reembolsado ? ' class="is-reembolsada"' : '') + '>' +
      '<td data-l="Factura"><strong>' + esc(p.facturaNumero || 'Sin factura') + '</strong>' + (p.reembolsado ? '<small>Reembolsada</small>' : '') + '</td>' +
      '<td data-l="Venta">' + dia(fechaVenta(p)) + '</td>' +
      '<td data-l="Pedido">#' + esc(p.numero) + '</td>' +
      '<td data-l="Cliente">' + esc(p.clienteNombre || (p.envio || {}).nombre || '') + '</td>' +
      '<td data-l="IVA">' + (d ? eur(d.iva4 + d.iva21) : '—') + '</td>' +
      '<td data-l="Total">' + eur(Math.round((p.total || 0) * 100)) + '</td>' +
      '<td><button type="button" class="btn btn--outline btn--sm" data-fac="' + esc(p._id) + '">' + (p.facturaNumero ? 'Descargar' : 'Generar') + '</button></td>' +
    '</tr>';
  }

  function tabla(lista) {
    return '<div class="admin-panel"><table class="fac-tabla"><thead><tr><th>Factura</th><th>Venta</th><th>Pedido</th><th>Cliente</th><th>IVA</th><th>Total</th><th></th></tr></thead><tbody>' +
      lista.map(fila).join('') + '</tbody></table></div>';
  }

  function pintar() {
    var sel = $('facAnio'), elegido = sel.value, actual = String(new Date().getFullYear());
    var anios = pedidos.map(fechaVenta).filter(Boolean).map(function (d) { return String(d.getFullYear()); }).concat(actual);
    anios = anios.filter(function (a, i) { return anios.indexOf(a) === i; }).sort().reverse();
    sel.innerHTML = '<option value="">Todos los años</option>' + anios.map(function (a) { return '<option>' + a + '</option>'; }).join('');
    sel.value = sel.dataset.listo ? elegido : actual;
    sel.dataset.listo = '1';

    var lista = conFactura();
    var s = { base4: 0, iva4: 0, base21: 0, iva21: 0, total: 0 };
    lista.filter(function (p) { return !p.reembolsado; }).forEach(function (p) {
      var d = desglose(p);
      Object.keys(s).forEach(function (k) { s[k] += d[k]; });
    });
    $('facResumen').innerHTML = [['Facturas', lista.length], ['Total facturado', eur(s.total)],
      ['Base 4 %', eur(s.base4)], ['IVA 4 %', eur(s.iva4)], ['Base 21 %', eur(s.base21)], ['IVA 21 %', eur(s.iva21)]]
      .map(function (x) { return '<div class="account-stat-card"><span class="account-stat-value">' + x[1] + '</span><span class="account-stat-label">' + x[0] + '</span></div>'; }).join('');

    var faltan = huecos();
    $('facAviso').hidden = !faltan.length;
    $('facAviso').textContent = faltan.length ? 'Faltan estos números en la serie: ' + faltan.join(', ') + '. Revísalo.' : '';

    $('facLista').innerHTML = lista.length ? tabla(lista) : '<p class="orders-empty">No hay facturas en este periodo.</p>';
    var pendientes = pedidos.filter(function (p) { return p.pagado && !p.reembolsado && !p.facturaNumero && enPeriodo(p); })
      .sort(function (a, b) { return fechaVenta(a) - fechaVenta(b); });
    $('facPendientes').innerHTML = pendientes.length
      ? '<h2 class="admin-panel-title">Pagados sin factura (' + pendientes.length + ')</h2><p class="admin-panel-sub">Genéralas de arriba abajo, de la venta más antigua a la más nueva.</p>' + tabla(pendientes)
      : '';
  }

  cont.addEventListener('click', function (e) {
    var b = e.target.closest('[data-fac]');
    if (!b) return;
    var id = b.getAttribute('data-fac');
    b.disabled = true;
    b.textContent = 'Preparando…';
    firebase.functions().httpsCallable('descargarFactura')({ pedidoId: id }).then(function (r) {
      var a = document.createElement('a');
      a.href = 'data:application/pdf;base64,' + r.data.pdf;
      a.download = r.data.nombre;
      document.body.appendChild(a);
      a.click();
      a.remove();
      // Vuelve a leer el pedido para mostrar el número recién asignado.
      return window.fbDb.collection('pedidos').doc(id).get().then(function (doc) {
        var p = pedidos.filter(function (x) { return x._id === id; })[0];
        if (p) Object.assign(p, doc.data());
        pintar();
      });
    }).catch(function (err) {
      console.error('No se pudo descargar la factura', err);
      b.disabled = false;
      b.textContent = 'Reintentar';
    });
  });

  $('facCsv').addEventListener('click', function () {
    function celda(v) {
      v = String(v == null ? '' : v);
      if (/^[=+\-@\t\r]/.test(v)) v = "'" + v; // evita fórmulas en Excel
      return '"' + v.replace(/"/g, '""') + '"';
    }
    function n(c) { return (c / 100).toFixed(2).replace('.', ','); }
    var filas = [['Factura', 'Fecha factura', 'Fecha venta', 'Pedido', 'Cliente', 'Email', 'Base 4 %', 'IVA 4 %', 'Base 21 %', 'IVA 21 %', 'Total', 'Reembolsada']]
      .concat(conFactura().map(function (p) {
        var d = desglose(p);
        return [p.facturaNumero, dia(fecha(p.facturaFecha)), dia(fechaVenta(p)), p.numero, p.clienteNombre, p.clienteEmail,
          n(d.base4), n(d.iva4), n(d.base21), n(d.iva21), n(d.total), p.reembolsado ? 'Sí' : 'No'];
      }));
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob(['\ufeff' + filas.map(function (f) { return f.map(celda).join(';'); }).join('\r\n')], { type: 'text/csv' }));
    a.download = 'facturas-' + ($('facAnio').value || 'todas') + ($('facPeriodo').value ? '-' + $('facPeriodo').value : '') + '.csv';
    document.body.appendChild(a);
    a.click();
    a.remove();
  });

  $('facAnio').addEventListener('change', pintar);
  $('facPeriodo').addEventListener('change', pintar);
  window.addEventListener('admin-pedidos-cargados', function (e) { pedidos = e.detail || []; pintar(); });
  window.adminFacturas = { refrescar: pintar };
  pintar();
})();
