# MindXYZ function flow: the Python tracer. Python imports this module at startup because the
# recording puts its folder first on PYTHONPATH. It records every call and return of functions in
# the workspace's own files (not the standard library or installed packages) and writes them to
# MINDXYZ_FLOW_DIR when the process ends. Only function names, files, lines and times are written:
# never arguments, return values or variables. It prints nothing.
#
# Python 3.12+: sys.monitoring, which stops reporting code outside the workspace after its first
# call, so library code runs at full speed. Older Python: sys.setprofile, which sees every call.

import os
import sys

_DIR = os.environ.get("MINDXYZ_FLOW_DIR")
_ROOT = os.environ.get("MINDXYZ_FLOW_ROOT")
_MAX_EVENTS = 1_000_000


def _chain_project_sitecustomize():
    """Run the project's own sitecustomize too, if there is one further down the path."""
    here = os.path.dirname(os.path.abspath(__file__))
    import importlib.util

    for entry in sys.path:
        try:
            if not entry or os.path.abspath(entry) == here:
                continue
        except Exception:
            continue
        candidate = os.path.join(entry, "sitecustomize.py")
        if os.path.isfile(candidate):
            spec = importlib.util.spec_from_file_location("_project_sitecustomize", candidate)
            if spec and spec.loader:
                try:
                    spec.loader.exec_module(importlib.util.module_from_spec(spec))
                except Exception:
                    pass
            return


def _start():
    import atexit
    import json
    import signal
    import threading
    import time

    root = os.path.realpath(_ROOT) + os.sep
    t0 = time.perf_counter_ns()
    start_epoch_ms = time.time() * 1000
    frames = []  # [name, file, line]
    frame_of_code = {}  # code object -> frame index, or -1 when outside the workspace
    threads = {}  # thread ident -> index
    events = []  # flat: kind (0 call, 1 return), frame, thread, microseconds
    counts = {}  # frame -> calls (kept after the event cap)
    state = {"truncated": False, "written": False}
    perf_ns = time.perf_counter_ns
    get_ident = threading.get_ident

    def frame_index(code):
        i = frame_of_code.get(code)
        if i is not None:
            return i
        f = code.co_filename
        inside = False
        if f and not f.startswith("<"):
            try:
                real = os.path.realpath(f)
            except Exception:
                real = f
            inside = (
                real.startswith(root)
                and os.sep + "site-packages" + os.sep not in real
                and os.sep + "dist-packages" + os.sep not in real
            )
        if inside:
            name = getattr(code, "co_qualname", code.co_name)
            i = len(frames)
            frames.append([name, real, code.co_firstlineno])
        else:
            i = -1
        frame_of_code[code] = i
        return i

    def record(kind, i):
        if kind == 0:
            counts[i] = counts.get(i, 0) + 1
        if state["truncated"]:
            return
        if len(events) >= _MAX_EVENTS * 4:
            state["truncated"] = True
            return
        tid = get_ident()
        t = threads.get(tid)
        if t is None:
            t = threads[tid] = len(threads)
        events.extend((kind, i, t, (perf_ns() - t0) // 1000))

    if sys.version_info >= (3, 12) and not os.environ.get("MINDXYZ_FLOW_SETPROFILE"):
        mon = sys.monitoring
        tool = mon.PROFILER_ID
        try:
            mon.use_tool_id(tool, "mindxyz-flow")
        except ValueError:
            return  # another profiler holds the slot: run untraced rather than fail
        DISABLE = mon.DISABLE

        def on_enter(code, offset):
            i = frame_index(code)
            if i < 0:
                return DISABLE
            record(0, i)

        def on_leave(code, offset, value):
            i = frame_index(code)
            if i < 0:
                return DISABLE
            record(1, i)

        def on_unwind(code, offset, exc):
            # Not disableable: just skip code outside the workspace.
            i = frame_index(code)
            if i >= 0:
                record(1, i)

        E = mon.events
        mon.register_callback(tool, E.PY_START, on_enter)
        mon.register_callback(tool, E.PY_RESUME, on_enter)
        mon.register_callback(tool, E.PY_RETURN, on_leave)
        mon.register_callback(tool, E.PY_YIELD, on_leave)
        mon.register_callback(tool, E.PY_UNWIND, on_unwind)
        mon.set_events(tool, E.PY_START | E.PY_RESUME | E.PY_RETURN | E.PY_YIELD | E.PY_UNWIND)
        mode = "monitoring"

        def stop():
            mon.set_events(tool, 0)
            mon.free_tool_id(tool)

    else:

        def profiler(frame, event, arg):
            if event == "call":
                i = frame_index(frame.f_code)
                if i >= 0:
                    record(0, i)
            elif event == "return":
                i = frame_index(frame.f_code)
                if i >= 0:
                    record(1, i)

        sys.setprofile(profiler)
        threading.setprofile(profiler)
        mode = "setprofile"

        def stop():
            sys.setprofile(None)
            threading.setprofile(None)

    def finish(ended):
        if state["written"]:
            return
        state["written"] = True
        try:
            stop()
            main_script = sys.argv[0] if sys.argv else ""
            if main_script and main_script not in ("-c", "-m", "-"):
                main_script = os.path.realpath(main_script)
            duration_ms = (perf_ns() - t0) / 1e6
            out = {
                "v": 1,
                "runtime": "python",
                "pid": os.getpid(),
                "ppid": os.getppid(),
                "main": main_script,
                "startEpochMs": start_epoch_ms,
                "durationMs": duration_ms,
                "ended": ended,
                "mode": mode,
                "truncated": state["truncated"],
                "frames": frames,
                "threads": len(threads),
                "events": events,
                "counts": [x for pair in counts.items() for x in pair],
            }
            path = os.path.join(_DIR, "python-%d.json" % os.getpid())
            with open(path, "w", encoding="utf-8") as fh:
                json.dump(out, fh, separators=(",", ":"))
        except Exception:
            pass  # never let the tracer change how the app ends

    atexit.register(finish, "exit")

    # SIGTERM and SIGHUP end a process without running atexit. Write first, then end as usual;
    # only when the app has no handler of its own (an app's handler decides when to exit).
    def on_signal(signum, frame):
        name = signal.Signals(signum).name
        finish(name)
        signal.signal(signum, signal.SIG_DFL)
        os.kill(os.getpid(), signum)

    for sig in ("SIGTERM", "SIGHUP"):
        s = getattr(signal, sig, None)
        if s is not None and threading.current_thread() is threading.main_thread():
            try:
                if signal.getsignal(s) == signal.SIG_DFL:
                    signal.signal(s, on_signal)
            except Exception:
                pass


if _DIR and _ROOT:
    try:
        _start()
    except Exception:
        pass
_chain_project_sitecustomize()
