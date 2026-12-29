'use strict';
/* Steam Transfer opening animation; app.js decides when it runs and what happens after it. */
/* playSteamTransferIntro(root, options)
   root     the .st-splash element (or any ancestor of .st-logo)
   options  { onDone: fn, at: ms (freeze at a time, for stills), reduced: bool }
   returns  a Promise that resolves when the intro has finished (about 1.95 s).
   Timeline (ms): 0-420 the shelf draws out from its middle; 160-840 three games drop onto it one
   after the other, each settling with a small bounce; 620-1120 a light runs along the shelf, left
   to right, like a transfer; 860-1300 as the light arrives the last game tips out of the row and
   rocks to rest; 1050-1650 the symbol glides left; 1200-1930 letters rise in one by one. */
function playSteamTransferIntro(root, options) {
  options = options || {};
  var reduced = options.reduced != null ? options.reduced
    : window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var q = function (s) { return root.querySelector(s); };
  var lockup = q('.st-lockup'), shelf = q('.st-shelf'), tip = q('.st-spine--tip');
  var spines = [q('.st-spine--a'), q('.st-spine--b')];
  var trace = q('.st-trace'), glyphs = root.querySelectorAll('.st-glyph');

  root.getAnimations({ subtree: true }).forEach(function (a) { a.cancel(); });
  if (reduced) { return Promise.resolve().then(function () { if (options.onDone) options.onDone(); }); }

  var SHIFT = 429.21;                          /* symbol-centred start, in logo units */
  var OUT = 'cubic-bezier(.22,1,.36,1)', INOUT = 'cubic-bezier(.65,0,.35,1)';
  var list = [];
  function go(el, frames, o) {                      /* o.ease applies to every keyframe segment unless it sets its own */
    var ease = o.ease || 'linear';
    frames.forEach(function (f) { if (!f.easing) f.easing = ease; });
    var a = el.animate(frames, { fill: 'both', easing: 'linear', duration: o.duration, delay: o.delay || 0 });
    list.push(a); return a;
  }
  var len = trace.getTotalLength();
  trace.style.strokeDasharray = len + ' ' + len;

  /* start with the symbol centred, glide it to its place beside the wordmark */
  go(lockup, [{ transform: 'translateX(' + SHIFT + 'px)', easing: 'linear' },
              { transform: 'translateX(' + SHIFT + 'px)', offset: 1050 / 1650 },
              { transform: 'translateX(0)' }], { duration: 1650, ease: INOUT });
  /* the shelf draws out from its middle */
  go(shelf, [{ transform: 'scaleX(0)', opacity: 0 }, { transform: 'scaleX(1)', opacity: 1 }], { duration: 420, ease: OUT });
  /* the games drop onto the shelf one after the other and settle with a small squash */
  spines.forEach(function (s, i) {
    go(s, [{ transform: 'translateY(-90px) scaleY(1)', opacity: 0 },
           { transform: 'translateY(0) scaleY(.94)', opacity: 1, offset: .62 },
           { transform: 'translateY(0) scaleY(1)', opacity: 1 }], { duration: 440, delay: 160 + i * 120, ease: OUT });
  });
  /* the last one lands upright beside them, then tips out of the row as the light arrives and rocks to rest */
  go(tip, [{ transform: 'translateY(-90px) rotate(0deg)', opacity: 0, easing: OUT },
           { transform: 'translateY(0) rotate(0deg)', opacity: 1, offset: 440 / 900, easing: 'linear' },
           { transform: 'translateY(0) rotate(0deg)', opacity: 1, offset: 460 / 900, easing: 'cubic-bezier(.5,0,.6,1)' },
           { transform: 'translateY(0) rotate(20deg)', opacity: 1, offset: 680 / 900, easing: INOUT },
           { transform: 'translateY(0) rotate(13.5deg)', opacity: 1, offset: 800 / 900, easing: INOUT },
           { transform: 'translateY(0) rotate(15deg)', opacity: 1 }], { duration: 900, delay: 400 });
  /* the shelf dims while the light runs along it, then comes back */
  go(shelf, [{ filter: 'brightness(1)' }, { filter: 'brightness(.32)', offset: .25 }, { filter: 'brightness(.32)', offset: .7 },
             { filter: 'brightness(1)' }], { duration: 620, delay: 580, ease: INOUT });
  /* the light: a transfer running along the shelf */
  go(trace, [{ strokeDashoffset: len, opacity: 1 }, { strokeDashoffset: 0, opacity: 1, offset: .62 },
             { strokeDashoffset: 0, opacity: 0 }], { duration: 500, delay: 620, ease: INOUT });
  /* wordmark letters */
  glyphs.forEach(function (g, i) {
    go(g, [{ opacity: 0, transform: 'translateY(14px)' }, { opacity: 1, transform: 'translateY(0)' }],
       { duration: 380, delay: 1200 + i * 28, ease: OUT });
  });

  if (options.at != null) { list.forEach(function (a) { a.pause(); a.currentTime = options.at; }); return Promise.resolve(); }
  return Promise.all(list.map(function (a) { return a.finished; })).then(function () {
    if (options.onDone) options.onDone();
  });
}
