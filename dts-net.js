// Injected into the DTS pages (world: MAIN). Tracks the page's own AJAX calls so the fill can
// continue as soon as the site has answered, instead of pausing for a fixed time.
(() => {
  if (window.__dtsNet) return;
  let open = 0;
  let last = Date.now(); // when a call last started or finished
  const net = { started: 0 };
  const begin = () => {
    open++;
    net.started++;
    last = Date.now();
  };
  const end = () => {
    open--;
    last = Date.now();
  };

  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    begin();
    this.addEventListener("loadend", end, { once: true });
    try {
      return send.apply(this, args);
    } catch (e) {
      end();
      throw e;
    }
  };
  const realFetch = window.fetch;
  window.fetch = function (...args) {
    begin();
    const p = realFetch.apply(this, args);
    p.then(end, end);
    return p;
  };

  // jQuery.active also covers calls that began before this file was injected
  net.busy = () => open > 0 || (window.jQuery?.active || 0) > 0;

  // Resolves once at least minMs passed and nothing has been loading for quietMs.
  net.settle = async (minMs = 250, quietMs = 250, maxMs = 10000) => {
    const start = Date.now();
    for (;;) {
      await new Promise((r) => setTimeout(r, 50));
      const now = Date.now();
      if (net.busy()) last = now;
      if (now - start >= maxMs) return false;
      if (now - start >= minMs && now - last >= quietMs) return true;
    }
  };
  window.__dtsNet = net;
})();
