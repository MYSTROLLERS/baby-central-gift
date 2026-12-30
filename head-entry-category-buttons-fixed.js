/* BC category buttons match product page — entry 46 FIX 2026-12-30
   Missing-boxes fix: boxes render even if catalog fetch fails or
   slug is not in catalog (DOM name/price/image fallback), every
   card instance gets a box (no slug dedupe), per-card errors are
   isolated and retried, MutationObserver always installed.
   Card detection is main-content only: product links in the
   header/nav/mini-cart/search dropdown/footer are never cards.
   Oval ADD TO CART / pink registry / NO Compare baked in
   (Mike Dec 30) so entry 49 oval patch is redundant but harmless.
   Category/brand/collection cards only. Wishlist heart, zoom.
   Exact variant only for cart/wishlist/registry color; unresolved
   color goes to the new product page to pick — never guessed.
   Fail-open: catalog/resolve failure leaves the card as today.
   Rollback: delete this one head entry. */
(function () {
  'use strict';
  var API = 'https://sywoefzcfpeazlfdgltk.supabase.co/functions/v1/gift-money';
  var CATALOG_URL = 'https://product.mystrollers.com/catalog.json';
  var WISHLIST_URL = 'https://www.mystrollers.com/account/wishlist/';

  function slugFromHref(href) {
    try {
      var u = new URL(href, 'https://www.mystrollers.com/');
      if (!/(^|\.)mystrollers\.com$/i.test(u.hostname)) return '';
      var m = u.pathname.match(/^\/([a-z0-9-]+)\.html$/i);
      return m ? m[1].toLowerCase() : '';
    } catch (e) { return ''; }
  }
  function isListingPath(p) {
    p = String(p || '/');
    if (p === '/' || p === '/index.html') return false;
    if (/\.html$/i.test(p)) return false; /* product/content page */
    if (/^\/(cart|checkout|checkouts|account|login|register|search)(\/|$)/.test(p)) return false;
    return /\/$/.test(p);
  }
  function clampQty(n) { return Math.max(1, Math.min(9, parseInt(n, 10) || 1)); }
  function cleanColor(v) { return String(v || '').replace(/^Color\s*:\s*/i, '').trim(); }
  function registryUrl(name, price, image, link, color) {
    color = cleanColor(color);
    var named = color && String(name).toLowerCase().indexOf(color.toLowerCase()) < 0
      ? name + ' — ' + color : name;
    return 'https://registry.mystrollers.com/#product=' + encodeURIComponent(named) +
      '&product_url=' + encodeURIComponent(link || '') +
      (Number(price) > 0 ? '&price=' + encodeURIComponent(price) : '') +
      (image ? '&image=' + encodeURIComponent(image) : '');
  }
  function cartAddUrl(variantId, qty) {
    if (!/^\d+$/.test(String(variantId || ''))) return '';
    var n = clampQty(qty);
    return 'https://www.mystrollers.com/cart/add/' + encodeURIComponent(variantId) + '/' +
      (n > 1 ? '?quantity=' + n : '');
  }
  function fileIdOf(u) { var m = String(u || '').match(/\/files\/(\d+)\//); return m ? m[1] : ''; }
  function exactVariant(product, all) {
    var vars = (all || []).filter(function (v) { return /^\d+$/.test(String(v.variantId || '')); });
    if (vars.length === 1) return vars[0];
    var main = fileIdOf(product && product[3]);
    var hits = vars.filter(function (v) { return String(v.imageId || '') === main; });
    return hits.length === 1 ? hits[0] : null;
  }
  function variantImg(product, v) {
    var shop = String((product && product[3]) || '').match(/\/shops\/(\d+)\/files\//);
    if (v && v.imageId && shop)
      return 'https://cdn.shoplightspeed.com/shops/' + shop[1] + '/files/' + v.imageId + '/500x500x2/image.jpg';
    return (product && product[3]) || '';
  }
  function productPageUrl(slug) { return 'https://product.mystrollers.com/' + slug + '.html'; }
  /* Never a category card: site chrome that can carry product links
     (menu/featured item, mini-cart drawer, header search dropdown). */
  var EXCLUDED_ZONE = 'header,footer,nav,[role="banner"],[role="navigation"],' +
    '[role="contentinfo"],.header,.site-header,.main-header,#header,' +
    '.footer,.site-footer,#footer,.mini-cart,.minicart,.cart-drawer,' +
    '.drawer-cart,.search-dropdown,.search-results,[class*="mini-cart"],' +
    '[class*="cart-drawer"],[class*="search-dropdown"]';
  function inExcludedZone(el) {
    return !!(el && el.closest && el.closest(EXCLUDED_ZONE));
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { slugFromHref: slugFromHref, isListingPath: isListingPath,
      clampQty: clampQty, registryUrl: registryUrl, cartAddUrl: cartAddUrl,
      exactVariant: exactVariant, variantImg: variantImg, productPageUrl: productPageUrl,
      EXCLUDED_ZONE: EXCLUDED_ZONE, inExcludedZone: inExcludedZone };
  }
  if (typeof document === 'undefined') return;
  if (window.__bcCategoryButtons) return;
  window.__bcCategoryButtons = true;
  if (!window.__BC_CAT_SAMPLE__ && !isListingPath(location.pathname)) return;

  var bySlug = null, variantsBySlug = {}, resolvePromise = null, timer = null;

  function css() {
    if (document.getElementById('bc-cat-btn-css')) return;
    var s = document.createElement('style'); s.id = 'bc-cat-btn-css';
    s.textContent =
      '.bc-cat-hide{display:none!important}' +
      '.bc-cat-actions{margin:12px 0 4px;font-family:inherit}' +
      '.bc-cat-reg{display:flex;align-items:center;justify-content:center;gap:8px;background:#ffd6e7;' +
      'border:0;color:#222;border-radius:999px;padding:14px;min-height:52px;box-sizing:border-box;font-size:17px;' +
      'font-weight:900;text-decoration:none;line-height:1.2}' +
      '.bc-cat-reg:hover{background:#ffc7dd}' +
      '.bc-cat-row{display:flex;align-items:center;gap:10px;margin-top:12px}' +
      '.bc-cat-compare{display:flex;align-items:center;gap:7px;font-size:15px;color:#333;cursor:pointer;margin-right:auto}' +
      '.bc-cat-compare input{width:20px;height:20px;accent-color:#333;cursor:pointer}' +
      '.bc-cat-qty{width:56px;height:52px;flex:none;border:1px solid #bbb;border-radius:999px;text-align:center;font-weight:800;box-sizing:border-box;' +
      'font-size:16px;font-family:inherit;background:#fff;color:#222}' +
      '.bc-cat-cart{flex:1 1 auto;height:52px;min-height:52px;border:0;border-radius:999px;background:#F18500;color:#000;cursor:pointer;' +
      'display:flex;align-items:center;justify-content:center;padding:14px;box-sizing:border-box;white-space:nowrap;font-size:17px;font-weight:900}' +
      '.bc-cat-cart:hover{background:#d97700}' +
      '.bc-cat-cart svg{width:27px;height:27px;fill:#fff}' +
      '.bc-cat-cart[aria-busy="true"]{opacity:.65}' +
      '.bc-cat-cart.bc-cat-added{background:#137333;color:#fff;font-size:22px;font-weight:900}' +
      '.bc-cat-imgwrap{position:relative!important}' +
      '.bc-cat-heart,.bc-cat-zoom{position:absolute;z-index:5;border:0;border-radius:50%;cursor:pointer;opacity:1!important;visibility:visible!important;' +
      'display:flex;align-items:center;justify-content:center;padding:0}' +
      '.bc-cat-heart{top:10px;left:10px;width:42px;height:42px;background:#fff;color:#333;font-size:22px;' +
      'box-shadow:0 2px 10px rgba(0,0,0,.18)}' +
      '.bc-cat-heart.bc-on{color:#e75480}' +
      '.bc-cat-zoom{right:10px;bottom:10px;width:46px;height:46px;background:#F18500;color:#fff;' +
      'box-shadow:0 2px 10px rgba(0,0,0,.20)}' +
      '.bc-cat-zoom svg{width:22px;height:22px;fill:#fff}' +
      '.bc-cat-toast{position:fixed;left:50%;bottom:28px;transform:translate(-50%,16px);z-index:9999;' +
      'background:#137333;color:#fff;border-radius:999px;padding:13px 18px;font-size:16px;font-weight:900;' +
      'box-shadow:0 10px 30px rgba(0,0,0,.25);opacity:0;visibility:hidden;transition:.2s;display:flex;gap:14px;align-items:center}' +
      '.bc-cat-toast.show{opacity:1;visibility:visible;transform:translate(-50%,0)}' +
      '.bc-cat-toast a{color:#fff}' +
      '.bc-cat-zoomov{position:fixed;inset:0;z-index:10000;background:rgba(10,10,10,.96);display:none;' +
      'align-items:center;justify-content:center}' +
      '.bc-cat-zoomov.open{display:flex}.bc-cat-zoomov img{max-width:100vw;max-height:100vh;object-fit:contain}' +
      '.bc-cat-zoomx{position:absolute;top:14px;right:14px;width:48px;height:48px;border-radius:50%;border:0;' +
      'background:#fff;font-size:26px;cursor:pointer}' +
      '.bc-cat-comparebar{position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:9998;' +
      'background:#111;color:#fff;border-radius:999px;padding:10px 12px 10px 18px;display:none;gap:12px;' +
      'align-items:center;font-weight:900;box-shadow:0 10px 30px rgba(0,0,0,.3)}' +
      '.bc-cat-comparebar.show{display:flex}.bc-cat-comparebar a{background:#F18500;color:#000;' +
      'border-radius:999px;padding:9px 16px;text-decoration:none}' +
      '.bc-cat-comparebar button{background:none;border:0;color:#fff;cursor:pointer;font:inherit}';
    document.head.appendChild(s);
  }

  var toastTimer = null;
  function toast(msg) {
    var t = document.getElementById('bc-cat-toast');
    if (!t) {
      t = document.createElement('div'); t.id = 'bc-cat-toast'; t.className = 'bc-cat-toast';
      t.setAttribute('role', 'status'); t.setAttribute('aria-live', 'polite');
      document.body.appendChild(t);
    }
    t.innerHTML = '<span></span><a href="https://www.mystrollers.com/cart/">View Cart</a>';
    t.firstChild.textContent = msg;
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 3500);
  }
  function bumpCart(added) {
    var badge = document.querySelector('.bc-cartqty');
    var cur = badge ? parseInt(badge.textContent, 10) || 0 : 0;
    try { cur = Math.max(cur, parseInt(sessionStorage.getItem('bc-cart-count-v1'), 10) || 0); } catch (e) {}
    var next = cur + added;
    if (badge) badge.textContent = next;
    try { sessionStorage.setItem('bc-cart-count-v1', String(next)); } catch (e) {}
    return next;
  }

  function distinctSlugs(root) {
    var set = {}, a = root.querySelectorAll('a[href]');
    for (var i = 0; i < a.length; i++) {
      var s = slugFromHref(a[i].href);
      if (s) set[s] = 1;
    }
    return Object.keys(set);
  }
  function cardRoot(anchor, slug) {
    if (inExcludedZone(anchor)) return null;
    var known = anchor.closest && anchor.closest(
      '.product,.product-item,.product-block,.product-card,.grid-product,' +
      '.product-grid-item,.collection-product');
    if (known && known !== document.body && !inExcludedZone(known) &&
        distinctSlugs(known).length === 1 && known.querySelector('img')) return known;
    var el = anchor, best = null;
    for (var i = 0; i < 9 && el && el !== document.body; i++) {
      el = el.parentElement;
      if (!el || el === document.body || el.tagName === 'MAIN' ||
          inExcludedZone(el) ||
          (el.querySelector && el.querySelector('main,[role="main"]'))) break;
      var slugs = distinctSlugs(el);
      if (slugs.length > 1) break;
      if (slugs.length === 1 && slugs[0] === slug && el.querySelector('img')) best = el;
    }
    return best;
  }

  function nativeControl(root, re, hrefRe) {
    var els = root.querySelectorAll('a,button,input,label');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el.closest('.bc-cat-actions,.bc-cat-heart,.bc-cat-zoom')) continue;
      var txt = (el.textContent || el.value || el.getAttribute('aria-label') || '').trim();
      if (re.test(txt) || (hrefRe && el.href && hrefRe.test(el.href))) return el;
    }
    return null;
  }
  function hideOldControls(root) {
    var els = root.querySelectorAll('a,button,input,select,label,form');
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (el.closest('.bc-cat-actions')) continue;
      if (el.tagName === 'A' && slugFromHref(el.href)) continue;
      var txt = (el.textContent || el.value || el.getAttribute('aria-label') || '').trim();
      var href = el.href || el.action || '';
      if (/add to cart|add to registry|compare|wishlist|quick view/i.test(txt) ||
          /\/cart\/add\/|wishlistAdd|\/compare/i.test(href)) {
        var box = el.closest('form') || el;
        if (!box.querySelector('a[href]') || box === el) box.classList.add('bc-cat-hide');
        else el.classList.add('bc-cat-hide');
      }
    }
  }

  function resolveVariants(slugs) {
    var todo = slugs.filter(function (s) { return !(s in variantsBySlug); });
    if (!todo.length) return Promise.resolve();
    todo.forEach(function (s) { variantsBySlug[s] = null; });
    var urls = todo.map(function (s) { return (bySlug[s] && bySlug[s][2]) || ('https://www.mystrollers.com/' + s + '.html'); });
    return fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'search-variant-resolve', urls: urls }) })
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(function (d) {
        todo.forEach(function (s) {
          var url = (bySlug[s] && bySlug[s][2]) || ('https://www.mystrollers.com/' + s + '.html');
          var hit = d && d.results && (d.results[url] || d.results[url.replace(/\/$/, '')]);
          var all = (hit && (hit.allVariants || hit.variants)) || [];
          variantsBySlug[s] = exactVariant(bySlug[s], all);
        });
      }).catch(function () { /* unresolved: pick color on product page */ });
  }

  function openZoom(src, alt) {
    var ov = document.getElementById('bc-cat-zoomov');
    if (!ov) {
      ov = document.createElement('div'); ov.id = 'bc-cat-zoomov'; ov.className = 'bc-cat-zoomov';
      ov.innerHTML = '<button type="button" class="bc-cat-zoomx" aria-label="Close">×</button><img alt="">';
      document.body.appendChild(ov);
      ov.onclick = function () { ov.classList.remove('open'); };
      document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape') ov.classList.remove('open');
      });
    }
    var img = ov.querySelector('img'); img.src = src; img.alt = alt || '';
    ov.classList.add('open');
  }

  function domProduct(root, slug) {
    var img = root.querySelector('img');
    var name = (img && (img.alt || '').trim()) || '';
    if (!name) {
      var a = root.querySelector('a[href]');
      name = a ? (a.textContent || '').replace(/\s+/g, ' ').trim() : slug;
    }
    var m = (root.textContent || '').match(/\$\s*([0-9][0-9,]*\.[0-9]{2})/);
    return [name, m ? parseFloat(m[1].replace(/,/g, '')) : 0,
      'https://www.mystrollers.com/' + slug + '.html',
      (img && (img.currentSrc || img.src)) || '', '', '', '', '', '', '', '', ''];
  }
  function enhance(root, slug) {
    if (inExcludedZone(root)) return;
    if (root.dataset.bcCatButtons) return;
    if (root.querySelector('.bc-cat-actions')) { root.dataset.bcCatButtons = '1'; return; }
    var p = bySlug[slug] || domProduct(root, slug);
    var nativeWish = nativeControl(root, /wishlist/i, /wishlistAdd/i);
    hideOldControls(root);

    var img = root.querySelector('img');
    if (img && img.parentElement) {
      var wrap = img.closest('a') || img.parentElement;
      wrap.classList.add('bc-cat-imgwrap');
      var heart = document.createElement('button');
      heart.type = 'button'; heart.className = 'bc-cat-heart'; heart.textContent = '♡';
      heart.setAttribute('aria-label', 'Add ' + p[0] + ' to wishlist');
      heart.onclick = function (e) {
        e.preventDefault(); e.stopPropagation();
        heart.classList.add('bc-on'); heart.textContent = '♥';
        if (nativeWish && nativeWish !== heart) { nativeWish.click(); return; }
        resolveVariants([slug]).then(function () {
          var v = variantsBySlug[slug];
          location.href = (/^\d+$/.test(String(p[11] || '')) && v)
            ? 'https://www.mystrollers.com/account/wishlistAdd/' + p[11] +
              '/?variant_id=' + encodeURIComponent(v.variantId)
            : WISHLIST_URL;
        });
      };
      var zoom = document.createElement('button');
      zoom.type = 'button'; zoom.className = 'bc-cat-zoom';
      zoom.setAttribute('aria-label', 'Zoom photo of ' + p[0]);
      zoom.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 3H3v6h2V5h4V3zm6 0v2h4v4h2V3h-6zM5 15H3v6h6v-2H5v-4zm14 4h-4v2h6v-6h-2v4z"/></svg>';
      zoom.onclick = function (e) {
        e.preventDefault(); e.stopPropagation();
        openZoom(img.currentSrc || img.src || p[3], p[0]);
      };
      wrap.appendChild(heart); wrap.appendChild(zoom);
    }

    var box = document.createElement('div');
    box.className = 'bc-cat-actions';
    box.innerHTML =
      '<a class="bc-cat-reg" href="#">Add to Registry</a>' +
      '<div class="bc-cat-row">' +
      '<input class="bc-cat-qty" type="number" min="1" max="9" value="1" aria-label="Quantity">' +
      '<button type="button" class="bc-cat-cart" aria-label="Add to Cart">🛒 ADD TO CART</button></div>';
    root.appendChild(box);

    var reg = box.querySelector('.bc-cat-reg');
    function paintRegistry() {
      var v = variantsBySlug[slug];
      reg.href = registryUrl(p[0], p[1], variantImg(p, v),
        v ? productPageUrl(slug) + '?id=' + encodeURIComponent(v.variantId) : productPageUrl(slug),
        v ? v.label : '');
    }
    paintRegistry();


    var qty = box.querySelector('.bc-cat-qty');
    qty.onchange = function () { qty.value = clampQty(qty.value); };
    var cart = box.querySelector('.bc-cat-cart');
    var cartSvg = cart.textContent;
    cart.onclick = function () {
      if (cart.dataset.busy) return;
      cart.dataset.busy = '1'; cart.setAttribute('aria-busy', 'true');
      resolveVariants([slug]).then(function () {
        var v = variantsBySlug[slug];
        if (!v) { location.href = productPageUrl(slug); return; }
        var n = clampQty(qty.value); qty.value = n;
        return fetch(cartAddUrl(v.variantId, n), { credentials: 'include', mode: 'no-cors' })
          .then(function () {
            var count = bumpCart(n);
            cart.classList.add('bc-cat-added'); cart.textContent = '✓';
            toast('Added to cart ✓ (' + count + ')');
            setTimeout(function () {
              cart.classList.remove('bc-cat-added'); cart.textContent = cartSvg;
            }, 2200);
          });
      }).catch(function () { toast('Could not add — tap again'); })
        .then(function () { delete cart.dataset.busy; cart.removeAttribute('aria-busy'); });
    };

    root.dataset.bcCatButtons = '1';
    resolveVariants([slug]).then(paintRegistry);
  }

  function listingAnchors() {
    /* Cards live in main content. Only fall back to the whole page
       when main carries no product links (theme without a real main);
       excluded-zone checks below still protect header/footer then. */
    var main = document.querySelector('main,[role="main"]');
    if (main) {
      var inMain = main.querySelectorAll('a[href]');
      for (var i = 0; i < inMain.length; i++) {
        if (slugFromHref(inMain[i].href) && !inExcludedZone(inMain[i])) return inMain;
      }
    }
    return document.querySelectorAll('a[href]');
  }
  function scan() {
    if (!bySlug) bySlug = {};
    css();
    var anchors = listingAnchors();
    for (var i = 0; i < anchors.length; i++) {
      if (inExcludedZone(anchors[i])) continue;
      var slug = slugFromHref(anchors[i].href);
      if (!slug) continue;
      try {
        var root = cardRoot(anchors[i], slug);
        if (!root || root.dataset.bcCatButtons) continue;
        if (root.closest && root.closest('[data-bc-cat-buttons]')) continue;
        if (root.querySelector('.bc-cat-actions')) continue;
        enhance(root, slug);
      } catch (e) { /* one bad card never blocks the rest; retried next scan */ }
    }
  }
  function schedule() {
    if (timer) return;
    timer = setTimeout(function () { timer = null; scan(); }, 150);
  }
  function start(products) {
    bySlug = {};
    (products || []).forEach(function (p) {
      var s = slugFromHref(p[2]); if (s) bySlug[s] = p;
    });
    function boot() {
      scan();
      if (window.MutationObserver && document.body)
        new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    }
    if (document.body) boot();
    else document.addEventListener('DOMContentLoaded', boot);
  }

  if (window.__BC_CAT_SAMPLE_CATALOG__) { start(window.__BC_CAT_SAMPLE_CATALOG__); return; }
  function loadCatalog(attempt) {
    fetch(CATALOG_URL + '?v=' + Math.floor(Date.now() / 3600000))
      .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
      .then(function (d) { start(d.products || []); })
      .catch(function () {
        if (attempt < 1) setTimeout(function () { loadCatalog(attempt + 1); }, 800);
        else start([]); /* boxes still render from card DOM */
      });
  }
  loadCatalog(0);
})();
