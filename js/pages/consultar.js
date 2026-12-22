// Formulario «Consultar disponibilidad» (consultar.html). Envía por EmailJS.
(function () {
  var form = document.getElementById('consultaForm');
  if (!form) return;

  var PLANTILLA = (typeof emailjsConfig !== 'undefined' && emailjsConfig.ownerTemplateId) || '';

  var errorEl = document.getElementById('consultaError');
  var submitBtn = document.getElementById('consultaSubmit');
  var doneBox = document.getElementById('consultaDone');
  var doneEmail = document.getElementById('consultaDoneEmail');

  // Rellena el título según el libro desde el que se ha llegado.
  var id = new URLSearchParams(window.location.search).get('id');
  var book = (window.BOOKS || []).filter(function (b) { return b.id === id; })[0];
  if (book) form.elements.libro.value = book.title + ' — ' + book.author;

  function fallar(mensaje) {
    if (errorEl) { errorEl.textContent = mensaje; errorEl.hidden = false; }
    if (submitBtn) { submitBtn.disabled = false; submitBtn.textContent = 'Enviar consulta'; }
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (errorEl) errorEl.hidden = true;

    var datos = new FormData(form);
    var nombre = (datos.get('nombre') || '').toString().trim();
    var email = (datos.get('email') || '').toString().trim();
    var mensaje = (datos.get('mensaje') || '').toString().trim();
    var libro = (datos.get('libro') || '').toString().trim();
    var telefono = (datos.get('telefono') || '').toString().trim();

    if (!libro || !nombre || !email) return fallar('Completa el libro, tu nombre y tu correo.');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fallar('Revisa tu dirección de correo.');
    if (!datos.get('privacidad')) return fallar('Necesitamos tu consentimiento para poder responderte.');

    if (submitBtn) { submitBtn.disabled = true; submitBtn.textContent = 'Enviando…'; }

    var cuerpo =
      'CONSULTA DE DISPONIBILIDAD\n\n' +
      'Libro: ' + libro + '\n' +
      'Ejemplares: ' + (datos.get('cantidad') || '1') + '\n\n' +
      'Comentarios:\n' + (mensaje || '—');

    var ahora = new Date().toLocaleString('es-ES', { dateStyle: 'long', timeStyle: 'short' });

    if (typeof emailjs === 'undefined' || !PLANTILLA) {
      return fallar('No hemos podido enviar la consulta. Escríbenos a libreriamayortesoro@gmail.com o por WhatsApp y te atendemos igual.');
    }

    emailjs.send(emailjsConfig.serviceId, PLANTILLA, {
      to_email: emailjsConfig.ownerEmail,
      name: nombre,
      email: email,
      cliente_nombre: nombre,
      cliente_email: email,
      time: ahora,
      numero_pedido: 'CONSULTA',
      lista_articulos: cuerpo,
      total: 'Consulta de disponibilidad',
      direccion_envio: '—',
      telefono: telefono || '—',
      enlace_seguimiento: ''
    }).then(function () {
      if (doneEmail) doneEmail.textContent = email;
      form.hidden = true;
      if (doneBox) doneBox.hidden = false;
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }).catch(function (err) {
      console.error('No se pudo enviar la consulta', err);
      fallar('No hemos podido enviar la consulta. Inténtalo de nuevo o escríbenos a libreriamayortesoro@gmail.com.');
    });
  });
})();
