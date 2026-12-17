"""Kiloexchange (pool) hedging inside the hedge bot: its own state, its own callback prefix ("p:").

The work is done by the pool's own tool (POOL_HEDGE_JS, default ~/Projects/kiloexchange/hedge/pool-hedge.js),
which reads the pool, quotes the venues and pays from / receives into the pool's hubs. This module only
asks it for a plan every POOL_HEDGE_EVERY_S, and then either runs it on its own (when the tool says
autoOk: POOL_HEDGE_AUTO=1, venue verified by a real trade, positive result, kill switch off, daily caps
not reached) or offers buttons. It shares the bot's RUNNING lock: PyBLØCK takes one open quote per client.
"""
import json
import os
import subprocess
import threading
import time

STATE = os.path.expanduser('~/.local/state/bridge-watch/pool-hedge-bot.json')
TTL = 1800
BACKOFF_S = 900
VN = {'pyblock': 'PyBLØCK', 'paperclip': 'Paperclip Bridge'}
WHY = {
    'kill': 'el interruptor de apagado (POOL_HEDGE_KILL) está puesto',
    'busy': 'ya hay otra cobertura de la piscina en marcha',
    'own_offer': 'la mejor oferta del libro es la tuya de maker y no cubrimos contra ti mismo',
    'noprice': 'el sitio no tiene precio ahora', 'price_pause': 'el sitio tiene el precio en pausa',
    'closed': 'el sitio está cerrado', 'day_cap': 'el sitio llegó a su tope de 24 h', 'daily_cap': 'el sitio llegó a su tope diario',
    'not_profitable': 'con la cotización real ya no da lo esperado', 'too_small': 'lo que queda es menor que su mínimo',
    'day_count': 'ya se hicieron las coberturas máximas de hoy', 'day_spm': 'ya se llegó al tope de spamsuits de hoy',
    'open_swaps': 'hay swaps de la piscina en curso', 'busy_you': 'ya hay una cotización nuestra abierta en PyBLØCK',
    'rate': 'demasiadas cotizaciones seguidas', 'limit': 'demasiadas peticiones', 'liquidity': 'el sitio no tiene liquidez',
    'below_threshold': 'ya no hay deriva que cubrir', 'not_verified': 'el sitio aún no está verificado',
}
SAVE = threading.Lock()
TICK = threading.Lock()


def _load():
    try:
        return json.load(open(STATE))
    except Exception:
        return {'n': 0, 'keys': {}, 'btn': {}}


def _save(st):
    with SAVE:
        os.makedirs(os.path.dirname(STATE), exist_ok=True)
        tmp = STATE + '.tmp'
        with open(tmp, 'w') as f:
            json.dump(st, f)
        os.chmod(tmp, 0o600)
        os.replace(tmp, STATE)


# pool-hedge.js exec stops that happen before anything is paid
PRE_PAY_REFUSALS = {'daily_cap', 'day_cap', 'closed', 'unavailable', 'too_small', 'noprice', 'price_pause', 'liquidity',
                    'limit', 'rate', 'own_offer', 'not_profitable', 'busy_you', 'too_large', 'no_liquidity', 'wait'}


class Pool:
    def __init__(self, conf, tg, chat, running):
        self.js = os.path.expanduser(conf.get('POOL_HEDGE_JS', '~/Projects/kiloexchange/hedge/pool-hedge.js'))
        self.every = int(conf.get('POOL_HEDGE_EVERY_S', '60'))
        self.on = conf.get('POOL_HEDGE_BOT', '1') == '1' and os.path.exists(self.js)
        self.tg, self.chat, self.running = tg, chat, running
        self.st = _load()
        self.last = 0

    def _run(self, *args, timeout=120):
        out = subprocess.run(['node', self.js, *args], capture_output=True, text=True, timeout=timeout)
        lines = out.stdout.strip().splitlines()
        return json.loads(lines[-1]) if lines else {'stop': (out.stderr or 'no output')[-200:]}

    def due(self):
        return self.on and time.time() - self.last > self.every

    def tick(self):
        if not TICK.acquire(blocking=False):
            return
        try:
            self.last = time.time()
            self._tick()
        except Exception as e:
            print(time.strftime('%F %T'), 'pool tick:', e, flush=True)
        finally:
            TICK.release()

    def _tick(self):
        p = self._run('plan', '--json')
        if not p.get('side') or p.get('why') in ('below_threshold', 'open_swaps'):
            return
        key = p['key']
        k = self.st['keys'].setdefault(key, {'status': 'new', 'at': 0})
        best = p.get('best') or {}
        if p.get('autoOk'):
            if time.time() - k.get('auto_at', 0) < BACKOFF_S or not self.running.acquire(blocking=False):
                return
            try:
                k['auto_at'] = int(time.time())
                _save(self.st)
                res = self._run('exec', '--venue', best['venue'], '--auto', timeout=3600)
                # the best venue refused BEFORE paying (its daily cap, closed...): the next one, if it
                # also pays (exec re-checks profit and verification); never after a payment went out
                if not res.get('chunks') and str(res.get('stop') or '').split(':')[0] in PRE_PAY_REFUSALS:
                    others = sorted((v for v in p.get('venues') or [] if v.get('ok') and v.get('venue') != best['venue']),
                                    key=lambda v: -(v.get('profit_btc') or 0))
                    for v in others:
                        print(time.strftime('%F %T'), 'pool auto', best['venue'], res, '-> trying', v['venue'], flush=True)
                        res = self._run('exec', '--venue', v['venue'], '--auto', timeout=3600)
                        best = v
                        if res.get('chunks') or str(res.get('stop') or '').split(':')[0] not in PRE_PAY_REFUSALS:
                            break
                k.setdefault('runs', []).append({'t': int(time.time()), 'res': res})
                if res.get('stop') == 'busy' and not res.get('chunks'):
                    k['auto_at'] = 0      # only the arbitrage holding the lock for a moment: try again next tick
                k['status'] = 'auto'
                _save(self.st)
                print(time.strftime('%F %T'), 'pool auto', best['venue'], res, flush=True)
            finally:
                self.running.release()
            return
        if p['action'] == 'propose' and k['status'] in ('new', 'informed'):
            self._offer(key, k, p)
        elif p['action'] != 'propose' and k['status'] == 'new':
            k['status'] = 'informed'
            if p.get('auto'):
                # automatic mode (Kilombino, 16 Dec 2026): it tries and only speaks when it hedges
                k['at'] = int(time.time())
                _save(self.st)
                return
            k['at'] = int(time.time())
            _save(self.st)
            why = {'too_costly': 'ahora cubrir costaría más de lo permitido',
                   'capped': WHY.get(p.get('why'), p.get('why')),
                   'none': 'ningún sitio puede cubrirlo ahora'}.get(p['action'], p['action'])
            self.tg('sendMessage', chat_id=self.chat,
                    text=f"{p['text']}\n⏭️ No se cubre: {why}. Lo sigo mirando y te aviso si cambia.")

    def _offer(self, key, k, p):
        self.st['n'] += 1
        n = str(self.st['n'])
        self.st['btn'][n] = {'key': key, 'venue': p['best']['venue'], 'at': int(time.time()), 'status': 'offered'}
        k['status'] = 'offered'
        k['at'] = int(time.time())
        extra = ''
        if p.get('kill'):
            extra = '\n🛑 Interruptor de apagado puesto: los botones no ejecutarán nada.'
        elif p.get('auto') and not (p.get('verified') or {}).get(p['best']['venue']):
            extra = (f"\n🤖 El modo automático arrancará en {VN[p['best']['venue']]} en cuanto haya una cobertura real verificada "
                     f"allí (🧪 hace una al mínimo).")
        text = (f"{p['text']}{extra}\n⏳ Botones válidos {TTL // 60} min. Antes de pagar se vuelve a cotizar y a comprobar el resultado.")
        kb = {'inline_keyboard': [[{'text': f"✅ Cubrir en {VN[p['best']['venue']]}", 'callback_data': f'p:{n}:go'},
                                   {'text': '🧪 Solo el mínimo', 'callback_data': f'p:{n}:min'},
                                   {'text': '❌ Ignorar', 'callback_data': f'p:{n}:no'}]]}
        r = self.tg('sendMessage', chat_id=self.chat, text=text, reply_markup=kb)
        self.st['btn'][n]['msg'] = (r.get('result') or {}).get('message_id')
        _save(self.st)

    def on_callback(self, cq):
        """Called by the bot for callback data starting with 'p:' from the owner's chat."""
        _, n, act = cq['data'].split(':', 2)
        msg = cq.get('message') or {}
        ans = lambda t, alert=False: self.tg('answerCallbackQuery', callback_query_id=cq['id'], text=t, show_alert=alert)
        if n == 'test':
            return ans('TEST: estos botones no hacen nada', True)
        b = self.st['btn'].get(n)
        if not b:
            return ans('Propuesta desconocida')
        if b['status'] != 'offered':
            return ans('Esta propuesta ya se trató')
        if act == 'no':
            b['status'] = 'ignored'
            _save(self.st)
            self.tg('editMessageReplyMarkup', chat_id=self.chat, message_id=msg.get('message_id'), reply_markup={'inline_keyboard': []})
            return ans('Ignorado')
        if time.time() - b['at'] > TTL:
            return ans('Caducado: los precios ya no valen', True)
        if not self.running.acquire(blocking=False):
            return ans('Hay otra cobertura en marcha; espera a que acabe', True)
        b['status'] = 'running'
        _save(self.st)
        ans('Cubriendo…')
        self.tg('editMessageReplyMarkup', chat_id=self.chat, message_id=msg.get('message_id'), reply_markup={'inline_keyboard': []})
        self.tg('sendMessage', chat_id=self.chat, reply_to_message_id=msg.get('message_id'),
                text=f"🚀 Kiloexchange: cubriendo {'al mínimo' if act == 'min' else 'la deriva'} en {VN[b['venue']]}… te aviso de cada cambio.")

        def go():
            try:
                args = ['exec', '--venue', b['venue']] + (['--min'] if act == 'min' else [])
                try:
                    res = self._run(*args, timeout=3600)
                except Exception as e:
                    res = {'chunks': 0, 'stop': str(e)[:200]}
                b['result'] = res
                if not res.get('chunks'):
                    b['status'] = 'offered'
                    b['at'] = int(time.time())
                    why = res.get('stop') or ''
                    why = WHY.get(why.split(':')[0], why)
                    kb = {'inline_keyboard': [[{'text': '🔁 Reintentar', 'callback_data': f'p:{n}:{act}'},
                                               {'text': '❌ Ignorar', 'callback_data': f'p:{n}:no'}]]}
                    self.tg('sendMessage', chat_id=self.chat, reply_markup=kb,
                            text=f"⏸️ Kiloexchange: no se ha cubierto nada: {why}.")
                else:
                    b['status'] = 'done'
                _save(self.st)
                print(time.strftime('%F %T'), 'pool cover', n, args, res, flush=True)
            finally:
                self.running.release()
        threading.Thread(target=go, daemon=True).start()
