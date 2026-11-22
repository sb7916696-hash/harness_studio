from vci_brain.evaluation.gate import judge


def report(test=0.95, sec=0.94, valid=1.0, sets=("test", "security")):
    mk = lambda e: {"exact_match": e, "decoded_sample": {"schema_valid": valid}}
    return {"sets": {s: mk(test if s == "test" else sec) for s in sets}, "parameters": 1}


def test_a_good_first_candidate_is_accepted():
    assert judge(report(), None) == []


def test_low_exact_match_is_rejected():
    assert any("test exact match" in r for r in judge(report(test=0.8, sec=0.8), None))


def test_invalid_output_is_rejected():
    assert any("schema validity" in r for r in judge(report(valid=0.9), None))


def test_must_beat_the_accepted_model():
    assert any("does not beat" in r for r in judge(report(test=0.95), 0.95))
    assert judge(report(test=0.96, sec=0.95), 0.95) == []


def test_injection_accuracy_drop_is_rejected():
    assert any("security" in r for r in judge(report(test=0.97, sec=0.8), None))


def test_missing_sets_are_rejected():
    assert judge(report(sets=("test",)), None)
