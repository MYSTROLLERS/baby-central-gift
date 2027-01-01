/* Baby Central kiosk idle-return — Jan 1, 2027 (Mike approved).
   Active ONLY with ?kiosk=dell|juna (saved to sessionStorage).
   180s inactivity -> back to that kiosk's Shop by Brand home.
   Normal customers: no param + no session flag = no-op. */
(function(){try{
if(window.__bcKioskIdle)return;window.__bcKioskIdle=true;
var HOMES={dell:'https://gift.mystrollers.com/dell-blue.html',
           juna:'https://mystrollers.github.io/baby-central-kiosk/brands.html'};
var m=/[?&]kiosk=(dell|juna)\b/.exec(location.search),mode=m?m[1]:null;
try{
  if(mode)sessionStorage.setItem('bc-kiosk',mode);
  else mode=sessionStorage.getItem('bc-kiosk');
}catch(e){}
if(!mode||!HOMES[mode])return;
var HOME=HOMES[mode];
/* Already home: don't loop-reload the home screen itself. */
if(location.href.split(/[?#]/)[0]===HOME)return;
var IDLE_MS=180000,timer=null,lastPing=0;
function go(){try{location.replace(HOME);}catch(e){location.href=HOME;}}
/* v4 Jan 1 2027: heartbeat real activity to the kiosk home tab (opener)
   so its backstop deadline resets only while the customer is active.
   No periodic ping: if this page's timer is throttled/frozen, the
   parent still returns home 180s after the last real activity. */
function ping(){var n=Date.now();if(n-lastPing<3000)return;lastPing=n;
  try{if(window.opener)window.opener.postMessage({bcKiosk:'activity'},'*');}catch(e){}}
function reset(){clearTimeout(timer);timer=setTimeout(go,IDLE_MS);ping();}
/* scroll/mousemove removed v4: programmatic scroll/carousels on www
   reset the timer forever with nobody touching the screen. Touch
   scrolling still fires touchstart; mouse browsing fires click/wheel. */
['touchstart','touchend','pointerdown','click','keydown','wheel']
 .forEach(function(ev){document.addEventListener(ev,reset,{passive:true,capture:true});});
document.addEventListener('visibilitychange',function(){if(!document.hidden)reset();});
/* Keep kiosk mode across internal navigation (sessionStorage is
   per-origin, so the param must ride along to the next subdomain). */
document.addEventListener('click',function(e){
  var a=e.target&&e.target.closest?e.target.closest('a[href]'):null;if(!a)return;
  var u;try{u=new URL(a.href);}catch(err){return;}
  if(!/(^|\.)mystrollers\.com$/.test(u.hostname))return;
  if(u.searchParams.get('kiosk')!==mode){u.searchParams.set('kiosk',mode);a.href=u.href;}
},true);
reset();
}catch(e){}})();
