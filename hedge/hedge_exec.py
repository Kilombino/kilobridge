#!/usr/bin/env python3
"""Cover (hedge) a bridge swap as a taker, in chunks, and tell Telegram. Two venues: PyBLØCK Exchange
and Paperclip Bridge (a Kilobridge instance, /mnt/datos2/paperclip-bridge-api.md); each chunk goes to
the one with the better price now, the other is tried if that one refuses.

Usage: hedge_exec.py buy_xbt|sell_xbt TARGET_XBT_SATS BRIDGE_RATE [--max-chunks N] [--chunk N] [--dry]

  buy_xbt  : the bridge paid out XBT (a toBLAKE2b swap); we buy XBT back paying SHA-256 sats.
  sell_xbt : the bridge received XBT (a toSHA256 swap); we sell XBT for SHA-256 sats.
  BRIDGE_RATE: SHA-256 sats per XBT sat the bridge swap was done at (paid/received), used to work
               out each chunk's profit.

Each chunk: an invoice for what we receive (on the receiving LND), a quote, a check that the chunk
is still profitable against BRIDGE_RATE, payment of the exchange's hold invoice from the other
LND, then polling until done. Any error stops the run. One Telegram message per chunk and a final
summary, through the hedge bot (~/.config/bridge-hedge/tokens.env).
"""
import hashlib
import json
import math
import os
import subprocess
import sys
import time
import urllib.parse
import urllib.error
import urllib.request

API = os.environ.get('HEDGE_API', 'https://exchange.pyblock.xyz/api/exchange_swap.php')
ORIGIN = 'https://exchange.pyblock.xyz'
PC_API = os.environ.get('HEDGE_PC_API', 'https://lightning.paperclip-xbt.xyz/bridge/api')
VENUE = {'pyblock': 'PyBLØCK', 'paperclip': 'Paperclip'}
# 18 Dec 2026: Paperclip's holds now ask 1250 blocks. Its hold carries OUR hash (checked before this cap), so it
# can only settle once it has paid our invoice: a longer cltv risks only how long a stalled payment stays locked
# (~1250 XBT blocks ≈ 9-10 days at worst), never the funds. Kilombino approved the same reasoning for PyBLØCK.
PC_MAX_CLTV = int(os.environ.get('HEDGE_PC_MAX_CLTV', '1500'))
PC_CLTV_LIMIT = os.environ.get('HEDGE_PC_CLTV_LIMIT', '1800')   # whole route, passed to payinvoice
TOK = os.path.expanduser('~/.config/bridge-hedge/tokens.env')
# lncli for each side, from the env file (kept out of the repo): HEDGE_XBT_LNCLI and HEDGE_SHA_LNCLI,
# each a space-separated command, e.g. "docker exec <container> lncli --rpcserver=... --macaroonpath=..."


def _cmd(key):
    for line in open(TOK):
        if line.startswith(key + '='):
            return line.strip().split('=', 1)[1].split()
    raise SystemExit(f'{key} missing in {TOK}')


XBT = _cmd('HEDGE_XBT_LNCLI')
SHA = _cmd('HEDGE_SHA_LNCLI')
LOG = os.path.expanduser('~/.local/state/bridge-watch/hedge-real.jsonl')
PENDING = os.path.expanduser('~/.local/state/bridge-watch/hedge-pending.jsonl')


class Slow(RuntimeError):
    pass


# Set right before a payment goes out. From then on any error in that chunk stops the whole run
# (main() treats it as Slow): the HTLC may still be in flight and settle later, so trying the
# same amount on the other venue could pay twice (review, 17 Dec 2026).
PAID = {'attempted': False}


def ours_settled(recv, rhash):
    try:
        return lncli(recv, 'lookupinvoice', rhash).get('state') == 'SETTLED'
    except Exception:
        return False


def env():
    out = {}
    for line in open(TOK):
        if '=' in line and not line.startswith('#'):
            k, v = line.strip().split('=', 1)
            out[k] = v
    return out


def tg(text):
    e = env()
    data = urllib.parse.urlencode({'chat_id': e['HEDGE_CHAT_ID'], 'text': text}).encode()
    try:
        urllib.request.urlopen(f"https://api.telegram.org/bot{e['HEDGE_BOT_TOKEN']}/sendMessage", data, timeout=20).read()
    except Exception as ex:
        print('telegram failed:', ex, file=sys.stderr)


def api(action, body=None, query=''):
    url = f'{API}?a={action}{query}'
    req = urllib.request.Request(url, data=json.dumps(body).encode() if body is not None else None,
                                 headers={'content-type': 'application/json', 'origin': ORIGIN,
                                          'user-agent': 'kilobridge-hedge/1'})
    try:
        return json.loads(urllib.request.urlopen(req, timeout=30).read())
    except urllib.error.HTTPError as e:   # the API answers its refusals with 400 + {"ok":false,"code","error"}
        try:
            d = json.loads(e.read())
        except Exception:
            raise RuntimeError(f'{action}: HTTP {e.code}')
        d.setdefault('ok', False)
        d['error'] = d.get('code') or d.get('error')
        return d


def lncli(base, *args, timeout=120):
    r = subprocess.run(base + list(args), capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError(f'lncli {args[0]}: {r.stderr.strip()[:300]}')
    return json.loads(r.stdout)


def fmt(n):
    return f'{int(round(n)):,}'.replace(',', '.')


def own_offer_in_the_way(direction):
    """True when one of our own maker offers is the best on the side we would take: the exchange
    would send our quote to it, and covering against ourselves only moves our coins around and pays
    fees. Our maker ids: HEDGE_SELF_MAKERS (comma-separated) in the env file."""
    mine = {x.strip() for x in env().get('HEDGE_SELF_MAKERS', '').split(',') if x.strip()}
    if not mine:
        return False
    book, info = api('book'), api('info')
    side, desk = (('bids', (info.get('rates') or {}).get('sell_xbt')) if direction == 'sell_xbt'
                  else ('asks', (info.get('rates') or {}).get('buy_xbt')))
    for lvl in book.get(side) or []:
        if not any(m.get('id') in mine for m in lvl.get('makers') or []):
            continue
        p = lvl.get('price') or 0
        if desk is None or (p > desk if direction == 'sell_xbt' else p < desk):
            return True
    return False


def liquidity_line():
    """What PyBLØCK's desk still takes in the last 24 h, per direction, as one line."""
    try:
        i = api('info')
        a = i.get('day_left_xbt') or i.get('avail_xbt') or {}
        cap = i.get('day_xbt')
        tail = f" de {fmt(cap)}" if cap else ''
        return (f"💧 Liquidez de PyBLØCK (24 h): comprar BTC {fmt(a.get('buy_xbt', 0))}{tail} · "
                f"vender BTC {fmt(a.get('sell_xbt', 0))}{tail} sats")
    except Exception:
        return ''


def chunk(direction, xbt, rate, dry):
    """One exchange swap of `xbt` sats XBT. Returns the record, or raises."""
    if own_offer_in_the_way(direction):
        raise RuntimeError('own_offer')
    if direction == 'buy_xbt':       # receive XBT, pay SHA
        recv, pay = XBT, SHA
        added = lncli(recv, 'addinvoice', '--amt', str(xbt), '--expiry', '1800', '--memo', '')
        inv, rhash = added['payment_request'], added['r_hash']
    else:                            # receive SHA, pay XBT: the amount we receive is xbt*price
        info = api('info')
        # we name the SHA-256 amount to receive; the XBT we pay is that over the price PLUS the
        # exchange's network fee (~1 %), so leave room or a full-size chunk comes back too_large
        sha = int(xbt * info['rates']['sell_xbt'] * 0.97)
        recv, pay = SHA, XBT
        added = lncli(recv, 'addinvoice', '--amt', str(sha), '--expiry', '1800', '--memo', '')
        inv, rhash = added['payment_request'], added['r_hash']
    q = api('quote', {'dir': direction, 'invoice': inv, 'beta': '', 'mk': ''})
    if not q.get('ok'):
        raise RuntimeError(f"quote refused: {q.get('error')}")
    s, owner = q['swap'], q['owner']
    # SHA-256 sats this chunk is worth at the bridge swap's rate vs what it costs/brings here
    if direction == 'buy_xbt':
        worth = s['get_sats'] * rate                 # what the bridge charged for these XBT sats
        cost = s['pay_sats']
    else:
        worth = s['get_sats']                        # SHA we get back
        cost = s['pay_sats'] * rate                  # SHA the bridge paid out for these XBT sats
    dec = lncli(pay, 'decodepayreq', s['pay_invoice'])
    if int(dec['num_satoshis']) != int(s['pay_sats']):
        api('cancel', {'id': s['id'], 't': owner})
        raise RuntimeError(f"hold invoice amount {dec['num_satoshis']} != quoted {s['pay_sats']}")
    if dec.get('payment_hash') != rhash:
        api('cancel', {'id': s['id'], 't': owner})
        raise RuntimeError('hold invoice hash is not ours; not paid')
    if worth - cost <= 0:
        api('cancel', {'id': s['id'], 't': owner})
        raise RuntimeError(f'not profitable now (worth {worth:.0f} vs cost {cost:.0f})')
    if dry:
        c = api('cancel', {'id': s['id'], 't': owner})
        return {'dry': True, 'quote': s, 'cancel': c}
    fee_limit = max(10, int(s['pay_sats'] * 0.005))
    with open(PENDING, 'a') as f:     # so a slow swap can be followed up by hand: id + owner token
        f.write(json.dumps({'ts': int(time.time()), 'dir': direction, 'id': s['id'], 'owner': owner,
                            'pay': s['pay_sats'], 'get': s['get_sats']}) + '\n')
    route = 0
    PAID['attempted'] = True
    try:
        p = lncli(pay, 'payinvoice', '--force', '--fee_limit', str(fee_limit), '--timeout', '120s', '--json',
                  s['pay_invoice'], timeout=200)
        if p.get('status') not in ('SUCCEEDED', 'IN_FLIGHT'):
            raise RuntimeError(f"el pago no salió ({p.get('failure_reason')})")
        route = int(p.get('fee_sat') or 0)
    except subprocess.TimeoutExpired:
        pass                          # a hold invoice keeps our payment in flight: follow the swap instead
    state = None
    for _ in range(200):              # up to ~10 min
        st = api('swap', query=f"&id={s['id']}&t={owner}")
        state = (st.get('swap') or st).get('state')
        if state in ('done', 'failed', 'expired', 'late', 'stuck'):
            break
        time.sleep(3)
    # our own invoice is the truth: paid means the venue has done its part, whatever its API says
    if state != 'done' and not ours_settled(recv, rhash):
        raise Slow(f"el cambio sigue en '{state}' tras 10 min: lo pagado está retenido y vuelve solo si no lo completan")
    profit_sha = worth - cost - (route * (1 if direction == 'buy_xbt' else rate))
    profit_btc = profit_sha / rate    # in sats BTC (BLAKE2b), what Kilombino counts in
    rec = {'ts': int(time.time()), 'dir': direction, 'id': s['id'], 'xbt': s['get_sats'] if direction == 'buy_xbt' else s['pay_sats'],
           'pay': s['pay_sats'], 'get': s['get_sats'], 'price': s['price'], 'route': route,
           'bridge_rate': rate, 'profit_sha': round(profit_sha, 1), 'profit_btc': round(profit_btc)}
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    with open(LOG, 'a') as f:
        f.write(json.dumps(rec) + '\n')
    return rec


# ---- Paperclip Bridge ----
# sell_xbt = its toSHA256 (we name the SHA-256 sats to receive, pay a BLAKE2b hold); buy_xbt = its
# toBLAKE2b (we name the XBT sats to receive, pay a SHA-256 hold). Both cost ceil(out / rate * (1 +
# spread)); min_sat/max_sat are in units of the payout. The hold carries OUR invoice's payment hash,
# so it can only be taken with the preimage it gets by paying us. There is no cancel: a quote left
# unpaid holds its liquidity ~10 min, so the profit is checked on /check (reserves nothing) first.

def pc(path, body=None):
    req = urllib.request.Request(PC_API + path, data=json.dumps(body).encode() if body is not None else None,
                                 headers={'content-type': 'application/json', 'user-agent': 'kilobridge-hedge/1'})
    try:
        return json.loads(urllib.request.urlopen(req, timeout=30).read())
    except urllib.error.HTTPError as e:
        try:
            d = json.loads(e.read())
        except Exception:
            raise RuntimeError(f'paperclip {path}: HTTP {e.code}')
        d.setdefault('error', f'HTTP {e.code}')
        return d


def pc_dir(direction):
    return 'toSHA256' if direction == 'sell_xbt' else 'toBLAKE2b'


def pc_price(direction):
    """SHA-256 sats per XBT sat, all in (spread included), or None when closed."""
    i = pc('/info?direction=' + pc_dir(direction))
    if not i.get('open') or not (i.get('rate') or 0) > 0:
        return None, i
    r, sp = float(i['rate']), float(i.get('spread') or 0)
    # sell_xbt: we get g SHA for g/r*(1+sp) XBT; buy_xbt: we get g XBT for g/r*(1+sp) SHA
    return (r / (1 + sp) if direction == 'sell_xbt' else (1 + sp) / r), i


def pow_solve(challenge, phash, bits):
    prefix = f'{challenge}:{phash}:'.encode()
    digits = '0123456789abcdefghijklmnopqrstuvwxyz'
    for n in range(100_000_000):
        x, nonce = n, ''
        while True:
            x, d = divmod(x, 36)
            nonce = digits[d] + nonce
            if not x:
                break
        h = hashlib.sha256(prefix + nonce.encode()).digest()
        z = 0
        for b in h:
            if b == 0:
                z += 8
                continue
            z += 8 - b.bit_length()
            break
        if z >= bits:
            return nonce
    raise RuntimeError('pow')


def chunk_paperclip(direction, want_xbt, rate, dry):
    price, info = pc_price(direction)
    if price is None:
        raise RuntimeError(f"paperclip: {info.get('status') or info.get('error') or 'closed'}")
    r, sp = float(info['rate']), float(info.get('spread') or 0)
    lo, hi = float(info.get('min_sat') or 1), float(info.get('max_sat') or 1e18)
    if direction == 'buy_xbt':
        g, recv, pay = want_xbt, XBT, SHA
    else:
        g, recv, pay = int(want_xbt * r / (1 + sp)), SHA, XBT
    g = int(min(g, hi))
    if g < lo:
        raise RuntimeError('too_small')
    added = lncli(recv, 'addinvoice', '--amt', str(g), '--expiry', '1800', '--memo', '')
    inv, phash = added['payment_request'], added['r_hash']

    def worth_cost(pay_sats):
        if direction == 'buy_xbt':
            return g * rate, pay_sats                # XBT we get, at the bridge's rate / SHA we pay
        return g, pay_sats * rate                    # SHA we get / XBT we pay, at the bridge's rate
    c = pc('/check', {'invoice': inv, 'direction': pc_dir(direction)})
    if c.get('error'):
        raise RuntimeError(f"paperclip check: {c['error']}")
    est = int(c.get('estimate_sat') or math.ceil(g / r * (1 + sp)))
    worth, cost = worth_cost(est)
    if worth - cost <= 0:
        raise RuntimeError(f'not profitable now (worth {worth:.0f} vs cost {cost:.0f})')
    if dry:
        return {'dry': True, 'venue': 'paperclip', 'quote': {'pay_sats': est, 'get_sats': g}}
    pw = pc('/pow')
    if pw.get('error'):
        raise RuntimeError(f"paperclip pow: {pw['error']}")
    if int(pw['bits']) > 24:
        raise RuntimeError(f"paperclip pow: {pw['bits']} bits asked, more than we spend")
    nonce = pow_solve(pw['challenge'], phash, int(pw['bits']))
    q = pc('/quote', {'invoice': inv, 'direction': pc_dir(direction), 'pow': {'challenge': pw['challenge'], 'nonce': nonce}})
    if q.get('error'):
        raise RuntimeError(f"paperclip quote: {q['error']}")
    dec = lncli(pay, 'decodepayreq', q['hold_invoice'])
    # its pay_sat is the hold's msat rounded UP (Kilobridge: ceil(incoming_msat / 1000)), so the hold
    # may be a fraction of a sat under it, never over
    msat = int(dec.get('num_msat') or int(dec['num_satoshis']) * 1000)
    if not (int(q['pay_sat']) * 1000 - 1000 < msat <= int(q['pay_sat']) * 1000):
        raise RuntimeError(f"paperclip: hold amount {msat} msat vs quoted {q['pay_sat']} sats; not paid")
    if dec.get('payment_hash') != phash:
        raise RuntimeError('paperclip: hold invoice hash is not ours; not paid')
    # how long a stuck payment could stay locked: refuse holds asking for more than PC_MAX_CLTV blocks
    if int(dec.get('cltv_expiry') or 0) > PC_MAX_CLTV:
        raise RuntimeError(f"paperclip: hold asks cltv {dec.get('cltv_expiry')} > {PC_MAX_CLTV}; not paid")
    if int(q['pay_sat']) > est + 1:
        raise RuntimeError(f"paperclip: quote {q['pay_sat']} over its own estimate {est}; not paid")
    fee_limit = max(10, int(int(q['pay_sat']) * 0.005))
    worth, cost = worth_cost(int(q['pay_sat']) + fee_limit)   # with the most routing could cost
    if worth - cost <= 0:
        raise RuntimeError(f'not profitable now (worth {worth:.0f} vs cost {cost:.0f}); quote left to expire')
    with open(PENDING, 'a') as f:
        f.write(json.dumps({'ts': int(time.time()), 'venue': 'paperclip', 'dir': direction, 'hash': phash, 'token': q.get('token'),
                            'pay': q['pay_sat'], 'get': g, 'cltv': dec.get('cltv_expiry')}) + '\n')
    route = 0
    PAID['attempted'] = True
    try:
        p = lncli(pay, 'payinvoice', '--force', '--fee_limit', str(fee_limit), '--cltv_limit', PC_CLTV_LIMIT,
                  '--timeout', '120s', '--json', q['hold_invoice'], timeout=200)
        if p.get('status') not in ('SUCCEEDED', 'IN_FLIGHT'):
            raise RuntimeError(f"el pago no salió ({p.get('failure_reason')})")
        route = int(p.get('fee_sat') or 0)
    except subprocess.TimeoutExpired:
        pass
    state = None
    for _ in range(200):
        st = pc(f"/swap/{phash}?t={urllib.parse.quote(str(q.get('token') or ''))}")
        state = st.get('state')
        if state in ('settled', 'expired', 'failed', 'aborted', 'lost'):
            break
        time.sleep(3)
    got = ours_settled(recv, phash)
    if not got:   # our own invoice is the truth, not its API's state
        raise Slow(f"Paperclip sigue en '{state}' (cobrado: {'sí' if got else 'no'}) tras 10 min: lo pagado está retenido y vuelve solo si no lo completan")
    worth, cost = worth_cost(int(q['pay_sat']))
    profit_sha = worth - cost - (route * (1 if direction == 'buy_xbt' else rate))
    rec = {'ts': int(time.time()), 'venue': 'paperclip', 'dir': direction, 'id': phash[:16],
           'xbt': g if direction == 'buy_xbt' else int(q['pay_sat']), 'pay': int(q['pay_sat']), 'get': g,
           'price': (g / int(q['pay_sat'])) if direction == 'sell_xbt' else (int(q['pay_sat']) / g), 'route': route,
           'bridge_rate': rate, 'profit_sha': round(profit_sha, 1), 'profit_btc': round(profit_sha / rate)}
    os.makedirs(os.path.dirname(LOG), exist_ok=True)
    with open(LOG, 'a') as f:
        f.write(json.dumps(rec) + '\n')
    return rec


def chunk_pyblock(direction, want_xbt, rate, dry, size):
    info = api('info')
    left = min(info['avail_xbt'][direction], info['max_now_xbt'][direction])
    want = min(size, want_xbt, left, info['max_xbt'])
    if want < info['min_xbt']:
        raise RuntimeError('day_cap' if left < info['min_xbt'] else 'too_small')
    r = chunk(direction, want, rate, dry)
    r['venue'] = 'pyblock'
    return r


def venue_order(direction):
    """Venues by price now, best first (SHA-256 sats per XBT sat: higher is better when selling XBT)."""
    out = []
    try:
        i = api('info')
        p = (i.get('rates') or {}).get(direction)
        if p:
            out.append(('pyblock', float(p)))
    except Exception:
        pass
    try:
        p, _ = pc_price(direction)
        if p:
            out.append(('paperclip', p))
    except Exception:
        pass
    out.sort(key=lambda v: -v[1] if direction == 'sell_xbt' else v[1])
    return [v for v, _ in out] or ['pyblock']


def main():
    a = sys.argv[1:]
    direction, target, rate = a[0], int(a[1]), float(a[2])
    max_chunks = int(a[a.index('--max-chunks') + 1]) if '--max-chunks' in a else 20
    size = int(a[a.index('--chunk') + 1]) if '--chunk' in a else 2_000_000
    dry = '--dry' in a
    done_xbt, total_pay, total_get, total_profit, n = 0, 0, 0, 0.0, 0
    stop, slow = '', False
    while done_xbt < target and n < max_chunks:
        r, errs = None, []
        PAID['attempted'] = False
        try:
            for v in venue_order(direction):
                try:
                    r = (chunk_pyblock(direction, target - done_xbt, rate, dry, size) if v == 'pyblock'
                         else chunk_paperclip(direction, target - done_xbt, rate, dry))  # one payment up to its max: it allows few quotes per IP
                    break
                except Slow:
                    raise
                except Exception as ex:
                    if PAID['attempted']:
                        raise Slow(f'{VENUE[v]}: error después de pagar ({str(ex)[:120]}): lo pagado puede estar en vuelo; revisar a mano')
                    errs.append(f'{VENUE[v]}: {str(ex)[:120]}')
        except Slow as ex:
            stop = str(ex)
            slow = True
            break
        if r is None:
            stop = ' · '.join(errs)[:300]
            break
        if dry:
            print('dry ok', r.get('venue'), r['quote']['pay_sats'], r['quote']['get_sats'])
            break
        n += 1
        done_xbt += r['xbt']
        total_pay += r['pay']
        total_get += r['get']
        total_profit += r['profit_btc']
        if direction == 'buy_xbt':
            tg(f"✅ Cobertura {n} en {VENUE[r['venue']]}: compraste {fmt(r['get'])} sats BTC por {fmt(r['pay'])} suits\n"
               f"Precio {r['price']:.6f} · ruta {r['route']} suits\n"
               f"💰 Beneficio ≈ +{fmt(r['profit_btc'])} sats BTC\n{liquidity_line()}")
        else:
            tg(f"✅ Cobertura {n} en {VENUE[r['venue']]}: vendiste {fmt(r['pay'])} sats BTC por {fmt(r['get'])} suits\n"
               f"Precio {r['price']:.6f} · ruta {r['route']} sats\n"
               f"💰 Beneficio ≈ +{fmt(r['profit_btc'])} sats BTC\n{liquidity_line()}")
        time.sleep(4)
    if not dry and n:
        verb = 'Compraste' if direction == 'buy_xbt' else 'Vendiste'
        msg = (f"📊 Cobertura terminada\n"
               f"• {n} cambio(s): {verb.lower()} {fmt(done_xbt)} sats BTC "
               f"{'por' if direction == 'buy_xbt' else 'a cambio de'} {fmt(total_pay if direction == 'buy_xbt' else total_get)} suits\n"
               f"• Cubierto: {fmt(done_xbt)} de {fmt(target)} sats BTC ({100 * done_xbt / target:.0f} %)\n"
               f"• 💰 Beneficio total ≈ +{fmt(total_profit)} sats BTC")
        if stop:
            msg += f"\n⏸️ Parado: {stop}."
        lq = liquidity_line()
        if lq:
            msg += f"\n{lq}"
        tg(msg)
    print(json.dumps({'chunks': n, 'xbt': done_xbt, 'pay': total_pay, 'get': total_get, 'profit_btc': total_profit, 'stop': stop, 'slow': slow}))


if __name__ == '__main__':
    main()
