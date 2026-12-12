"""Run a single Blueprint in WebKitGTK. The Node verifier owns the assertions."""
import json
import sys

import gi

gi.require_version("WebKit2", "4.1")
from gi.repository import GLib, Gtk, WebKit2

_, url, width, height, theme = sys.argv
errors, requests = [], []


def reply(value=None, error=None):
    print(json.dumps(dict(value=value, error=error, requests=requests, errors=errors)), flush=True)


def resource_started(view, resource, request):
    requests.append(request.get_uri())
    resource.connect("failed", lambda _, err: errors.append(str(err)))

    def finished(resource):
        response = resource.get_response()
        if response and response.get_status_code() >= 400:
            errors.append(f"HTTP {response.get_status_code()} {resource.get_uri()}")

    resource.connect("finished", finished)


def evaluated(view, result):
    try:
        value = view.evaluate_javascript_finish(result)
        answer = None if value.is_undefined() else json.loads(value.to_json(0))
        GLib.idle_add(reply, answer)
    except Exception as error:
        reply(error=str(error))


def evaluate(source, condition):
    line = sys.stdin.readline()
    if not line:
        Gtk.main_quit()
        return False
    view.evaluate_javascript(json.loads(line), -1, None, None, None, evaluated)
    return True


def loaded(view, event):
    if event == WebKit2.LoadEvent.FINISHED:
        reply(view.get_uri())


Gtk.Settings.get_default().set_property("gtk-application-prefer-dark-theme", theme == "dark")
manager = WebKit2.UserContentManager()
manager.register_script_message_handler("boardError")
manager.connect("script-message-received::boardError",
                lambda _, result: errors.append(result.get_js_value().to_string()))
# Install before any inline script, including in child frames.
manager.add_script(WebKit2.UserScript.new("""
(() => {
  const report = error => window.webkit.messageHandlers.boardError.postMessage(String(error));
  addEventListener('error', e => report(e.error || e.message || 'Resource failed'), true);
  addEventListener('unhandledrejection', e => report(e.reason));
  const original = console.error;
  console.error = (...args) => { report(args.join(' ')); original.apply(console, args); };
})();
""", WebKit2.UserContentInjectedFrames.ALL_FRAMES, WebKit2.UserScriptInjectionTime.START, None, None))
view = WebKit2.WebView(user_content_manager=manager, is_ephemeral=True)
view.connect("resource-load-started", resource_started)
view.connect("load-changed", loaded)
view.connect("load-failed", lambda _, event, uri, err: errors.append(str(err)))
view.connect("web-process-terminated", lambda _, reason: Gtk.main_quit())
window = Gtk.Window()
window.set_default_size(int(width), int(height))
window.set_resizable(False)
window.add(view)
window.show_all()
GLib.io_add_watch(sys.stdin, GLib.IO_IN | GLib.IO_HUP, evaluate)
view.load_uri(url)
Gtk.main()
