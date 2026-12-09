# Copyright © 2026 Roger B. Leuthner. All rights reserved.  This software is provided for informational and educational purposes. Use of this software does not imply endorsement by the author of any particular use or application. The author assumes no responsibility or liability for any damages or consequences arising from its use.

import os
import tempfile
import unittest

from filtering import FilterSettings, validate


class Database:
    """Stands in for dns.db: the packet is just the domain."""

    def contains_qname_or_parent(self, packet, offset):
        return packet.endswith("ads.example")


class TestFiltering(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.path = os.path.join(self.folder.name, "filter.json")
        self.settings = FilterSettings(self.path)

    def tearDown(self):
        self.folder.cleanup()

    def blocked(self, domain, ip="192.168.1.2"):
        return self.settings.decide(Database(), domain, domain, ip)[0]

    def test_defaults_to_blocklist(self):
        self.assertTrue(self.blocked("x.ads.example"))
        self.assertFalse(self.blocked("python.org"))

    def test_allowlist_overrides_blocklist_including_subdomains(self):
        self.settings.update({"allow": ["Good.ADS.example."]})
        self.assertFalse(self.blocked("good.ads.example"))
        self.assertFalse(self.blocked("a.good.ads.example"))
        self.assertTrue(self.blocked("ads.example"))
        self.assertTrue(self.blocked("notgood.ads.example"))

    def test_device_override_in_both_directions(self):
        data = {"allow": ["github.com"],
                "devices": {"192.168.1.60": {"mode": "allowlist"}}}
        self.settings.update(data)
        self.assertTrue(self.blocked("python.org", "192.168.1.60"))
        self.assertFalse(self.blocked("python.org"))

        data["mode"] = "allowlist"
        data["devices"]["192.168.1.60"]["mode"] = "blocklist"
        self.settings.update(data)
        self.assertFalse(self.blocked("python.org", "192.168.1.60"))
        self.assertTrue(self.blocked("python.org"))

    def test_saved_settings_survive_restart(self):
        self.settings.update({"allow": ["a.com"]})
        self.settings.update({"allow": ["b.com"]})
        self.assertEqual(FilterSettings(self.path).data["allow"], ["b.com"])

    def test_bad_file_falls_back_to_defaults(self):
        for text in ("not json", "[1]", '{"mode": "x"}', '{"devices": []}'):
            with open(self.path, "w") as f:
                f.write(text)
            self.assertEqual(FilterSettings(self.path).data["mode"], "blocklist")

    def test_rejects_invalid_settings(self):
        for data in (
            {"mode": "allowlist"},
            {"devices": {"192.168.1.5": {"mode": "allowlist"}}},
            {"allow": ["com"]},
            {"allow": ["bad domain.com"]},
            {"devices": {"192.168.1.011": {}}},
            {"devices": {"192.168.1.999": {}}},
            {"devices": {"192.168.1.5": {"name": "x" * 33}}},
        ):
            with self.assertRaises(ValueError, msg=str(data)):
                validate(data)


if __name__ == "__main__":
    unittest.main()
