/* BC category buttons match product page — v20261231h
   Category/brand/collection cards only. Variation images under
   price (tap = exact color), then product-page button stack in
   product order/colors (Mike Dec 31, 2026 screenshot): qty pill +
   orange #F18500 oval ADD TO CART, black #111 Buy Now — Checkout,
   pink #ffd6e7 oval Add to Registry. NO Compare, heart, zoom.
   v d: header/nav/mini-cart/search/footer product links are never
   cards (they won the slug dedupe on 1-product Bento, so the real
   card got no buttons and boxes landed in the header/page bottom);
   card = smallest complete ancestor; no slug dedupe.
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
  /* Lightspeed collections can be single-segment .html pages
     (e.g. a 1-product Bento Collection), indistinguishable by
     path alone from a product page. Those are only confirmed as
     listings after the catalog loads: slug NOT in the catalog
     plus a listing signal in the DOM (see start()). */
  function maybeCollectionPath(p) {
    p = String(p || '/');
    return /^\/[a-z0-9-]+\.html$/i.test(p) && p !== '/index.html';
  }
  function pathSlug(p) {
    var m = String(p || '').match(/^\/([a-z0-9-]+)\.html$/i);
    return m ? m[1].toLowerCase() : '';
  }
  /* Grid/list/collection wrappers also match [class*="product-"];
     on a 1-product page they contain exactly one slug, so the old
     check accepted the whole list as the "card" and the buttons
     landed at the page bottom. Never accept a container. */
  function isContainerClass(cls) {
    cls = ' ' + String(cls || '') + ' ';
    if (/grid-product|product-card|product-item|product-block/i.test(cls)) return false;
    return /product-(grid|list)(?![-\w]*item)|products|collection|category|results?|wrapper|container/i
      .test(cls);
  }
  var EXCLUDED_ZONE = 'header,footer,nav,[role="banner"],[role="navigation"],' +
    '[role="contentinfo"],.header,.site-header,#header,.mini-cart,.cart-drawer,' +
    '[class*="search-dropdown"],[class*="search-results"],.bc-cat-actions,.bc-cat-vars';
  function inExcludedZone(el) {
    return !!(el && el.closest && el.closest(EXCLUDED_ZONE));
  }
  function clampQty(n) { return Math.max(1, Math.min(9, parseInt(n, 10) || 1)); }
  function cleanColor(v) {
    return String(v || '').replace(/\s+/g, ' ').trim()
      .replace(/^(color|colour|finish|fabric|style)\s*:\s*/i, '')
      .replace(/\s*\/\s*/g, ' / ');
  }
  function registryUrl(name, price, image, link, color) {
    color = cleanColor(color);
    var named = color && String(name).toLowerCase().indexOf(color.toLowerCase()) < 0
      ? name + ' — ' + color : name;
    return 'https://registry.mystrollers.com/#product=' + encodeURIComponent(named) +
      '&product_url=' + encodeURIComponent(link || '') +
      (Number(price) > 0 ? '&price=' + encodeURIComponent(price) : '') +
      (image ? '&image=' + encodeURIComponent(image) : '');
  }
  var stockByVariant = null, stockPromise = null;
  function loadStock() {
    if (stockPromise) return stockPromise;
    stockPromise = fetch('https://sywoefzcfpeazlfdgltk.supabase.co/functions/v1/gift-money', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'search-config' })
    }).then(function (r) { return r.json(); }).then(function (d) {
      stockByVariant = (d && d.stock && d.stock.v) || {};
    }).catch(function () { stockByVariant = {}; });
    return stockPromise;
  }
  // Only Visible-when-in-stock (stock[2]===1) caps; fail open.
  function capFor(variantId) {
    var s = stockByVariant && stockByVariant[String(variantId)];
    return Array.isArray(s) && s[2] === 1 && s[0] !== 3 && Number(s[1]) >= 0
      ? Math.floor(Number(s[1])) : null;
  }
  function cartAddUrl(variantId, qty) {
    if (!/^\d+$/.test(String(variantId || ''))) return '';
    var n = clampQty(qty);
    return 'https://www.mystrollers.com/cart/add/' + encodeURIComponent(variantId) + '/' +
      (n > 1 ? '?quantity=' + n : '');
  }
  function checkoutUrl() { return 'https://www.mystrollers.com/checkout/'; }
  function fileIdOf(u) { var m = String(u || '').match(/\/files\/(\d+)\//); return m ? m[1] : ''; }
  function exactVariant(product, all) {
    var vars = (all || []).filter(function (v) { return /^\d+$/.test(String(v.variantId || '')); });
    if (vars.length === 1) return vars[0];
    var main = fileIdOf(product && product[3]);
    var hits = vars.filter(function (v) { return String(v.imageId || '') === main; });
    return hits.length === 1 ? hits[0] : null;
  }
  /* Main color first, then resolver order; one thumb per exact
     variant with an image. Gallery extras are never mixed in. */
  function orderVariants(product, all) {
    var seen = {}, main = fileIdOf(product && product[3]);
    var vars = (all || []).filter(function (v) {
      var id = String((v && v.variantId) || '');
      if (!/^\d+$/.test(id) || seen[id] || !v.imageId) return false;
      seen[id] = 1; return true;
    });
    return vars.sort(function (a, b) {
      return (String(b.imageId) === main) - (String(a.imageId) === main);
    });
  }
  function variantImg(product, v) {
    var shop = String((product && product[3]) || '').match(/\/shops\/(\d+)\/files\//);
    if (v && v.imageId && shop)
      return 'https://cdn.shoplightspeed.com/shops/' + shop[1] + '/files/' + v.imageId + '/500x500x2/image.jpg';
    return (product && product[3]) || '';
  }
  function productPageUrl(slug) { return 'https://product.mystrollers.com/' + slug + '.html'; }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { slugFromHref: slugFromHref, isListingPath: isListingPath,
      maybeCollectionPath: maybeCollectionPath, pathSlug: pathSlug,
      isContainerClass: isContainerClass, cardRoot: cardRoot,
      inExcludedZone: inExcludedZone, EXCLUDED_ZONE: EXCLUDED_ZONE,
      _setBySlug: function (m) { bySlug = m; },
      clampQty: clampQty, registryUrl: registryUrl, cartAddUrl: cartAddUrl,
      checkoutUrl: checkoutUrl,
      exactVariant: exactVariant, orderVariants: orderVariants, cleanColor: cleanColor,
      variantImg: variantImg, productPageUrl: productPageUrl };
  }
  if (typeof document === 'undefined') return;
  if (window.__bcCategoryButtons) return;
  window.__bcCategoryButtons = true;
  if (!window.__BC_CAT_SAMPLE__ && !isListingPath(location.pathname) &&
      !maybeCollectionPath(location.pathname)) return;

  var bySlug = null, variantsBySlug = {}, allVariantsBySlug = {}, timer = null;
  var resolveQueue = {}, resolveWaiters = {}, resolveTimer = null;

  function css() {
    if (document.getElementById('bc-cat-btn-css')) return;
    var s = document.createElement('style'); s.id = 'bc-cat-btn-css';
    s.textContent =
      '.bc-cat-hide{display:none!important}' +
      '.bc-cat-actions{margin:10px 0 4px;font-family:inherit}' +
      '.bc-cat-reg{display:flex;align-items:center;justify-content:center;gap:8px;background:#ffd6e7;' +
      'border:0;color:#222;border-radius:999px;padding:14px;min-height:52px;box-sizing:border-box;font-size:17px;' +
      'font-weight:900;text-decoration:none;line-height:1.2}' +
      '.bc-cat-reg:hover{background:#ffc7dd}' +
      '.bc-cat-row{display:flex;align-items:stretch;gap:10px;margin-top:0!important}' +
      '.bc-cat-buy{display:flex;align-items:center;justify-content:center;width:100%;height:52px;min-height:52px;border:0;border-radius:999px;background:#111;color:#fff;font-size:17px;font-weight:900;cursor:pointer;padding:14px;box-sizing:border-box;margin:12px 0!important;font-family:inherit;white-space:nowrap}' +
      '.bc-cat-buy:hover{background:#333}' +
      '.bc-cat-buy[aria-busy="true"]{opacity:.65}' +
      '.bc-cat-compare{display:flex;align-items:center;gap:7px;font-size:15px;color:#333;cursor:pointer;margin-right:auto}' +
      '.bc-cat-compare input{width:20px;height:20px;accent-color:#333;cursor:pointer}' +
      '.bc-cat-qty{width:56px;height:52px;flex:none;border:1px solid #bbb;border-radius:999px;text-align:center;font-weight:800;box-sizing:border-box;' +
      'font-size:16px;font-family:inherit;background:#fff;color:#222}' +
      '.bc-cat-cart{flex:1 1 auto;height:52px;min-height:52px;border:0;border-radius:999px;background:#F18500;color:#000;' +
      'font-size:17px;font-weight:900;cursor:pointer;display:flex;align-items:center;justify-content:center;padding:14px;box-sizing:border-box;white-space:nowrap}' +
      '.bc-cat-cart svg{width:27px;height:27px;fill:#fff}' +
      '.bc-cat-cart[aria-busy="true"]{opacity:.65}' +
      '.bc-cat-cart.bc-cat-added{background:#137333;color:#fff}' +
      '.bc-cat-imgwrap{position:relative!important}' +
      '.bc-cat-heart,.bc-cat-zoom{position:absolute;z-index:5;border:0;border-radius:50%;cursor:pointer;' +
      'display:flex;align-items:center;justify-content:center;padding:0}' +
      '.bc-cat-heart{top:10px;left:10px;width:42px;height:42px;background:#fff;color:#333;font-size:22px;' +
      'box-shadow:0 2px 10px rgba(0,0,0,.18)}' +
      '.bc-cat-heart.bc-on{color:#e75480}' +
      '.bc-cat-zoom{right:10px;bottom:10px;width:46px;height:46px;background:#F18500;color:#fff;' +
      'box-shadow:0 2px 10px rgba(0,0,0,.20)}' +
      '.bc-cat-zoom svg{width:22px;height:22px;fill:#fff}' +
      '.bc-cat-vars{display:none;gap:8px;align-items:flex-start;padding:8px 2px 0;' +
      'overflow-x:auto;overflow-y:hidden;scrollbar-width:thin;margin-top:4px}' +
      '.bc-cat-vars.bc-show{display:flex}' +
      '.bc-cat-vars::-webkit-scrollbar{height:6px}' +
      '.bc-cat-varthumb{display:block;position:relative;flex:none;width:52px;height:52px;padding:3px;' +
      'border:1px solid #ddd;border-radius:8px;background:#f7f7f7;cursor:pointer;box-sizing:border-box}' +
      '.bc-cat-varthumb img{width:100%!important;height:100%!important;object-fit:contain;display:block}' +
      '.bc-cat-varthumb:hover,.bc-cat-varthumb:focus-visible{border-color:#222;outline:2px solid #222;outline-offset:-2px}' +
      '.bc-cat-varthumb.bc-active{border-color:#F18500;outline:3px solid #F18500;outline-offset:-3px}' +
      '.bc-cat-colorline{font-size:15px;line-height:1.35;margin:4px 0 0;color:#222}' +
      '.bc-cat-colorline:empty{display:none}' +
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
      if (s && bySlug[s]) set[s] = 1;
    }
    return Object.keys(set);
  }
  /* A complete card: this product's image + title link + a price.
     The SMALLEST such ancestor is the card. The old code kept the
     LARGEST single-slug ancestor, which on multi-product pages is
     stopped by the second product, but on a 1-product page (Bento
     Collection) climbs to the grid/section wrapper — buttons then
     append to the page bottom and heart/zoom land on the first
     image in the wrapper. */
  function isCompleteCard(el, slug) {
    if (!el || !el.querySelector('img')) return false;
    var txt = el.textContent || '';
    return /\$\s?\d/.test(txt) && txt.length < 1200;
  }
  function isPageChrome(el) {
    return !el || (typeof document !== 'undefined' && el === document.body) ||
      el.tagName === 'MAIN' ||
      el.tagName === 'HEADER' || el.tagName === 'FOOTER' ||
      isContainerClass(el.className) ||
      !!el.querySelector('h1,form[action*="search"],nav');
  }
  function cardRoot(anchor, slug) {
    if (inExcludedZone(anchor)) return null;
    var known = anchor.closest && anchor.closest(
      '.product-item,.product-block,.product-card,.grid-product');
    if (known && !inExcludedZone(known) && !isPageChrome(known) && distinctSlugs(known).length === 1 &&
        isCompleteCard(known, slug)) return known;
    var el = anchor, fallback = null;
    for (var i = 0; i < 9 && el; i++) {
      el = el.parentElement;
      if (!el || el.tagName === 'BODY' || el.tagName === 'MAIN') break;
      var slugs = distinctSlugs(el);
      if (slugs.length > 1) break;
      if (slugs.length !== 1 || slugs[0] !== slug) continue;
      if (inExcludedZone(el) || isPageChrome(el)) break; /* climbed past the card */
      if (el.querySelector('img') && (el.textContent || '').length < 1200) fallback = el;
      if (isCompleteCard(el, slug)) return el; /* smallest complete */
    }
    return fallback;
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
      if (el.tagName === 'A' && slugFromHref(el.href) && bySlug[slugFromHref(el.href)]) continue;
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

  /* Batch-resolve: cards enhanced in the same scan share calls,
     max 24 slugs per call (resolver cap). Results cached per slug:
     variantsBySlug = exact shown variant (or null, never guessed),
     allVariantsBySlug = ordered true variants for the thumb row. */
  function flushResolve() {
    resolveTimer = null;
    var todo = Object.keys(resolveQueue);
    resolveQueue = {};
    for (var i = 0; i < todo.length; i += 24) {
      (function (chunk) {
        var urls = chunk.map(function (slug) { return bySlug[slug][2]; });
        fetch(API, { method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'search-variant-resolve', urls: urls }) })
          .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
          .then(function (d) {
            chunk.forEach(function (slug) {
              var url = bySlug[slug][2];
              var hit = d && d.results && (d.results[url] || d.results[url.replace(/\/$/, '')]);
              var all = (hit && (hit.allVariants || hit.variants)) || [];
              allVariantsBySlug[slug] = orderVariants(bySlug[slug], all);
              variantsBySlug[slug] = exactVariant(bySlug[slug], all);
            });
          }).catch(function () {
            chunk.forEach(function (slug) {
              if (!(slug in allVariantsBySlug)) allVariantsBySlug[slug] = [];
              if (!(slug in variantsBySlug)) variantsBySlug[slug] = null;
            });
          }).then(function () {
            chunk.forEach(function (slug) {
              (resolveWaiters[slug] || []).forEach(function (fn) { fn(); });
              delete resolveWaiters[slug];
            });
          });
      })(todo.slice(i, i + 24));
    }
  }
  function resolveVariants(slugs) {
    return Promise.all((slugs || []).map(function (slug) {
      if (slug in allVariantsBySlug) return Promise.resolve();
      return new Promise(function (done) {
        (resolveWaiters[slug] = resolveWaiters[slug] || []).push(done);
        resolveQueue[slug] = 1;
        if (!resolveTimer) resolveTimer = setTimeout(flushResolve, 60);
      });
    }));
  }

  function compareSet() {
    try { return JSON.parse(sessionStorage.getItem('bc-compare-slugs') || '[]'); }
    catch (e) { return []; }
  }
  function saveCompare(list) {
    try { sessionStorage.setItem('bc-compare-slugs', JSON.stringify(list)); } catch (e) {}
    var bar = document.getElementById('bc-cat-comparebar');
    if (!bar) {
      bar = document.createElement('div'); bar.id = 'bc-cat-comparebar';
      bar.className = 'bc-cat-comparebar';
      bar.innerHTML = '<span></span><a href="#">⇄ Compare</a><button type="button">Clear</button>';
      document.body.appendChild(bar);
      bar.querySelector('button').onclick = function () {
        saveCompare([]);
        document.querySelectorAll('.bc-cat-compare input').forEach(function (c) { c.checked = false; });
      };
    }
    bar.classList.toggle('show', list.length > 0);
    if (list.length) {
      bar.querySelector('span').textContent = list.length + ' to compare';
      var first = bySlug[list[0]];
      bar.querySelector('a').href = 'https://search.mystrollers.com/?q=' +
        encodeURIComponent((first && first[4]) || 'stroller');
    }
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

  function enhance(root, slug) {
    if (!root || inExcludedZone(root) || root.dataset.bcCatButtons) return;
    var p = bySlug[slug];
    var selectedVariant = null;
    var nativeCompare = nativeControl(root, /compare/i, /\/compare/i);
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
          var v = selectedVariant || variantsBySlug[slug];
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
      '<div class="bc-cat-row">' +
      '<input class="bc-cat-qty" type="number" min="1" max="9" value="1" aria-label="Quantity">' +
      '<button type="button" class="bc-cat-cart" aria-label="Add to Cart">🛒 ADD TO CART</button></div>' +
      '<button type="button" class="bc-cat-buy">Buy Now — Checkout</button>' +
      '<a class="bc-cat-reg" href="#">Add to Registry</a>';
    var varsRow = document.createElement('div');
    varsRow.className = 'bc-cat-vars';
    varsRow.setAttribute('aria-label', 'Variations');
    /* Hidden (no blank gap) until resolver confirms 2+ variants. */
    var colorLine = document.createElement('div');
    colorLine.className = 'bc-cat-colorline';
    root.appendChild(varsRow);
    root.appendChild(colorLine);
    root.appendChild(box);
    root.dataset.bcCatButtons = '1';

    var reg = box.querySelector('.bc-cat-reg');
    function paintRegistry() {
      var v = selectedVariant || variantsBySlug[slug];
      reg.href = registryUrl(p[0], p[1], variantImg(p, v),
        v ? productPageUrl(slug) + '?id=' + encodeURIComponent(v.variantId) : productPageUrl(slug),
        v ? v.label : '');
    }
    paintRegistry();

    var qty = box.querySelector('.bc-cat-qty');
    qty.onchange = function () {
      qty.value = clampQty(qty.value);
      loadStock().then(function () {
        var v = selectedVariant || variantsBySlug[slug];
        var cap = v && capFor(v.variantId);
        if (cap !== null && cap !== false && Number(qty.value) > cap) {
          qty.value = Math.max(1, cap);
          toast('Only ' + cap + ' available — quantity set to ' + qty.value);
        }
      });
    };
    var cart = box.querySelector('.bc-cat-cart');
    var cartLabel = cart.innerHTML;
    cart.onclick = function () {
      if (cart.dataset.busy) return;
      cart.dataset.busy = '1'; cart.setAttribute('aria-busy', 'true');
      resolveVariants([slug]).then(function () {
        var v = selectedVariant || variantsBySlug[slug];
        if (!v) { location.href = productPageUrl(slug); return; }
        return loadStock().then(function () {
        var n = clampQty(qty.value);
        var cap = capFor(v.variantId);
        if (cap !== null && n > cap) {
          n = Math.max(1, cap);
          toast('Only ' + cap + ' available — quantity set to ' + n);
        }
        qty.value = n;
        return fetch(cartAddUrl(v.variantId, n), { credentials: 'include', mode: 'no-cors' })
          .then(function () {
            var count = bumpCart(n);
            cart.classList.add('bc-cat-added'); cart.textContent = '✓ Added';
            toast('Added to cart ✓ (' + count + ')');
            setTimeout(function () {
              cart.classList.remove('bc-cat-added'); cart.innerHTML = cartLabel;
            }, 2200);
          });
        });
      }).catch(function () { toast('Could not add — tap again'); })
        .then(function () { delete cart.dataset.busy; cart.removeAttribute('aria-busy'); });
    };

    var buy = box.querySelector('.bc-cat-buy');
    buy.onclick = function () {
      if (buy.dataset.busy) return;
      buy.dataset.busy = '1'; buy.setAttribute('aria-busy', 'true');
      resolveVariants([slug]).then(function () {
        var v = selectedVariant || variantsBySlug[slug];
        if (!v) { location.href = productPageUrl(slug); return; }
        return loadStock().then(function () {
          var n = clampQty(qty.value);
          var cap = capFor(v.variantId);
          if (cap === 0) { toast('Only 0 available — this item is out of stock'); return; }
          if (cap !== null && n > cap) {
            n = cap;
            toast('Only ' + cap + ' available — quantity set to ' + n);
          }
          qty.value = n;
          var add = cartAddUrl(v.variantId, n);
          return fetch(add, { credentials: 'include', mode: 'no-cors' })
            .then(function () { location.href = checkoutUrl(); })
            .catch(function () { location.href = add; });
        });
      }).catch(function () { toast('Could not add — tap again'); })
        .then(function () { delete buy.dataset.busy; buy.removeAttribute('aria-busy'); });
    };

    function paintVariations() {
      var vars = allVariantsBySlug[slug] || [];
      paintRegistry();
      if (vars.length < 2) {
        varsRow.classList.remove('bc-show');
        varsRow.innerHTML = '';
        if (vars.length === 1) {
          selectedVariant = vars[0];
          var only = cleanColor(vars[0].label);
          colorLine.innerHTML = only ? 'Color: <b></b>' : '';
          if (only) colorLine.querySelector('b').textContent = only;
          paintRegistry();
        }
        return;
      }
      var origSrc = img ? (img.currentSrc || img.src) : '';
      var origSrcset = img ? img.getAttribute('srcset') : null;
      function showPhoto(v) {
        if (!img) return;
        if (origSrcset) img.removeAttribute('srcset');
        img.src = variantImg(p, v);
        var label = cleanColor(v.label);
        colorLine.innerHTML = label ? 'Color: <b></b>' : '';
        if (label) colorLine.querySelector('b').textContent = label;
      }
      function restorePhoto() {
        if (selectedVariant) { showPhoto(selectedVariant); return; }
        if (img && origSrc) {
          img.src = origSrc;
          if (origSrcset) img.setAttribute('srcset', origSrcset);
        }
        colorLine.innerHTML = '';
      }
      function choose(v, btn) {
        selectedVariant = v;
        showPhoto(v);
        varsRow.querySelectorAll('.bc-cat-varthumb').forEach(function (x) {
          x.classList.toggle('bc-active', x === btn);
        });
        var links = root.querySelectorAll('a[href]');
        for (var i = 0; i < links.length; i++) {
          if (slugFromHref(links[i].href) === slug)
            links[i].href = productPageUrl(slug) + '?id=' + encodeURIComponent(v.variantId);
        }
        paintRegistry();
      }
      varsRow.innerHTML = '';
      varsRow.classList.add('bc-show');
      vars.forEach(function (v) {
        var label = cleanColor(v.label);
        var b = document.createElement('button');
        b.type = 'button'; b.className = 'bc-cat-varthumb';
        if (label) b.title = label;
        b.setAttribute('aria-label', (label || 'Variation') + ' — tap to select this color');
        var t = document.createElement('img');
        t.alt = label || ''; t.loading = 'lazy'; t.src = variantImg(p, v);
        b.appendChild(t);
        b.addEventListener('mouseenter', function () { showPhoto(v); });
        b.addEventListener('focus', function () { showPhoto(v); });
        b.addEventListener('mouseleave', restorePhoto);
        b.addEventListener('blur', restorePhoto);
        b.addEventListener('click', function (e) {
          e.preventDefault(); e.stopPropagation(); choose(v, b);
        });
        varsRow.appendChild(b);
      });
      /* Pre-select the shown main color only when it is unique —
         the same exact variant cart would use today. */
      var exact = variantsBySlug[slug];
      if (exact) {
        var idx = vars.indexOf(vars.filter(function (v) {
          return String(v.variantId) === String(exact.variantId);
        })[0]);
        if (idx >= 0) choose(vars[idx], varsRow.children[idx]);
      }
    }
    resolveVariants([slug]).then(paintVariations);
  }

  function listingAnchors() {
    var main = document.querySelector('main,[role="main"]');
    if (main) {
      var inMain = main.querySelectorAll('a[href]');
      for (var i = 0; i < inMain.length; i++) {
        var sl = slugFromHref(inMain[i].href);
        if (sl && bySlug[sl] && !inExcludedZone(inMain[i])) return inMain;
      }
    }
    return document.querySelectorAll('a[href]');
  }
  function scan() {
    if (!bySlug) return;
    css();
    var anchors = listingAnchors();
    for (var i = 0; i < anchors.length; i++) {
      try {
        if (inExcludedZone(anchors[i])) continue;
        var slug = slugFromHref(anchors[i].href);
        if (!slug || !bySlug[slug]) continue;
        var root = cardRoot(anchors[i], slug);
        if (!root || root.dataset.bcCatButtons) continue;
        enhance(root, slug);
      } catch (e) { /* one bad card never blocks the rest */ }
    }
  }
  function schedule() {
    if (timer) return;
    timer = setTimeout(function () { timer = null; scan(); }, 150);
  }
  function hasListingSignal() {
    if (!document.body) return false;
    if (/\b\d+\s+Products?\b/i.test(document.body.textContent || '')) return true;
    return !!document.querySelector(
      '[class*="product-grid"],[class*="product-list"],[class*="products"],' +
      '[class*="collection"],[class*="category"]');
  }
  function start(products) {
    bySlug = {};
    (products || []).forEach(function (p) {
      var s = slugFromHref(p[2]); if (s) bySlug[s] = p;
    });
    if (!Object.keys(bySlug).length) return;
    /* .html page: a real product page (slug in catalog) and plain
       content pages stay untouched; only a collection listing
       (slug not a product + listing signal, e.g. "1 Products")
       gets category buttons. */
    if (!window.__BC_CAT_SAMPLE__ && maybeCollectionPath(location.pathname)) {
      if (bySlug[pathSlug(location.pathname)]) return;
      if (document.body && !hasListingSignal()) return;
      if (!document.body) {
        document.addEventListener('DOMContentLoaded', function () {
          if (hasListingSignal()) start(products);
        });
        return;
      }
    }
    if (document.body) {
      scan();
      if (window.MutationObserver)
        new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
    } else document.addEventListener('DOMContentLoaded', scan);
  }

  if (window.__BC_CAT_SAMPLE_CATALOG__) { start(window.__BC_CAT_SAMPLE_CATALOG__); return; }
  fetch(CATALOG_URL + '?v=' + Math.floor(Date.now() / 3600000))
    .then(function (r) { if (!r.ok) throw new Error(r.status); return r.json(); })
    .then(function (d) { start(d.products || []); })
    .catch(function () { /* fail open: cards stay exactly as today */ });
})();
