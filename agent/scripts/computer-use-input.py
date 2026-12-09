#!/usr/bin/env python3
"""Send mouse and keyboard input through the desktop portal (org.freedesktop.portal.RemoteDesktop).

--probe              print the portal's RemoteDesktop facts as JSON; starts no session.
--token-file PATH    where the restore token lives (mode 0600), so the consent dialog shows once.
--consent-seconds N  how long to wait for the person to answer that dialog.
stdin                {"desktop": {"width": W, "height": H}, "events": [...]}; coordinates are
                     in the latest screenshot's full-desktop pixels and are placed on the shared
                     screen streams here.
"""

import json
import os
import sys
import time
import uuid

import gi

gi.require_version('Gio', '2.0')
from gi.repository import Gio, GLib

SERVICE = 'org.freedesktop.portal.Desktop'
OBJECT = '/org/freedesktop/portal/desktop'
REMOTE = 'org.freedesktop.portal.RemoteDesktop'
CAST = 'org.freedesktop.portal.ScreenCast'
DEVICES = 3  # keyboard | pointer
MONITOR = 1
MAX_EVENTS = 6000
MAX_INPUT = 1024 * 1024
MAX_AFTER_MS = 1000


def probe(bus):
    def properties(interface):
        return bus.call_sync(SERVICE, OBJECT, 'org.freedesktop.DBus.Properties', 'GetAll',
                             GLib.Variant('(s)', (interface,)), GLib.VariantType.new('(a{sv})'),
                             Gio.DBusCallFlags.NONE, 3000, None).unpack()[0]
    remote, cast = properties(REMOTE), properties(CAST)
    print(json.dumps({'version': remote.get('version', 0), 'devices': remote.get('AvailableDeviceTypes', 0),
                      'monitor': bool(cast.get('AvailableSourceTypes', 0) & MONITOR)}))


def request(bus, interface, method, signature, leading, options, wait_ms, waiting_for):
    """Call a portal method that answers through a Request object; return its result dictionary."""
    token = 'input_' + uuid.uuid4().hex
    sender = bus.get_unique_name()[1:].replace('.', '_')
    handle = f'/org/freedesktop/portal/desktop/request/{sender}/{token}'
    loop = GLib.MainLoop()
    reply = []

    def response(_bus, _sender, _path, _interface, _signal, value):
        reply.append(value.unpack())
        loop.quit()

    subscription = bus.signal_subscribe(SERVICE, 'org.freedesktop.portal.Request', 'Response', handle,
                                        None, Gio.DBusSignalFlags.NONE, response)
    timeout = None
    try:
        options = {**options, 'handle_token': GLib.Variant('s', token)}
        result = bus.call_sync(SERVICE, OBJECT, interface, method, GLib.Variant(signature, (*leading, options)),
                               GLib.VariantType.new('(o)'), Gio.DBusCallFlags.NONE, 5000, None)
        if result.unpack()[0] != handle:
            raise RuntimeError('The desktop portal did not honor the request handle.')
        timeout = GLib.timeout_source_new(wait_ms)
        timeout.set_callback(lambda *_: (loop.quit(), False)[1])
        timeout.attach(loop.get_context())
        loop.run()
        if not reply:
            bus.call_sync(SERVICE, handle, 'org.freedesktop.portal.Request', 'Close', None, None,
                          Gio.DBusCallFlags.NONE, 2000, None)
            raise RuntimeError(f'The desktop may be asking for {waiting_for}; approve it, then retry.')
        code, values = reply[0]
        if code:
            raise RuntimeError('The person at the machine declined desktop input, or the portal refused it.')
        return values
    finally:
        if timeout:
            timeout.destroy()
        bus.signal_unsubscribe(subscription)


def load_token(path):
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW)
    except OSError:
        return None
    with os.fdopen(fd) as handle:
        info = os.fstat(handle.fileno())
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            return None
        try:
            token = json.load(handle).get('restoreToken')
        except (ValueError, AttributeError):
            return None
    return token if isinstance(token, str) and 0 < len(token) <= 512 else None


def save_token(path, token):
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    temporary = f'{path}.{uuid.uuid4().hex}.tmp'
    fd = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, 'w') as handle:
            json.dump({'restoreToken': token}, handle)
        os.replace(temporary, path)
    except BaseException:
        try:
            os.unlink(temporary)
        except OSError:
            pass
        raise


def place(streams, desktop, x, y):
    """Map a full-desktop pixel to (stream node id, x, y) in that stream's own space."""
    rects = []
    for node, props in streams:
        size = props.get('size')
        if not size or size[0] <= 0 or size[1] <= 0:
            continue
        left, top = props.get('position', (0, 0))
        rects.append((node, left, top, size[0], size[1]))
    if not rects:
        raise RuntimeError('The portal shared no screen, so the pointer cannot be placed.')
    left = min(r[1] for r in rects)
    top = min(r[2] for r in rects)
    width = max(r[1] + r[3] for r in rects) - left
    height = max(r[2] + r[4] for r in rects) - top
    logical_x = left + x * width / desktop['width']
    logical_y = top + y * height / desktop['height']
    for node, rect_left, rect_top, rect_width, rect_height in rects:
        if rect_left <= logical_x < rect_left + rect_width and rect_top <= logical_y < rect_top + rect_height:
            return node, logical_x - rect_left, logical_y - rect_top
    raise RuntimeError('That point is not on a screen the person shared with the portal.')


def check(events, desktop):
    if not isinstance(events, list) or not 0 < len(events) <= MAX_EVENTS:
        raise RuntimeError(f'Expected 1 to {MAX_EVENTS} input events.')
    pointing = any(isinstance(event, dict) and event.get('op') == 'motion' for event in events)
    if pointing and (not isinstance(desktop, dict) or not all(isinstance(desktop.get(k), int) and desktop[k] > 0 for k in ('width', 'height'))):
        raise RuntimeError('Expected the desktop size of the latest screenshot.')
    shapes = {'motion': ('x', 'y'), 'button': ('button', 'state'), 'axis': ('axis', 'steps'), 'key': ('keysym', 'state')}
    for event in events:
        fields = shapes.get(event.get('op')) if isinstance(event, dict) else None
        if not fields or not all(isinstance(event.get(f), (int, float)) and not isinstance(event.get(f), bool) for f in fields):
            raise RuntimeError('Unsupported input event.')
        if not isinstance(event.get('after', 0), int) or not 0 <= event.get('after', 0) <= MAX_AFTER_MS:
            raise RuntimeError('Unsupported input event delay.')


def send(bus, session, events, streams, desktop):
    pressed_buttons, pressed_keys = set(), set()

    def notify(method, signature, *args):
        bus.call_sync(SERVICE, OBJECT, REMOTE, method, GLib.Variant(signature, (session, {}, *args)), None,
                      Gio.DBusCallFlags.NONE, 3000, None)

    try:
        for event in events:
            op = event['op']
            if op == 'motion':
                node, x, y = place(streams, desktop, event['x'], event['y'])
                notify('NotifyPointerMotionAbsolute', '(oa{sv}udd)', node, float(x), float(y))
            elif op == 'button':
                notify('NotifyPointerButton', '(oa{sv}iu)', int(event['button']), int(event['state']))
                (pressed_buttons.add if event['state'] else pressed_buttons.discard)(int(event['button']))
            elif op == 'axis':
                notify('NotifyPointerAxisDiscrete', '(oa{sv}ui)', int(event['axis']), int(event['steps']))
            else:
                notify('NotifyKeyboardKeysym', '(oa{sv}iu)', int(event['keysym']), int(event['state']))
                (pressed_keys.add if event['state'] else pressed_keys.discard)(int(event['keysym']))
            if event.get('after'):
                time.sleep(event['after'] / 1000)
    finally:
        # A failure must not leave a synthetic button or key held down.
        for button in pressed_buttons:
            try:
                notify('NotifyPointerButton', '(oa{sv}iu)', button, 0)
            except GLib.Error:
                pass
        for keysym in pressed_keys:
            try:
                notify('NotifyKeyboardKeysym', '(oa{sv}iu)', keysym, 0)
            except GLib.Error:
                pass


def run(bus, token_file, consent_seconds, desktop, events):
    token = load_token(token_file)
    session = None
    try:
        created = request(bus, REMOTE, 'CreateSession', '(a{sv})', (),
                          {'session_handle_token': GLib.Variant('s', 'input_' + uuid.uuid4().hex)}, 5000, 'the desktop portal')
        session = created['session_handle']
        devices = {'types': GLib.Variant('u', DEVICES), 'persist_mode': GLib.Variant('u', 2)}
        if token:
            devices['restore_token'] = GLib.Variant('s', token)
        request(bus, REMOTE, 'SelectDevices', '(oa{sv})', (session,), devices, 5000, 'the desktop portal')
        # Absolute pointer motion is addressed to a screen stream; the stream is never read.
        request(bus, CAST, 'SelectSources', '(oa{sv})', (session,),
                {'types': GLib.Variant('u', MONITOR), 'multiple': GLib.Variant('b', True), 'cursor_mode': GLib.Variant('u', 1)},
                5000, 'the desktop portal')
        started = request(bus, REMOTE, 'Start', '(osa{sv})', (session, ''), {}, consent_seconds * 1000,
                          'permission to use the mouse and keyboard')
        granted = started.get('devices', 0)
        needed = (2 if any(e['op'] != 'key' for e in events) else 0) | (1 if any(e['op'] == 'key' for e in events) else 0)
        if granted & needed != needed:
            raise RuntimeError('The person at the machine did not allow both the mouse and the keyboard.')
        if started.get('restore_token') and started['restore_token'] != token:
            save_token(token_file, started['restore_token'])
        send(bus, session, events, started.get('streams', []), desktop)
    finally:
        if session:
            try:
                bus.call_sync(SERVICE, session, 'org.freedesktop.portal.Session', 'Close', None, None,
                              Gio.DBusCallFlags.NONE, 2000, None)
            except GLib.Error:
                pass


def main(argv):
    if argv == ['--probe']:
        probe(Gio.bus_get_sync(Gio.BusType.SESSION, None))
        return
    if len(argv) != 4 or argv[0] != '--token-file' or argv[2] != '--consent-seconds' or not os.path.isabs(argv[1]) or not argv[3].isdigit():
        raise RuntimeError('Usage: --probe | --token-file ABSOLUTE_PATH --consent-seconds N')
    raw = sys.stdin.buffer.read(MAX_INPUT + 1)
    if len(raw) > MAX_INPUT:
        raise RuntimeError('The input event list is too large.')
    try:
        data = json.loads(raw)
    except ValueError:
        raise RuntimeError('The input event list is not JSON.')
    if not isinstance(data, dict):
        raise RuntimeError('The input event list is not an object.')
    check(data.get('events'), data.get('desktop'))
    run(Gio.bus_get_sync(Gio.BusType.SESSION, None), argv[1], min(int(argv[3]), 120), data.get('desktop'), data.get('events'))


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except (GLib.Error, RuntimeError, OSError) as error:
        sys.exit(str(error))
