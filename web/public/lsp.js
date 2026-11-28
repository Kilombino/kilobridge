'use strict';
// Second tab: buy an inbound channel from the operator's node (a kilo-lsp server behind
// /api/lsp/). Pick a capacity, say where your node is, public or private, and how to pay the
// fee: a Lightning hold invoice (collected only once the channel's funding is out; otherwise it
// goes back by itself) or, when the LSP offers it, on-chain to a fresh address (exact amount,
// a refund address in case anything goes wrong, opened after the confirmations).
(() => {
  const T = {
    en: {
      lead: (n) => `Get inbound liquidity: ${n} opens a channel from its node to yours so you can receive. You only pay a fee; the capacity is ours.`,
      feeL: 'Fee', fee: (f) => `${f} {OWN} per million`, availL: 'Available now', availNone: 'none right now', daysL: 'Kept open at least', days: (d) => `${d} days`,
      step1: 'Your channel', step2: 'Pay', step3: 'Opening',
      pkgT: 'Choose your capacity', million: (m) => `${m} million {OWN}`, mShort: (m) => `${m}M`, unit: '{OWN} of inbound capacity',
      feeOf: (f) => `fee ${f} {OWN}`, best: 'Best value', wumbo: 'needs wumbo',
      desc: { 1: 'To start: small payments and zaps.', 5: 'Everyday use: frequent payments.', 10: 'Shops and regular income.', 25: 'High volume.', 50: 'The largest channel we open.' },
      otherT: 'Other amount', otherD: (min, max) => `Any whole million from ${min} to ${max}.`, otherPh: 'millions',
      optT: 'Make it yours',
      pubkeyL: 'Your node (pubkey@host:port)', pubkeyNote: 'Its public key, @, and the address it listens on: an .onion works. Our node connects to it before anything is charged.',
      publicL: 'Public channel (announced to the network)',
      publicNote: 'Public: announced in the network graph, so anyone can route to your node through it. Private: not announced; your node receives through route hints in its invoices. Either way the funding transaction is on-chain: "private" does not hide it.',
      methodL: 'Pay the fee with',
      mLnT: 'Lightning', mLnD: 'Held until the channel opens; if it can\'t, it comes back by itself.',
      mChT: 'On-chain', mChD: (c, w) => `Exact amount within ${w} min; opens after ${c} confirmations.`, mChOff: 'Not available right now.',
      refundL: 'Refund address (on-chain)', refundNote: 'A Bitcoin BLAKE2b address of yours (bc1…, 1… or 3…), used only if a payment has to be returned. Never enter a seed phrase or private key.',
      sumT: 'Your channel', capL: 'Capacity', visL: 'Visibility', pub: 'Public', priv: 'Private', daysSumL: 'Minimum term', feeSumL: 'Fee', methodSumL: 'Payment', totL: 'You pay',
      sumNote: 'Only the fee: the channel\'s capacity is put by our node. A preview: nothing is reserved until you request it.',
      prep: 'Request the channel', copied: 'Copied ✓',
      payNowL: 'Pay', invLeftL: 'Invoice valid for', copyInv: 'Copy invoice', openInv: 'Open in wallet',
      holdNote: 'Pay it from any {COIN} Lightning wallet. Your node is already connected and the channel was checked; the payment is held and only collected once the channel is opening, otherwise it goes back to you.',
      chainWarn: 'Send only {COIN} on Bitcoin BLAKE2b, never coins of the {SHA} chain: they would be lost.',
      chainPayL: 'Send exactly', chainCoin: (x) => `= ${x} {COIN}, in one payment`, chainLeftL: 'Time left to send it', addrL: 'To this address (new, only for this order)',
      copyAddr: 'Copy address', copyAmt: 'Copy amount',
      confText: (n, need) => `${n} of ${need} confirmations`,
      chainNote: (c) => `Send it in one transaction, exactly that amount, before the time runs out. Once it has ${c} confirmations our node opens the channel. A different amount, a late payment or more than one payment is not handled automatically: the operator reviews it by hand, and any refund goes to your refund address.`,
      orderRef: (id) => `Order ${id}`,
      st: { waiting_payment: 'Waiting for your payment…', paid: 'Payment received: opening the channel…', opening: 'The channel is opening: waiting for confirmations.' },
      stChain: { waiting_payment: 'Waiting for your payment (it shows up from the mempool)…', confirming: 'Payment received: waiting for confirmations…' },
      openT: 'Channel opening ✓', openText: (s, tx, pub) => `A ${pub ? 'public' : 'private'} channel of ${s} {OWN} to your node is on its way. Funding transaction: ${tx}`,
      activeT: 'Channel open ✓', activeText: (s) => `Your node now has a channel of ${s} {OWN} from ours, ready to receive.`,
      failedT: 'Not opened', failedText: (r) => `The channel couldn't be opened${r ? ` (${r})` : ''}. Your payment has been returned.`,
      expiredT: 'Expired', expiredText: 'The invoice was not paid in time. Nothing was charged.',
      expiredChainText: 'No payment arrived in time. If you sent it late, the operator will see it and review it by hand; nothing happens automatically.',
      operatorT: 'Under review', operatorText: (r) => `Something about this payment needs a person${r ? ` (${r})` : ''}. Nothing was done automatically: the operator will review it by hand, and any refund goes to your refund address. Keep your order number.`,
      again: 'Request another channel',
      howT: 'How it works',
      how1: 'Choose the capacity, write your node as pubkey@host:port and choose public or private.',
      how2: 'Our node connects to yours and checks it can open the channel: liquidity, limits and that your node answers.',
      how3: 'Pay the fee: with Lightning (held, not collected yet) or on-chain (exact amount to a new address).',
      how4: 'The channel opens from our node to yours. With Lightning the fee is collected only then; if it can\'t open, the payment comes back.',
      rules: (min, max, d) => `Channels from ${min} to ${max} million, in whole millions; one request per node at a time. Opened with confirmed coins only; kept at least ${d} days.`,
      termsT: 'Before you order',
      terms: (d, c, w) => [
        ['Capacity is not a balance', 'The capacity is inbound liquidity: room to receive up to that amount over the channel. Those coins are ours; you don\'t receive them and can\'t spend them.'],
        [`${d}-day minimum`, `We keep the channel open at least ${d} days. After that we may close it, for example if it isn't used; whatever is on your side then goes back to your node on-chain.`],
        ['Payment, expiry and refunds', `Lightning: a hold invoice valid a few minutes; it is only collected once the funding transaction is out, otherwise it is cancelled and comes back by itself (no refund address needed). On-chain: the exact fee, in one payment, within ${w} minutes; the channel opens after ${c} confirmations. Anything else (another amount, late, twice) waits for the operator, who reviews it by hand; refunds go to your refund address.`],
        ['Compatible nodes', 'A Lightning node on Bitcoin BLAKE2b (Lightning Fork or compatible, with the option_blake2b feature); a node of the {SHA} chain can\'t connect. It must be reachable (public IP or .onion) and accept the channel: above 16,777,215 {OWN} it needs large channels (wumbo) enabled.'],
        ['Experimental software', 'This is new software on a young chain. It is tested, but use amounts you can afford to have stuck for a while if something goes wrong.'],
        ['Privacy', 'We keep your node\'s key and address, the amounts and the order\'s status; your IP only while the order waits for payment. On-chain we also keep the refund address with the order (30 days). Payments and channel fundings are public on the chain.'],
      ],
      e: {
        pubkey: 'Write it as pubkey@host:port: the public key (66 hex characters, 02… or 03…), @, and the address your node listens on.',
        refund: 'Write a refund address: a Bitcoin BLAKE2b mainnet address starting with bc1, 1 or 3.',
        size: (min, max) => `Choose a whole number of millions from ${min} to ${max}.`,
        limit: 'Too many requests. Wait a few minutes and try again.', unavailable: 'The service is not available right now. Try again later.',
        network: 'Can’t reach the server. Check your connection.', bad_hold: 'The fee invoice didn’t check out, so it isn’t shown. Try again.',
        bad_onchain: 'The payment details didn’t check out, so they aren’t shown. Try again.',
      },
      lsp: [
        ['could not connect to your node', 'Our node could not connect to yours at that address. Check that it is online and reachable there (an .onion address works if your node uses Tor).'],
        ['that address is not a public one', 'That address is a private one: give the public address or the .onion of your node.'],
        ['that address does not resolve', 'That address does not resolve.'],
        ['you already have a request waiting', 'You already have a request waiting for payment: pay it or wait for it to expire.'],
        ['you already have an on-chain payment waiting', 'You already have an on-chain payment waiting: pay it or wait for it to expire.'],
        ['too many on-chain payments waiting', 'Too many on-chain payments are waiting right now: pay with Lightning or try again later.'],
        ['on-chain payment is not available', 'On-chain payment is not available right now: pay with Lightning.'],
        ['the refund address is not a valid', 'That refund address is not valid: it must be a mainnet address starting with bc1, 1 or 3.'],
      ],
    },
    es: {
      lead: (n) => `Consigue liquidez de entrada: ${n} abre un canal desde su nodo hasta el tuyo para que puedas recibir. Solo pagas una comisión; la capacidad la ponemos nosotros.`,
      feeL: 'Comisión', fee: (f) => `${f} {OWN} por millón`, availL: 'Disponible ahora', availNone: 'nada ahora mismo', daysL: 'Abierto como mínimo', days: (d) => `${d} días`,
      step1: 'Tu canal', step2: 'Pago', step3: 'Apertura',
      pkgT: 'Elige la capacidad', million: (m) => `${m} ${m === 1 ? 'millón' : 'millones'} de {OWN}`, mShort: (m) => `${m} M`, unit: '{OWN} de capacidad de entrada',
      feeOf: (f) => `comisión ${f} {OWN}`, best: 'Más elegido', wumbo: 'necesita wumbo',
      desc: { 1: 'Para empezar: pagos pequeños y zaps.', 5: 'Uso diario: cobros frecuentes.', 10: 'Comercios y cobros habituales.', 25: 'Mucho volumen.', 50: 'El canal más grande que abrimos.' },
      otherT: 'Otra cantidad', otherD: (min, max) => `Cualquier millón entero de ${min} a ${max}.`, otherPh: 'millones',
      optT: 'Ajusta tu canal',
      pubkeyL: 'Tu nodo (pubkey@host:puerto)', pubkeyNote: 'Su clave pública, @, y la dirección donde escucha: vale una .onion. Nuestro nodo se conecta a él antes de cobrar nada.',
      publicL: 'Canal público (anunciado en la red)',
      publicNote: 'Público: se anuncia en el grafo de la red y cualquiera puede enrutar hacia tu nodo por él. Privado: no se anuncia; tu nodo recibe mediante pistas de ruta en sus facturas. En los dos casos la transacción de apertura está en la cadena: "privado" no la oculta.',
      methodL: 'Paga la comisión con',
      mLnT: 'Lightning', mLnD: 'Retenida hasta que se abre el canal; si no se puede, vuelve sola.',
      mChT: 'On-chain', mChD: (c, w) => `Importe exacto en ${w} min; se abre tras ${c} confirmaciones.`, mChOff: 'No disponible ahora mismo.',
      refundL: 'Dirección de reembolso (on-chain)', refundNote: 'Una dirección tuya de Bitcoin BLAKE2b (bc1…, 1… o 3…), solo por si hubiera que devolver un pago. Nunca escribas una frase semilla ni una clave privada.',
      sumT: 'Tu canal', capL: 'Capacidad', visL: 'Visibilidad', pub: 'Público', priv: 'Privado', daysSumL: 'Plazo mínimo', feeSumL: 'Comisión', methodSumL: 'Pago', totL: 'Pagas',
      sumNote: 'Solo la comisión: la capacidad del canal la pone nuestro nodo. Es una vista previa: no se reserva nada hasta que lo pides.',
      prep: 'Pedir el canal', copied: 'Copiado ✓',
      payNowL: 'Paga', invLeftL: 'Factura válida durante', copyInv: 'Copiar factura', openInv: 'Abrir en la wallet',
      holdNote: 'Págala desde cualquier wallet Lightning de {COIN}. Tu nodo ya está conectado y el canal comprobado; el pago queda retenido y solo se cobra cuando el canal se está abriendo; si no, vuelve a ti.',
      chainWarn: 'Envía solo {COIN} de Bitcoin BLAKE2b, nunca monedas de la cadena {SHA}: se perderían.',
      chainPayL: 'Envía exactamente', chainCoin: (x) => `= ${x} {COIN}, en un solo pago`, chainLeftL: 'Tiempo para enviarlo', addrL: 'A esta dirección (nueva, solo para este pedido)',
      copyAddr: 'Copiar dirección', copyAmt: 'Copiar importe',
      confText: (n, need) => `${n} de ${need} confirmaciones`,
      chainNote: (c) => `Envíalo en una sola transacción, exactamente ese importe, antes de que acabe el tiempo. Cuando tenga ${c} confirmaciones, nuestro nodo abre el canal. Otro importe, un pago tarde o más de un pago no se tratan automáticamente: el operador los revisa a mano y cualquier devolución va a tu dirección de reembolso.`,
      orderRef: (id) => `Pedido ${id}`,
      st: { waiting_payment: 'Esperando tu pago…', paid: 'Pago recibido: abriendo el canal…', opening: 'El canal se está abriendo: esperando confirmaciones.' },
      stChain: { waiting_payment: 'Esperando tu pago (se ve ya desde la mempool)…', confirming: 'Pago recibido: esperando confirmaciones…' },
      openT: 'Canal en camino ✓', openText: (s, tx, pub) => `Un canal ${pub ? 'público' : 'privado'} de ${s} {OWN} hacia tu nodo se está abriendo. Transacción de apertura: ${tx}`,
      activeT: 'Canal abierto ✓', activeText: (s) => `Tu nodo ya tiene un canal de ${s} {OWN} desde el nuestro, listo para recibir.`,
      failedT: 'No se ha abierto', failedText: (r) => `No se pudo abrir el canal${r ? ` (${r})` : ''}. Tu pago se ha devuelto.`,
      expiredT: 'Caducada', expiredText: 'La factura no se pagó a tiempo. No se ha cobrado nada.',
      expiredChainText: 'No llegó ningún pago a tiempo. Si lo enviaste tarde, el operador lo verá y lo revisará a mano; no pasa nada automáticamente.',
      operatorT: 'En revisión', operatorText: (r) => `Algo de este pago necesita a una persona${r ? ` (${r})` : ''}. No se ha hecho nada automático: el operador lo revisará a mano y cualquier devolución irá a tu dirección de reembolso. Guarda tu número de pedido.`,
      again: 'Pedir otro canal',
      howT: 'Cómo funciona',
      how1: 'Elige la capacidad, pon tu nodo como pubkey@host:puerto y elige público o privado.',
      how2: 'Nuestro nodo se conecta al tuyo y comprueba que puede abrir el canal: liquidez, límites y que tu nodo responde.',
      how3: 'Paga la comisión: por Lightning (retenida, todavía sin cobrar) u on-chain (importe exacto a una dirección nueva).',
      how4: 'El canal se abre desde nuestro nodo hasta el tuyo. Por Lightning la comisión se cobra solo entonces; si no se puede abrir, el pago vuelve.',
      rules: (min, max, d) => `Canales de ${min} a ${max} millones, en millones enteros; una petición por nodo a la vez. Se abre solo con monedas confirmadas y se mantiene al menos ${d} días.`,
      termsT: 'Antes de pedir',
      terms: (d, c, w) => [
        ['La capacidad no es saldo', 'La capacidad es liquidez de entrada: margen para recibir hasta esa cantidad por el canal. Esas monedas son nuestras; no te llegan ni puedes gastarlas.'],
        [`Mínimo ${d} días`, `Mantenemos el canal abierto al menos ${d} días. Después podemos cerrarlo, por ejemplo si no se usa; lo que haya en tu lado vuelve entonces a tu nodo on-chain.`],
        ['Pago, caducidad y devoluciones', `Lightning: factura retenida válida unos minutos; solo se cobra cuando sale la transacción de apertura; si no, se cancela y vuelve sola (no hace falta dirección de reembolso). On-chain: la comisión exacta, en un solo pago, en ${w} minutos; el canal se abre tras ${c} confirmaciones. Cualquier otra cosa (otro importe, tarde, dos veces) espera al operador, que lo revisa a mano; las devoluciones van a tu dirección de reembolso.`],
        ['Nodos compatibles', 'Un nodo Lightning de Bitcoin BLAKE2b (Lightning Fork o compatible, con la característica option_blake2b); un nodo de la cadena {SHA} no puede conectar. Tiene que ser accesible (IP pública o .onion) y aceptar el canal: por encima de 16.777.215 {OWN} necesita canales grandes (wumbo) activados.'],
        ['Software experimental', 'Es software nuevo sobre una cadena joven. Está probado, pero usa cantidades que puedas permitirte tener bloqueadas un tiempo si algo falla.'],
        ['Privacidad', 'Guardamos la clave y la dirección de tu nodo, los importes y el estado del pedido; tu IP solo mientras el pedido espera el pago. On-chain guardamos también la dirección de reembolso con el pedido (30 días). Los pagos y las aperturas de canal son públicos en la cadena.'],
      ],
      e: {
        pubkey: 'Escríbelo como pubkey@host:puerto: la clave pública (66 caracteres hexadecimales, 02… o 03…), @, y la dirección donde escucha tu nodo.',
        refund: 'Escribe una dirección de reembolso: una dirección de Bitcoin BLAKE2b (mainnet) que empiece por bc1, 1 o 3.',
        size: (min, max) => `Elige un número entero de millones de ${min} a ${max}.`,
        limit: 'Demasiadas peticiones. Espera unos minutos y vuelve a probar.', unavailable: 'El servicio no está disponible ahora. Prueba más tarde.',
        network: 'No se puede contactar con el servidor. Revisa tu conexión.', bad_hold: 'La factura de la comisión no cuadraba y no se muestra. Prueba otra vez.',
        bad_onchain: 'Los datos del pago no cuadraban y no se muestran. Prueba otra vez.',
      },
      // The service answers in English; these are its messages, by how they start.
      lsp: [
        ['the signature is not from that node', 'La firma no es de ese nodo: fírmalo con el nodo de esa clave pública.'],
        ['the request is too old', 'La petición ha caducado o el reloj del equipo va mal. Prepárala otra vez.'],
        ['this request was already used', 'Esa petición ya se usó. Prepara una nueva.'],
        ['your node already has a request in progress', 'Tu nodo ya tiene una petición en curso.'],
        ['busy with other requests', 'Hay otras peticiones en curso. Prueba en unos minutos.'],
        ['your node is not connected to ours', 'Tu nodo no está conectado al nuestro: ejecuta el paso 1, espera unos segundos y vuelve a probar.'],
        ['we already have', 'Ya tenemos con tu nodo el máximo de canales permitido.'],
        ['not enough confirmed liquidity', 'Ahora no hay liquidez confirmada suficiente: prueba un canal más pequeño o después del próximo bloque.'],
        ['sats must be whole millions', 'El tamaño tiene que ser de millones enteros.'],
        ['your node went offline', 'Tu nodo se desconectó antes de abrir el canal.'],
        ['could not connect to your node', 'Nuestro nodo no ha podido conectarse al tuyo en esa dirección. Comprueba que está encendido y accesible ahí (si tu nodo usa Tor, vale la .onion).'],
        ['that address is not a public one', 'Esa dirección es privada: pon la dirección pública o la .onion de tu nodo.'],
        ['that address does not resolve', 'Esa dirección no existe.'],
        ['you already have a request waiting', 'Ya tienes una petición esperando el pago: págala o espera a que caduque.'],
        ['you already have an on-chain payment waiting', 'Ya tienes un pago on-chain pendiente: págalo o espera a que caduque.'],
        ['too many on-chain payments waiting', 'Ahora hay demasiados pagos on-chain pendientes: paga por Lightning o prueba más tarde.'],
        ['on-chain payment is not available', 'El pago on-chain no está disponible ahora: paga por Lightning.'],
        ['the refund address is not a valid', 'Esa dirección de reembolso no vale: tiene que ser de mainnet y empezar por bc1, 1 o 3.'],
        ['an on-chain payment needs a refund address', 'El pago on-chain necesita una dirección de reembolso.'],
      ],
    },
  };
  const PACKAGES = [1, 5, 10, 25, 50];
  const WUMBO = 16_777_215;

  const $ = (id) => document.getElementById(id);
  const lang = () => { try { return T[localStorage.getItem('lang')] ? localStorage.getItem('lang') : null; } catch { return null; } };
  let L = { own: 'sats', coin: 'BTC', chain: 'SHA-256' };
  // The other chain: "SHA-256", or "SHA-256 (<the operator's name for it>)".
  const sha = () => (!L.chain || L.chain === 'SHA-256' ? 'SHA-256' : `SHA-256 (${L.chain})`);
  const fill = (v) => typeof v === 'string' ? v.replace(/\{OWN\}/g, L.own).replace(/\{COIN\}/g, L.coin).replace(/\{SHA\}/g, sha())
    : typeof v === 'function' ? (...a) => fill(v(...a)) : Array.isArray(v) ? v.map(fill) : v;
  const RAW = ['e', 'st', 'stChain', 'lsp', 'desc'];
  const t = () => {
    const l = lang() || ((navigator.language || '').toLowerCase().startsWith('es') ? 'es' : 'en');
    return new Proxy(T[l], { get: (o, k) => (RAW.includes(k) ? o[k] : fill(o[k])) });
  };
  const fmt = (n) => new Intl.NumberFormat(document.documentElement.lang === 'es' ? 'es-ES' : 'en-US', { useGrouping: 'always' }).format(n);
  const coinAmt = (sats) => (sats / 1e8).toFixed(8).replace('.', document.documentElement.lang === 'es' ? ',' : '.');

  let info = null, order = null, invTimer = null, poll = null;
  let chosen = 10_000_000, other = false;

  async function api(path, body) {
    try {
      const r = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
      return await r.json();
    } catch { return { error: 'network' }; }
  }
  function errText(d) {
    if (d.error === 'lsp') {
      const hit = t().lsp.find(([k]) => (d.message || '').startsWith(k));
      return hit ? hit[1] : (d.message || t().e.unavailable);
    }
    return t().e[d.error] || t().e.unavailable;
  }
  function showErr(id, msg) { $(id).textContent = msg; $(id).hidden = !msg; }
  // Which part shows: lsp1 (choose), lsp3 (Lightning invoice), lspChain (on-chain), lsp4 (done).
  function step(n) {
    ['lsp1', 'lsp3', 'lspChain', 'lsp4'].forEach((s) => { $(s).hidden = s !== n; });
    const k = n === 'lsp1' ? 1 : n === 'lsp4' ? 3 : 2;
    document.querySelectorAll('#lspStepper li').forEach((li) => {
      const s = Number(li.dataset.s);
      li.classList.toggle('on', s === k); li.classList.toggle('done', s < k);
    });
    $('lspPrepBtn').hidden = n !== 'lsp1';
    $('lspSumNote').hidden = n !== 'lsp1';
  }
  const clock = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  const method = () => (document.querySelector('input[name=lspMethod]:checked') || {}).value || 'lightning';
  const onchainInfo = () => (info && info.payments && info.payments.onchain) || null;
  const top = () => Math.min(info.maxSats, Math.max(0, info.availableSats));
  const feeOf = (sats) => (sats / 1e6) * info.feePerMillion;

  function buildPackages() {
    const x = t();
    const box = $('lspPkgs');
    box.innerHTML = '';
    for (const m of PACKAGES) {
      const sats = m * 1e6;
      if (sats < info.minSats || sats > info.maxSats) continue;
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'pkg'; b.dataset.sats = String(sats); b.setAttribute('role', 'radio');
      b.disabled = sats > top();
      const add = (cls, text) => { const e = document.createElement('span'); e.className = cls; e.textContent = text; b.appendChild(e); return e; };
      if (m === 10) add('badge', x.best);
      add('cap', fmt(sats)); add('unit', x.unit); add('pfee', x.feeOf(fmt(feeOf(sats)))); add('desc', x.desc[m] ? fill(x.desc[m]) : '');
      if (sats > WUMBO) add('wumbo', x.wumbo);
      b.addEventListener('click', () => { other = false; chosen = sats; updateSel(); });
      box.appendChild(b);
    }
    const o = document.createElement('div');
    o.className = 'pkg other'; o.tabIndex = -1;
    const h = document.createElement('span'); h.className = 'cap'; h.textContent = x.otherT; o.appendChild(h);
    const d = document.createElement('span'); d.className = 'desc'; d.textContent = x.otherD(info.minSats / 1e6, Math.max(info.minSats, top()) / 1e6); o.appendChild(d);
    const inp = document.createElement('input');
    inp.id = 'lspOther'; inp.className = 'field'; inp.type = 'number'; inp.inputMode = 'numeric';
    inp.min = String(info.minSats / 1e6); inp.max = String(top() / 1e6); inp.step = String(info.stepSats / 1e6); inp.placeholder = x.otherPh;
    if (other) inp.value = String(chosen / 1e6);
    const pick = () => {
      other = true;
      const v = Number(inp.value);
      chosen = Number.isInteger(v) && v * 1e6 >= info.minSats && v * 1e6 <= top() && (v * 1e6) % info.stepSats === 0 ? v * 1e6 : 0;
      updateSel();
    };
    inp.addEventListener('input', pick); inp.addEventListener('focus', pick);
    o.addEventListener('click', () => inp.focus());
    o.appendChild(inp);
    box.appendChild(o);
    if (!other && chosen > top()) {
      // the default (10 M) may be above what is free now: take the largest that fits
      const fit = PACKAGES.map((m) => m * 1e6).filter((s) => s >= info.minSats && s <= top()).pop();
      chosen = fit || 0;
    }
    updateSel();
  }
  function updateSel() {
    document.querySelectorAll('#lspPkgs .pkg').forEach((b) => {
      const on = b.classList.contains('other') ? other : !other && Number(b.dataset.sats) === chosen;
      b.classList.toggle('on', on); if (b.tagName === 'BUTTON') b.setAttribute('aria-checked', String(on));
    });
    summary();
  }
  function summary(o) {
    const x = t();
    const sats = o ? o.sats : chosen;
    const pub = o ? o.public : $('lspPublic').checked;
    const m = o ? o.method : method();
    $('lspSumCap').textContent = sats ? `${fmt(sats)} ${L.own}` : '–';
    $('lspSumVis').textContent = pub ? x.pub : x.priv;
    $('lspSumDays').textContent = x.days(info.minDays);
    $('lspSumFee').textContent = sats ? `${fmt(feeOf(sats))} ${L.own}` : '–';
    $('lspSumMethod').textContent = m === 'onchain' ? x.mChT : x.mLnT;
    $('lspSumTot').textContent = sats ? `${fmt(feeOf(sats))} ${L.own}` : '–';
    $('lspPrepBtn').disabled = !sats || info.availableSats < info.minSats;
  }

  function render() {
    if (!info) return;
    const x = t();
    $('tabLspBtn').textContent = info.name;
    $('lspLead').textContent = x.lead(info.name);
    $('lspFeeL').textContent = x.feeL; $('lspFee').textContent = x.fee(fmt(info.feePerMillion));
    $('lspAvailL').textContent = x.availL;
    $('lspAvail').textContent = info.availableSats >= info.minSats ? x.million(info.availableSats / 1e6) : x.availNone;
    $('lspDaysL').textContent = x.daysL; $('lspDays').textContent = x.days(info.minDays);
    $('lspStep1T').textContent = x.step1; $('lspStep2T').textContent = x.step2; $('lspStep3T').textContent = x.step3;
    $('lspPkgT').textContent = x.pkgT; $('lspOptT').textContent = x.optT;
    $('lspPubkeyL').textContent = x.pubkeyL; $('lspPubkeyNote').textContent = x.pubkeyNote;
    $('lspPublicL').textContent = x.publicL; $('lspPublicNote').textContent = x.publicNote;
    // An older LSP without public channels: the box is not offered.
    $('lspPublic').closest('label').hidden = $('lspPublicNote').hidden = !info.publicChannels;
    if (!info.publicChannels) $('lspPublic').checked = false;
    $('lspMethodL').textContent = x.methodL;
    $('lspMLnT').textContent = x.mLnT; $('lspMLnD').textContent = x.mLnD; $('lspMChT').textContent = x.mChT;
    const oc = onchainInfo();
    $('lspMChD').textContent = oc ? x.mChD(oc.confirmations, Math.round(oc.windowSeconds / 60)) : x.mChOff;
    $('lspMChain').disabled = !oc; $('lspMChainBox').classList.toggle('off', !oc);
    if (!oc && method() === 'onchain') document.querySelector('input[name=lspMethod][value=lightning]').checked = true;
    $('lspRefundBox').hidden = method() !== 'onchain';
    $('lspRefundL').textContent = x.refundL; $('lspRefundNote').textContent = x.refundNote;
    $('lspSumT').textContent = x.sumT; $('lspSumCapL').textContent = x.capL; $('lspSumVisL').textContent = x.visL;
    $('lspSumDaysL').textContent = x.daysSumL; $('lspSumFeeL').textContent = x.feeSumL; $('lspSumMethodL').textContent = x.methodSumL;
    $('lspSumTotL').textContent = x.totL; $('lspSumNote').textContent = x.sumNote;
    $('lspPrepBtn').textContent = x.prep;
    $('lspPayNowL').textContent = x.payNowL; $('lspInvLeftL').textContent = x.invLeftL;
    $('lspCopyInv').textContent = x.copyInv; $('lspOpenInv').textContent = x.openInv; $('lspHoldNote').textContent = x.holdNote;
    $('lspChainWarn').textContent = x.chainWarn; $('lspChainPayL').textContent = x.chainPayL; $('lspChainLeftL').textContent = x.chainLeftL;
    $('lspChainAddrL').textContent = x.addrL; $('lspCopyAddr').textContent = x.copyAddr; $('lspCopyAmt').textContent = x.copyAmt;
    $('lspAgain').textContent = x.again;
    $('lspHowT').textContent = x.howT;
    ['lspHow1', 'lspHow2', 'lspHow3', 'lspHow4'].forEach((id, i) => { $(id).textContent = x[`how${i + 1}`]; });
    $('lspRules').textContent = x.rules(info.minSats / 1e6, info.maxSats / 1e6, info.minDays);
    $('lspTermsT').textContent = x.termsT;
    const terms = $('lspTerms'); terms.innerHTML = '';
    for (const [h, p] of x.terms(info.minDays, oc ? oc.confirmations : 3, oc ? Math.round(oc.windowSeconds / 60) : 60)) {
      const c = document.createElement('div'); c.className = 'term';
      const hh = document.createElement('h3'); hh.textContent = h; const pp = document.createElement('p'); pp.textContent = p;
      c.append(hh, pp); terms.appendChild(c);
    }
    if (!order) buildPackages();
    if (order) { summary(order); showOrder(order); }
  }
  document.querySelectorAll('input[name=lspMethod]').forEach((r) => r.addEventListener('change', () => { $('lspRefundBox').hidden = method() !== 'onchain'; summary(); }));
  $('lspPublic').addEventListener('change', () => summary());

  // Tabs, by the address: #lsp opens this one, #kiloswap the swap's.
  function route() {
    const lsp = location.hash === '#lsp' && !!info;
    const swap = location.hash === '#kiloswap';
    $('tabBridge').hidden = lsp || swap; $('tabLsp').hidden = !lsp; $('tabSwap').hidden = !swap;
    $('tabBridgeBtn').classList.toggle('on', !lsp && !swap); $('tabLspBtn').classList.toggle('on', lsp);
    $('tabSwapBtn').classList.toggle('on', swap);
    document.querySelector('main').classList.toggle('wide', lsp);
  }
  window.addEventListener('hashchange', route);
  $('tabBridgeBtn').addEventListener('click', (ev) => { ev.preventDefault(); history.pushState(null, '', location.pathname); route(); });
  document.querySelectorAll('.lang button').forEach((b) => b.addEventListener('click', () => setTimeout(render, 0)));

  const copier = (btn, text, label) => async () => {
    try { await navigator.clipboard.writeText(text); btn.textContent = t().copied; setTimeout(() => { btn.textContent = label(); }, 2000); } catch {}
  };

  $('lspPrepBtn').addEventListener('click', async () => {
    showErr('lspErr1', '');
    const x = t();
    const m = /^\s*(0[23][0-9a-fA-F]{64})@(\S+:\d{1,5})\s*$/.exec($('lspPubkey').value);
    if (!m) return showErr('lspErr1', x.e.pubkey);
    if (!chosen) return showErr('lspErr1', x.e.size(info.minSats / 1e6, Math.max(info.minSats, top()) / 1e6));
    const pay = method();
    const body = { pubkey: m[1].toLowerCase(), host: m[2], sats: chosen };
    if (info.publicChannels) body.public = $('lspPublic').checked;
    if (pay === 'onchain') {
      const r = $('lspRefund').value.trim();
      if (!/^(bc1[02-9ac-hj-np-z]{8,87}|BC1[02-9AC-HJ-NP-Z]{8,87}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/.test(r)) return showErr('lspErr1', x.e.refund);
      body.payment = 'onchain'; body.refundAddress = r;
    }
    $('lspPrepBtn').disabled = true;
    const d = await api('/api/lsp/quote', body);
    $('lspPrepBtn').disabled = false;
    if (d.error) return showErr('lspErr1', errText(d));
    order = { id: d.id, method: d.method || 'lightning', status: 'waiting_payment', sats: d.sats, fee: d.fee, expires: d.expires, public: !!d.public,
      address: d.address, amount: d.amount, confirmations: 0, confirmationsNeeded: d.confirmations || 3 };
    summary(order);
    if (order.method === 'onchain') showChainPay(d); else showLnPay(d);
    clearInterval(poll);
    poll = setInterval(async () => {
      const o = await api(`/api/lsp/order/${order.id}`);
      if (!o.error) { order = { ...order, ...o }; showOrder(order); }
    }, order.method === 'onchain' ? 8000 : 4000);
  });

  function countdown(el, expires, stopWhen) {
    clearInterval(invTimer);
    const tick = () => {
      const left = Math.max(0, expires - Math.floor(Date.now() / 1000));
      $(el).textContent = clock(left);
      $(el).parentElement.classList.toggle('low', left < (stopWhen || 60));
    };
    tick(); invTimer = setInterval(tick, 1000);
  }

  function showLnPay(d) {
    $('lspPayNow').textContent = `${fmt(d.fee)} ${L.own}`;
    const qr = qrcode(0, 'L');
    qr.addData(d.invoice.toUpperCase(), 'Alphanumeric');
    qr.make();
    $('lspQr').src = qr.createDataURL(6, 2);
    $('lspQrLink').href = $('lspOpenInv').href = 'lightning:' + d.invoice;
    $('lspCopyInv').onclick = copier($('lspCopyInv'), d.invoice, () => t().copyInv);
    $('lspInvLeft').parentElement.hidden = false;
    step('lsp3');
    showOrder(order);
    countdown('lspInvLeft', d.expires);
  }

  function showChainPay(d) {
    const x = t();
    $('lspChainAmt').textContent = `${fmt(d.amount)} ${L.own}`;
    $('lspChainAmtCoin').textContent = x.chainCoin(coinAmt(d.amount));
    $('lspChainAddr').textContent = d.address;
    const bech = /^bc1/i.test(d.address);
    const qr = qrcode(0, 'M');
    if (bech) qr.addData(d.address.toUpperCase(), 'Alphanumeric'); else qr.addData(d.address);
    qr.make();
    $('lspChainQr').src = qr.createDataURL(6, 2);
    $('lspChainQrLink').href = 'bitcoin:' + d.address + '?amount=' + (d.amount / 1e8).toFixed(8);
    $('lspCopyAddr').onclick = copier($('lspCopyAddr'), d.address, () => t().copyAddr);
    $('lspCopyAmt').onclick = copier($('lspCopyAmt'), coinAmt(d.amount).replace(',', '.'), () => t().copyAmt);
    $('lspChainNote').textContent = x.chainNote(d.confirmations || 3);
    $('lspOrderRef').textContent = x.orderRef(d.id);
    $('lspChainTimer').hidden = false;
    step('lspChain');
    showOrder(order);
    countdown('lspChainLeft', d.expires, 300);
  }

  function showOrder(o) {
    const x = t();
    const done = (title, text) => {
      clearInterval(invTimer);
      if (o.status !== 'opening') clearInterval(poll);
      $('lspDoneT').textContent = title; $('lspDoneText').textContent = text; step('lsp4');
    };
    if (o.method === 'onchain' && (o.status === 'waiting_payment' || o.status === 'confirming')) {
      $('lspChainStatus').textContent = x.stChain[o.status];
      const need = o.confirmationsNeeded || 3, n = Math.min(need, o.confirmations || 0);
      $('lspConfs').hidden = o.status !== 'confirming';
      $('lspConfBar').style.width = `${Math.max(4, (n / need) * 100)}%`;
      $('lspConfText').textContent = x.confText(n, need);
      if (o.status === 'confirming') { clearInterval(invTimer); $('lspChainTimer').hidden = true; }
      return;
    }
    if (o.status === 'waiting_payment' || o.status === 'paid') {
      $('lspStatus').textContent = x.st[o.status];
      $('lspStatus').className = 'status';
      if (o.status === 'paid') { clearInterval(invTimer); $('lspInvLeft').parentElement.hidden = true; }
    } else if (o.status === 'opening') done(x.openT, x.openText(fmt(o.sats), o.fundingTxid || '', o.public));
    else if (o.status === 'open') done(x.activeT, x.activeText(fmt(o.sats)));
    else if (o.status === 'failed') done(x.failedT, x.failedText(o.reason || ''));
    else if (o.status === 'expired') done(x.expiredT, o.method === 'onchain' ? x.expiredChainText : x.expiredText);
    else if (o.status === 'needs_operator') done(x.operatorT, x.operatorText(o.reason || '') + ` ${x.orderRef(o.id)}.`);
  }
  $('lspAgain').addEventListener('click', () => {
    clearInterval(poll); clearInterval(invTimer); order = null; step('lsp1'); load();
  });

  async function load() {
    const [d, b] = await Promise.all([api('/api/lsp/info'), api('/api/info')]);
    if (b && b.labels) L = { ...L, ...b.labels };
    if (!d || d.error) return;           // no LSP behind this page: no tab
    info = d;
    $('tabs').hidden = false;
    step(order ? (order.method === 'onchain' ? 'lspChain' : 'lsp3') : 'lsp1');
    render(); route();
  }
  load();
  setInterval(() => { if (info && !order) api('/api/lsp/info').then((d) => { if (!d.error) { info = d; render(); } }); }, 120_000);
})();
