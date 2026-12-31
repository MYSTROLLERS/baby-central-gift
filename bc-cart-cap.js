/* BC cart qty cap 2026-12-31 fix — Mike: only eCom "Visible when
   in stock" items cap cart quantity at inventory. Always-visible
   items never cap. Fail open: unknown variant/stock = untouched.
   Fix: Lightspeed cart qty input is name="<cart line id>"
   placeholder="Quantity" aria-label="Quantity" inside
   #gui-form-cart .gui-number — old name/class selector found
   zero inputs, so nothing capped. Rollback: re-upload save-before. */
(function () {
  if (window.__bcCartQtyCap) return; window.__bcCartQtyCap = true;
  if (!/^\/cart\/?$/.test(location.pathname)) return;
  var stock = null;
  function variantIdIn(row) {
    var as = row.querySelectorAll('a[href]');
    for (var i = 0; i < as.length; i++) {
      try {
        var u = new URL(as[i].href, location.href);
        var id = u.searchParams.get('id');
        if (id && /^\d+$/.test(id)) return id;
        var m = u.pathname.match(/\/cart\/(?:add|delete)\/(\d+)\/?/);
        if (m) return m[1];
      } catch (e) {}
    }
    var el = row.querySelector('[data-variant-id],[data-product-variant-id]');
    var v = el && (el.getAttribute('data-variant-id') ||
      el.getAttribute('data-product-variant-id'));
    return v && /^\d+$/.test(v) ? v : null;
  }
  function capFor(id) {
    var s = stock && id && stock[String(id)];
    // [code, qty, auto] auto=1 only Visible when in stock;
    // code 3 = untracked, never cap.
    return Array.isArray(s) && s[2] === 1 && s[0] !== 3 &&
      Number(s[1]) >= 0 ? Math.floor(Number(s[1])) : null;
  }
  function message(row, cap, setTo, input) {
    var host = (input && input.closest('td')) || row;
    var msg = host.querySelector('.bc-qty-cap-msg');
    if (!msg) {
      msg = document.createElement('div');
      msg.className = 'bc-qty-cap-msg';
      msg.style.cssText = 'color:#b00020;font-weight:700;font-size:13px;margin-top:4px';
      host.appendChild(msg);
    }
    msg.textContent = 'Only ' + cap + ' available — quantity set to ' + setTo + '.';
  }
  function apply(input) {
    var row = input.closest('tr,li,.cart-item,[class*="cart"]') || input.parentElement;
    if (!row) return;
    var cap = capFor(variantIdIn(row));
    if (cap === null) return;
    input.max = String(Math.max(1, cap));
    var n = parseInt(input.value, 10);
    if (!isNaN(n) && n > cap) {
      input.value = String(Math.max(1, cap));
      message(row, cap, input.value, input);
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }
  function scan() {
    if (!stock) return;
    var inputs = document.querySelectorAll(
      '#gui-form-cart .gui-number input,' +
      'input[placeholder="Quantity" i],input[aria-label="Quantity" i],' +
      'input[name*="quantity" i],input[name*="qty" i],' +
      'input[class*="quantity" i],input[class*="qty" i]');
    for (var i = 0; i < inputs.length; i++) {
      if (!inputs[i].dataset.bcQtyCap) {
        inputs[i].dataset.bcQtyCap = '1';
        inputs[i].addEventListener('change', function () { apply(this); });
        inputs[i].addEventListener('blur', function () { apply(this); });
        // Lightspeed +/- (.gui-up/.gui-down) changes value without
        // necessarily firing change/blur first — re-check after click.
        var cell = inputs[i].closest('td');
        if (cell) {
          (function (inp) {
            cell.addEventListener('click', function (e) {
              if (e.target.closest('.gui-up,.gui-down')) {
                setTimeout(function () { apply(inp); }, 0);
              }
            });
          })(inputs[i]);
        }
      }
      apply(inputs[i]);
    }
  }
  fetch('https://sywoefzcfpeazlfdgltk.supabase.co/functions/v1/gift-money', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'search-config' })
  }).then(function (r) { return r.json(); }).then(function (d) {
    stock = (d && d.stock && d.stock.v) || {};
    scan();
    if (window.MutationObserver && document.body) {
      var t = null;
      new MutationObserver(function () {
        clearTimeout(t); t = setTimeout(scan, 200);
      }).observe(document.body, { childList: true, subtree: true });
    }
  }).catch(function () {});
})();
