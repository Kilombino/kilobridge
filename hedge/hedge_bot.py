#!/usr/bin/env python3
"""Phase 2: a Telegram bot that offers to cover each settled bridge swap on PyBLØCK Exchange.

It follows the watcher's simulation log (one JSON line per settled swap). For each new swap it
sends a message with the simulated cover and three buttons (cover all, cover half, ignore). A press
from the owner's chat runs hedge_exec.py, which re-checks every chunk's profit before paying and
reports each chunk. One cover at a time; each swap can be covered once.

Config (~/.config/bridge-hedge/tokens.env): HEDGE_BOT_TOKEN, HEDGE_CHAT_ID, plus hedge_exec's keys.
Optional: HEDGE_SIM_LOG, HEDGE_BUTTON_TTL_S (default 1800), HEDGE_MIN_XBT (default 100000).
"""
import json
import math
import os
import subprocess
import sys
import threading
import time
import urllib.parse
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
TOK = os.path.expanduser('~/.config/bridge-hedge/tokens.env')
STATE = os.path.expanduser('~/.local/state/bridge-watch/hedge-bot.json')


def conf():
    out = {}
    for line in open(TOK):
        if '=' in line and not line.startswith('#'):
            k, v = line.strip().split('=', 1)
            out[k] = v
    return out


C = conf()
BOT = f"https://api.telegram.org/bot{C['HEDGE_BOT_TOKEN']}"
CHAT = str(C['HEDGE_CHAT_ID'])
SIM = os.path.expanduser(C.get('HEDGE_SIM_LOG', '~/.local/state/bridge-watch/hedge-sim.jsonl'))
TTL = int(C.get('HEDGE_BUTTON_TTL_S', '1800'))
MIN_XBT = int(C.get('HEDGE_MIN_XBT', '100000'))
AUTO = C.get('HEDGE_AUTO') == '1'                     # phase 3: cover on its own when it pays in sats BTC
RETRY_S = int(C.get('HEDGE_RETRY_S', '900'))           # an incomplete automatic cover is retried this often…
RETRY_FOR_S = int(C.get('HEDGE_RETRY_FOR_S', '21600'))  # …for this long after the swap
ONE_SHOT = RETRY_FOR_S <= 0   # 17 Dec 2026 (Kilombino): try once, at the moment, and leave it
REASONS = {
    'noprice': 'el exchange no tiene precio ahora mismo (suele ser por volatilidad)',
    'day_cap': 'el exchange ya ha llegado a su tope de 24 h en ese sentido',
    'liquidity': 'el exchange no tiene liquidez suficiente ahora',
    'busy': 'el exchange está ocupado',
    'busy_you': 'ya hay una cotización nuestra abierta en el exchange',
    'rate': 'demasiadas cotizaciones seguidas; hay que esperar un poco',
    'too_small': 'la cantidad es menor que su mínimo por cambio',
    'own_offer': 'la mejor oferta del libro es la tuya de maker y no cubrimos contra ti mismo; lo reintento',
}
RUNNING = threading.Lock()      # one cover at a time (bridge and pool: PyBLØCK takes one open quote per client)
SAVE = threading.Lock()
POOL = None                     # Kiloexchange pool hedging (pool_hook.py), set up in main()


def tg(method, **params):
    data = urllib.parse.urlencode({k: (json.dumps(v) if isinstance(v, (dict, list)) else v)
                                   for k, v in params.items()}).encode()
    try:
        return json.loads(urllib.request.urlopen(f'{BOT}/{method}', data, timeout=70).read())
    except Exception as e:
        print(time.strftime('%F %T'), method, 'failed:', e, file=sys.stderr, flush=True)
        return {}


def load():
    try:
        return json.load(open(STATE))
    except Exception:
        return {'offset': 0, 'sim_pos': None, 'swaps': {}}


def save(st):
    with SAVE:
        os.makedirs(os.path.dirname(STATE), exist_ok=True)
        tmp = STATE + '.tmp'
        with open(tmp, 'w') as f:
            json.dump(st, f)
        os.chmod(tmp, 0o600)
        os.replace(tmp, STATE)


def fmt(n):
    return f'{int(round(n)):,}'.replace(',', '.')


def plan_of(s):
    """hedge_exec arguments for a simulated swap: direction, target XBT sats, bridge rate."""
    if s['dir'] == 'toBLAKE2b':
        # the bridge paid out XBT and received suits: buy the XBT back
        return 'buy_xbt', int(s['paidOut']), s['received'] / s['paidOut']
    # the bridge received XBT and paid out suits: sell just enough XBT to get the suits back
    # the chosen venue's all-in price (PyBLØCK or Paperclip, 17 Dec 2026); older records: PyBLØCK's desk
    price = s.get('price') if s.get('venue') else ((s.get('desk') or {}).get('sell') or s.get('price'))
    target = math.ceil(s['paidOut'] / price) if price else int(s['received'])
    return 'sell_xbt', min(target, int(s['received'])), s['paidOut'] / s['received']


def offer(st, s):
    d, target, _ = plan_of(s)
    if target < MIN_XBT:
        return
    when = time.strftime('%H:%M', time.localtime(int(s['ts'] / 1000)))
    venue = {'pyblock': 'PyBLØCK', 'paperclip': 'Paperclip'}.get(s.get('venue') or 'pyblock')
    if s['dir'] == 'toBLAKE2b':
        head = (f"⚡ Swap del bridge ({when}): te pagaron {fmt(s['received'])} suits y pagaste {fmt(s['paidOut'])} sats BTC "
                f"(comisión cobrada {s['bridgePct']:.1f} %).\n🧮 Cubrir = comprar {fmt(target)} sats BTC en {venue}")
    else:
        head = (f"⚡ Swap del bridge ({when}): te pagaron {fmt(s['received'])} sats BTC y pagaste {fmt(s['paidOut'])} suits "
                f"(comisión cobrada {s['bridgePct']:.1f} %).\n🧮 Cubrir = vender ~{fmt(target)} sats BTC en {venue} para recuperar los suits")
    sim = (f"Simulado ahora: {s['n']} cambio(s), margen neto ≈ {s['netPct']:+.1f} %"
           + ('' if s.get('hedgeable') else f" (hoy solo cabe el {100 * s.get('frac', 0):.0f} % por su tope)")
           + (f" · en {({'pyblock': 'PyBLØCK', 'paperclip': 'Paperclip'}).get(s['alt']['venue'])}: {s['alt']['netPct']:+.1f} %" if s.get('alt') else ''))
    try:
        sys.path.insert(0, HERE)
        import hedge_exec
        lq = hedge_exec.liquidity_line()
        if lq:
            sim += f"\n{lq}"
    except Exception:
        pass
    if AUTO:
        blocked = False
        try:
            sys.path.insert(0, HERE)
            import hedge_exec
            blocked = hedge_exec.own_offer_in_the_way(d)
        except Exception:
            pass
        if blocked and ONE_SHOT:
            tg('sendMessage', chat_id=CHAT, text=f"{head}\n⏭️ La mejor oferta del exchange en ese lado es la tuya de maker, y no cubrimos contra ti mismo: no se cubre.")
            st['swaps'][s['id']] = {'sim': s, 'msg': None, 'status': 'gave_up', 'at': int(time.time()), 'left': target}
            save(st)
            return
        if blocked:
            tg('sendMessage', chat_id=CHAT, text=f"{head}\n⏸️ La mejor oferta del exchange en ese lado es la tuya de maker, y no cubrimos contra ti mismo. "
               f"Lo reintento en silencio cada {RETRY_S // 60} min durante {RETRY_FOR_S // 3600} h; si quieres que se cubra ya, quita o cambia tu oferta.")
            st['swaps'][s['id']] = {'sim': s, 'msg': None, 'status': 'auto', 'at': int(time.time()), 'left': target,
                                    'next': int(time.time()) + RETRY_S, 'quiet': True}
            save(st)
            return
        if s['netPct'] > 0:
            r = tg('sendMessage', chat_id=CHAT, text=f"{head}\n{sim}\n🤖 Cubriendo automáticamente; antes de pagar cada cambio se vuelve a comprobar que da beneficio en sats BTC.")
            st['swaps'][s['id']] = {'sim': s, 'msg': (r.get('result') or {}).get('message_id'), 'status': 'auto',
                                    'at': int(time.time()), 'left': target, 'next': 0}
        elif ONE_SHOT:
            tg('sendMessage', chat_id=CHAT, text=f"{head}\n{sim}\n⏭️ Ahora no da beneficio en sats BTC: no se cubre.")
            st['swaps'][s['id']] = {'sim': s, 'msg': None, 'status': 'gave_up', 'at': int(time.time()), 'left': target}
        else:
            tg('sendMessage', chat_id=CHAT, text=f"{head}\n{sim}\n⏭️ Ahora no da beneficio en sats BTC: no se cubre (lo reintento un rato por si cambia el precio).")
            st['swaps'][s['id']] = {'sim': s, 'msg': None, 'status': 'auto', 'at': int(time.time()), 'left': target,
                                    'next': int(time.time()) + RETRY_S, 'quiet': True}
        save(st)
        return
    text = f"{head}\n{sim}\n⏳ Botones válidos {TTL // 60} min. Antes de pagar cada cambio se vuelve a comprobar que da beneficio."
    kb = {'inline_keyboard': [[{'text': '✅ Cubrir todo', 'callback_data': f"h:{s['id']}:all"},
                               {'text': '½ Cubrir la mitad', 'callback_data': f"h:{s['id']}:half"},
                               {'text': '❌ Ignorar', 'callback_data': f"h:{s['id']}:no"}]]}
    r = tg('sendMessage', chat_id=CHAT, text=text, reply_markup=kb)
    msg = (r.get('result') or {}).get('message_id')
    st['swaps'][s['id']] = {'sim': s, 'msg': msg, 'status': 'offered', 'at': int(time.time())}
    save(st)


def follow_sim(st):
    if not os.path.exists(SIM):
        return
    size = os.path.getsize(SIM)
    if st['sim_pos'] is None or st['sim_pos'] > size:   # first run: start at the end, no backlog
        st['sim_pos'] = size
        save(st)
        return
    with open(SIM) as f:
        f.seek(st['sim_pos'])
        for line in f:
            try:
                s = json.loads(line)
            except ValueError:
                continue
            if s.get('id') and s['id'] not in st['swaps']:
                offer(st, s)
        st['sim_pos'] = f.tell()
    save(st)


def run_cover(st, sid, frac, cb_msg):
    rec = st['swaps'][sid]
    d, target, rate = plan_of(rec['sim'])
    target = int(target * frac)
    try:
        out = subprocess.run([sys.executable, os.path.join(HERE, 'hedge_exec.py'), d, str(target), repr(rate)],
                             capture_output=True, text=True, timeout=3600)
        res = json.loads(out.stdout.strip().splitlines()[-1]) if out.stdout.strip() else {'stop': out.stderr[-300:]}
    except Exception as e:
        res = {'stop': str(e)}
    rec['result'] = res
    if res.get('slow'):
        rec['status'] = 'stuck'
        save(st)
        tg('sendMessage', chat_id=CHAT, text=f"⚠️ Cobertura detenida: {res.get('stop')}. No ofrezco reintentarla para no pagar dos veces; revisa el pago a mano.")
        return
    if not res.get('chunks'):
        # nothing was done: offer the buttons again so it can be retried
        rec['status'] = 'offered'
        rec['at'] = int(time.time())
        save(st)
        why = res.get('stop') or ''
        why = REASONS.get(why.split(': ')[-1], why)
        kb = {'inline_keyboard': [[{'text': '🔁 Reintentar todo', 'callback_data': f"h:{sid}:all"},
                                   {'text': '½ La mitad', 'callback_data': f"h:{sid}:half"},
                                   {'text': '❌ Ignorar', 'callback_data': f"h:{sid}:no"}]]}
        tg('sendMessage', chat_id=CHAT, text=f"⏸️ No se ha cubierto nada: {why}. Puedes reintentarlo en un rato.",
           reply_markup=kb)
        return
    rec['status'] = 'covered'
    save(st)
    print(time.strftime('%F %T'), 'cover', sid, d, target, res, flush=True)


def auto_tick(st):
    """Phase 3: run the due automatic covers, one at a time; an incomplete one is retried quietly."""
    now = time.time()
    for sid, rec in list(st['swaps'].items()):
        if rec.get('status') != 'auto' or rec.get('next', 0) > now:
            continue
        # one-shot: a cover never tried yet (next == 0) still gets its one try
        if ((now - rec['at'] > RETRY_FOR_S) and not (ONE_SHOT and not rec.get('runs'))) or rec['left'] < MIN_XBT:
            rec['status'] = 'covered' if rec.get('done_xbt') else 'gave_up'
            save(st)
            # 3 Dec 2026: close every automatic cover with a message (it used to end in silence)
            if rec['status'] == 'gave_up':
                tg('sendMessage', chat_id=CHAT, text=(
                    f"⏹️ Cobertura del swap {sid[:8]} abandonada: {'ya no se reintenta (ahora se intenta una sola vez)' if ONE_SHOT else f'en {RETRY_FOR_S // 3600} h nunca dio beneficio en sats BTC'}, "
                    f"así que no se ha cambiado nada ({fmt(rec['left'])} sats BTC sin cubrir)."))
            elif rec['left'] >= MIN_XBT:
                tg('sendMessage', chat_id=CHAT, text=(
                    f"⏹️ Cobertura del swap {sid[:8]} cerrada a medias: cubiertos {fmt(rec.get('done_xbt', 0))} sats BTC "
                    f"(beneficio {rec.get('profit_btc', 0):+,.0f} sats BTC); {fmt(rec['left'])} sin cubrir porque el resto no daba beneficio.".replace(',', '.')))
            continue
        if not RUNNING.acquire(blocking=False):
            return
        try:
            d, _, rate = plan_of(rec['sim'])
            try:
                out = subprocess.run([sys.executable, os.path.join(HERE, 'hedge_exec.py'), d, str(rec['left']), repr(rate)],
                                     capture_output=True, text=True, timeout=3600)
                res = json.loads(out.stdout.strip().splitlines()[-1]) if out.stdout.strip() else {'stop': out.stderr[-300:]}
            except Exception as e:
                res = {'stop': str(e)}
            got = int(res.get('xbt') or 0)
            if res.get('slow'):
                # something may still be in flight: never retry on its own (could pay twice)
                rec['left'] = max(0, rec['left'] - got)
                rec['done_xbt'] = rec.get('done_xbt', 0) + got
                rec['profit_btc'] = rec.get('profit_btc', 0) + float(res.get('profit_btc') or 0)
                rec.setdefault('runs', []).append({'t': int(time.time()), 'res': res})
                rec['status'] = 'stuck'
                save(st)
                tg('sendMessage', chat_id=CHAT, text=(
                    f"⚠️ Cobertura del swap {sid[:8]} detenida: {res.get('stop')}. No la reintento sola para no pagar dos veces; "
                    f"mira hedge-pending.jsonl y el estado del pago antes de seguir."))
                print(time.strftime('%F %T'), 'stuck', sid, d, res, flush=True)
                return
            if ONE_SHOT:
                # one try at the moment: whatever it did, the cover ends here with one message
                rec['left'] = max(0, rec['left'] - got)
                rec['done_xbt'] = rec.get('done_xbt', 0) + got
                rec['profit_btc'] = rec.get('profit_btc', 0) + float(res.get('profit_btc') or 0)
                rec.setdefault('runs', []).append({'t': int(time.time()), 'res': res})
                rec['status'] = 'covered' if rec['done_xbt'] else 'gave_up'
                save(st)
                why = str(res.get('stop') or '').replace('not profitable now', 'ahora no da beneficio').replace('worth', 'vale').replace('vs cost', 'y cuesta')
                if not rec['done_xbt']:
                    tg('sendMessage', chat_id=CHAT, text=f"⏹️ Cobertura del swap {sid[:8]} no hecha: {why} (sats BTC). No se ha cambiado nada.")
                elif rec['left'] >= MIN_XBT:
                    tg('sendMessage', chat_id=CHAT, text=(
                        f"⏹️ Cobertura del swap {sid[:8]} hecha a medias: {fmt(rec['done_xbt'])} sats BTC cubiertos, {fmt(rec['left'])} sin cubrir ({why})."))
                print(time.strftime('%F %T'), 'auto once', sid, d, res, flush=True)
                return
            if not got and not rec.get('told_wait'):
                rec['told_wait'] = True
                why = str(res.get('stop') or '').replace('not profitable now', 'ahora no da beneficio').replace('worth', 'vale').replace('vs cost', 'y cuesta')
                tg('sendMessage', chat_id=CHAT, text=(
                    f"⏸️ Cobertura del swap {sid[:8]} en espera: al volver a comprobar justo antes de pagar, {why} (sats BTC). "
                    f"No se ha cambiado nada. Lo reintento cada {RETRY_S // 60} min durante {RETRY_FOR_S // 3600} h y te aviso del resultado."))
            rec['left'] = max(0, rec['left'] - got)
            rec['done_xbt'] = rec.get('done_xbt', 0) + got
            rec['profit_btc'] = rec.get('profit_btc', 0) + float(res.get('profit_btc') or 0)
            rec.setdefault('runs', []).append({'t': int(time.time()), 'res': res})
            rec['next'] = int(time.time()) + RETRY_S
            if rec['left'] < MIN_XBT:
                rec['status'] = 'covered'
            save(st)
            print(time.strftime('%F %T'), 'auto', sid, d, res, flush=True)
        finally:
            RUNNING.release()
        return          # one per tick


def on_callback(st, cq):
    frm = str((cq.get('from') or {}).get('id'))
    data = cq.get('data') or ''
    msg = cq.get('message') or {}
    if frm == CHAT and data.startswith('p:') and POOL:
        POOL.on_callback(cq)
        return
    if frm != CHAT or not data.startswith('h:'):
        tg('answerCallbackQuery', callback_query_id=cq['id'], text='No autorizado')
        return
    _, sid, act = data.split(':', 2)
    rec = st['swaps'].get(sid)
    if not rec:
        tg('answerCallbackQuery', callback_query_id=cq['id'], text='Swap desconocido')
        return
    if rec['status'] != 'offered':
        tg('answerCallbackQuery', callback_query_id=cq['id'], text='Este swap ya se trató')
        return
    if act == 'no':
        rec['status'] = 'ignored'
        save(st)
        tg('answerCallbackQuery', callback_query_id=cq['id'], text='Ignorado')
        tg('editMessageReplyMarkup', chat_id=CHAT, message_id=msg.get('message_id'), reply_markup={'inline_keyboard': []})
        return
    if time.time() - rec['at'] > TTL:
        tg('answerCallbackQuery', callback_query_id=cq['id'], text='Caducado: los precios ya no valen', show_alert=True)
        return
    if not RUNNING.acquire(blocking=False):
        tg('answerCallbackQuery', callback_query_id=cq['id'], text='Hay otra cobertura en marcha; espera a que acabe', show_alert=True)
        return
    rec['status'] = 'running'
    save(st)
    tg('answerCallbackQuery', callback_query_id=cq['id'], text='Cubriendo…')
    tg('editMessageReplyMarkup', chat_id=CHAT, message_id=msg.get('message_id'), reply_markup={'inline_keyboard': []})
    tg('sendMessage', chat_id=CHAT, text=f"🚀 Cubriendo {'todo' if act == 'all' else 'la mitad'}… te voy avisando de cada cambio.",
       reply_to_message_id=msg.get('message_id'))

    def go():
        try:
            run_cover(st, sid, 1.0 if act == 'all' else 0.5, msg)
        finally:
            RUNNING.release()
    threading.Thread(target=go, daemon=True).start()


def main():
    global POOL
    st = load()
    try:
        sys.path.insert(0, HERE)
        import pool_hook
        POOL = pool_hook.Pool(C, tg, CHAT, RUNNING)
    except Exception as e:
        print('pool hedging off:', e, file=sys.stderr, flush=True)
    print(time.strftime('%F %T'), 'hedge bot up', '(+ Kiloexchange pool)' if POOL and POOL.on else '', flush=True)
    last_sim = 0
    while True:
        if POOL and POOL.due():
            threading.Thread(target=POOL.tick, daemon=True).start()
        if time.time() - last_sim > 5:
            try:
                follow_sim(st)
            except Exception as e:
                print('sim:', e, file=sys.stderr, flush=True)
            last_sim = time.time()
            if AUTO:
                threading.Thread(target=auto_tick, args=(st,), daemon=True).start()
        r = tg('getUpdates', offset=st['offset'], timeout=25, allowed_updates=['callback_query', 'message'])
        for u in r.get('result') or []:
            st['offset'] = u['update_id'] + 1
            save(st)
            if 'callback_query' in u:
                try:
                    on_callback(st, u['callback_query'])
                except Exception as e:
                    print('callback:', e, file=sys.stderr, flush=True)
        if not r:
            time.sleep(5)


if __name__ == '__main__':
    main()
