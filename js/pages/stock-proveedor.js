// Desactiva el botón si el proveedor no tiene stock. El servidor lo vuelve a comprobar al pedir.
(function () {
  var btn = document.getElementById('addToCartBtn');
  if (!btn || !btn.dataset.id || !window.firebase) return;
  firebase.firestore().collection('stock_publico').doc(btn.dataset.id).get().then(function (d) {
    if (!d.exists || !d.data().agotado) return;
    btn.disabled = true;
    btn.textContent = 'Agotado';
  }).catch(function (e) { console.warn('stock', e); });
})();
