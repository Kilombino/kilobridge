#!/usr/bin/env python3
"""Cover (hedge) a bridge swap on PyBLØCK Exchange as a taker, in chunks, and tell Telegram.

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
import json
import os
import subprocess
import sys
import time
import urllib.parse
import urllib.error
import urllib.request

API = os.environ.get('HEDGE_API', 'https://exchange.pyblock.xyz/api/exchange_swap.php')
ORIGIN = 'https://exchange.pyblock.xyz'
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
        inv = lncli(recv, 'addinvoice', '--amt', str(xbt), '--expiry', '1800', '--memo', '')['payment_request']
    else:                            # receive SHA, pay XBT: the amount we receive is xbt*price
        info = api('info')
        # we name the SHA-256 amount to receive; the XBT we pay is that over the price PLUS the
        # exchange's network fee (~1 %), so leave room or a full-size chunk comes back too_large
        sha = int(xbt * info['rates']['sell_xbt'] * 0.97)
        recv, pay = SHA, XBT
        inv = lncli(recv, 'addinvoice', '--amt', str(sha), '--expiry', '1800', '--memo', '')['payment_request']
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
    if state != 'done':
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


def main():
    a = sys.argv[1:]
    direction, target, rate = a[0], int(a[1]), float(a[2])
    max_chunks = int(a[a.index('--max-chunks') + 1]) if '--max-chunks' in a else 20
    size = int(a[a.index('--chunk') + 1]) if '--chunk' in a else 2_000_000
    dry = '--dry' in a
    done_xbt, total_pay, total_get, total_profit, n = 0, 0, 0, 0.0, 0
    stop = ''
    while done_xbt < target and n < max_chunks:
        info = api('info')
        left = min(info['avail_xbt'][direction], info['max_now_xbt'][direction])
        want = min(size, target - done_xbt, left, info['max_xbt'])
        if want < info['min_xbt']:
            stop = 'tope diario del exchange alcanzado' if left < info['min_xbt'] else 'lo que queda es menor que su mínimo por cambio'
            break
        try:
            r = chunk(direction, want, rate, dry)
        except Slow as ex:
            stop = str(ex)
            break
        except Exception as ex:
            stop = str(ex)[:200]
            break
        if dry:
            print('dry ok', r['quote']['pay_sats'], r['quote']['get_sats'])
            break
        n += 1
        done_xbt += r['xbt']
        total_pay += r['pay']
        total_get += r['get']
        total_profit += r['profit_btc']
        if direction == 'buy_xbt':
            tg(f"✅ Cobertura {n}: compraste {fmt(r['get'])} sats BTC por {fmt(r['pay'])} suits\n"
               f"Precio {r['price']:.6f} · ruta {r['route']} suits\n"
               f"💰 Beneficio ≈ +{fmt(r['profit_btc'])} sats BTC\n{liquidity_line()}")
        else:
            tg(f"✅ Cobertura {n}: vendiste {fmt(r['pay'])} sats BTC por {fmt(r['get'])} suits\n"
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
    print(json.dumps({'chunks': n, 'xbt': done_xbt, 'pay': total_pay, 'get': total_get, 'profit_btc': total_profit, 'stop': stop}))


if __name__ == '__main__':
    main()
