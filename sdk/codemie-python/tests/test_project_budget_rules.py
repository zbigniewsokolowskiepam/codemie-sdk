# Copyright 2026 EPAM Systems, Inc. ("EPAM")
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.

"""Unit tests for project budget split rules and the active-group pick."""

import json
from pathlib import Path

import pytest

from codemie_sdk.models.project_budget import ProjectBudgetError, ProjectBudgetGroup
from codemie_sdk.services.project_budget_rules import (
    active_group,
    explicit_split,
    require_positive,
    resolve_split,
    round_cents,
    validate_assign,
)

CASES_PATH = (
    Path(__file__).resolve().parents[2]
    / "shared-test-cases"
    / "project-budget-split.json"
)


_SPECIAL_NUMBERS = {
    "NaN": float("nan"),
    "Infinity": float("inf"),
    "-Infinity": float("-inf"),
}


def _num(value):
    """JSON cannot hold NaN or Infinity: the case table writes them as strings."""
    return _SPECIAL_NUMBERS[value] if isinstance(value, str) else value


CASES = json.loads(CASES_PATH.read_text(encoding="utf-8"))


def test_case_table_is_not_empty():
    assert len(CASES) > 0


@pytest.mark.parametrize("case", CASES, ids=[c["name"] for c in CASES])
def test_shared_split_case(case):
    categories = (
        {k: _num(v) for k, v in case["categories"].items()}
        if case["categories"]
        else None
    )

    def run():
        validate_assign(_num(case["total"]))
        return resolve_split(categories)

    expect = case["expect"]
    if "split" in expect:
        assert run() == expect["split"]
    else:
        with pytest.raises(ProjectBudgetError) as info:
            run()
        assert info.value.kind == "invalid_request"
        assert expect["error"] in str(info.value)


def test_an_int_too_large_for_a_float_is_invalid_request_not_overflow():
    huge = 10**400
    with pytest.raises(ProjectBudgetError) as total:
        validate_assign(huge)
    assert total.value.kind == "invalid_request"
    assert "must be finite" in str(total.value)
    with pytest.raises(ProjectBudgetError) as pct:
        resolve_split({"cli": huge})
    assert pct.value.kind == "invalid_request"
    assert "must be finite" in str(pct.value)


def _group(group_id, deleted_at=None):
    return {
        "group_id": group_id,
        "project_name": "demo",
        "name": group_id,
        "budget_duration": "30d",
        "total_amount": 100,
        "created_by": "someone",
        "deleted_at": deleted_at,
        "categories": [],
    }


def test_active_group_empty_list_reports_no_budget_naming_project():
    with pytest.raises(ProjectBudgetError) as info:
        active_group([], "demo")
    assert info.value.kind == "no_budget"
    assert info.value.project == "demo"
    assert "project has no budget" in str(info.value)
    assert "demo" in str(info.value)


def test_active_group_all_removed_reports_no_budget():
    with pytest.raises(ProjectBudgetError) as info:
        active_group([_group("a", "2026-01-01T00:00:00Z")], "demo")
    assert info.value.kind == "no_budget"


def test_active_group_returns_the_one_active_item_among_removed():
    active = _group("b")
    result = active_group(
        [
            _group("a", "2026-01-01T00:00:00Z"),
            active,
            _group("c", "2026-02-01T00:00:00Z"),
        ],
        "demo",
    )
    assert result is active


def test_active_group_treats_absent_deleted_at_as_active():
    active = _group("a")
    del active["deleted_at"]
    assert active_group([active], "demo") is active


def test_active_group_rejects_two_active_groups():
    with pytest.raises(ProjectBudgetError) as info:
        active_group([_group("a"), _group("b")], "demo")
    assert info.value.kind == "multiple_active_groups"
    assert info.value.project == "demo"
    assert "2 active budget groups (expected one)" in str(info.value)


def test_active_group_accepts_group_models():
    removed = ProjectBudgetGroup.model_validate(_group("a", "2026-01-01T00:00:00Z"))
    active = ProjectBudgetGroup.model_validate(_group("b"))
    assert active_group([removed, active], "demo") is active


def test_project_budget_error_defaults_and_fields():
    err = ProjectBudgetError(kind="no_budget", project="demo")
    assert isinstance(err, Exception)
    assert err.kind == "no_budget"
    assert err.project == "demo"
    assert err.cause is None
    cause = RuntimeError("boom")
    err = ProjectBudgetError(kind="unavailable", message="x", cause=cause)
    assert err.cause is cause
    assert "x" in str(err)


def test_project_budget_error_is_importable_from_package():
    import codemie_sdk

    assert codemie_sdk.ProjectBudgetError is ProjectBudgetError


def test_round_cents_returns_two_decimals_for_a_float_artifact():
    assert round_cents(0.1 + 0.2) == 0.3
    assert round_cents(1000.0049999999999) == 1000.0
    assert round_cents(10.126) == 10.13


@pytest.mark.parametrize(
    "value", [0, 0.0, -1, -0.5, float("nan"), float("inf"), float("-inf"), True, False]
)
def test_require_positive_refuses_with_invalid_request(value):
    with pytest.raises(ProjectBudgetError) as exc:
        require_positive(value, "amount")
    assert exc.value.kind == "invalid_request"
    assert "amount" in str(exc.value)


def test_require_positive_accepts_a_positive_finite_number():
    require_positive(0.01, "amount")
    require_positive(5, "amount")


def test_explicit_split_gives_the_remainder_to_platform_and_zeroes_the_rest():
    assert explicit_split({"cli": 40}, ["platform", "cli", "premium_models"]) == {
        "platform": 60,
        "cli": 40,
        "premium_models": 0,
    }


def test_explicit_split_keeps_the_resolve_split_refusals():
    with pytest.raises(ProjectBudgetError) as exc:
        explicit_split({"cli": 100}, ["platform", "cli"])
    assert exc.value.kind == "invalid_request"
