'use strict';
/* Steam Transfer opening animation. The function below is lifted unchanged from design/logo/intro.html
   (the approved version); app.js decides when it runs and what happens after it. */
/* playSteamTransferIntro(root, options)
   root     the .st-splash element (or any ancestor of .st-logo)
   options  { onDone: fn, at: ms (freeze at a time, for stills), reduced: bool }
   returns  a Promise that resolves when the intro has finished (about 1.95 s).
   Timeline (ms): 0-650 halves slide in from opposite corners and lock; 520-1150 a light
   traces the hidden S through both halves and across the gap while the halves dim; 1100-1400
   trace fades and halves come back; 1050-1650 the symbol glides left; 1200-1930 letters rise
   in one by one. */
function playSteamTransferIntro(root, options) {
  options = options || {};
  var reduced = options.reduced != null ? options.reduced
    : window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  var q = function (s) { return root.querySelector(s); };
  var lockup = q('.st-lockup'), top = q('.st-half--top'), bottom = q('.st-half--bottom');
  var trace = q('.st-trace'), glyphs = root.querySelectorAll('.st-glyph');

  root.getAnimations({ subtree: true }).forEach(function (a) { a.cancel(); });
  if (reduced) { return Promise.resolve().then(function () { if (options.onDone) options.onDone(); }); }

  var SHIFT = 431.99;                          /* symbol-centred start, in logo units */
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
  /* the halves slide in across the cut and settle with a tiny overshoot */
  go(top, [{ transform: 'translate(-130px,-130px)', opacity: 0 }, { transform: 'translate(3px,3px)', opacity: 1, offset: .78 },
           { transform: 'translate(0,0)', opacity: 1 }], { duration: 650, ease: OUT });
  go(bottom, [{ transform: 'translate(130px,130px)', opacity: 0 }, { transform: 'translate(-3px,-3px)', opacity: 1, offset: .78 },
              { transform: 'translate(0,0)', opacity: 1 }], { duration: 650, ease: OUT });
  /* halves dim while the S is drawn, then come back */
  [top, bottom].forEach(function (h) {
    go(h, [{ filter: 'brightness(1)' }, { filter: 'brightness(.28)', offset: .22 }, { filter: 'brightness(.28)', offset: .62 },
           { filter: 'brightness(1)' }], { duration: 880, delay: 560, ease: INOUT });
  });
  /* the light tracing the S */
  go(trace, [{ strokeDashoffset: len, opacity: 1 }, { strokeDashoffset: 0, opacity: 1, offset: .7 },
             { strokeDashoffset: 0, opacity: 0 }], { duration: 860, delay: 540, ease: INOUT });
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
