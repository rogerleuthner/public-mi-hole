# Copyright © 2026 Roger B. Leuthner. All rights reserved.  This software is provided for informational and educational purposes. Use of this software does not imply endorsement by the author of any particular use or application. The author assumes no responsibility or liability for any damages or consequences arising from its use.

"""Filtering mode, per-device overrides and the shared allowlist.

Plain Python with no hardware imports, so it can be tested on a desktop.
"""

import os

try:
    import ujson as json
except ImportError:
    import json

SETTINGS_FILE = "filter.json"

MODES = ("blocklist", "allowlist")

MAX_ALLOW = 500
MAX_DEVICES = 64
MAX_DEVICE_NAME = 32

# Reasons shown in the dashboard's activity list.
ON_ALLOWLIST = "On allowlist"
NOT_ON_ALLOWLIST = "Not on allowlist"
IN_BLOCKLIST = "In blocklist"

_LABEL_CHARS = "abcdefghijklmnopqrstuvwxyz0123456789_-"


def normalize_domain(value):
    """Return the cleaned domain, or raise ValueError."""
    if not isinstance(value, str):
        raise ValueError("domain must be text")

    name = value.strip().lower()

    if name.endswith("."):
        name = name[:-1]

    labels = name.split(".")

    # A single label such as "com" would allow a whole TLD.
    if len(name) > 253 or len(labels) < 2:
        raise ValueError("not a full domain name: " + value[:64])

    for label in labels:
        if not 0 < len(label) <= 63:
            raise ValueError("invalid domain: " + value[:64])

        for char in label:
            if char not in _LABEL_CHARS:
                raise ValueError("invalid domain: " + value[:64])

    return name


def _is_ipv4(value):
    parts = value.split(".")

    if len(parts) != 4:
        return False

    for part in parts:
        if not part or len(part) > 3:
            return False

        for char in part:
            if char not in "0123456789":
                return False

        # Reject "011": it would never match a client address.
        if str(int(part)) != part or int(part) > 255:
            return False

    return True


def validate(data):
    """Return a clean settings dict, or raise ValueError."""
    if not isinstance(data, dict):
        raise ValueError("settings must be an object")

    mode = data.get("mode", "blocklist")

    if mode not in MODES:
        raise ValueError("unknown mode")

    allow = data.get("allow", [])

    if not isinstance(allow, list) or len(allow) > MAX_ALLOW:
        raise ValueError("allow must be a list of at most %d names" % MAX_ALLOW)

    names = []
    seen = set()

    for item in allow:
        name = normalize_domain(item)

        if name not in seen:
            seen.add(name)
            names.append(name)

    devices = data.get("devices", {})

    if not isinstance(devices, dict) or len(devices) > MAX_DEVICES:
        raise ValueError("devices must have at most %d entries" % MAX_DEVICES)

    clean = {}
    strict = mode == "allowlist"

    for ip, entry in devices.items():
        if not _is_ipv4(ip):
            raise ValueError("invalid IP address: " + ip[:64])

        if not isinstance(entry, dict):
            raise ValueError("invalid device entry")

        item = {}
        label = entry.get("name", "")

        if not isinstance(label, str):
            raise ValueError("device name must be text")

        label = label.strip()

        if len(label) > MAX_DEVICE_NAME:
            raise ValueError("device name is too long")

        if label:
            item["name"] = label

        override = entry.get("mode")

        if override is not None:
            if override not in MODES:
                raise ValueError("unknown device mode")

            item["mode"] = override
            strict = strict or override == "allowlist"

        clean[ip] = item

    if strict and not names:
        raise ValueError("allowlist mode needs at least one allowed name")

    return {"mode": mode, "allow": names, "devices": clean}


class FilterSettings:
    def __init__(self, filename=SETTINGS_FILE):
        self.filename = filename
        self._apply({"mode": "blocklist", "allow": [], "devices": {}})
        self.load()

    def load(self):
        """Load saved settings. A missing or bad file keeps the defaults."""
        try:
            with open(self.filename) as f:
                self._apply(validate(json.loads(f.read())))
        except OSError:
            pass
        except (ValueError, TypeError, AttributeError) as exc:
            print("Ignoring invalid", self.filename, exc)

    def update(self, data):
        """Validate, save, then apply. Nothing changes if either step fails."""
        clean = validate(data)
        temp = self.filename + ".new"

        with open(temp, "w") as f:
            f.write(json.dumps(clean))

        try:
            os.rename(temp, self.filename)
        except OSError:
            # Filesystems that will not rename over an existing file.
            os.remove(self.filename)
            os.rename(temp, self.filename)

        self._apply(clean)

    def _apply(self, data):
        self.data = data
        self._allow = set(data["allow"])

    def is_allowed(self, domain):
        """True if the domain or one of its parents is on the allowlist."""
        while True:
            if domain in self._allow:
                return True

            dot = domain.find(".")

            if dot < 0:
                return False

            domain = domain[dot + 1:]

    def mode_for(self, client_ip):
        device = self.data["devices"].get(client_ip)

        if device and "mode" in device:
            return device["mode"]

        return self.data["mode"]

    def decide(self, database, packet, domain, client_ip):
        """Return (blocked, reason) for one query."""
        if self.is_allowed(domain):
            return False, ON_ALLOWLIST

        if self.mode_for(client_ip) == "allowlist":
            return True, NOT_ON_ALLOWLIST

        if database.contains_qname_or_parent(packet, 12):
            return True, IN_BLOCKLIST

        return False, None
