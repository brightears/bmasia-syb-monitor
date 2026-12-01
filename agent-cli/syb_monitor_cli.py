#!/usr/bin/env python3
"""
syb_monitor_cli.py: command-line access to BMAsia's SYB Monitor for agents.

Standard library only (Python 3.8+). Every command prints JSON to stdout.
On failure it prints {"ok": false, "error": ..., "status": ..., "hint": ...}
to stderr and exits 1 (2 for bad arguments).

SETUP
    export SYB_MONITOR_URL=https://bmasia-syb-monitor.onrender.com
    export SYB_MONITOR_TOKEN=<your named agent token>
    python3 syb_monitor_cli.py whoami      # check the token works and see who you are

WHAT THE MONITOR DOES (read this before changing anything)
    The SYB Monitor watches Soundtrack Your Brand (SYB) accounts that BMAsia has
    added to it. For each added account it keeps its sound zones. A zone that is
    "ticked" (monitored) has an approved BASELINE: the playlist or schedule it
    should play. Every 10 minutes a poller reads SYB. If a monitored zone is off
    its baseline and the account has AUTO-REVERT on, the poller switches the zone
    back. "Prevention" (lockdown) sets SYB account settings so staff tablets
    can't change the music.

    Everything you change takes effect straight away (there is no approval queue)
    and is recorded under your name. The monitor's ops channel (Google Chat
    and/or Telegram) gets one line per change, e.g. "SYB Monitor: Nina set baseline of Acme Hotel / Lobby to Chill Mix".
    Act only on a request you were actually given. Check the current state with
    `account` before you change it, and tell the requester what you did.

NAMING ACCOUNTS AND ZONES
    Read commands: ACCOUNT can be the SYB account ID, the exact business name,
    or any part of the name that matches only one tracked account (case and
    accents ignored). ZONE works the same way within that account.
    Write commands are strict: the ID, or the exact name (case ignored). A near
    miss fails and lists similar names ("similar"). If an exact name matches
    more than one (e.g. two zones called "Lobby" in different locations), the
    command fails and lists the candidates with ID, location, current source and
    baseline. Use the ID then.

COMMANDS
  Read (no changes):
    whoami                              who your token resolves to
    syb-accounts [--search TEXT]        every SYB account the monitor's SYB token can
                                        see, tracked or not (slow, pages through all)
    accounts [--monitored]              tracked accounts with zones, baselines, open alerts
    account ACCOUNT                     one tracked account with its zones
    sources ACCOUNT [--search TEXT]     playlists + schedules in the account's SYB music
                                        library: the IDs you can use as a baseline
    alerts [--account A] [--all] [--action X] [--limit N]
                                        alerts, newest first (open only unless --all)
    alert ALERT_ID                      one alert in full
    audit [--account A] [--actor LABEL] [--limit N]
                                        the change record (who changed what, when)

  Write (each one is recorded and announced):
    add-account SYB_ACCOUNT             start tracking an SYB account (ID or name from
                                        syb-accounts) and load its zones. Nothing is
                                        monitored yet and nothing changes in SYB.
    sync ACCOUNT                        reload zones from SYB; if the account is monitored,
                                        also run one poll (which can auto-revert drift)
    tick ACCOUNT ZONE [ZONE ...] | --all
                                        monitor these zones. If auto-revert is on and the
                                        zone has a baseline, the poller will switch the zone
                                        back to that baseline within ~10 minutes.
    untick ACCOUNT ZONE [ZONE ...] | --all
                                        stop monitoring these zones (e.g. during a campaign).
                                        Their baselines are kept for when you tick them again.
    set-baseline ACCOUNT ZONE (--current | --source ID) [--revert-now]
                                        --current: whatever the zone plays right now (read live
                                        from SYB; fails if SYB can't be read) becomes the
                                        baseline. --source: a playlist/schedule ID (from
                                        `sources` or your own SYB tools); the monitor checks it
                                        exists in SYB, and adds a "warnings" entry (also printed
                                        to stderr) if it isn't in the account's music library.
                                        Curated SYB playlists are fine; just make sure it's the
                                        one you meant. This only STORES the baseline. Add
                                        --revert-now to switch the zone to it immediately;
                                        otherwise it switches at the next poll if the zone is
                                        ticked and auto-revert is on. If the baseline is stored
                                        but the switch fails, the error says so (exit 1).
    revert ACCOUNT ZONE                 switch the zone to its baseline now (SYB write)
    auto-revert ACCOUNT on|off          turn automatic switch-back on/off for the account
                                        ("on" needs at least one ticked zone with a baseline)
    monitoring ACCOUNT on|off           turn monitoring of the whole account on/off
    prevention ACCOUNT                  apply lockdown settings in SYB (account must be
                                        monitored). There is no "remove lockdown" command.
    resolve-alert ALERT_ID {acknowledged,ignored,manual-reverted} [--note TEXT]
    prune-alerts --before ISO_TIME [--action X] [--only-open] --yes
                                        delete old alert rows (history is lost)
    delete-account ACCOUNT --yes        stop tracking an account. Deletes its zones,
                                        baselines and alerts in the monitor. SYB is not
                                        touched. Only do this when asked to.

TYPICAL REQUESTS
    "Monitor the lobby at Acme and keep it on what's playing now":
        add-account "Acme Hotel"        (skip if `accounts` already lists it)
        set-baseline Acme Lobby --current
        tick Acme Lobby
        auto-revert Acme on
    "Pause monitoring at Acme for the Christmas campaign":
        untick Acme --all               (or name the zones)
        ... later: tick Acme --all
    "Acme's lobby should play the schedule 'Day Mix' from now on":
        sources Acme --search "day mix" -> take the schedule ID
        set-baseline Acme Lobby --source <ID> --revert-now

ERRORS
    401: token wrong, or not configured on the server (AGENT_TOKENS on Render).
    404: account/zone/alert not found in the monitor (try `accounts`, or `add-account`).
    400: request refused; the message says why (e.g. no baseline yet, unknown source ID).
    429: SYB is rate-limiting; wait and retry.
    422: a revert ran but SYB still plays something else (often a SONOS zone).
    502: SYB itself failed or refused (outage, permission); the message says which.
"""

import argparse
import json
import os
import socket
import sys
import unicodedata
import urllib.error
import urllib.parse
import urllib.request

TIMEOUT_SECONDS = 180
USER_AGENT = "syb-monitor-agent-cli/1.0"


class CliError(Exception):
    def __init__(self, message, status=None, hint=None, detail=None):
        super().__init__(message)
        self.message = message
        self.status = status
        self.hint = hint
        self.detail = detail


HINTS = {
    401: "Token rejected. Check SYB_MONITOR_TOKEN, and that the server has it in AGENT_TOKENS.",
    404: "Not found in the monitor. List with `accounts` / `alerts`, or add the account with `add-account`.",
    429: "SYB is rate-limiting the monitor. Wait a minute and retry.",
    502: "SYB returned an error or was unreachable; the message carries SYB's reason. Retry later if it looks transient.",
    503: "The monitor is starting or down (Render). Retry in a minute.",
}


# ───────────────────────────── HTTP ─────────────────────────────


def _config():
    base = os.environ.get("SYB_MONITOR_URL", "").strip().rstrip("/")
    token = os.environ.get("SYB_MONITOR_TOKEN", "").strip()
    if not base:
        raise CliError(
            "SYB_MONITOR_URL is not set",
            hint="export SYB_MONITOR_URL=https://bmasia-syb-monitor.onrender.com",
        )
    if not token:
        raise CliError("SYB_MONITOR_TOKEN is not set", hint="Export your named agent token.")
    return base, token


def api(method, path, body=None, query=None):
    base, token = _config()
    url = base + path
    if query:
        clean = {k: v for k, v in query.items() if v is not None and v is not False}
        if clean:
            url += "?" + urllib.parse.urlencode(clean)
    data = None
    headers = {
        "Authorization": "Bearer " + token,
        "Accept": "application/json",
        "User-Agent": USER_AGENT,
    }
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=TIMEOUT_SECONDS) as resp:
            raw = resp.read().decode("utf-8", "replace")
            status = resp.status
        if not raw:
            return {}
        try:
            return json.loads(raw)
        except ValueError:
            raise CliError(
                "The monitor answered HTTP %d but not with JSON: %s" % (status, raw[:200].strip()),
                status=status,
                hint="Check SYB_MONITOR_URL points at the monitor (not a proxy or maintenance page).",
            )
    except urllib.error.HTTPError as e:
        raw = e.read().decode("utf-8", "replace")
        try:
            payload = json.loads(raw)
        except ValueError:
            payload = {"error": "HTTP %d with a non-JSON body: %s" % (e.code, raw[:200].strip() or e.reason)}
        message = payload.get("error") if isinstance(payload, dict) else None
        detail = {k: v for k, v in payload.items() if k != "error"} if isinstance(payload, dict) else None
        raise CliError(
            message or "HTTP %d %s" % (e.code, e.reason),
            status=e.code,
            hint=HINTS.get(e.code),
            detail=detail or None,
        )
    except urllib.error.URLError as e:
        raise CliError(
            "Could not reach %s: %s" % (base, e.reason),
            hint="Check SYB_MONITOR_URL and the network. Render may be cold-starting; retry.",
        )
    except (TimeoutError, socket.timeout):
        raise CliError("Timed out after %ds calling %s" % (TIMEOUT_SECONDS, path))


def warn(msg):
    sys.stderr.write("warning: %s\n" % msg)


def q(s):
    return urllib.parse.quote(s, safe="")


# ───────────────────────────── Name resolution ─────────────────────────────


def fold(s):
    s = unicodedata.normalize("NFD", s or "")
    return "".join(c for c in s if unicodedata.category(c) != "Mn").lower().strip()


def describe(it, name_key):
    """Enough fields for an agent to tell look-alike candidates apart."""
    d = {"id": it.get("id"), name_key: it.get(name_key)}
    for k in ("locationName", "monitored", "lastSeenPlayFromName", "approvedPlayFromName"):
        if k in it:
            d[k] = it.get(k)
    return d


def pick(items, ref, kind, name_key, strict=False):
    """Find one item by ID or name.

    strict (all write commands): only the exact ID, or the exact name ignoring
    case and surrounding spaces. Otherwise (reads) also accent-insensitive and
    a unique substring.
    """
    for it in items:
        if it.get("id") == ref:
            return it
    want = ref.strip().casefold()
    exact = [it for it in items if (it.get(name_key) or "").strip().casefold() == want]
    if not strict and not exact:
        f = fold(ref)
        exact = [it for it in items if fold(it.get(name_key)) == f]
    if len(exact) == 1:
        return exact[0]
    if exact:
        candidates = exact
    elif strict:
        f = fold(ref)
        near = [it for it in items if f and f in fold(it.get(name_key))]
        raise CliError(
            'No %s has the exact name or ID "%s". Write commands need the exact name or the ID.' % (kind, ref),
            status=404,
            detail={"similar": [describe(it, name_key) for it in near[:25]]} if near else None,
        )
    else:
        f = fold(ref)
        candidates = [it for it in items if f and f in fold(it.get(name_key))]
        if len(candidates) == 1:
            return candidates[0]
        if not candidates:
            raise CliError('No %s matches "%s".' % (kind, ref), status=404, hint=HINTS[404])
    raise CliError(
        'More than one %s matches "%s" (%d found); use the ID.' % (kind, ref, len(candidates)),
        detail={"candidates": [describe(it, name_key) for it in candidates[:25]]},
    )


def resolve_account(ref, strict=False):
    accounts = api("GET", "/api/accounts")["accounts"]
    return pick(accounts, ref, "tracked account", "businessName", strict)


def resolve_zone(account, ref, strict=False):
    return pick(account.get("zones", []), ref, "zone on %s" % account.get("businessName"), "name", strict)


def write_target(account_ref, zone_ref=None):
    """Strict lookup for write commands: (account, zone or None)."""
    acc = resolve_account(account_ref, strict=True)
    zone = resolve_zone(acc, zone_ref, strict=True) if zone_ref is not None else None
    return acc, zone


# ───────────────────────────── Commands ─────────────────────────────


def cmd_whoami(a):
    return api("GET", "/api/whoami")


def cmd_syb_accounts(a):
    return api("GET", "/api/syb/accounts", query={"q": a.search})


def cmd_accounts(a):
    return api("GET", "/api/accounts", query={"monitored": "true" if a.monitored else None})


def cmd_account(a):
    acc = resolve_account(a.account)
    return api("GET", "/api/accounts/%s" % q(acc["id"]))


def cmd_sources(a):
    acc = resolve_account(a.account)
    return api("GET", "/api/accounts/%s/sources" % q(acc["id"]), query={"q": a.search})


def cmd_alerts(a):
    account_id = resolve_account(a.account)["id"] if a.account else None
    return api(
        "GET",
        "/api/alerts",
        query={
            "account": account_id,
            "status": "all" if a.all else None,
            "action": a.action,
            "limit": a.limit,
        },
    )


def cmd_alert(a):
    return api("GET", "/api/alerts/%s" % q(a.alert_id))


def cmd_audit(a):
    account_id = resolve_account(a.account)["id"] if a.account else None
    return api("GET", "/api/audit", query={"account": account_id, "actor": a.actor, "limit": a.limit})


def cmd_add_account(a):
    matches = api("GET", "/api/syb/accounts", query={"q": a.syb_account})["accounts"]
    target = pick(matches, a.syb_account, "SYB account", "businessName", strict=True)
    return api("POST", "/api/accounts", body={"accountId": target["id"]})


def cmd_sync(a):
    acc, _ = write_target(a.account)
    return api("POST", "/api/accounts/%s/sync" % q(acc["id"]))


def _set_monitored(a, monitored):
    if a.all and a.zones:
        raise CliError("Pass either zone names or --all, not both. Nothing changed.")
    if not a.all and not a.zones:
        raise CliError("Name at least one zone, or pass --all.")
    acc, _ = write_target(a.account)
    if a.all:
        zone_ids = "all"
    else:
        zone_ids = [resolve_zone(acc, z, strict=True)["id"] for z in a.zones]
    return api(
        "PATCH",
        "/api/accounts/%s/zones" % q(acc["id"]),
        body={"zoneIds": zone_ids, "monitored": monitored},
    )


def cmd_tick(a):
    return _set_monitored(a, True)


def cmd_untick(a):
    return _set_monitored(a, False)


def cmd_set_baseline(a):
    acc, zone = write_target(a.account, a.zone)
    body = {"captureBaseline": True}
    if a.source:
        body["overrideBaseline"] = {"playFromId": a.source}
    path = "/api/accounts/%s/zones/%s" % (q(acc["id"]), q(zone["id"]))
    baseline = api("PATCH", path, body=body)
    result = {"baseline": baseline}
    if baseline.get("warning"):
        result["warnings"] = [baseline["warning"]]
        warn(baseline["warning"])
    if a.revert_now:
        try:
            result["revert"] = api("POST", path + "/revert")
        except CliError as e:
            stored = baseline.get("approvedPlayFromName") or baseline.get("approvedPlayFromId")
            raise CliError(
                'Baseline WAS stored (%s), but switching the zone to it now FAILED: %s' % (stored, e.message),
                status=e.status,
                hint="The baseline stays set. Retry with `revert`, or the poller switches it if the zone is "
                "ticked and auto-revert is on.",
                detail={"baseline": baseline, "revertError": e.detail},
            )
    return result


def cmd_revert(a):
    acc, zone = write_target(a.account, a.zone)
    return api("POST", "/api/accounts/%s/zones/%s/revert" % (q(acc["id"]), q(zone["id"])))


def cmd_auto_revert(a):
    acc, _ = write_target(a.account)
    return api("PATCH", "/api/accounts/%s" % q(acc["id"]), body={"autoRevertEnabled": a.state == "on"})


def cmd_monitoring(a):
    acc, _ = write_target(a.account)
    return api("PATCH", "/api/accounts/%s" % q(acc["id"]), body={"monitored": a.state == "on"})


def cmd_prevention(a):
    acc, _ = write_target(a.account)
    return api("POST", "/api/accounts/%s/prevention" % q(acc["id"]))


def cmd_resolve_alert(a):
    body = {"resolution": a.resolution}
    if a.note:
        body["note"] = a.note
    return api("POST", "/api/alerts/%s/resolve" % q(a.alert_id), body=body)


def cmd_prune_alerts(a):
    if not a.yes:
        raise CliError("prune-alerts needs --yes. It permanently deletes alert history.")
    body = {"beforeIso": a.before}
    if a.action:
        body["action"] = a.action
    if a.only_open:
        body["onlyUnresolved"] = True
    return api("POST", "/api/alerts/prune", body=body)


def cmd_delete_account(a):
    if not a.yes:
        raise CliError(
            "delete-account needs --yes. It deletes the account's zones, baselines and alerts in the monitor.",
        )
    acc, _ = write_target(a.account)
    return api("DELETE", "/api/accounts/%s" % q(acc["id"]))


# ───────────────────────────── Parser ─────────────────────────────


class Parser(argparse.ArgumentParser):
    def error(self, message):
        sys.stderr.write(json.dumps({"ok": False, "error": message, "hint": "Run with -h for usage."}) + "\n")
        sys.exit(2)


def build_parser():
    p = Parser(
        prog="syb_monitor_cli.py",
        description="Agent CLI for the BMAsia SYB Monitor. See the module docstring for details.",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog=__doc__,
    )
    sub = p.add_subparsers(dest="command", parser_class=Parser)
    sub.required = True

    def add(name, fn, help_text):
        sp = sub.add_parser(name, help=help_text, description=help_text)
        sp.set_defaults(fn=fn)
        return sp

    add("whoami", cmd_whoami, "Show who your token resolves to")

    sp = add("syb-accounts", cmd_syb_accounts, "List/search all SYB accounts the monitor can see")
    sp.add_argument("--search", help="filter by name or exact ID")

    sp = add("accounts", cmd_accounts, "List tracked accounts with zones and baselines")
    sp.add_argument("--monitored", action="store_true", help="only accounts with monitoring on")

    sp = add("account", cmd_account, "Show one tracked account")
    sp.add_argument("account")

    sp = add("sources", cmd_sources, "List playlists/schedules in the account's SYB library")
    sp.add_argument("account")
    sp.add_argument("--search", help="filter by name")

    sp = add("alerts", cmd_alerts, "List alerts (open only unless --all)")
    sp.add_argument("--account")
    sp.add_argument("--all", action="store_true", help="include resolved alerts")
    sp.add_argument("--action", help="e.g. PLAY_FROM_CHANGED, PLAY_FROM_DRIFT, POLL_FAILED")
    sp.add_argument("--limit", type=int)

    sp = add("alert", cmd_alert, "Show one alert")
    sp.add_argument("alert_id")

    sp = add("audit", cmd_audit, "Show the change record")
    sp.add_argument("--account")
    sp.add_argument("--actor", help='exact label, e.g. "nina (agent)" or an email')
    sp.add_argument("--limit", type=int)

    sp = add("add-account", cmd_add_account, "Start tracking an SYB account and load its zones")
    sp.add_argument("syb_account", help="SYB account ID or business name")

    sp = add("sync", cmd_sync, "Reload zones from SYB (and poll if monitored)")
    sp.add_argument("account")

    for name, fn, text in (
        ("tick", cmd_tick, "Monitor zones"),
        ("untick", cmd_untick, "Stop monitoring zones"),
    ):
        sp = add(name, fn, text)
        sp.add_argument("account")
        sp.add_argument("zones", nargs="*")
        sp.add_argument("--all", action="store_true", help="every zone on the account")

    sp = add("set-baseline", cmd_set_baseline, "Set a zone's approved baseline")
    sp.add_argument("account")
    sp.add_argument("zone")
    g = sp.add_mutually_exclusive_group(required=True)
    g.add_argument("--current", action="store_true", help="what the zone plays right now")
    g.add_argument("--source", help="playlist or schedule ID")
    sp.add_argument("--revert-now", action="store_true", help="switch the zone to it immediately")

    sp = add("revert", cmd_revert, "Switch a zone to its baseline now")
    sp.add_argument("account")
    sp.add_argument("zone")

    sp = add("auto-revert", cmd_auto_revert, "Turn auto-revert on/off for an account")
    sp.add_argument("account")
    sp.add_argument("state", choices=["on", "off"])

    sp = add("monitoring", cmd_monitoring, "Turn monitoring of an account on/off")
    sp.add_argument("account")
    sp.add_argument("state", choices=["on", "off"])

    sp = add("prevention", cmd_prevention, "Apply lockdown settings in SYB")
    sp.add_argument("account")

    sp = add("resolve-alert", cmd_resolve_alert, "Resolve an open alert")
    sp.add_argument("alert_id")
    sp.add_argument("resolution", choices=["acknowledged", "ignored", "manual-reverted"])
    sp.add_argument("--note")

    sp = add("prune-alerts", cmd_prune_alerts, "Delete alerts older than a time")
    sp.add_argument("--before", required=True, help="ISO time, e.g. 2026-11-01T00:00:00Z")
    sp.add_argument("--action")
    sp.add_argument("--only-open", action="store_true")
    sp.add_argument("--yes", action="store_true", help="confirm")

    sp = add("delete-account", cmd_delete_account, "Stop tracking an account (local delete)")
    sp.add_argument("account")
    sp.add_argument("--yes", action="store_true", help="confirm")

    return p


def main(argv=None):
    args = build_parser().parse_args(argv)
    try:
        out = args.fn(args)
    except CliError as e:
        err = {"ok": False, "error": e.message}
        if e.status is not None:
            err["status"] = e.status
        if e.hint:
            err["hint"] = e.hint
        if e.detail:
            err["detail"] = e.detail
        sys.stderr.write(json.dumps(err, indent=2, ensure_ascii=False) + "\n")
        return 1
    sys.stdout.write(json.dumps(out, indent=2, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
