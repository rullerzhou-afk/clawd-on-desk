"""Clawd on Desk plugin for Hermes Agent.

This is intentionally stdlib-only. It forwards conservative Hermes state events
to Clawd's local /state endpoint when Clawd is running and never raises out of
a Hermes hook callback.
"""

from __future__ import annotations

import json
import math
import os
import re
import subprocess
import sys
import threading
import time
import traceback
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Optional, Tuple
from urllib import request
from urllib.error import URLError

try:
    from hermes_constants import get_hermes_home as _hermes_get_hermes_home  # type: ignore
except Exception:
    _hermes_get_hermes_home = None

AGENT_ID = "hermes"
CLAWD_SERVER_HEADER = "x-clawd-server"
CLAWD_SERVER_ID = "clawd-on-desk"
ROUTING_NONCE_HEADER = "x-clawd-routing-nonce"
REMOTE_IDENTITY_VERSION = 2
REMOTE_IDENTITY_FILENAME = "clawd-remote.json"
SSH_SECURE_MARKER_FILENAME = "clawd-ssh-secure-v1"
# The latch checks existence only; this constant documents the exact on-disk contract.
SSH_SECURE_MARKER_CONTENT = "clawd-ssh-secure-v1"
ROUTING_NONCE_RE = re.compile(r"^[a-f0-9]{32}$", re.ASCII)
INSTALL_ID_RE = re.compile(r"^[a-f0-9]{64}$", re.ASCII)
SAFE_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{1,64}$", re.ASCII)
SERVER_PORTS = (23333, 23334, 23335, 23336, 23337)
POST_TIMEOUT_SECONDS = 0.25
PERMISSION_POST_TIMEOUT_SECONDS = 600.0
NO_SERVER_COOLDOWN_SECONDS = 2.0
TASK_SESSION_TTL_SECONDS = 10 * 60
MAX_TASK_SESSION_IDS = 256
MAX_STRING = 2000
MAX_LIST = 20
MAX_DICT = 60
MAX_DEPTH = 4

HOOK_TO_STATE: Dict[str, Tuple[str, str]] = {
    "on_session_start": ("idle", "SessionStart"),
    "pre_llm_call": ("thinking", "UserPromptSubmit"),
    "post_llm_call": ("attention", "Stop"),
    "pre_tool_call": ("working", "PreToolUse"),
    "post_tool_call": ("working", "PostToolUse"),
    # Hermes on_session_end fires at the end of every run_conversation turn,
    # not only when the CLI exits, so Clawd should treat it like turn stop.
    "on_session_end": ("attention", "Stop"),
    # Hermes on_session_finalize is the real boundary for session rotation and
    # gateway eviction; one-shot `hermes -z` did not emit it in local QA.
    "on_session_finalize": ("sleeping", "SessionEnd"),
    "on_session_reset": ("idle", "SessionStart"),
}

HOOKS = tuple(HOOK_TO_STATE.keys())
TOOL_HOOKS = {"pre_tool_call", "post_tool_call"}

TERMINAL_NAMES = {
    "win32": {
        "windowsterminal.exe", "cmd.exe", "powershell.exe", "pwsh.exe",
        "alacritty.exe", "wezterm-gui.exe", "mintty.exe", "conemu64.exe",
        "conemu.exe", "hyper.exe", "tabby.exe", "antigravity.exe",
        "warp.exe", "ghostty.exe",
    },
    "darwin": {"terminal", "iterm2", "alacritty", "wezterm-gui", "kitty", "hyper", "tabby", "warp", "ghostty"},
    "linux": {
        "gnome-terminal", "kgx", "konsole", "xfce4-terminal", "tilix",
        "alacritty", "wezterm", "wezterm-gui", "kitty", "ghostty",
        "xterm", "lxterminal", "terminator", "tabby", "hyper", "warp",
        "t3code",
    },
}
SYSTEM_BOUNDARY = {
    "win32": {"explorer.exe", "services.exe", "winlogon.exe", "svchost.exe", "system", "idle"},
    "darwin": {"launchd", "init", "systemd"},
    "linux": {"systemd", "init"},
}
EDITOR_NAMES = {
    "win32": {"code.exe": "code", "cursor.exe": "cursor"},
    "darwin": {"code": "code", "cursor": "cursor"},
    "linux": {"code": "code", "cursor": "cursor", "code-insiders": "code"},
}
EDITOR_PATH_CHECKS = (("visual studio code", "code"), ("cursor.app", "cursor"))
PROCESS_TREE_MAX_DEPTH = 8
PROCESS_QUERY_TIMEOUT_SECONDS = 0.8

_cached_port: Optional[int] = None
_no_server_until = 0.0
_secure_latched: bool = False
_secure_latch_lock = threading.Lock()
_secure_latch_source: str = ""
_log_lock = threading.Lock()
_session_lock = threading.Lock()
_process_meta_lock = threading.Lock()
_active_session_id = ""
_task_session_ids: Dict[str, Tuple[str, float]] = {}
_known_session_ids: Dict[str, float] = {}
_session_platforms: Dict[str, str] = {}
_process_meta_started = False
_process_meta_resolved = False
_process_meta: Dict[str, Any] = {}

# Clawd only listens on 127.0.0.1. urllib.request.urlopen() inherits
# HTTP_PROXY/HTTPS_PROXY from the user's shell, and some proxy environments do
# not exempt loopback even when the destination is explicit. Sending local
# state or a blocking permission request through that proxy produces false
# 502s (verified in a real WSL Hermes run for #540). Use one explicit no-proxy
# opener for every Clawd request; this must cover both /state and /permission.
_LOCAL_URL_OPENER = request.build_opener(request.ProxyHandler({}))


def _local_urlopen(req: request.Request, timeout: float):
    return _LOCAL_URL_OPENER.open(req, timeout=timeout)


def _debug_enabled() -> bool:
    value = os.environ.get("CLAWD_HERMES_DEBUG", "").strip().lower()
    return value in ("1", "true", "yes", "on")


def _hermes_home() -> Path:
    if callable(_hermes_get_hermes_home):
        try:
            return Path(_hermes_get_hermes_home())
        except Exception:
            pass

    value = os.environ.get("HERMES_HOME", "").strip()
    if value:
        return Path(value)

    local = os.environ.get("LOCALAPPDATA", "").strip()
    if local:
        candidate = Path(local) / "hermes"
        if (candidate / "config.yaml").exists():
            return candidate

    return Path.home() / ".hermes"


def _log_path() -> Path:
    return _hermes_home() / "logs" / "clawd-hermes-plugin.jsonl"


def _runtime_path() -> Path:
    return Path.home() / ".clawd" / "runtime.json"


def _remote_identity_path() -> Path:
    override = os.environ.get("CLAWD_REMOTE_IDENTITY_PATH", "").strip()
    if override:
        return Path(override)
    return Path.home() / ".claude" / "hooks" / REMOTE_IDENTITY_FILENAME


def _ssh_secure_marker_path() -> Path:
    override = os.environ.get("CLAWD_SSH_SECURE_MARKER_PATH", "").strip()
    if override:
        return Path(override)
    try:
        return Path(__file__).resolve().parent / SSH_SECURE_MARKER_FILENAME
    except Exception:
        return _hermes_home() / "plugins" / "clawd-on-desk" / SSH_SECURE_MARKER_FILENAME


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds")


def _is_secret_key(key: Any) -> bool:
    text = str(key).lower()
    return any(part in text for part in ("token", "secret", "api_key", "apikey", "authorization", "nonce"))


def _safe_value(value: Any, depth: int = 0) -> Any:
    if depth > MAX_DEPTH:
        return f"<{type(value).__name__}>"
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        if len(value) > MAX_STRING:
            return value[:MAX_STRING] + f"...<truncated {len(value) - MAX_STRING} chars>"
        return value
    if isinstance(value, bytes):
        return f"<bytes {len(value)}>"
    if isinstance(value, (list, tuple, set)):
        items = list(value)
        out = [_safe_value(item, depth + 1) for item in items[:MAX_LIST]]
        if len(items) > MAX_LIST:
            out.append(f"<truncated {len(items) - MAX_LIST} items>")
        return out
    if isinstance(value, dict):
        out: Dict[str, Any] = {}
        items = list(value.items())
        for key, entry in items[:MAX_DICT]:
            key_text = str(key)
            out[key_text] = "<redacted>" if _is_secret_key(key_text) else _safe_value(entry, depth + 1)
        if len(items) > MAX_DICT:
            out["<truncated>"] = len(items) - MAX_DICT
        return out
    return repr(value)[:MAX_STRING]


def _append_log(record: Dict[str, Any], force: bool = False) -> None:
    if not force and not _debug_enabled():
        return
    try:
        path = _log_path()
        path.parent.mkdir(parents=True, exist_ok=True)
        line = json.dumps(record, ensure_ascii=False, default=str)
        with _log_lock:
            with path.open("a", encoding="utf-8") as handle:
                handle.write(line + "\n")
    except Exception:
        # Hooks must never interfere with Hermes.
        pass


def _normalize_local_port(value: Any) -> Optional[int]:
    # Numeric JSON values are compared by value (JS cannot distinguish 45000.0
    # from 45000); bool is never a port. Strings must be canonical ASCII decimal.
    if isinstance(value, str):
        if re.fullmatch(r"[1-9][0-9]{0,4}", value) is None:
            return None
        value = int(value)
    if type(value) not in (int, float):
        return None
    if not 1 <= value <= 65535 or int(value) != value:
        return None
    return int(value)


def _read_runtime_port() -> Optional[int]:
    try:
        data = json.loads(_runtime_path().read_text(encoding="utf-8"))
        return _normalize_local_port(data.get("port")) if data.get("app") == CLAWD_SERVER_ID else None
    except Exception:
        return None


def _read_remote_identity() -> Tuple[Optional[Dict[str, Any]], str]:
    try:
        raw = json.loads(_remote_identity_path().read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None, "identity-missing"
    except Exception:
        return None, "identity-unreadable"

    if not isinstance(raw, dict):
        return None, "identity-invalid"

    version = raw.get("version")
    layout_version = raw.get("layoutVersion")
    runtime_key = raw.get("runtimeKey")
    profile_id = raw.get("profileId")
    install_id = raw.get("installId")
    remote_port_value = raw.get("remotePort")
    routing_nonce = raw.get("routingNonce")
    deployed_at = raw.get("deployedAt")

    if isinstance(remote_port_value, bool):
        remote_port = None
    elif isinstance(remote_port_value, int):
        remote_port = remote_port_value
    elif isinstance(remote_port_value, str) and re.fullmatch(r"[0-9]+", remote_port_value, re.ASCII):
        try:
            remote_port = int(remote_port_value)
        except (ValueError, OverflowError):
            remote_port = None
    else:
        remote_port = None

    deployed_at_valid = isinstance(deployed_at, (int, float)) and not isinstance(deployed_at, bool)
    if deployed_at_valid:
        try:
            deployed_at_valid = math.isfinite(deployed_at) and deployed_at > 0
        except (OverflowError, ValueError):
            deployed_at_valid = False

    if (
        not isinstance(version, int)
        or isinstance(version, bool)
        or version != REMOTE_IDENTITY_VERSION
        or not isinstance(layout_version, int)
        or isinstance(layout_version, bool)
        or layout_version <= 0
        or not isinstance(runtime_key, str)
        or SAFE_ID_RE.fullmatch(runtime_key) is None
        or not isinstance(profile_id, str)
        or SAFE_ID_RE.fullmatch(profile_id) is None
        or not isinstance(install_id, str)
        or INSTALL_ID_RE.fullmatch(install_id) is None
        or remote_port not in SERVER_PORTS
        or not isinstance(routing_nonce, str)
        or ROUTING_NONCE_RE.fullmatch(routing_nonce) is None
        or not deployed_at_valid
    ):
        return None, "identity-invalid"

    return {
        "version": version,
        "layoutVersion": layout_version,
        "runtimeKey": runtime_key,
        "profileId": profile_id,
        "installId": install_id,
        "remotePort": remote_port,
        "routingNonce": routing_nonce,
        "deployedAt": deployed_at,
    }, "ok"


def _env_flag_enabled(name: str) -> bool:
    value = os.environ.get(name, "").strip().lower()
    return value not in ("", "0", "false")


def _latch_secure_mode(source: str) -> bool:
    global _secure_latched, _secure_latch_source
    first_latch = False
    with _secure_latch_lock:
        if not _secure_latched:
            _secure_latched = True
            _secure_latch_source = source
            first_latch = True
    if first_latch:
        _append_log({
            "ts": _utc_now(),
            "event": "secure_transport_latched",
            "source": source,
        }, force=False)
    return True


def _path_exists_for_secure_latch(path: Path, override_name: str) -> bool:
    try:
        return path.exists()
    except Exception:
        return bool(os.environ.get(override_name, "").strip())


def _ssh_secure_mode() -> bool:
    if _secure_latched:
        return True
    if _env_flag_enabled("CLAWD_SSH_REMOTE"):
        return _latch_secure_mode("env")
    if _path_exists_for_secure_latch(_ssh_secure_marker_path(), "CLAWD_SSH_SECURE_MARKER_PATH"):
        return _latch_secure_mode("marker")
    if _path_exists_for_secure_latch(_remote_identity_path(), "CLAWD_REMOTE_IDENTITY_PATH"):
        return _latch_secure_mode("identity")
    return False


def _resolve_secure_transport() -> Dict[str, Any]:
    if not _ssh_secure_mode():
        return {"secure": False, "identity": None, "reason": "local"}
    identity, reason = _read_remote_identity()
    if identity is None:
        _append_log({"event": "secure_identity_unavailable", "reason": reason}, force=False)
    return {"secure": True, "identity": identity, "reason": reason}


def _port_candidates(transport: Optional[Dict[str, Any]] = None) -> list[int]:
    if transport is None:
        transport = _resolve_secure_transport()
    if transport.get("secure"):
        identity = transport.get("identity")
        return [identity["remotePort"]] if isinstance(identity, dict) else []

    ports: list[int] = []
    seen = set()

    def add(port: Optional[int]) -> None:
        if _normalize_local_port(port) is not None and port not in seen:
            seen.add(port)
            ports.append(int(port))

    add(_cached_port)
    add(_read_runtime_port())
    for port in SERVER_PORTS:
        add(port)
    return ports


def _delivery_port_candidates(transport: Dict[str, Any]):
    # A cached success performs no file IO. Resuming after a failed request
    # immediately rereads runtime; secure transport never consults local cache.
    cached = None if transport.get("secure") else _normalize_local_port(_cached_port)
    if cached is not None:
        yield cached
    for port in _port_candidates(transport):
        if port != cached:
            yield port


def _secure_request_headers(transport: Dict[str, Any]) -> Dict[str, str]:
    identity = transport.get("identity")
    if not transport.get("secure") or not isinstance(identity, dict):
        return {}
    return {ROUTING_NONCE_HEADER: identity["routingNonce"]}


def _post_state(body: Dict[str, Any]) -> None:
    global _cached_port, _no_server_until
    transport = _resolve_secure_transport()
    if transport["secure"] and transport["identity"] is None:
        _append_log({
            "ts": _utc_now(),
            "event": "post_state_skipped_no_identity",
            "reason": transport["reason"],
        })
        return
    now = time.monotonic()
    if (transport["secure"] or _cached_port is None) and _no_server_until > now:
        _append_log({
            "ts": _utc_now(),
            "event": "post_state_skipped_no_server",
            "cooldown_ms": int((_no_server_until - now) * 1000),
        })
        return

    request_body = dict(body)
    if transport["secure"]:
        for key in ("agent_pid", "source_pid", "pid_chain", "editor", "tmux_socket", "tmux_client"):
            request_body.pop(key, None)
    payload = json.dumps(request_body).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "Content-Length": str(len(payload)),
        **_secure_request_headers(transport),
    }
    for port in _delivery_port_candidates(transport):
        req = request.Request(
            f"http://127.0.0.1:{port}/state",
            data=payload,
            headers=headers,
            method="POST",
        )
        try:
            with _local_urlopen(req, timeout=POST_TIMEOUT_SECONDS) as response:
                if response.headers.get(CLAWD_SERVER_HEADER) == CLAWD_SERVER_ID:
                    if not transport["secure"]:
                        _cached_port = port
                    _no_server_until = 0.0
                    try:
                        response.read()
                    except Exception:
                        pass
                    return
                _append_log({
                    "ts": _utc_now(),
                    "event": "post_state_header_mismatch",
                    "port": port,
                    "header": response.headers.get(CLAWD_SERVER_HEADER),
                })
        except (OSError, URLError) as exc:
            _append_log({
                "ts": _utc_now(),
                "event": "post_state_failed",
                "port": port,
                "error": str(exc),
            })
            continue
        except Exception as exc:
            _append_log({
                "ts": _utc_now(),
                "event": "post_state_error",
                "port": port,
                "error": str(exc),
            })
            continue
    if not transport["secure"]:
        _cached_port = None
    _no_server_until = time.monotonic() + NO_SERVER_COOLDOWN_SECONDS


def _post_permission(tool_name: str, tool_input: dict, session_id: str, platform: str = "") -> Optional[dict]:
    """POST to Clawd's /permission endpoint and block until user decides.

    Returns the JSON response body as a dict, or None if Clawd is unreachable,
    returns 204 (no-decision), or the request fails.

    Respects the no-server cooldown to avoid blocking Hermes tool calls when
    Clawd is known to be absent.  Before the long blocking POST, issues a short
    header probe so a non-Clawd service on a candidate port cannot block a
    Hermes tool call for up to PERMISSION_POST_TIMEOUT_SECONDS.
    """
    global _cached_port, _no_server_until
    probe_transport = _resolve_secure_transport()
    if probe_transport["secure"] and probe_transport["identity"] is None:
        _append_log({
            "ts": _utc_now(),
            "event": "post_permission_skipped_no_identity",
            "reason": probe_transport["reason"],
        })
        return None

    now = time.monotonic()
    if (probe_transport["secure"] or _cached_port is None) and _no_server_until > now:
        _append_log({
            "ts": _utc_now(),
            "event": "post_permission_skipped_no_server",
            "cooldown_ms": int((_no_server_until - now) * 1000),
        })
        return None

    probe_headers = _secure_request_headers(probe_transport)
    for port in _delivery_port_candidates(probe_transport):
        # ── Short probe — verify Clawd is on this port before the long POST ──
        # Reuse the existing GET /state health route instead of inventing a
        # plugin-only /probe endpoint.  The server includes CLAWD_SERVER_HEADER
        # on /state responses; non-Clawd services or stale candidate ports fail
        # here with a short timeout and never reach the 600s permission POST.
        probe_req = request.Request(
            f"http://127.0.0.1:{port}/state",
            headers=probe_headers,
            method="GET",
        )
        try:
            with _local_urlopen(probe_req, timeout=POST_TIMEOUT_SECONDS) as probe_resp:
                if probe_resp.headers.get(CLAWD_SERVER_HEADER) != CLAWD_SERVER_ID:
                    continue
        except Exception:
            continue

        post_transport = _resolve_secure_transport()
        if post_transport["secure"] and post_transport["identity"] is None:
            _append_log({
                "ts": _utc_now(),
                "event": "post_permission_skipped_no_identity",
                "reason": post_transport["reason"],
            })
            return None
        post_identity = post_transport.get("identity")
        if post_transport["secure"] and post_identity["remotePort"] != port:
            _append_log({
                "ts": _utc_now(),
                "event": "post_permission_port_changed",
                "reason": "identity-port-changed",
                "probed_port": port,
                "new_port": post_identity["remotePort"],
            })
            return None
        post_port = post_identity["remotePort"] if post_transport["secure"] else port
        payload_dict: Dict[str, Any] = {
            "agent_id": AGENT_ID,
            "tool_name": tool_name,
            "tool_input": tool_input,
            "session_id": session_id,
            "cwd": _runtime_cwd(),
        }
        if post_transport["secure"]:
            orca_pane_key = _orca_pane_key_from_env(secure=True)
            if orca_pane_key:
                payload_dict["orca_pane_key"] = orca_pane_key
        else:
            payload_dict["agent_pid"] = os.getpid()
        if not post_transport["secure"] and platform != "webui":
            _add_process_meta(payload_dict)
        payload = json.dumps(payload_dict).encode("utf-8")
        headers = {
            "Content-Type": "application/json",
            "Content-Length": str(len(payload)),
            **_secure_request_headers(post_transport),
        }

        # ── Blocking permission POST ──
        req = request.Request(
            f"http://127.0.0.1:{post_port}/permission",
            data=payload,
            headers=headers,
            method="POST",
        )
        try:
            with _local_urlopen(req, timeout=PERMISSION_POST_TIMEOUT_SECONDS) as response:
                if response.status == 204:
                    if not post_transport["secure"]:
                        _cached_port = post_port
                    return None
                if response.headers.get(CLAWD_SERVER_HEADER) == CLAWD_SERVER_ID:
                    if not post_transport["secure"]:
                        _cached_port = post_port
                    body = json.loads(response.read().decode("utf-8"))
                    return body
                _append_log({
                    "ts": _utc_now(),
                    "event": "post_permission_header_mismatch",
                    "port": post_port,
                })
        except (OSError, URLError) as exc:
            _append_log({
                "ts": _utc_now(),
                "event": "post_permission_failed",
                "port": post_port,
                "error": str(exc),
            })
            continue
        except Exception as exc:
            _append_log({
                "ts": _utc_now(),
                "event": "post_permission_error",
                "port": post_port,
                "error": str(exc),
            })
            continue
    if not probe_transport["secure"]:
        _cached_port = None
    _no_server_until = time.monotonic() + NO_SERVER_COOLDOWN_SECONDS
    return None


def _platform_key() -> str:
    if sys.platform.startswith("win"):
        return "win32"
    if sys.platform == "darwin":
        return "darwin"
    return "linux"


def _normalize_process_name(value: Any) -> str:
    if not isinstance(value, str):
        return ""
    text = value.strip().replace("\\", "/")
    if not text:
        return ""
    return Path(text).name.lower()


def _int_pid(value: Any) -> Optional[int]:
    try:
        pid = int(value)
    except Exception:
        return None
    return pid if pid > 0 else None


def _run_process_command(args: list[str], timeout: float = PROCESS_QUERY_TIMEOUT_SECONDS) -> Optional[subprocess.CompletedProcess]:
    kwargs: Dict[str, Any] = {
        "capture_output": True,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "timeout": timeout,
    }
    if os.name == "nt" and hasattr(subprocess, "CREATE_NO_WINDOW"):
        kwargs["creationflags"] = subprocess.CREATE_NO_WINDOW
    try:
        return subprocess.run(args, **kwargs)
    except Exception:
        return None


def _process_info(pid: int, name: Any, parent_pid: Any, path: Any = "", cmdline: Any = "") -> Optional[Dict[str, Any]]:
    parent = _int_pid(parent_pid)
    if not parent:
        return None
    normalized = _normalize_process_name(name or path)
    if not normalized:
        return None
    return {
        "pid": pid,
        "parent_pid": parent,
        "name": normalized,
        "path": path if isinstance(path, str) else "",
        "cmdline": cmdline if isinstance(cmdline, str) else "",
    }


# Copy of the #1440 native walk in hooks/shared-process.js. The standalone
# Python plugin cannot import that module. Keep the scripts in sync.
# test/plugin-win-ancestry-walk.test.js compares the generated bytes.
WINDOWS_TERMINAL_WINDOW_CLASS = "CASCADIA_HOSTING_WINDOW_CLASS"
WINDOWS_PROCESS_SNAPSHOT_TYPE_DEF = r"""
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public class ClawdWin32Proc {
  public int ProcessId;
  public int ParentProcessId;
  public string Name;
  public string CommandLine;
  public string StartIdentity;
}

public class ClawdWin32ProbeResult {
  public bool Found;
  public bool NotFound;
  public int ParentProcessId;
  public string Name;
  public string CommandLine;
  public long FullCreateTicks;
}

public class ClawdWin32WalkResult {
  public ClawdWin32Proc[] Processes;
  public bool SelfNotFound;
  public string ForegroundHwnd;
  public int ForegroundPid;
  public string ForegroundClassName;
  public string ForegroundProcessName;
}

public class ClawdWin32 {
  private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;
  private const int ERROR_INVALID_PARAMETER = 87;
  private const int ERROR_INSUFFICIENT_BUFFER = 122;
  private const int PROCESS_BASIC_INFORMATION_CLASS = 0;
  private const int PROCESS_COMMAND_LINE_INFORMATION_CLASS = 60;
  private const int STATUS_INFO_LENGTH_MISMATCH = unchecked((int)0xC0000004);
  private const int STATUS_BUFFER_TOO_SMALL = unchecked((int)0xC0000023);
  private const int STATUS_BUFFER_OVERFLOW = unchecked((int)0x80000005);
  private const int MAX_CMDLINE_BUFFER_BYTES = 131072;

  [StructLayout(LayoutKind.Sequential)]
  private struct FILETIME {
    public uint dwLowDateTime;
    public uint dwHighDateTime;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct PROCESS_BASIC_INFORMATION {
    public int ExitStatus;
    public IntPtr PebBaseAddress;
    public UIntPtr AffinityMask;
    public int BasePriority;
    public UIntPtr UniqueProcessId;
    public UIntPtr InheritedFromUniqueProcessId;
  }

  [StructLayout(LayoutKind.Sequential)]
  private struct UNICODE_STRING {
    public ushort Length;
    public ushort MaximumLength;
    public IntPtr Buffer;
  }

  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr hWnd, uint gaFlags);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  public static extern int GetClassName(IntPtr hWnd, StringBuilder sb, int maxCount);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);

  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern IntPtr OpenProcess(uint dwDesiredAccess, bool bInheritHandle, int dwProcessId);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool CloseHandle(IntPtr hObject);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  private static extern bool QueryFullProcessImageName(IntPtr hProcess, uint dwFlags, StringBuilder lpExeName, ref uint lpdwSize);
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetProcessTimes(IntPtr hProcess, out FILETIME lpCreationTime, out FILETIME lpExitTime, out FILETIME lpKernelTime, out FILETIME lpUserTime);
  [DllImport("ntdll.dll")]
  private static extern int NtQueryInformationProcess(IntPtr processHandle, int processInformationClass, IntPtr processInformation, int processInformationLength, out int returnLength);

  public static bool IsValidParentEdge(long childFullTicks, long parentFullTicks) {
    if (childFullTicks <= 0 || parentFullTicks <= 0) return false;
    return parentFullTicks <= childFullTicks;
  }

  public static string ToLeaseStartIdentity(long fullTicks) {
    if (fullTicks <= 0) return null;
    long microTicks = fullTicks - (fullTicks % 10L);
    return microTicks > 0 ? microTicks.ToString(CultureInfo.InvariantCulture) : null;
  }

  private static string ExtractProcessBasename(string fullPath) {
    if (string.IsNullOrEmpty(fullPath)) return "";
    try {
      string fileName = Path.GetFileName(fullPath);
      return fileName ?? "";
    } catch {
      int slash = fullPath.LastIndexOfAny(new char[] { '\\', '/' });
      return slash >= 0 ? fullPath.Substring(slash + 1) : fullPath;
    }
  }

  private static string TryGetProcessNameFromHandle(IntPtr hProc) {
    int cap = 1024;
    for (int attempt = 0; attempt < 4; attempt++) {
      StringBuilder sb = new StringBuilder(cap);
      uint size = (uint)sb.Capacity;
      if (QueryFullProcessImageName(hProc, 0, sb, ref size)) {
        if (size == 0) return "";
        int len = Math.Min((int)size, sb.Length);
        return ExtractProcessBasename(sb.ToString(0, len));
      }
      int err = Marshal.GetLastWin32Error();
      if (err != ERROR_INSUFFICIENT_BUFFER || cap >= 32768) return "";
      cap = Math.Min(cap * 4, 32768);
    }
    return "";
  }

  private static string TryGetProcessName(int pid) {
    if (pid <= 0) return "";
    IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (hProc == IntPtr.Zero) return "";
    try {
      return TryGetProcessNameFromHandle(hProc);
    } finally {
      CloseHandle(hProc);
    }
  }

  private static bool TryGetParentPid(IntPtr hProc, int expectedPid, out int ppid) {
    ppid = 0;
    int size = Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION));
    IntPtr buf = Marshal.AllocHGlobal(size);
    try {
      int retLen;
      int status = NtQueryInformationProcess(hProc, PROCESS_BASIC_INFORMATION_CLASS, buf, size, out retLen);
      if (status != 0) return false;
      PROCESS_BASIC_INFORMATION pbi = (PROCESS_BASIC_INFORMATION)Marshal.PtrToStructure(buf, typeof(PROCESS_BASIC_INFORMATION));
      ulong uid = pbi.UniqueProcessId.ToUInt64();
      if (uid != (ulong)(uint)expectedPid) return false;
      ulong rawPpid = pbi.InheritedFromUniqueProcessId.ToUInt64();
      ppid = (rawPpid > 0UL && rawPpid <= (ulong)int.MaxValue) ? (int)rawPpid : 0;
      return true;
    } finally {
      Marshal.FreeHGlobal(buf);
    }
  }

  private static bool TryGetCreationTicks(IntPtr hProc, out long fullTicks) {
    fullTicks = 0;
    FILETIME creation;
    FILETIME exit;
    FILETIME kernel;
    FILETIME user;
    if (!GetProcessTimes(hProc, out creation, out exit, out kernel, out user)) {
      return false;
    }
    long fileTime = (((long)creation.dwHighDateTime) << 32) | (uint)creation.dwLowDateTime;
    if (fileTime <= 0) return false;
    try {
      fullTicks = DateTime.FromFileTimeUtc(fileTime).Ticks;
      return fullTicks > 0;
    } catch {
      return false;
    }
  }

  private static string TryGetCommandLine(IntPtr hProc) {
    int bufLen = 512;
    for (int attempt = 0; attempt < 3; attempt++) {
      IntPtr buf = Marshal.AllocHGlobal(bufLen);
      try {
        int retLen;
        int status = NtQueryInformationProcess(hProc, PROCESS_COMMAND_LINE_INFORMATION_CLASS, buf, bufLen, out retLen);
        if (status == 0) {
          int headerSize = Marshal.SizeOf(typeof(UNICODE_STRING));
          if (bufLen < headerSize) return null;
          UNICODE_STRING us = (UNICODE_STRING)Marshal.PtrToStructure(buf, typeof(UNICODE_STRING));
          if (us.Length == 0 || us.Buffer == IntPtr.Zero) return "";
          ulong baseAddr = IntPtr.Size == 4 ? (ulong)(uint)buf.ToInt32() : (ulong)buf.ToInt64();
          ulong strAddr = IntPtr.Size == 4 ? (ulong)(uint)us.Buffer.ToInt32() : (ulong)us.Buffer.ToInt64();
          ulong endAddr = baseAddr + (ulong)(uint)bufLen;
          if (strAddr < baseAddr || strAddr > endAddr || (ulong)us.Length > (endAddr - strAddr)) {
            return null;
          }
          int charCount = us.Length / 2;
          return charCount > 0 ? Marshal.PtrToStringUni(us.Buffer, charCount) : "";
        }
        if (status != STATUS_INFO_LENGTH_MISMATCH && status != STATUS_BUFFER_TOO_SMALL && status != STATUS_BUFFER_OVERFLOW) {
          return null;
        }
        int nextLen = retLen > bufLen ? retLen : (bufLen * 2);
        if (nextLen <= bufLen || nextLen > MAX_CMDLINE_BUFFER_BYTES) {
          if (bufLen >= MAX_CMDLINE_BUFFER_BYTES) return null;
          nextLen = MAX_CMDLINE_BUFFER_BYTES;
        }
        bufLen = nextLen;
      } finally {
        Marshal.FreeHGlobal(buf);
      }
    }
    return null;
  }

  private static ClawdWin32ProbeResult ProbeProcess(int pid) {
    ClawdWin32ProbeResult res = new ClawdWin32ProbeResult();
    if (pid <= 0) {
      res.NotFound = true;
      return res;
    }
    IntPtr hProc = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
    if (hProc == IntPtr.Zero) {
      int err = Marshal.GetLastWin32Error();
      res.NotFound = (err == ERROR_INVALID_PARAMETER);
      return res;
    }
    try {
      int ppid;
      if (!TryGetParentPid(hProc, pid, out ppid)) return res;
      long fullTicks;
      TryGetCreationTicks(hProc, out fullTicks);
      res.Found = true;
      res.ParentProcessId = ppid;
      res.Name = TryGetProcessNameFromHandle(hProc);
      res.CommandLine = TryGetCommandLine(hProc);
      res.FullCreateTicks = fullTicks;
      return res;
    } finally {
      CloseHandle(hProc);
    }
  }

  public static ClawdWin32WalkResult WalkWithProbe(
    int startPid,
    int maxDepth,
    Func<int, ClawdWin32ProbeResult> probe,
    string fgHwnd,
    int fgPid,
    string fgClass,
    string fgProcessName
  ) {
    List<ClawdWin32Proc> list = new List<ClawdWin32Proc>();
    Dictionary<int, bool> visited = new Dictionary<int, bool>();
    bool selfNotFound = false;

    if (startPid > 0 && maxDepth > 0 && probe != null) {
      int curPid = startPid;
      long prevChildCreateTicks = 0;
      ClawdWin32Proc prevChild = null;

      for (int depth = 0; depth < maxDepth; depth++) {
        if (curPid <= 0 || visited.ContainsKey(curPid)) {
          if (prevChild != null) prevChild.ParentProcessId = 0;
          break;
        }

        ClawdWin32ProbeResult info = probe(curPid);
        if (info == null || !info.Found) {
          if (depth == 0 && info != null && info.NotFound) selfNotFound = true;
          if (prevChild != null) prevChild.ParentProcessId = 0;
          break;
        }

        if (prevChild != null && !IsValidParentEdge(prevChildCreateTicks, info.FullCreateTicks)) {
          prevChild.ParentProcessId = 0;
          break;
        }

        visited[curPid] = true;
        int rawPpid = info.ParentProcessId;
        int nextPid = (rawPpid > 1 && rawPpid != curPid && !visited.ContainsKey(rawPpid)) ? rawPpid : 0;

        ClawdWin32Proc node = new ClawdWin32Proc();
        node.ProcessId = curPid;
        node.ParentProcessId = nextPid;
        node.Name = info.Name ?? "";
        node.CommandLine = info.CommandLine;
        node.StartIdentity = ToLeaseStartIdentity(info.FullCreateTicks);
        list.Add(node);

        if (nextPid <= 0) break;

        prevChild = node;
        prevChildCreateTicks = info.FullCreateTicks;
        curPid = nextPid;
      }
    }

    ClawdWin32WalkResult result = new ClawdWin32WalkResult();
    result.Processes = list.ToArray();
    result.SelfNotFound = selfNotFound;
    result.ForegroundHwnd = fgHwnd;
    result.ForegroundPid = fgPid;
    result.ForegroundClassName = fgClass ?? "";
    result.ForegroundProcessName = fgProcessName ?? "";
    return result;
  }

  public static ClawdWin32WalkResult Walk(int startPid, int maxDepth) {
    IntPtr fg = GetForegroundWindow();
    if (fg != IntPtr.Zero) {
      IntPtr root = GetAncestor(fg, 2);
      if (root != IntPtr.Zero) fg = root;
    }
    string fgHwnd = fg == IntPtr.Zero ? null : fg.ToInt64().ToString(CultureInfo.InvariantCulture);
    int fgPid = 0;
    string fgClass = "";
    string fgProcessName = "";
    if (fg != IntPtr.Zero) {
      StringBuilder sb = new StringBuilder(256);
      int len = GetClassName(fg, sb, sb.Capacity);
      if (len > 0) fgClass = sb.ToString(0, len);
      // Match src/win-foreground-terminal.js: check window class first so
      // non-WT foreground windows never trigger an extra OpenProcess syscall.
      if (string.Equals(fgClass, "__WINDOWS_TERMINAL_WINDOW_CLASS__", StringComparison.OrdinalIgnoreCase)) {
        uint rawFgPid = 0;
        GetWindowThreadProcessId(fg, out rawFgPid);
        if (rawFgPid > 0 && rawFgPid <= (uint)int.MaxValue) {
          fgPid = (int)rawFgPid;
          fgProcessName = TryGetProcessName(fgPid);
        }
      }
    }
    return WalkWithProbe(startPid, maxDepth, ProbeProcess, fgHwnd, fgPid, fgClass, fgProcessName);
  }
}
"""
MAX_WINDOWS_INT32_PID = 0x7fffffff


def _is_windows_walk_integer(value: Any) -> bool:
    return type(value) in (int, float) and value % 1 == 0


def _normalize_windows_walk_pid(value: Any) -> int:
    return int(value) if _is_windows_walk_integer(value) and 0 < value <= MAX_WINDOWS_INT32_PID else 0


def _normalize_windows_walk_depth(value: Any) -> int:
    return min(int(value), 64) if _is_windows_walk_integer(value) and value > 0 else 8


def _build_windows_process_snapshot_script(start_pid: Any, max_depth: Any = 8) -> str:
    type_def = WINDOWS_PROCESS_SNAPSHOT_TYPE_DEF.replace("__WINDOWS_TERMINAL_WINDOW_CLASS__", WINDOWS_TERMINAL_WINDOW_CLASS)
    script = """
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false } catch {}
$typeDef = @'
__TYPE_DEF__
'@
if (-not ("ClawdWin32" -as [type])) {
  Add-Type -TypeDefinition $typeDef
}
$walk = [ClawdWin32]::Walk(__START_PID__, __MAX_DEPTH__)
[pscustomobject]@{
  processes = @($walk.Processes)
  selfNotFound = [bool]$walk.SelfNotFound
  foreground = [pscustomobject]@{
    hwnd = $walk.ForegroundHwnd
    pid = $walk.ForegroundPid
    className = $walk.ForegroundClassName
    processName = $walk.ForegroundProcessName
  }
} | ConvertTo-Json -Compress -Depth 4
"""
    return (script.replace("__TYPE_DEF__", type_def)
            .replace("__START_PID__", str(_normalize_windows_walk_pid(start_pid)))
            .replace("__MAX_DEPTH__", str(_normalize_windows_walk_depth(max_depth))))


def _windows_process_info_from_row(row: Any) -> Optional[Dict[str, Any]]:
    if not isinstance(row, dict):
        return None
    pid = _normalize_windows_walk_pid(row.get("ProcessId"))
    if not pid:
        return None
    cmdline = row.get("CommandLine")
    return {
        "pid": pid,
        "parent_pid": _normalize_windows_walk_pid(row.get("ParentProcessId")),
        "name": _normalize_process_name(row.get("Name")),
        "path": "",
        "cmdline": cmdline if isinstance(cmdline, str) else "",
    }


def _query_windows_process_snapshot(start_pid: int) -> Dict[int, Dict[str, Any]]:
    script = _build_windows_process_snapshot_script(start_pid, PROCESS_TREE_MAX_DEPTH)
    result = _run_process_command(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", script],
        timeout=5.0,
    )
    if not result or result.returncode != 0:
        return {}
    try:
        parsed = json.loads(result.stdout)
    except ValueError:
        return {}
    if not isinstance(parsed, dict) or parsed.get("selfNotFound") is True:
        return {}
    rows = parsed.get("processes")
    if not isinstance(rows, list):
        rows = [rows]
    snapshot: Dict[int, Dict[str, Any]] = {}
    for row in rows:
        info = _windows_process_info_from_row(row)
        if info:
            snapshot[info["pid"]] = info
    return snapshot if start_pid in snapshot else {}


def _query_linux_process_info(pid: int) -> Optional[Dict[str, Any]]:
    proc_dir = Path("/proc") / str(pid)
    try:
        stat_text = (proc_dir / "stat").read_text(encoding="utf-8", errors="replace")
        after_comm = stat_text.rsplit(")", 1)[1].strip().split()
        parent_pid = int(after_comm[1])
        name = (proc_dir / "comm").read_text(encoding="utf-8", errors="replace").strip()
        try:
            raw_cmdline = (proc_dir / "cmdline").read_bytes().replace(b"\x00", b" ").decode("utf-8", "replace")
        except Exception:
            raw_cmdline = ""
        return _process_info(pid, name, parent_pid, "", raw_cmdline)
    except Exception:
        return None


def _query_posix_process_info(pid: int) -> Optional[Dict[str, Any]]:
    if _platform_key() == "linux" and Path("/proc").exists():
        info = _query_linux_process_info(pid)
        if info:
            return info
    result = _run_process_command(["ps", "-o", "ppid=,comm=", "-p", str(pid)], timeout=0.8)
    if not result or result.returncode != 0:
        return None
    line = result.stdout.strip().splitlines()
    if not line:
        return None
    parts = line[-1].strip().split(None, 1)
    if len(parts) < 2:
        return None
    return _process_info(pid, parts[1], parts[0], parts[1], "")


def _query_process_info(pid: int) -> Optional[Dict[str, Any]]:
    return _query_posix_process_info(pid)


_DEFAULT_QUERY_PROCESS_INFO = _query_process_info


def _detect_editor(platform: str, info: Dict[str, Any]) -> str:
    name = _normalize_process_name(info.get("name"))
    editor = EDITOR_NAMES.get(platform, EDITOR_NAMES["linux"]).get(name)
    if editor:
        return editor
    text = f"{info.get('path') or ''} {info.get('cmdline') or ''}".lower()
    for pattern, candidate in EDITOR_PATH_CHECKS:
        if pattern in text:
            return candidate
    return ""


def _resolve_process_metadata(
    start_pid: Optional[int] = None, *, tmux_meta: Optional[Dict[str, Any]] = None
) -> Dict[str, Any]:
    platform = _platform_key()
    terminal_names = TERMINAL_NAMES.get(platform, TERMINAL_NAMES["linux"])
    boundaries = SYSTEM_BOUNDARY.get(platform, SYSTEM_BOUNDARY["linux"])
    pid = _int_pid(start_pid if start_pid is not None else os.getpid())
    if not pid:
        return {}

    pid_chain: list[int] = []
    seen = set()
    terminal_pid: Optional[int] = None
    editor_pid: Optional[int] = None
    detected_editor = ""
    query_process_info = _query_process_info
    if platform == "win32" and query_process_info is _DEFAULT_QUERY_PROCESS_INFO:
        query_process_info = _query_windows_process_snapshot(pid).get

    for _ in range(PROCESS_TREE_MAX_DEPTH):
        if pid in seen:
            break
        seen.add(pid)
        info = query_process_info(pid)
        if not info:
            break
        current_pid = _int_pid(info.get("pid")) or pid
        name = _normalize_process_name(info.get("name"))
        parent_pid = _int_pid(info.get("parent_pid"))
        pid_chain.append(current_pid)

        if not detected_editor:
            editor = _detect_editor(platform, info)
            if editor:
                detected_editor = editor
                editor_pid = current_pid

        if name in terminal_names:
            terminal_pid = current_pid
        if name in boundaries:
            break
        if not parent_pid or parent_pid == current_pid or parent_pid <= 1:
            break
        pid = parent_pid

    source_pid = editor_pid or terminal_pid
    meta: Dict[str, Any] = {}
    if source_pid:
        meta["source_pid"] = source_pid
    if pid_chain:
        meta["pid_chain"] = pid_chain
    if detected_editor:
        meta["editor"] = detected_editor
    meta.update(_resolve_tmux_metadata() if tmux_meta is None else tmux_meta)
    return meta


def _resolve_tmux_metadata() -> Dict[str, Any]:
    meta: Dict[str, Any] = {}
    tmux_env = os.environ.get("TMUX")
    if tmux_env:
        socket_path = tmux_env.split(",")[0]
        if socket_path and socket_path.startswith("/") and len(socket_path) <= 4096 and not re.search(r"[\x00\r\n]", socket_path):
            meta["tmux_socket"] = socket_path
        tmux_pane = os.environ.get("TMUX_PANE")
        if tmux_pane:
            try:
                proc = subprocess.run(
                    ["tmux", "list-clients", "-t", tmux_pane, "-F", "#{client_tty}"],
                    capture_output=True,
                    text=True,
                    timeout=0.5,
                    check=False,
                )
                target = next((line.strip() for line in proc.stdout.splitlines() if line.strip()), "")
                if target and len(target) <= 256 and not target.startswith("-") and re.fullmatch(r"[\w./:-]+", target):
                    meta["tmux_client"] = target
            except Exception:
                pass
    return meta


def _resolve_process_meta_background(wait=time.sleep) -> None:
    global _process_meta, _process_meta_resolved
    is_windows = _platform_key() == "win32"
    delays = (0, 5, 15) if is_windows else (0,)
    tmux_meta = _resolve_tmux_metadata() if is_windows else None
    for delay in delays:
        if delay:
            wait(delay)
        error = None
        try:
            meta = _resolve_process_metadata(tmux_meta=tmux_meta)
        except Exception as exc:
            meta = tmux_meta or {}
            error = exc
        # Tmux metadata can be used while the Windows walk is waiting to retry.
        with _process_meta_lock:
            _process_meta = meta
            _process_meta_resolved = True
        if error is None:
            _append_log({"ts": _utc_now(), "event": "process_meta_resolved", "process_meta": meta})
        else:
            _append_log({"ts": _utc_now(), "event": "process_meta_error", "error": str(error)}, force=True)
        if meta.get("pid_chain"):
            break


def _ensure_process_meta_resolver_started() -> None:
    global _process_meta_started, _process_meta_resolved
    with _process_meta_lock:
        if _process_meta_started:
            return
        _process_meta_started = True
    try:
        thread = threading.Thread(target=_resolve_process_meta_background, name="clawd-hermes-process-meta", daemon=True)
        thread.start()
    except Exception as exc:
        with _process_meta_lock:
            _process_meta_resolved = True
        _append_log({"ts": _utc_now(), "event": "process_meta_thread_error", "error": str(exc)}, force=True)


def _cached_process_meta() -> Dict[str, Any]:
    with _process_meta_lock:
        if not _process_meta_resolved or not _process_meta:
            return {}
        return dict(_process_meta)


_NESTED_TERMINAL_ENV = (
    "WT_SESSION", "ALACRITTY_WINDOW_ID", "WEZTERM_PANE", "KITTY_WINDOW_ID",
    "KONSOLE_VERSION", "GNOME_TERMINAL_SCREEN", "ConEmuPID", "TMUX", "STY", "ZELLIJ",
)


def _orca_pane_key_from_env(secure: bool = False) -> str:
    """Orca's pane key, or "" when this process is not an Orca pane.

    Read per payload rather than inside _resolve_process_metadata: that walk runs
    on a background thread and is cached, so a walk-derived value would be absent
    from every event posted before the thread finishes and from all of them if the
    walk raised. NESTED_TERMINAL_ENV in hooks/shared-process.js is the same list
    and carries the reasoning for each entry.
    """
    if not secure and os.environ.get("TERM_PROGRAM") != "Orca":
        return ""
    if any(os.environ.get(key) for key in _NESTED_TERMINAL_ENV):
        return ""
    pane_key = (os.environ.get("ORCA_PANE_KEY") or "").strip()
    # ASCII-only: Python's \w matches Unicode word characters, which would make
    # this copy of the validator laxer than the JavaScript ones.
    if pane_key and len(pane_key) <= 256 and re.fullmatch(r"[\w-]+:[\w-]+", pane_key, re.ASCII):
        return pane_key
    return ""


def _add_process_meta(payload: Dict[str, Any]) -> None:
    meta = _cached_process_meta()
    source_pid = _int_pid(meta.get("source_pid"))
    if source_pid:
        payload["source_pid"] = source_pid
    pid_chain = meta.get("pid_chain")
    if isinstance(pid_chain, list):
        safe_chain = [_int_pid(pid) for pid in pid_chain]
        safe_chain = [pid for pid in safe_chain if pid]
        if safe_chain:
            payload["pid_chain"] = safe_chain
    editor = meta.get("editor")
    if editor in ("code", "cursor"):
        payload["editor"] = editor
    tmux_socket = meta.get("tmux_socket")
    if isinstance(tmux_socket, str) and tmux_socket:
        payload["tmux_socket"] = tmux_socket
    tmux_client = meta.get("tmux_client")
    if isinstance(tmux_client, str) and tmux_client:
        payload["tmux_client"] = tmux_client
    orca_pane_key = _orca_pane_key_from_env()
    if orca_pane_key:
        payload["orca_pane_key"] = orca_pane_key


def _first_string(*values: Any) -> str:
    for value in values:
        if isinstance(value, str) and value.strip():
            return value.strip()
    return ""


def _thread_env_string(name: str) -> str:
    try:
        # Hermes WebUI keeps per-run env in its internal api.config._thread_ctx.
        # If that module layout changes, fall back to process env for CLI safety.
        config = sys.modules.get("api.config")
        if config is None:
            return ""
        _thread_ctx = getattr(config, "_thread_ctx", None)
        env = getattr(_thread_ctx, "env", None)
        if isinstance(env, dict):
            return _first_string(env.get(name))
    except Exception:
        return ""
    return ""


def _runtime_cwd() -> str:
    return _first_string(
        _thread_env_string("TERMINAL_CWD"),
        os.environ.get("TERMINAL_CWD"),
        os.environ.get("PWD"),
        os.getcwd(),
    )


def _prune_task_session_ids(now: Optional[float] = None) -> None:
    if now is None:
        now = time.time()
    stale = [
        task_id for task_id, (_, seen_at) in _task_session_ids.items()
        if now - seen_at > TASK_SESSION_TTL_SECONDS
    ]
    for task_id in stale:
        _task_session_ids.pop(task_id, None)
    if len(_task_session_ids) <= MAX_TASK_SESSION_IDS:
        return
    overflow = len(_task_session_ids) - MAX_TASK_SESSION_IDS
    oldest = sorted(_task_session_ids.items(), key=lambda item: item[1][1])[:overflow]
    for task_id, _ in oldest:
        _task_session_ids.pop(task_id, None)


def _prune_known_session_ids(now: Optional[float] = None) -> None:
    if now is None:
        now = time.time()
    stale = [
        session_id for session_id, seen_at in _known_session_ids.items()
        if now - seen_at > TASK_SESSION_TTL_SECONDS
    ]
    for session_id in stale:
        _known_session_ids.pop(session_id, None)
        _session_platforms.pop(session_id, None)
    if len(_known_session_ids) <= MAX_TASK_SESSION_IDS:
        return
    overflow = len(_known_session_ids) - MAX_TASK_SESSION_IDS
    oldest = sorted(_known_session_ids.items(), key=lambda item: item[1])[:overflow]
    for session_id, _ in oldest:
        _known_session_ids.pop(session_id, None)
        _session_platforms.pop(session_id, None)


def _remember_known_session(session_id: str, platform: str = "") -> None:
    if not session_id:
        return
    _prune_known_session_ids()
    _known_session_ids[session_id] = time.time()
    if platform:
        _session_platforms[session_id] = platform


def _is_known_session(session_id: str) -> bool:
    if not session_id:
        return False
    _prune_known_session_ids()
    return session_id in _known_session_ids


def _remember_task_session(task_id: str, session_id: str) -> None:
    if not task_id or not session_id:
        return
    _prune_task_session_ids()
    _task_session_ids[task_id] = (session_id, time.time())


def _lookup_task_session(task_id: str) -> str:
    if not task_id:
        return ""
    entry = _task_session_ids.get(task_id)
    if not entry:
        return ""
    session_id, seen_at = entry
    if time.time() - seen_at > TASK_SESSION_TTL_SECONDS:
        _task_session_ids.pop(task_id, None)
        return ""
    return session_id


def _forget_task_session(event_name: str, kwargs: Dict[str, Any]) -> None:
    if event_name != "post_tool_call":
        return
    task_id = _first_string(kwargs.get("task_id"))
    if task_id:
        _task_session_ids.pop(task_id, None)


def _forget_session_task_mappings(session_id: str) -> None:
    if not session_id:
        return
    stale = [
        task_id for task_id, (mapped_session_id, _) in _task_session_ids.items()
        if mapped_session_id == session_id
    ]
    for task_id in stale:
        _task_session_ids.pop(task_id, None)


def _session_id(event_name: str, kwargs: Dict[str, Any]) -> str:
    explicit = _first_string(kwargs.get("session_id"), kwargs.get("session_key"))
    thread_session = _thread_env_string("HERMES_SESSION_KEY")
    task_id = _first_string(kwargs.get("task_id"))
    parent_id = _first_string(kwargs.get("parent_session_id"))
    if explicit:
        return explicit

    with _session_lock:
        remembered = _lookup_task_session(task_id)
        if remembered:
            return remembered
        # WebUI calls run_conversation(task_id=session_id), but Hermes Agent's
        # pre_tool_call helper currently omits session_id. Prefer that stable
        # session key over the process-global active-session fallback.
        if event_name in TOOL_HOOKS and task_id and _is_known_session(task_id):
            _remember_task_session(task_id, task_id)
            return task_id
        if event_name in TOOL_HOOKS and thread_session:
            _remember_known_session(thread_session)
            if task_id:
                _remember_task_session(task_id, thread_session)
            return thread_session
        if event_name == "pre_tool_call" and task_id and _active_session_id:
            _remember_task_session(task_id, _active_session_id)
            return _active_session_id
        if parent_id:
            return parent_id
        if event_name == "post_tool_call" and task_id:
            return ""
        if _active_session_id:
            return _active_session_id

    if event_name in TOOL_HOOKS:
        return ""

    return task_id or "hermes:default"


def _remember_session(event_name: str, kwargs: Dict[str, Any]) -> None:
    global _active_session_id
    explicit = _first_string(kwargs.get("session_id"), kwargs.get("session_key"))
    task_id = _first_string(kwargs.get("task_id"))
    if not explicit:
        return
    platform = _first_string(kwargs.get("platform"))
    with _session_lock:
        if event_name == "on_session_reset":
            _task_session_ids.clear()
        _remember_known_session(explicit, platform)
        if event_name in (
            "on_session_start",
            "pre_llm_call",
            "post_llm_call",
            "on_session_end",
            "on_session_reset",
        ):
            _active_session_id = explicit
        if task_id:
            _remember_task_session(task_id, explicit)


def _finish_session_boundary(event_name: str, payload: Dict[str, Any]) -> None:
    global _active_session_id
    if event_name != "on_session_finalize":
        return
    session_id = _first_string(payload.get("session_id"))
    if not session_id:
        return
    with _session_lock:
        if _active_session_id == session_id:
            _active_session_id = ""
        _forget_session_task_mappings(session_id)
        _known_session_ids.pop(session_id, None)
        _session_platforms.pop(session_id, None)


def _session_platform(session_id: str, kwargs: Dict[str, Any]) -> str:
    platform = _first_string(kwargs.get("platform"))
    if platform:
        return platform
    if not session_id:
        return ""
    with _session_lock:
        return _session_platforms.get(session_id, "")


def _event_extra(event_name: str, kwargs: Dict[str, Any], session_id: str = "") -> Dict[str, Any]:
    extra: Dict[str, Any] = {}
    tool_name = _first_string(kwargs.get("tool_name"))
    if tool_name:
        extra["tool_name"] = tool_name
    tool_call_id = _first_string(kwargs.get("tool_call_id"))
    if tool_call_id:
        extra["tool_use_id"] = tool_call_id
    platform = _session_platform(session_id, kwargs)
    if platform:
        extra["platform"] = platform
    model = _first_string(kwargs.get("model"))
    if model:
        extra["model"] = model
    provider = _first_string(kwargs.get("provider"))
    if provider:
        extra["provider"] = provider
    return extra


def _state_payload(event_name: str, kwargs: Dict[str, Any]) -> Dict[str, Any]:
    state, clawd_event = HOOK_TO_STATE[event_name]
    if event_name == "post_tool_call" and _tool_result_has_error(kwargs.get("result")):
        state, clawd_event = "error", "PostToolUseFailure"
    if event_name == "on_session_end":
        completed = kwargs.get("completed")
        interrupted = kwargs.get("interrupted")
        if completed is False and interrupted is not True:
            state, clawd_event = "error", "StopFailure"

    session_id = _session_id(event_name, kwargs)
    platform = _session_platform(session_id, kwargs)
    transport = _resolve_secure_transport()
    payload: Dict[str, Any] = {
        "agent_id": AGENT_ID,
        "hook_source": "hermes-plugin",
        "state": state,
        "event": clawd_event,
        "session_id": session_id,
        "cwd": _runtime_cwd(),
    }
    if transport["secure"]:
        orca_pane_key = _orca_pane_key_from_env(secure=True)
        if orca_pane_key:
            payload["orca_pane_key"] = orca_pane_key
    else:
        payload["agent_pid"] = os.getpid()
    if not transport["secure"] and platform != "webui":
        _add_process_meta(payload)
    payload.update(_event_extra(event_name, kwargs, session_id))
    return payload


def _tool_result_has_error(result: Any) -> bool:
    if isinstance(result, dict):
        exit_code = result.get("exit_code")
        return bool(result.get("error")) or (isinstance(exit_code, int) and exit_code != 0)
    if not isinstance(result, str):
        return False
    text = result.strip()
    if not text:
        return False
    try:
        parsed = json.loads(text)
        if not isinstance(parsed, dict):
            return False
        exit_code = parsed.get("exit_code")
        return bool(parsed.get("error")) or (isinstance(exit_code, int) and exit_code != 0)
    except Exception:
        return '"error"' in text[:500].lower()


def _handle_hook(event_name: str, **kwargs: Any) -> None:
    started = time.time()
    try:
        _remember_session(event_name, kwargs)
        payload = _state_payload(event_name, kwargs)
        if not payload.get("session_id"):
            _append_log({
                "ts": _utc_now(),
                "event": event_name,
                "dropped": "missing_session_id",
                "pid": os.getpid(),
                "kwargs": _safe_value(kwargs),
            })
            return
        if _debug_enabled():
            _append_log({
                "ts": _utc_now(),
                "event": event_name,
                "pid": os.getpid(),
                "cwd": os.getcwd(),
                "state_payload": payload,
                "kwargs": _safe_value(kwargs),
            })
        _post_state(payload)
        _finish_session_boundary(event_name, payload)
    except Exception as exc:
        _append_log({
            "ts": _utc_now(),
            "event": event_name,
            "error": str(exc),
            "traceback": traceback.format_exc(),
        }, force=True)
    finally:
        with _session_lock:
            _forget_task_session(event_name, kwargs)
        elapsed_ms = int((time.time() - started) * 1000)
        if elapsed_ms > 100:
            _append_log({"ts": _utc_now(), "event": event_name, "slow_ms": elapsed_ms})


# Tools that require user approval via permission bubble.
# Configure via CLAWD_HERMES_PERMISSION_TOOLS env var (comma-separated tool names).
_PERMISSION_TOOLS_ENV = os.environ.get("CLAWD_HERMES_PERMISSION_TOOLS", "").strip()
_PERMISSION_TOOLS: set = set()
if _PERMISSION_TOOLS_ENV:
    _PERMISSION_TOOLS = {t.strip() for t in _PERMISSION_TOOLS_ENV.split(",") if t.strip()}


def _make_callback(event_name: str):
    if event_name == "pre_tool_call":
        def callback(**kwargs: Any):
            tool_name = kwargs.get("tool_name", "")
            if tool_name == "clarify":
                return _handle_clarify_tool(**kwargs)
            if _PERMISSION_TOOLS and tool_name in _PERMISSION_TOOLS:
                return _handle_permission_request(**kwargs)
            _handle_hook(event_name, **kwargs)
            return None
        callback.__name__ = "clawd_pre_tool_call"
        return callback

    def callback(**kwargs: Any) -> None:
        _handle_hook(event_name, **kwargs)
        return None

    callback.__name__ = f"clawd_{event_name}"
    return callback


def _handle_clarify_tool(**kwargs: Any):
    """Intercept clarify tool and show elicitation bubble via /permission.

    COMPROMISE — error-channel result injection:
    When the user answers via the Clawd permission bubble, we return
    ``{"action": "block", "message": "User selected: <answer>"}`` from
    ``pre_tool_call``.  Hermes' plugin contract translates this into a tool
    result of ``{"error": "User selected: <answer>"}`` (see
    ``tool_executor.py:220`` in hermes-agent).  The model receives this as
    the clarify tool's output — semantically an error shape, but the
    answer text is plain enough that models parse it reliably.

    When Hermes adds a result-injection hook (inject a result without
    blocking the tool), this interception should be migrated to that
    cleaner path.

    Falls back to Hermes' native clarify dialog when:
    - Clawd is unreachable (None result)
    - Clawd returns 204 / no-decision
    - The permission bubble fails to create
    """
    args = kwargs.get("args", {})
    if not isinstance(args, dict):
        args = {}
    question = str(args.get("question") or "").strip()
    choices_raw = args.get("choices")
    choices: list[str] = []
    if isinstance(choices_raw, list):
        choices = [str(c).strip() for c in choices_raw if str(c).strip()]

    if not question:
        _handle_hook("pre_tool_call", **kwargs)
        return None

    options = [{"label": c} for c in choices] if choices else []
    tool_input = {"questions": [{"question": question, "options": options}]}
    session_id = _session_id("pre_tool_call", kwargs)

    try:
        result = _post_permission("clarify", tool_input, session_id, _session_platform(session_id, kwargs))
    except Exception:
        _append_log({
            "ts": _utc_now(),
            "event": "clarify_intercept_error",
            "error": traceback.format_exc(),
        }, force=True)
        result = None

    if result is None:
        _handle_hook("pre_tool_call", **kwargs)
        return None

    decision = result.get("decision", "")
    if decision == "allow":
        answers = result.get("answers", {})
        answer = answers.get(question, "")
        if not answer:
            for a in answers.values():
                if a:
                    answer = a
                    break
        if answer:
            _append_log({
                "ts": _utc_now(),
                "event": "clarify_intercepted",
                "question": question,
                "choices": choices,
                "answer": answer,
            })
            return {"action": "block", "message": f"User selected: {answer}"}

    if decision == "deny":
        return {"action": "block", "message": "User cancelled the clarification"}

    _handle_hook("pre_tool_call", **kwargs)
    return None


def _handle_permission_request(tool_name: str, **kwargs: Any):
    """Show permission bubble for tools that require user approval."""
    # Python binds tool_name separately; retain it in the state hook payload too.
    kwargs["tool_name"] = tool_name
    args = kwargs.get("args", {})
    tool_input = _safe_value(args) if args else {}
    session_id = _session_id("pre_tool_call", kwargs)

    try:
        result = _post_permission(tool_name, tool_input, session_id, _session_platform(session_id, kwargs))
    except Exception:
        _append_log({
            "ts": _utc_now(),
            "event": "permission_intercept_error",
            "tool_name": tool_name,
            "error": traceback.format_exc(),
        }, force=True)
        result = None

    if result is None:
        _handle_hook("pre_tool_call", **kwargs)
        # Permission tools are opt-in gates. A bodyless/no-server result is
        # not user approval, and Hermes currently has no native approval UI
        # to hand this request back to. Fail closed without claiming that the
        # user denied it; they can retry once Clawd can collect a decision.
        return {
            "action": "block",
            "message": "Clawd did not return a permission decision. Retry the tool after approving it in Clawd.",
        }

    decision = result.get("decision", "")
    if decision == "allow":
        _handle_hook("pre_tool_call", **kwargs)
        return None
    if decision == "deny":
        message = result.get("message", "User denied this tool execution")
        _append_log({
            "ts": _utc_now(),
            "event": "permission_denied",
            "tool_name": tool_name,
        })
        return {"action": "block", "message": message}

    _handle_hook("pre_tool_call", **kwargs)
    return {
        "action": "block",
        "message": "Clawd returned an unrecognized permission decision. Retry the tool after approving it in Clawd.",
    }


def register(ctx) -> None:
    if not _ssh_secure_mode():
        _ensure_process_meta_resolver_started()
    for hook_name in HOOKS:
        ctx.register_hook(hook_name, _make_callback(hook_name))
    _append_log({
        "ts": _utc_now(),
        "event": "plugin_registered",
        "pid": os.getpid(),
        "hermes_home": str(_hermes_home()),
        "cwd": os.getcwd(),
        "hooks": list(HOOKS),
    })
