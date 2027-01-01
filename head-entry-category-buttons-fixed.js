/* BC category buttons — v20270101q (visible color-scroll arrows/fade/scrollbar; on p tight spacing/hover price/o2 dedupe)
   Category/brand/collection cards only. Price bigger/bold.
   Variation COLORS under price (tap = exact color; no-photo
   colors show their name, never another color's picture), then
   orange #F18500 oval ADD TO CART, sage #8b9a7d oval View
   Product, pink #ffd6e7 oval Add to Registry. NO qty, NO Buy
   Now (Mike Dec 31, 2026), NO Compare.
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
    '[class*="search-dropdown"],[class*="search-results"],.bc-cat-actions,.bc-cat-vars,.bc-cat-vars-wrap';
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
  function fileIdOf(u) { var m = String(u || '').match(/\/files\/(\d+)\//); return m ? m[1] : ''; }
  function exactVariant(product, all) {
    var vars = (all || []).filter(function (v) { return /^\d+$/.test(String(v.variantId || '')); });
    if (vars.length === 1) return vars[0];
    var main = fileIdOf(product && product[3]);
    var hits = vars.filter(function (v) { return String(v.imageId || '') === main; });
    return hits.length === 1 ? hits[0] : null;
  }
  /* Main color first, then resolver order; one tile per exact
     variant, photo or name. Gallery extras never mixed in. */
  function orderVariants(product, all) {
    var seen = {}, main = fileIdOf(product && product[3]);
    var vars = (all || []).filter(function (v) {
      var id = String((v && v.variantId) || '');
      if (!/^\d+$/.test(id) || seen[id]) return false;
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
  /* Which color-scroll hints show (Mike Jan1: scroll not
     showing). canLeft/canRight only when tiles truly overflow. */
  function scrollHintState(scrollLeft, scrollWidth, clientWidth) {
    var max = Math.max(0, (scrollWidth || 0) - (clientWidth || 0));
    return { overflow: max > 2, canLeft: max > 2 && scrollLeft > 2,
      canRight: max > 2 && scrollLeft < max - 2 };
  }
  function isPriceText(t) {
    return /^\$\s?\d{1,3}(,\d{3})*(\.\d{2})?$/.test(String(t || '').trim());
  }

  var BRAND_LOGOS = {"7am":"https://cdn.shoplightspeed.com/shops/608968/files/6491220/280x180x2/7-am.jpg","adenanais":"https://cdn.shoplightspeed.com/shops/608968/files/13810812/280x180x2/aden-anais.jpg","albialma":"https://cdn.shoplightspeed.com/shops/608968/files/59398718/280x180x2/albi-alma.jpg","americanbaby":"https://cdn.shoplightspeed.com/shops/608968/files/6491662/280x180x2/american-baby.jpg","avent":"https://cdn.shoplightspeed.com/shops/608968/files/6491780/280x180x2/avent.jpg","babybjorn":"https://cdn.shoplightspeed.com/shops/608968/files/6491810/280x180x2/baby-bjorn.jpg","babybrezza":"https://cdn.shoplightspeed.com/shops/608968/files/22668362/280x180x2/baby-brezza.jpg","babycentral":"https://cdn.shoplightspeed.com/shops/608968/files/60049621/280x180x2/baby-central.jpg","babydelight":"https://cdn.shoplightspeed.com/shops/608968/files/19557541/280x180x2/baby-delight.jpg","babyfrr":"https://cdn.shoplightspeed.com/shops/608968/files/19759046/280x180x2/baby-frr.jpg","babyhome":"https://cdn.shoplightspeed.com/shops/608968/files/6653945/280x180x2/baby-home.jpg","babyjogger":"https://cdn.shoplightspeed.com/shops/608968/files/6491866/280x180x2/baby-jogger.jpg","babyletto":"https://cdn.shoplightspeed.com/shops/608968/files/41924193/280x180x2/baby-letto.jpg","babyshusher":"https://cdn.shoplightspeed.com/shops/608968/files/45361946/280x180x2/baby-shusher.jpg","babyark":"https://cdn.shoplightspeed.com/shops/608968/files/64093966/280x180x2/babyark.jpg","babymoov":"https://cdn.shoplightspeed.com/shops/608968/files/6653952/280x180x2/babymoov.jpg","bambini":"https://cdn.shoplightspeed.com/shops/608968/files/23541557/280x180x2/bambini.jpg","bbluv":"https://cdn.shoplightspeed.com/shops/608968/files/19558159/280x180x2/bbluv.jpg","beaba":"https://cdn.shoplightspeed.com/shops/608968/files/6492671/280x180x2/beaba.jpg","bebeaulait":"https://cdn.shoplightspeed.com/shops/608968/files/6653969/280x180x2/bebe-au-lait.jpg","becobabycarrier":"https://cdn.shoplightspeed.com/shops/608968/files/6654009/280x180x2/beco-baby-carrier.jpg","bedgear":"https://cdn.shoplightspeed.com/shops/608968/files/6492741/280x180x2/bed-gear.jpg","bestchairs":"https://cdn.shoplightspeed.com/shops/608968/files/6492743/280x180x2/best-chairs.jpg","bibs":"https://cdn.shoplightspeed.com/shops/608968/files/45361928/280x180x2/bibs.jpg","bigoshi":"https://cdn.shoplightspeed.com/shops/608968/files/21189189/280x180x2/big-oshi.jpg","bigjigstoys":"https://cdn.shoplightspeed.com/shops/608968/files/13810367/280x180x2/bigjigs-toys.jpg","bob":"https://cdn.shoplightspeed.com/shops/608968/files/24877368/280x180x2/bob.jpg","boon":"https://cdn.shoplightspeed.com/shops/608968/files/6492733/280x180x2/boon.jpg","boppy":"https://cdn.shoplightspeed.com/shops/608968/files/6653892/280x180x2/boppy.jpg","breathablebaby":"https://cdn.shoplightspeed.com/shops/608968/files/19759435/280x180x2/breathable-baby.jpg","britax":"https://cdn.shoplightspeed.com/shops/608968/files/6492758/280x180x2/britax.jpg","bugaboo":"https://cdn.shoplightspeed.com/shops/608968/files/6492790/280x180x2/bugaboo.jpg","buggygear":"https://cdn.shoplightspeed.com/shops/608968/files/6492797/280x180x2/buggy-gear.jpg","bumbleride":"https://cdn.shoplightspeed.com/shops/608968/files/6492800/280x180x2/bumbleride.jpg","bumbo":"https://cdn.shoplightspeed.com/shops/608968/files/39149369/280x180x2/bumbo.jpg","bundleofdreams":"https://cdn.shoplightspeed.com/shops/608968/files/19981138/280x180x2/bundle-of-dreams.jpg","camilmondodelbambino":"https://cdn.shoplightspeed.com/shops/608968/files/57455556/280x180x2/cam-il-mondo-del-bambino.jpg","charliecrane":"https://cdn.shoplightspeed.com/shops/608968/files/62542524/280x180x2/charlie-crane.jpg","chicco":"https://cdn.shoplightspeed.com/shops/608968/files/6492803/280x180x2/chicco.jpg","clek":"https://cdn.shoplightspeed.com/shops/608968/files/6492807/280x180x2/clek.jpg","cocovillage":"https://cdn.shoplightspeed.com/shops/608968/files/72044694/280x180x2/coco-village.jpg","comfycubs":"https://cdn.shoplightspeed.com/shops/608968/files/59282236/280x180x2/comfy-cubs.jpg","comotomo":"https://cdn.shoplightspeed.com/shops/608968/files/22566522/280x180x2/comotomo.jpg","cuddlebarn":"https://cdn.shoplightspeed.com/shops/608968/files/6513047/280x180x2/cuddle-barn.jpg","cybex":"https://cdn.shoplightspeed.com/shops/608968/files/6513046/280x180x2/cybex.jpg","dadada":"https://cdn.shoplightspeed.com/shops/608968/files/66351290/280x180x2/dadada.jpg","dekor":"https://cdn.shoplightspeed.com/shops/608968/files/6513053/280x180x2/dekor.jpg","dikang":"https://cdn.shoplightspeed.com/shops/608968/files/27350031/280x180x2/dikang.jpg","diono":"https://cdn.shoplightspeed.com/shops/608968/files/15944962/280x180x2/diono.jpg","doona":"https://cdn.shoplightspeed.com/shops/608968/files/6492085/280x180x2/doona.jpg","drbrown":"https://cdn.shoplightspeed.com/shops/608968/files/6513038/280x180x2/dr-brown.jpg","drtalbots":"https://cdn.shoplightspeed.com/shops/608968/files/64093978/280x180x2/dr-talbots.jpg","dreamonme":"https://cdn.shoplightspeed.com/shops/608968/files/39149188/280x180x2/dream-on-me.jpg","ergobaby":"https://cdn.shoplightspeed.com/shops/608968/files/6649029/280x180x2/ergobaby.jpg","fatbraintoy":"https://cdn.shoplightspeed.com/shops/608968/files/6649024/280x180x2/fat-brain-toy.jpg","firstessentials":"https://cdn.shoplightspeed.com/shops/608968/files/44582990/280x180x2/first-essentials.jpg","fisherprice":"https://cdn.shoplightspeed.com/shops/608968/files/19862683/280x180x2/fisher-price.jpg","fizzybaby":"https://cdn.shoplightspeed.com/shops/608968/files/21545581/280x180x2/fizzy-baby.jpg","funflex":"https://cdn.shoplightspeed.com/shops/608968/files/6513041/280x180x2/funflex.jpg","greensprouts":"https://cdn.shoplightspeed.com/shops/608968/files/23541501/280x180x2/green-sprouts.jpg","halo":"https://cdn.shoplightspeed.com/shops/608968/files/6513043/280x180x2/halo.jpg","hubbleconnected":"https://cdn.shoplightspeed.com/shops/608968/files/57455570/280x180x2/hubble-connected.jpg","hushcribs":"https://cdn.shoplightspeed.com/shops/608968/files/67062887/280x180x2/hush-cribs.jpg","icandy":"https://cdn.shoplightspeed.com/shops/608968/files/6654039/280x180x2/i-candy.jpg","inglesina":"https://cdn.shoplightspeed.com/shops/608968/files/6513045/280x180x2/inglesina.jpg","jjcolecollections":"https://cdn.shoplightspeed.com/shops/608968/files/6513023/280x180x2/jj-cole-collections.jpg","joolz":"https://cdn.shoplightspeed.com/shops/608968/files/6643160/280x180x2/joolz.jpg","joon":"https://cdn.shoplightspeed.com/shops/608968/files/59810839/280x180x2/joon.jpg","kaloo":"https://cdn.shoplightspeed.com/shops/608968/files/6513024/280x180x2/kaloo.jpg","keababies":"https://cdn.shoplightspeed.com/shops/608968/files/27757545/280x180x2/kea-babies.jpg","keekaroo":"https://cdn.shoplightspeed.com/shops/608968/files/53625787/280x180x2/keekaroo.jpg","kidco":"https://cdn.shoplightspeed.com/shops/608968/files/20807112/280x180x2/kidco.jpg","lamaze":"https://cdn.shoplightspeed.com/shops/608968/files/6653867/280x180x2/lamaze.jpg","lascal":"https://cdn.shoplightspeed.com/shops/608968/files/6513027/280x180x2/lascal.jpg","lilliputiens":"https://cdn.shoplightspeed.com/shops/608968/files/75679015/280x180x2/lilliputiens.jpg","livingtextile":"https://cdn.shoplightspeed.com/shops/608968/files/52317147/280x180x2/living-textile.jpg","lovetodream":"https://cdn.shoplightspeed.com/shops/608968/files/64093987/280x180x2/love-to-dream.jpg","lullabyearth":"https://cdn.shoplightspeed.com/shops/608968/files/6513033/280x180x2/lullaby-earth.jpg","maisonchic":"https://cdn.shoplightspeed.com/shops/608968/files/52317043/280x180x2/maison-chic.jpg","mam":"https://cdn.shoplightspeed.com/shops/608968/files/6513034/280x180x2/mam.jpg","mamasandpapas":"https://cdn.shoplightspeed.com/shops/608968/files/6785083/280x180x2/mamas-and-papas.jpg","marymeyer":"https://cdn.shoplightspeed.com/shops/608968/files/42149357/280x180x2/mary-meyer.jpg","maxicosi":"https://cdn.shoplightspeed.com/shops/608968/files/6513015/280x180x2/maxi-cosi.jpg","medela":"https://cdn.shoplightspeed.com/shops/608968/files/6513016/280x180x2/medela.jpg","melissaanddoug":"https://cdn.shoplightspeed.com/shops/608968/files/6492415/280x180x2/melissa-and-doug.jpg","melojuvenile":"https://cdn.shoplightspeed.com/shops/608968/files/33098892/280x180x2/melo-juvenile.jpg","memoi":"https://cdn.shoplightspeed.com/shops/608968/files/59398906/280x180x2/memoi.jpg","micro":"https://cdn.shoplightspeed.com/shops/608968/files/62285877/280x180x2/micro.jpg","mimakids":"https://cdn.shoplightspeed.com/shops/608968/files/6513020/280x180x2/mima-kids.jpg","monami":"https://cdn.shoplightspeed.com/shops/608968/files/39148515/280x180x2/mon-ami.jpg","monogrambynamesake":"https://cdn.shoplightspeed.com/shops/608968/files/61689332/280x180x2/monogram-by-namesake.jpg","moonlightslumber":"https://cdn.shoplightspeed.com/shops/608968/files/6513021/280x180x2/moonlight-slumber.jpg","mountainbuggy":"https://cdn.shoplightspeed.com/shops/608968/files/6513060/280x180x2/mountain-buggy.jpg","mutsy":"https://cdn.shoplightspeed.com/shops/608968/files/6513022/280x180x2/mutsy.jpg","namesake":"https://cdn.shoplightspeed.com/shops/608968/files/54795568/280x180x2/namesake.jpg","nanit":"https://cdn.shoplightspeed.com/shops/608968/files/28494037/280x180x2/nanit.jpg","natartjuvenile":"https://product.mystrollers.com/natart-logo.webp","natart":"https://product.mystrollers.com/natart-logo.webp","nattou":"https://cdn.shoplightspeed.com/shops/608968/files/59810906/280x180x2/nattou.jpg","naturalmat":"https://cdn.shoplightspeed.com/shops/608968/files/6655784/280x180x2/natural-mat.jpg","naturepedic":"https://cdn.shoplightspeed.com/shops/608968/files/6512994/280x180x2/naturepedic.jpg","nestjuvenile":"https://cdn.shoplightspeed.com/shops/608968/files/6492323/280x180x2/nest-juvenile.jpg","nest":"https://cdn.shoplightspeed.com/shops/608968/files/6492323/280x180x2/nest-juvenile.jpg","norani":"https://cdn.shoplightspeed.com/shops/608968/files/57455604/280x180x2/norani.jpg","nurseryworks":"https://cdn.shoplightspeed.com/shops/608968/files/6513005/280x180x2/nursery-works.jpg","oeuf":"https://cdn.shoplightspeed.com/shops/608968/files/6513012/280x180x2/oeuf.jpg","oilo":"https://cdn.shoplightspeed.com/shops/608968/files/52541100/280x180x2/oilo.jpg","orbelle":"https://cdn.shoplightspeed.com/shops/608968/files/21189065/280x180x2/orbelle.jpg","palifurniture":"https://cdn.shoplightspeed.com/shops/608968/files/6492185/280x180x2/pali-furniture.jpg","pegperego":"https://cdn.shoplightspeed.com/shops/608968/files/29916789/280x180x2/peg-perego.jpg","playtots":"https://cdn.shoplightspeed.com/shops/608968/files/6512992/280x180x2/play-tots.jpg","primobaby":"https://cdn.shoplightspeed.com/shops/608968/files/6513063/280x180x2/primo-baby.jpg","princelionheart":"https://cdn.shoplightspeed.com/shops/608968/files/6513085/280x180x2/prince-lionheart.jpg","qdos":"https://cdn.shoplightspeed.com/shops/608968/files/6652236/280x180x2/qdos.jpg","romer":"https://cdn.shoplightspeed.com/shops/608968/files/68319598/280x180x2/romer.jpg","rominafurniture":"https://cdn.shoplightspeed.com/shops/608968/files/48371099/280x180x2/romina-furniture.jpg","rookiehumans":"https://cdn.shoplightspeed.com/shops/608968/files/19758991/280x180x2/rookie-humans.jpg","royalmark":"https://cdn.shoplightspeed.com/shops/608968/files/44581383/280x180x2/royal-mark.jpg","sashaskiddieproducts":"https://cdn.shoplightspeed.com/shops/608968/files/19759222/280x180x2/sashas-kiddie-products.jpg","sassy":"https://cdn.shoplightspeed.com/shops/608968/files/19560337/280x180x2/sassy.jpg","schylling":"https://cdn.shoplightspeed.com/shops/608968/files/15944938/280x180x2/schylling.jpg","sillybillyz":"https://cdn.shoplightspeed.com/shops/608968/files/6492108/280x180x2/silly-billyz.jpg","silvafurniture":"https://cdn.shoplightspeed.com/shops/608968/files/64093991/280x180x2/silva-furniture.jpg","silvercross":"https://cdn.shoplightspeed.com/shops/608968/files/6513132/280x180x2/silver-cross.jpg","skiphop":"https://cdn.shoplightspeed.com/shops/608968/files/6513133/280x180x2/skip-hop.jpg","snuz":"https://cdn.shoplightspeed.com/shops/608968/files/67593275/280x180x2/snuz.jpg","sorelle":"https://cdn.shoplightspeed.com/shops/608968/files/21189056/280x180x2/sorelle.jpg","squishable":"https://cdn.shoplightspeed.com/shops/608968/files/23848304/280x180x2/squishable.jpg","stokke":"https://cdn.shoplightspeed.com/shops/608968/files/6512956/280x180x2/stokke.jpg","strollair":"https://cdn.shoplightspeed.com/shops/608968/files/6670203/280x180x2/stroll-air.jpg","sugarmaple":"https://cdn.shoplightspeed.com/shops/608968/files/39148949/280x180x2/sugar-maple.jpg","summer":"https://cdn.shoplightspeed.com/shops/608968/files/19716213/280x180x2/summer.jpg","sunshine":"https://cdn.shoplightspeed.com/shops/608968/files/52317528/280x180x2/sunshine.jpg","thebarringtoncollection":"https://cdn.shoplightspeed.com/shops/608968/files/63664167/280x180x2/the-barrington-collection.jpg","thefirstyears":"https://cdn.shoplightspeed.com/shops/608968/files/19715102/280x180x2/the-first-years.jpg","themommyhook":"https://cdn.shoplightspeed.com/shops/608968/files/6512957/280x180x2/the-mommy-hook.jpg","thule":"https://cdn.shoplightspeed.com/shops/608968/files/53106783/280x180x2/thule.jpg","tinylove":"https://cdn.shoplightspeed.com/shops/608968/files/6512961/280x180x2/tiny-love.jpg","tomy":"https://cdn.shoplightspeed.com/shops/608968/files/6513114/280x180x2/tomy.jpg","toyroyal":"https://cdn.shoplightspeed.com/shops/608968/files/39148609/280x180x2/toyroyal.jpg","trendlabs":"https://cdn.shoplightspeed.com/shops/608968/files/65759350/280x180x2/trend-labs.jpg","tulipjuvenile":"https://cdn.shoplightspeed.com/shops/608968/files/6512959/280x180x2/tulip-juvenile.jpg","tulip":"https://cdn.shoplightspeed.com/shops/608968/files/6512959/280x180x2/tulip-juvenile.jpg","tuntunbaby":"https://cdn.shoplightspeed.com/shops/608968/files/60049535/280x180x2/tuntun-baby.jpg","ubbiworld":"https://cdn.shoplightspeed.com/shops/608968/files/6653930/280x180x2/ubbi-world.jpg","ulubulu":"https://cdn.shoplightspeed.com/shops/608968/files/39247544/280x180x2/ulubulu.jpg","uppababy":"https://cdn.shoplightspeed.com/shops/608968/files/6512962/280x180x2/uppababy.jpg","usborne":"https://cdn.shoplightspeed.com/shops/608968/files/39346625/280x180x2/usborne.jpg","valcobaby":"https://cdn.shoplightspeed.com/shops/608968/files/6492862/280x180x2/valco-baby.jpg","vidiamo":"https://cdn.shoplightspeed.com/shops/608968/files/22234258/280x180x2/vidiamo.jpg","vihart":"https://cdn.shoplightspeed.com/shops/608968/files/67593356/280x180x2/vihart.jpg","vulli":"https://cdn.shoplightspeed.com/shops/608968/files/6492856/280x180x2/vulli.jpg","warmies":"https://cdn.shoplightspeed.com/shops/608968/files/34643172/280x180x2/warmies.jpg","wayb":"https://cdn.shoplightspeed.com/shops/608968/files/19562551/280x180x2/wayb.jpg","westwoodbaby":"https://cdn.shoplightspeed.com/shops/608968/files/53625408/280x180x2/westwood-baby.jpg","winxblink":"https://cdn.shoplightspeed.com/shops/608968/files/22234367/280x180x2/winx-blink.jpg","yookidoo":"https://cdn.shoplightspeed.com/shops/608968/files/23284115/280x180x2/yookidoo.jpg","zoeynaturals":"https://cdn.shoplightspeed.com/shops/608968/files/29360476/280x180x2/zoey-naturals.jpg","zubels":"https://cdn.shoplightspeed.com/shops/608968/files/61213865/280x180x2/zubels.jpg","davinci":"https://product.mystrollers.com/brand-logos/davinci.webp","evolur":"https://product.mystrollers.com/brand-logos/evolur.webp","janod":"https://product.mystrollers.com/brand-logos/janod.webp","philandteds":"https://product.mystrollers.com/brand-logos/philandteds.webp","kushies":"https://product.mystrollers.com/brand-logos/kushies.webp","lambsivy":"https://product.mystrollers.com/brand-logos/lambsivy.webp","saranoni":"https://product.mystrollers.com/brand-logos/saranoni.webp","kidspreferred":"https://product.mystrollers.com/brand-logos/kidspreferred.webp","motorola":"https://product.mystrollers.com/brand-logos/motorola.webp","martinaranda":"https://product.mystrollers.com/brand-logos/martinaranda.webp","piccolinobambino":"https://product.mystrollers.com/brand-logos/piccolinobambino.webp","lamart":"https://product.mystrollers.com/brand-logos/lamart.webp"};
  function brandKey(b){return String(b||'').toLowerCase().replace(/&/g,'and').replace(/[^a-z0-9]/g,'');}
  function brandLogoUrl(b){return BRAND_LOGOS[brandKey(b)]||'';}


  function registryPayload(name, price, image, link, color) {
    color = cleanColor(color);
    var named = color && String(name).toLowerCase().indexOf(color.toLowerCase()) < 0
      ? name + ' \u2014 ' + color : name;
    return { name: named, price: Number(price) || 0, image: image || '', link: link || '' };
  }
  function moneyFmt(n) {
    n = Number(n);
    if (!isFinite(n) || n <= 0) return '';
    return '$' + n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  }
  /* Exact variant price from Lightspeed product JSON:
     variants[id].price.price_incl; sole-variant (variants:false)
     uses product price for product.vid. Never guessed. */
  function variantPricesOf(data) {
    var out = {}, prod = data && data.product;
    if (!prod) return out;
    var vars = prod.variants;
    if (vars && typeof vars === 'object') {
      Object.keys(vars).forEach(function (k) {
        var v = vars[k], pr = v && v.price &&
          Number(v.price.price_incl != null ? v.price.price_incl : v.price.price);
        if (v && v.id && pr > 0) out[String(v.id)] = pr;
      });
    } else if (vars === false && prod.vid && prod.price) {
      var pp = Number(prod.price.price_incl != null ? prod.price.price_incl : prod.price.price);
      if (pp > 0) out[String(prod.vid)] = pp;
    }
    return out;
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { slugFromHref: slugFromHref, isListingPath: isListingPath,
      maybeCollectionPath: maybeCollectionPath, pathSlug: pathSlug,
      isContainerClass: isContainerClass, cardRoot: cardRoot,
      inExcludedZone: inExcludedZone, EXCLUDED_ZONE: EXCLUDED_ZONE,
      _setBySlug: function (m) { bySlug = m; },
      clampQty: clampQty, registryUrl: registryUrl, cartAddUrl: cartAddUrl,
      exactVariant: exactVariant, orderVariants: orderVariants, cleanColor: cleanColor,
      variantImg: variantImg, productPageUrl: productPageUrl, isPriceText: isPriceText, scrollHintState: scrollHintState, brandKey: brandKey, brandLogoUrl: brandLogoUrl, moneyFmt: moneyFmt, variantPricesOf: variantPricesOf, registryPayload: registryPayload };
  }
  if (typeof document === 'undefined') return;
  if (window.__bcCategoryButtons) return;
  window.__bcCategoryButtons = true;
  if (!window.__BC_CAT_SAMPLE__ && !isListingPath(location.pathname) &&
      !maybeCollectionPath(location.pathname)) return;

  var bySlug = null, variantsBySlug = {}, allVariantsBySlug = {}, timer = null;
  var variantPriceCache = {}, variantPricePromise = {};
  var resolveQueue = {}, resolveWaiters = {}, resolveTimer = null;

  function css() {
    if (document.getElementById('bc-cat-btn-css')) return;
    var s = document.createElement('style'); s.id = 'bc-cat-btn-css';
    s.textContent =
      '.bc-cat-hide{display:none!important}' +
      '.bc-cat-price,.bc-cat-price *,.bc-cat-enhanced [class*="price"]{font-size:28px!important;font-weight:900!important;color:#111!important;line-height:1.2!important}' +
      '.bc-cat-brandlogo{display:block;height:44px;width:auto;max-width:180px;object-fit:contain;margin:6px 0 2px}' +
      '.bc-cat-actions{margin:10px 0 4px;font-family:inherit}' +
      '.bc-cat-reg{display:flex;align-items:center;justify-content:center;gap:8px;background:#ffd6e7;' +
      'border:0;color:#222;border-radius:999px;padding:14px;min-height:52px;box-sizing:border-box;font-size:17px;' +
      'font-weight:900;text-decoration:none;line-height:1.2;margin-top:12px}' +
      '.bc-cat-reg:hover{background:#ffc7dd}' +
      '.bc-cat-view{display:flex;align-items:center;justify-content:center;gap:8px;background:#8b9a7d;' +
      'border:0;color:#fff;border-radius:999px;padding:14px;min-height:52px;box-sizing:border-box;font-size:17px;' +
      'font-weight:900;text-decoration:none;line-height:1.2;margin-top:12px}' +
      '.bc-cat-view:hover{background:#7a8a6d;color:#fff}' +
      '.bc-cat-row{display:flex;align-items:stretch;gap:10px;margin-top:0!important}' +
      '.bc-cat-compare{display:flex;align-items:center;gap:7px;font-size:15px;color:#333;cursor:pointer;margin-right:auto}' +
      '.bc-cat-compare input{width:20px;height:20px;accent-color:#333;cursor:pointer}' +
      '.bc-cat-qty{width:56px;height:52px;flex:none;border:1px solid #bbb;border-radius:999px;text-align:center;font-weight:800;box-sizing:border-box;' +
      'font-size:16px;font-family:inherit;background:#fff;color:#222}' +
      '.bc-cat-cart{flex:1 1 auto;width:100%;height:64px;min-height:64px;border:0;border-radius:999px;background:#FFD8B1;color:#000;' +
      'font-size:20px;font-weight:900;cursor:pointer;display:flex;align-items:center;justify-content:center;padding:16px;box-sizing:border-box;white-space:nowrap}' +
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
      'overflow-x:auto;overflow-y:hidden;scrollbar-width:auto;scrollbar-color:#F18500 #eeeeee;margin-top:4px}' +
      '.bc-cat-vars.bc-show{display:flex}' +
      '.bc-cat-vars::-webkit-scrollbar{height:10px;-webkit-appearance:none}' +
      '.bc-cat-vars::-webkit-scrollbar-track{background:#eeeeee;border-radius:999px}' +
      '.bc-cat-vars::-webkit-scrollbar-thumb{background:#F18500;border-radius:999px;border:2px solid #eeeeee}' +
      '.bc-cat-varthumb{display:block;position:relative;flex:none;width:52px;height:52px;padding:3px;' +
      'border:1px solid #ddd;border-radius:8px;background:#f7f7f7;cursor:pointer;box-sizing:border-box}' +
      '.bc-cat-varthumb img{width:100%!important;height:100%!important;object-fit:contain;display:block}' +
      '.bc-cat-varthumb.bc-nophoto{width:76px;background:#fff;color:#222;font-size:11px;font-weight:800;line-height:1.15;padding:5px;overflow:hidden}' +
      '.bc-cat-varthumb.bc-nophoto span{display:block;overflow:hidden}' +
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
      '.bc-cat-comparebar button{background:none;border:0;color:#fff;cursor:pointer;font:inherit}' +
      /* Tight spacing (Mike Jan1 recliners photo: big empty gap
         stars->price->color tiles). Causes: theme .mt-auto spacer
         inside .product-block-sub pushes price down, and o2
         vars margin-top:auto pushed tiles/buttons to card bottom.
         Both spacers gone; fixed-height zones (logo/title/stars/
         price/one scroll row of tiles/color line) keep rows aligned
         with no internal gaps; any extra row height falls below
         the buttons, never between stars/price/tiles. */
      '.bc-cat-enhanced{display:flex!important;flex-direction:column;height:100%!important;box-sizing:border-box}' +
      '.bc-cat-enhanced>*{flex:none}' +
      '.bc-cat-enhanced .product-block-sub{display:flex!important;flex-direction:column;flex:0 0 auto!important;padding-bottom:0!important}' +
      '.bc-cat-enhanced .product-block-sub>.mt-auto,.bc-cat-enhanced .product-block-footer{display:none!important}' +
      '.bc-cat-enhanced .product-block-desc{margin:2px 0 0!important;padding:0!important}' +
      '.bc-cat-imgwrap{display:block;margin:0!important}' +
      '.bc-cat-imgwrap>img,.bc-cat-imgwrap>a>img{width:100%!important;aspect-ratio:1/1;object-fit:contain;display:block}' +
      '.bc-cat-brandlogo{height:40px;margin:4px 0 0}' +
      '.bc-cat-enhanced .product-col-brand{margin:4px 0 0!important}' +
      '.bc-cat-title{display:block;min-height:3.9em;line-height:1.3;margin:2px 0 0!important;padding:0!important}' +
      '.bc-cat-enhanced .product-grid-reviews{margin:2px 0 0!important;padding:0!important;line-height:1!important}' +
      '.bc-cat-enhanced .product-block-price{margin:4px 0 0!important;padding:0!important;line-height:1.15!important}' +
      '.bc-cat-price{margin:0!important;padding:0!important}' +
      /* Color tiles: ONE horizontal scroll row, never wraps, so
         every card's tile zone is the same height (Mike Jan1).
         q: scroll must SHOW (Mike Jan1) — row taller (78px) so
         the styled scrollbar gets its own lane under the tiles,
         plus arrow buttons + edge fades that appear only in the
         direction(s) still scrollable. Mobile overlay scrollbars
         hide until touched, so arrows/fade are the hint there. */
      '.bc-cat-vars-wrap{position:relative;margin:6px 0 0}' +
      '.bc-cat-vars{flex-wrap:nowrap!important;overflow-x:auto!important;overflow-y:hidden!important;' +
      'width:100%;height:78px;min-height:78px;max-height:78px;box-sizing:border-box;align-items:flex-start;' +
      'margin:0!important;padding:4px 2px 8px;-webkit-overflow-scrolling:touch;scroll-behavior:smooth}' +
      '.bc-cat-varthumb{flex:none!important}' +
      '.bc-cat-vars-wrap::before,.bc-cat-vars-wrap::after{content:"";position:absolute;top:0;bottom:14px;' +
      'width:34px;z-index:2;pointer-events:none;opacity:0;transition:opacity .15s}' +
      '.bc-cat-vars-wrap::before{left:0;background:linear-gradient(to right,rgba(255,255,255,.95),rgba(255,255,255,0))}' +
      '.bc-cat-vars-wrap::after{right:0;background:linear-gradient(to left,rgba(255,255,255,.95),rgba(255,255,255,0))}' +
      '.bc-cat-vars-wrap.bc-can-left::before,.bc-cat-vars-wrap.bc-can-right::after{opacity:1}' +
      '.bc-cat-vars-arrow{position:absolute;top:30px;transform:translateY(-50%);z-index:3;width:30px;height:30px;' +
      'border:1px solid #ddd;border-radius:50%;background:#fff;color:#222;font-size:20px;font-weight:900;' +
      'line-height:1;padding:0 0 2px;cursor:pointer;display:none;align-items:center;justify-content:center;' +
      'box-shadow:0 2px 8px rgba(0,0,0,.22)}' +
      '.bc-cat-vars-arrow:active{background:#FFD8B1}' +
      '.bc-cat-vars-prev{left:0}.bc-cat-vars-next{right:0}' +
      '.bc-cat-vars-wrap.bc-can-left .bc-cat-vars-prev{display:flex}' +
      '.bc-cat-vars-wrap.bc-can-right .bc-cat-vars-next{display:flex}' +
      '.bc-cat-colorline{min-height:20px;margin:2px 0 0;line-height:1.25}' +
      '.bc-cat-colorline:empty{display:block}' +
      '.bc-cat-actions{margin:6px 0 4px!important}' +
      '.bc-cat-view,.bc-cat-reg{margin-top:8px}' +
      '@media (max-width:767px){.bc-cat-title{min-height:5.2em}}';
    document.head.appendChild(s);
  }

  var toastTimer = null;
  function toastMsg(msg, href, linkText) {
    var t = document.getElementById('bc-cat-toast');
    if (!t) {
      t = document.createElement('div'); t.id = 'bc-cat-toast'; t.className = 'bc-cat-toast';
      t.setAttribute('role', 'status'); t.setAttribute('aria-live', 'polite');
      document.body.appendChild(t);
    }
    t.innerHTML = '<span></span>' + (href ? '<a></a>' : '');
    t.firstChild.textContent = msg;
    if (href) { t.lastChild.href = href; t.lastChild.textContent = linkText || 'View Registry'; }
    t.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.classList.remove('show'); }, 6000);
  }
  /* Registry bridge (same as search/product): hidden
     registry.mystrollers.com/?embed=add iframe, customer's own
     session, replies added/already/needs_auth. No navigation. */
  var REGISTRY_ORIGIN = 'https://registry.mystrollers.com';
  var registryFrame = null, registryReady = null, registrySeq = 0;
  var registryPending = {};
  window.addEventListener('message', function (e) {
    if (e.origin !== REGISTRY_ORIGIN || !registryFrame ||
        e.source !== registryFrame.contentWindow) return;
    var d = e.data || {};
    if (d.type === 'bc-registry-ready' && registryReady) registryReady.resolve();
    if (d.type === 'bc-registry-add-result' && registryPending[d.id]) {
      registryPending[d.id](d); delete registryPending[d.id];
    }
  });
  function ensureRegistryFrame() {
    if (registryFrame) return registryReady.promise;
    registryFrame = document.createElement('iframe');
    registryFrame.src = REGISTRY_ORIGIN + '/?embed=add';
    registryFrame.title = 'Baby Central registry';
    registryFrame.setAttribute('aria-hidden', 'true');
    registryFrame.style.cssText = 'position:absolute;width:1px;height:1px;opacity:0;pointer-events:none;border:0';
    var resolveReady, rejectReady;
    var promise = new Promise(function (res, rej) { resolveReady = res; rejectReady = rej; });
    registryReady = { promise: promise, resolve: resolveReady };
    function ping() {
      try { registryFrame.contentWindow.postMessage({ type: 'bc-registry-ping' }, REGISTRY_ORIGIN); } catch (e) {}
    }
    registryFrame.addEventListener('load', ping);
    document.body.appendChild(registryFrame);
    var iv = setInterval(ping, 600);
    var to = setTimeout(function () { clearInterval(iv); rejectReady(new Error('registry bridge timeout')); }, 9000);
    promise.then(function () { clearInterval(iv); clearTimeout(to); },
      function () { clearInterval(iv); clearTimeout(to); });
    return promise;
  }
  function addToRegistryStay(product, el) {
    if (el && el.dataset.busy) return Promise.resolve(false);
    var label = 'Add to Registry';
    if (el) { el.dataset.busy = '1'; el.setAttribute('aria-busy', 'true'); el.textContent = 'Adding\u2026'; }
    function finish(text, ms) {
      if (!el) return;
      delete el.dataset.busy; el.removeAttribute('aria-busy'); el.textContent = text;
      setTimeout(function () { if (el.isConnected && !el.dataset.busy) el.textContent = label; }, ms || 2600);
    }
    return ensureRegistryFrame().then(function () {
      var id = 'bc-reg-' + (++registrySeq) + '-' + Date.now();
      return new Promise(function (resolve, reject) {
        registryPending[id] = resolve;
        registryFrame.contentWindow.postMessage(
          { type: 'bc-registry-add', id: id, product: product }, REGISTRY_ORIGIN);
        setTimeout(function () {
          if (registryPending[id]) { delete registryPending[id]; reject(new Error('registry add timeout')); }
        }, 15000);
      });
    }).then(function (result) {
      if (result.status === 'added') {
        toastMsg('Added to Registry \u2713', result.registryUrl, 'View Registry');
        finish('Added to Registry \u2713'); return true;
      }
      if (result.status === 'already') {
        toastMsg('Already on your registry \u2713', result.registryUrl, 'View Registry');
        finish('Already on Registry \u2713'); return true;
      }
      if (result.status === 'needs_auth') {
        toastMsg('Sign in or create your registry to finish adding', result.continueUrl, 'Open Registry');
        finish('Sign in to add', 4000); return false;
      }
      throw new Error(result.message || 'registry add failed');
    }).catch(function () {
      toastMsg('Could not add to registry \u2014 tap again',
        registryUrl(product.name, product.price, product.image, product.link, ''), 'Open Registry');
      finish('Could not add \u2014 tap again', 3500); return false;
    });
  }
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
    /* Dedupe (Mike Jan1 Oilo Harlow double buttons): nested roots
       for one card (image anchor vs title anchor) both enhanced.
       One actions box per card, marked before any DOM work. */
    if (!root || inExcludedZone(root) || root.dataset.bcCatButtons) return;
    /* Existing actions block only if they are THIS product's
       (nested root for same card); a different product's actions
       nested inside must never blank this card. */
    var existing = root.querySelectorAll('.bc-cat-actions');
    for (var ei = 0; ei < existing.length; ei++) {
      var owner = existing[ei].closest && existing[ei].closest('[data-bc-cat-buttons]');
      if (!owner || owner === root || owner.dataset.bcCatButtons === slug) {
        root.dataset.bcCatButtons = slug; return;
      }
    }
    var anc = root.parentElement && root.parentElement.closest &&
      root.parentElement.closest('[data-bc-cat-buttons]');
    if (anc && anc.dataset.bcCatButtons === slug) return;
    root.dataset.bcCatButtons = slug;
    var p = bySlug[slug];
    var selectedVariant = null;
    var nativeCompare = nativeControl(root, /compare/i, /\/compare/i);
    var nativeWish = nativeControl(root, /wishlist/i, /wishlistAdd/i);
    hideOldControls(root);
    root.classList.add('bc-cat-enhanced');
    /* Empty description/stock lines are blank gap (Mike Jan1
       stars->price); a desc with real text stays, tight. */
    root.querySelectorAll('.product-block-desc,.product-col-stock').forEach(function (el) {
      if (!(el.textContent || '').replace(/\u00a0/g, ' ').trim())
        el.classList.add('bc-cat-hide');
    });
    /* Brand logo (Mike Dec31): same verified map as product page.
       Replaces the small brand text above the title; brands with
       no logo (Tendertyme/Slumber Wunders) keep clean text. */
    (function () {
      var logoUrl = brandLogoUrl(p[4]);
      if (!logoUrl || root.querySelector('.bc-cat-brandlogo')) return;
      var logo = document.createElement('img');
      logo.className = 'bc-cat-brandlogo'; logo.src = logoUrl;
      logo.alt = p[4] || ''; logo.loading = 'lazy';
      var brandEl = null;
      root.querySelectorAll('*').forEach(function (el) {
        if (brandEl || el.children.length) return;
        if (String(el.textContent || '').trim().toLowerCase() ===
            String(p[4] || '').trim().toLowerCase()) brandEl = el;
      });
      if (brandEl && brandEl.parentElement) {
        brandEl.parentElement.insertBefore(logo, brandEl);
        brandEl.classList.add('bc-cat-hide');
      } else {
        var titleA = null;
        root.querySelectorAll('a[href]').forEach(function (a) {
          if (!titleA && slugFromHref(a.href) === slug && (a.textContent || '').trim()) titleA = a;
        });
        if (titleA && titleA.parentElement) titleA.parentElement.insertBefore(logo, titleA);
        else root.insertBefore(logo, root.firstChild);
      }
    })();
    /* Bigger, bold price: leaf element whose whole text is the
       price; skip struck-through was/old prices. */
    /* Price may be split ($ + amount in child spans) or use
       product__price-style classes the old selectors missed
       (Sasha $36.95 stayed small). Tag the SMALLEST element whose
       whole text is a price, and force size inline !important. */
    var priceEls = [];
    root.querySelectorAll('*').forEach(function (el) {
      if (el.closest('.bc-cat-actions,.bc-cat-vars')) return;
      if (!isPriceText(el.textContent)) return;
      if (el.closest('del,s') || /old|was|retail|strike/i.test(String(el.className || ''))) return;
      priceEls.push(el);
    });
    var cardPriceEls = priceEls.filter(function (el) {
      return !priceEls.some(function (o) { return o !== el && el.contains(o); });
    });
    cardPriceEls.forEach(function (el) {
      el.classList.add('bc-cat-price');
      el.style.setProperty('font-size', '28px', 'important');
      el.style.setProperty('font-weight', '900', 'important');
      el.style.setProperty('color', '#111', 'important');
      el.style.setProperty('line-height', '1.2', 'important');
    });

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
      '<button type="button" class="bc-cat-cart" aria-label="Add to Cart">🛒 ADD TO CART</button></div>' +
      '<a class="bc-cat-view" href="' + productPageUrl(slug) + '">View Product</a>' +
      '<a class="bc-cat-reg" href="#">Add to Registry</a>';
    var varsRow = document.createElement('div');
    varsRow.className = 'bc-cat-vars';
    varsRow.setAttribute('aria-label', 'Variations');
    /* Scroll hint wrap (Mike Jan1: scroll for colors not
       showing): arrows + fades show only where more colors
       sit off-screen; arrow tap scrolls the tile row. */
    var varsWrap = document.createElement('div');
    varsWrap.className = 'bc-cat-vars-wrap';
    function varsArrow(cls, glyph, label, dir) {
      var a = document.createElement('button');
      a.type = 'button'; a.className = 'bc-cat-vars-arrow ' + cls;
      a.textContent = glyph; a.setAttribute('aria-label', label);
      a.tabIndex = -1; /* tiles stay the tab stops; focus scrolls */
      a.addEventListener('click', function (e) {
        e.preventDefault(); e.stopPropagation();
        varsRow.scrollBy({ left: dir * Math.max(120, varsRow.clientWidth * 0.8),
          behavior: 'smooth' });
      });
      return a;
    }
    varsWrap.appendChild(varsRow);
    varsWrap.appendChild(varsArrow('bc-cat-vars-prev', '\u2039', 'Scroll colors left', -1));
    varsWrap.appendChild(varsArrow('bc-cat-vars-next', '\u203a', 'Scroll colors right', 1));
    function updateScrollHint() {
      var st = scrollHintState(varsRow.scrollLeft, varsRow.scrollWidth,
        varsRow.clientWidth);
      varsWrap.classList.toggle('bc-can-left', st.canLeft);
      varsWrap.classList.toggle('bc-can-right', st.canRight);
    }
    varsRow.addEventListener('scroll', updateScrollHint, { passive: true });
    varsWrap.addEventListener('mouseenter', updateScrollHint);
    window.addEventListener('resize', updateScrollHint);
    /* Hidden (no blank gap) until resolver confirms 2+ variants. */
    var colorLine = document.createElement('div');
    colorLine.className = 'bc-cat-colorline';
    root.querySelectorAll('a[href]').forEach(function (a) {
      if (slugFromHref(a.href) === slug && (a.textContent || '').trim().length > 3 &&
          !a.querySelector('img')) a.classList.add('bc-cat-title');
    });
    root.appendChild(varsWrap);
    root.appendChild(colorLine);
    root.appendChild(box);
    root.dataset.bcCatButtons = slug;

    var reg = box.querySelector('.bc-cat-reg');
    var view = box.querySelector('.bc-cat-view');
    function paintView() {
      var v = selectedVariant || variantsBySlug[slug];
      view.href = v ? productPageUrl(slug) + '?id=' + encodeURIComponent(v.variantId)
        : productPageUrl(slug);
    }
    function knownVariantPrice(v) {
      var m = variantPriceCache[slug];
      return (v && m && m[String(v.variantId)]) || null;
    }
    function paintPrice(v) {
      var pr = knownVariantPrice(v);
      if (!pr) return;
      paintPriceValue(pr);
    }
    function paintPriceValue(pr) {
      /* Re-find price els at paint time: theme/DyApps may re-render
         the card and detach the els captured at enhance (Mike Jan1
         price not changing). Paint captured + live els. */
      var els = cardPriceEls.slice();
      root.querySelectorAll('.product-block-price .price-incl,.product-block-price .price-excl,.bc-cat-price').forEach(function (el) {
        if (els.indexOf(el) < 0 && !el.closest('.bc-cat-actions,.bc-cat-vars') &&
            !el.closest('del,s')) els.push(el);
      });
      els.forEach(function (el) { el.textContent = moneyFmt(pr); });
    }
    function fetchVariantPrices() {
      if (variantPriceCache[slug]) return Promise.resolve(variantPriceCache[slug]);
      if (!variantPricePromise[slug]) {
        var jsonUrl = (root.dataset && root.dataset.json) ||
          ('/' + slug + '.html?format=json');
        variantPricePromise[slug] = fetch(jsonUrl,
          { credentials: 'include', cache: 'no-store',
            headers: { Accept: 'application/json' } })
          .then(function (r) { return r.ok ? r.json() : null; })
          .then(function (d) {
            var m = variantPricesOf(d);
            if (Object.keys(m).length) variantPriceCache[slug] = m;
            else delete variantPricePromise[slug]; /* retry next tap */
            return m;
          }).catch(function () { delete variantPricePromise[slug]; return {}; });
      }
      return variantPricePromise[slug];
    }
    function paintRegistry() {
      var v = selectedVariant || variantsBySlug[slug];
      reg.href = registryUrl(p[0], knownVariantPrice(v) || p[1], variantImg(p, v),
        v ? productPageUrl(slug) + '?id=' + encodeURIComponent(v.variantId) : productPageUrl(slug),
        v ? v.label : '');
    }
    paintRegistry(); paintView();
    /* Add to Registry stays on the category page (Mike Jan1),
       exact variant only; unresolved color = pick-color toast,
       never guessed. Modifier-click keeps the registry link. */
    reg.addEventListener('click', function (e) {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button) return;
      e.preventDefault();
      if (reg.dataset.busy) return;
      resolveVariants([slug]).then(function () {
        var v = selectedVariant || variantsBySlug[slug];
        if (!v) {
          varsRow.style.outline = '3px solid #F18500';
          setTimeout(function () { varsRow.style.outline = ''; }, 4000);
          toastMsg('Pick a color first', productPageUrl(slug), 'View Product');
          return;
        }
        return fetchVariantPrices().then(function () {
          paintPrice(v);
          return addToRegistryStay(registryPayload(p[0],
            knownVariantPrice(v) || p[1], variantImg(p, v),
            productPageUrl(slug) + '?id=' + encodeURIComponent(v.variantId),
            v.label), reg);
        });
      }).catch(function () { toastMsg('Could not add to registry \u2014 tap again', reg.href, 'Open Registry'); });
    });

    var qty = { value: 1 }; /* qty removed Mike Dec31; always 1, cap still applies */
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
        if (cap === 0) { toast('Only 0 available — this item is out of stock'); return; }
        if (cap !== null && n > cap) {
          n = cap;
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

    function paintVariations() {
      var vars = allVariantsBySlug[slug] || [];
      paintRegistry(); paintView();
      if (vars.length < 2) {
        /* Mike Dec31: variation image must show even on a
           single-variant card (Sasha rain cover). One tile with
           the product's own picture; exact variant if known. */
        varsRow.innerHTML = '';
        varsRow.classList.add('bc-show');
        var onlyV = vars[0] || null;
        if (onlyV) selectedVariant = onlyV;
        var only = onlyV ? cleanColor(onlyV.label) : '';
        colorLine.innerHTML = only ? 'Color: <b></b>' : '';
        if (only) colorLine.querySelector('b').textContent = only;
        var b1 = document.createElement('button');
        b1.type = 'button'; b1.className = 'bc-cat-varthumb bc-active';
        b1.setAttribute('aria-label', (only || p[0]) + ' — selected variation');
        if (only) b1.title = only;
        var t1 = document.createElement('img');
        t1.alt = only || p[0]; t1.loading = 'lazy';
        t1.src = variantImg(p, onlyV);
        b1.appendChild(t1);
        varsRow.appendChild(b1);
        paintRegistry(); paintView();
        requestAnimationFrame(updateScrollHint);
        return;
      }
      var origSrc = img ? (img.currentSrc || img.src) : '';
      var origSrcset = img ? img.getAttribute('srcset') : null;
      function showPhoto(v) {
        var label = cleanColor(v.label);
        colorLine.innerHTML = label ? 'Color: <b></b>' : '';
        if (label) colorLine.querySelector('b').textContent = label;
        if (!img) return;
        if (!v.imageId) { /* no photo: never show a wrong color */
          if (origSrc) { img.src = origSrc; if (origSrcset) img.setAttribute('srcset', origSrcset); }
          return;
        }
        if (origSrcset) img.removeAttribute('srcset');
        img.src = variantImg(p, v);
      }
      var hoverVariant = null;
      /* Hover/focus previews photo AND exact price (Mike Jan1:
         hovering variation price not changing); leaving restores
         the selected color's photo + price (listing price when
         nothing is selected). Hover never selects/cart/registry. */
      function previewVariant(v) {
        hoverVariant = v;
        showPhoto(v);
        if (knownVariantPrice(v)) paintPrice(v);
        else fetchVariantPrices().then(function () {
          if (hoverVariant === v) paintPrice(v);
        });
      }
      function restorePhoto() {
        hoverVariant = null;
        if (selectedVariant) {
          showPhoto(selectedVariant);
          if (knownVariantPrice(selectedVariant)) paintPrice(selectedVariant);
          else fetchVariantPrices().then(function () {
            if (!hoverVariant) paintPrice(selectedVariant);
          });
          return;
        }
        if (img && origSrc) {
          img.src = origSrc;
          if (origSrcset) img.setAttribute('srcset', origSrcset);
        }
        colorLine.innerHTML = '';
        if (Number(p[1]) > 0) paintPriceValue(p[1]);
      }
      function choose(v, btn, fromUser) {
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
        paintRegistry(); paintView();
        /* Price follows the tapped color exactly (Mike Jan1). */
        if (knownVariantPrice(v)) paintPrice(v);
        else if (fromUser) fetchVariantPrices().then(function () {
          if (selectedVariant === v) { paintPrice(v); paintRegistry(); }
        });
      }
      varsRow.innerHTML = '';
      varsRow.classList.add('bc-show');
      vars.forEach(function (v) {
        var label = cleanColor(v.label);
        var b = document.createElement('button');
        b.type = 'button'; b.className = 'bc-cat-varthumb';
        if (label) b.title = label;
        b.setAttribute('aria-label', (label || 'Variation') + ' — tap to select this color');
        if (v.imageId) {
          var t = document.createElement('img');
          t.alt = label || ''; t.loading = 'lazy'; t.src = variantImg(p, v);
          b.appendChild(t);
        } else {
          b.classList.add('bc-nophoto');
          var nm = document.createElement('span');
          nm.textContent = label || 'Color';
          b.appendChild(nm);
        }
        b.addEventListener('mouseenter', function () { previewVariant(v); });
        b.addEventListener('focus', function () { previewVariant(v); });
        b.addEventListener('mouseleave', restorePhoto);
        b.addEventListener('blur', restorePhoto);
        b.addEventListener('click', function (e) {
          e.preventDefault(); e.stopPropagation(); choose(v, b, true);
        });
        varsRow.appendChild(b);
      });
      requestAnimationFrame(updateScrollHint);
      setTimeout(updateScrollHint, 350); /* after layout/fonts settle */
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
  /* Audit each enhanced card: keep the FIRST of each injected
     piece OWNED by that card (closest marked root === card), so
     a nested different-product card keeps its own buttons.
     o BUG (Jan1, recliners 12 cards -> only Willa kept buttons):
     an extra pass keyed seen[card] with a DOM element; every
     element stringifies to the same object key, so cards 2-12
     were deleted as 'duplicates'. No cross-card pass at all. */
  function dedupeCards() {
    document.querySelectorAll('[data-bc-cat-buttons]').forEach(function (root) {
      ['.bc-cat-actions', '.bc-cat-vars-wrap', '.bc-cat-vars', '.bc-cat-colorline',
       '.bc-cat-brandlogo', '.bc-cat-heart', '.bc-cat-zoom'].forEach(function (sel) {
        var kept = 0;
        root.querySelectorAll(sel).forEach(function (el) {
          var owner = el.closest && el.closest('[data-bc-cat-buttons]');
          if (owner && owner !== root) return; /* nested other card */
          if (kept++) el.remove();
        });
      });
    });
  }
  function scan() {
    if (!bySlug) return;
    css();
    dedupeCards();
    var anchors = listingAnchors();
    for (var i = 0; i < anchors.length; i++) {
      var root = null;
      try {
        if (inExcludedZone(anchors[i])) continue;
        var slug = slugFromHref(anchors[i].href);
        if (!slug || !bySlug[slug]) continue;
        var root = cardRoot(anchors[i], slug);
        if (!root || root.dataset.bcCatButtons) continue;
        enhance(root, slug);
      } catch (e) {
        /* Marked-at-start must not blank a card forever: allow
           up to 3 retries on later scans if no buttons landed. */
        try {
          if (root && !root.querySelector('.bc-cat-actions')) {
            var tries = (parseInt(root.dataset.bcCatTries, 10) || 0) + 1;
            root.dataset.bcCatTries = String(tries);
            if (tries < 3) delete root.dataset.bcCatButtons;
          }
        } catch (e2) {}
      }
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
