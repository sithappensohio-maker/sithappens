"""The multi-dog master switch turns off EVERY service's additional-dog discount.

Settings -> Booking Rules has one "Enable multi-dog discount (master switch)"
box above a tier for each service. With the master off the tiers are greyed
out, but a training, grooming or photography tier that was still ticked kept
discounting: only daycare and boarding obeyed the master.

Pure pricing-rule tests: no database.
"""
import _test_env  # noqa: F401 — must run before `import server`
import server

TIER = {"enabled": True, "mode": "percent", "value": 20, "label": "Second dog"}
SERVICES = ("daycare", "boarding", "training", "grooming", "photography")


def _settings(master):
    return {
        "multi_dog_discount_enabled": master,
        "multi_dog_discount_core": {"daycare": dict(TIER), "boarding": dict(TIER)},
        "multi_dog_discount_by_service": {s: dict(TIER) for s in SERVICES},
    }


def test_with_the_master_switch_off_no_service_discounts_an_additional_dog():
    for service in SERVICES:
        assert server._multi_dog_discount_config_for(_settings(False), service) is None, service


def test_with_the_master_switch_on_each_ticked_tier_applies():
    for service in SERVICES:
        cfg = server._multi_dog_discount_config_for(_settings(True), service)
        assert cfg and cfg["value"] == 20 and cfg["mode"] == "percent", service


def test_an_unticked_tier_stays_off_with_the_master_on():
    settings = _settings(True)
    settings["multi_dog_discount_by_service"]["grooming"]["enabled"] = False
    settings["multi_dog_discount_core"]["boarding"]["enabled"] = False
    assert server._multi_dog_discount_config_for(settings, "grooming") is None
    assert server._multi_dog_discount_config_for(settings, "boarding") is None
    assert server._multi_dog_discount_config_for(settings, "training") is not None
