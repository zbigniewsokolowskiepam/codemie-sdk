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

"""Typed budget calls and the project list translate platform failures through the shared table."""

import json
from datetime import UTC, datetime
from pathlib import Path
from unittest.mock import MagicMock, patch

import pytest
import requests

from codemie_sdk.exceptions import NotFoundError
from codemie_sdk.models.project_budget import ProjectBudgetError
from codemie_sdk.services.project import ProjectService
from codemie_sdk.services.project_budget_errors import (
    map_set_total_error,
    map_typed_error,
)
from codemie_sdk.services.project_budget_groups import ProjectBudgetGroupsService

_API = "https://api.example.com"
_GROUPS = f"{_API}/v1/admin/project-budget-groups"
_LIST = f"{_API}/v1/projects"
CASES = json.loads(
    (
        Path(__file__).resolve().parents[2]
        / "shared-test-cases"
        / "project-budget-errors.json"
    ).read_text(encoding="utf-8")
)
_DETAIL = dict(
    name="p",
    project_type="shared",
    created_by="u",
    created_at=datetime(2026, 1, 1, tzinfo=UTC).isoformat(),
    user_count=0,
    admin_count=0,
    members=[],
)
_GROUP_LIST = {"items": [], "total": 0}


def _response(status: int, body=None, text: str | None = None) -> MagicMock:
    response = MagicMock()
    response.status_code = status
    response.content = b"{}"
    if text is not None:
        response.text = text
        response.json.side_effect = ValueError("not JSON")
    else:
        response.text = json.dumps(body)
        response.json.return_value = body
    if status >= 400:
        response.raise_for_status.side_effect = requests.exceptions.HTTPError(
            f"{status} error", response=response
        )
    return response


def _case_response(case: dict) -> MagicMock:
    return _response(case["status"], case.get("body"), case.get("body_text"))


class _Routes:
    """Answers requests.get by URL: project detail, group list, project list."""

    def __init__(self, detail=None, groups=None, project_list=None):
        self.detail = detail or _response(200, _DETAIL)
        self.groups = groups or _response(200, _GROUP_LIST)
        self.project_list = project_list or _response(
            200, {"data": [], "pagination": {"total": 0, "page": 0, "per_page": 20}}
        )
        self.urls: list[str] = []

    def get(self, url, **kwargs):
        self.urls.append(url)
        if "/v1/projects/" in url:
            return self.detail
        if url == _GROUPS:
            return self.groups
        if url == _LIST:
            return self.project_list
        raise AssertionError(f"unexpected GET {url}")

    def group_calls(self):
        return [url for url in self.urls if url.startswith(_GROUPS)]


_UPDATE_CASES = json.loads(
    (
        Path(__file__).resolve().parents[2]
        / "shared-test-cases"
        / "project-budget-update.json"
    ).read_text(encoding="utf-8")
)
_TYPED = [case for case in CASES if case["call"] == "typed"]
_LIST_CASES = [case for case in CASES if case["call"] == "list"]


@pytest.mark.parametrize("case", _TYPED, ids=[c["name"] for c in _TYPED])
def test_shared_case_on_a_typed_call_is_mapped_or_propagates(case):
    routes = _Routes(groups=_case_response(case))
    service = ProjectBudgetGroupsService(_API, "token")
    with patch("codemie_sdk.utils.http.requests.get", side_effect=routes.get):
        expect = case["expect"]
        if expect["kind"] == "unmapped":
            with pytest.raises(requests.exceptions.HTTPError) as caught:
                service.get_budget("p")
            assert caught.value.response.status_code == case["status"]
            return
        with pytest.raises(ProjectBudgetError) as caught:
            service.get_budget("p")
    assert caught.value.kind == expect["kind"]
    assert caught.value.status == expect["status"]
    assert caught.value.project == "p"
    assert caught.value.reason
    if "reason" in expect:
        assert caught.value.reason == expect["reason"]
    if "reason_contains" in expect:
        assert expect["reason_contains"] in caught.value.reason


@pytest.mark.parametrize("case", _LIST_CASES, ids=[c["name"] for c in _LIST_CASES])
def test_shared_case_on_the_project_list_uses_the_enforcement_rule_only(case):
    routes = _Routes(project_list=_case_response(case))
    projects = ProjectService(_API, "token")
    filtered = case.get("filter", False)
    with patch("codemie_sdk.utils.http.requests.get", side_effect=routes.get):
        if case["expect"]["kind"] == "unmapped":
            with pytest.raises(requests.exceptions.HTTPError) as caught:
                projects.list_projects(has_assigned_budgets=filtered)
            assert caught.value.response.status_code == case["status"]
            return
        with pytest.raises(ProjectBudgetError) as caught:
            projects.list_projects(has_assigned_budgets=filtered)
    assert caught.value.kind == "unavailable"
    assert caught.value.status == 400


def test_budget_category_filter_counts_as_a_filter_on_the_list():
    case = next(
        c
        for c in _LIST_CASES
        if c["name"] == "enforcement 400 with a category filter is unavailable"
    )
    routes = _Routes(project_list=_case_response(case))
    projects = ProjectService(_API, "token")
    with patch("codemie_sdk.utils.http.requests.get", side_effect=routes.get):
        with pytest.raises(ProjectBudgetError) as caught:
            projects.list_projects(budget_category="cli")
    assert caught.value.kind == "unavailable"


def test_existence_read_404_is_not_found_with_zero_group_calls():
    routes = _Routes(detail=_response(404, {"error": {"message": "Project not found"}}))
    service = ProjectBudgetGroupsService(_API, "token")
    with patch("codemie_sdk.utils.http.requests.get", side_effect=routes.get):
        with pytest.raises(NotFoundError) as caught:
            service.get_budget("p")
    assert "p" in str(caught.value)
    assert routes.group_calls() == []


def test_group_read_404_is_not_remapped_to_not_found():
    routes = _Routes(
        groups=_response(404, {"error": {"message": "Project budget group not found"}})
    )
    service = ProjectBudgetGroupsService(_API, "token")
    with patch("codemie_sdk.utils.http.requests.get", side_effect=routes.get):
        with pytest.raises(requests.exceptions.HTTPError) as caught:
            service.get_budget("p")
    assert caught.value.response.status_code == 404


def test_access_denied_is_raised_from_every_typed_method_with_the_same_kind():
    case = next(
        c
        for c in CASES
        if c["name"] == "role denial naming the project is access_denied"
    )
    routes = _Routes(groups=_case_response(case))
    service = ProjectBudgetGroupsService(_API, "token")
    calls = [
        lambda: service.get_budget("p"),
        lambda: service.get_members("p"),
        lambda: service.reset_project_budget("p"),
        lambda: service.rebalance_project_budget("p"),
        lambda: service.remove("p"),
    ]
    with patch("codemie_sdk.utils.http.requests.get", side_effect=routes.get):
        for call in calls:
            with pytest.raises(ProjectBudgetError) as caught:
                call()
            assert caught.value.kind == "access_denied"
            assert caught.value.status == 403
            assert caught.value.project == "p"


_NON_FINITE = {"NaN": float("nan"), "Infinity": float("inf")}


def _update_arguments(case_input: dict) -> dict:
    """The update arguments; a non-finite total is written as a string in the JSON."""
    arguments = dict(case_input)
    total = arguments.get("total_amount")
    if isinstance(total, str):
        arguments["total_amount"] = _NON_FINITE[total]
    return arguments


def _run_update_case(case: dict) -> None:
    if case["call"] != "update":
        raise AssertionError(f"no runner for call kind {case['call']!r}")
    expect = case["expect"]
    respond = case["respond"]
    if respond is None:
        put = MagicMock(return_value=_response(200, {"group_id": "g-1"}))
    else:
        envelope = {"error": {"message": respond["reason"], "details": None}}
        put = MagicMock(return_value=_response(respond["status"], envelope))
    service = ProjectBudgetGroupsService(_API, "token")
    arguments = _update_arguments(case["input"])
    group_id = arguments.pop("group_id")
    with patch("codemie_sdk.utils.http.requests.put", put):
        if "body" in expect:
            service.update(group_id, **arguments)
            assert put.call_count == 1
            assert put.call_args.kwargs["json"] == expect["body"]
        elif "raw_status" in expect:
            with pytest.raises(requests.exceptions.HTTPError) as raw:
                service.update(group_id, **arguments)
            assert raw.value.response.status_code == expect["raw_status"]
        elif expect["error"]["python"] == "raw":
            with pytest.raises(requests.exceptions.HTTPError) as raw:
                service.update(group_id, **arguments)
            assert raw.value.response.status_code == expect["status"]
            assert put.call_count == 1
        elif expect["error"]["python"] == "ValueError":
            with pytest.raises(ValueError):
                service.update(group_id, **arguments)
            assert put.call_count == 0
        else:
            with pytest.raises(ProjectBudgetError) as mapped:
                service.update(group_id, **arguments)
            assert mapped.value.kind == expect["error"]["python"]
            if "status" in expect:
                assert mapped.value.status == expect["status"]
                assert put.call_count == 1
            else:
                assert put.call_count == 0


@pytest.mark.parametrize("case", _UPDATE_CASES, ids=[c["name"] for c in _UPDATE_CASES])
def test_shared_update_case_sends_the_body_or_fails_as_expected(case):
    _run_update_case(case)


def _http_error(status: int, body=None, text: str | None = None):
    response = _response(status, body, text)
    return requests.exceptions.HTTPError(f"{status} error", response=response)


@pytest.mark.parametrize("status", [400, 409])
def test_set_total_400_and_409_map_to_invalid_request_with_the_platform_reason(status):
    error = _http_error(
        status, {"error": {"message": "Total too small", "details": "spent 10 USD"}}
    )

    mapped = map_set_total_error(error)

    assert isinstance(mapped, ProjectBudgetError)
    assert mapped.kind == "invalid_request"
    assert mapped.status == status
    assert mapped.reason == "Total too small: spent 10 USD"
    assert mapped.cause is error


def test_set_total_400_without_an_envelope_falls_back_to_the_response_text():
    mapped = map_set_total_error(_http_error(400, text="plain failure"))

    assert mapped.kind == "invalid_request"
    assert mapped.reason == "plain failure"


@pytest.mark.parametrize(
    "body",
    [
        {"error": {"message": "Feature not available: budget management is off"}},
        {"error": {"message": "Forbidden"}},
    ],
    ids=["budget-off", "other-403"],
)
def test_set_total_403_maps_as_the_typed_mapper_does(body):
    error = _http_error(403, body)

    mapped = map_set_total_error(error)
    expected = map_typed_error(error)

    assert mapped is not None
    assert mapped.kind == expected.kind
    assert mapped.status == 403
    assert mapped.reason == expected.reason
    assert mapped.kind in ("unavailable", "access_denied")


@pytest.mark.parametrize("status", [401, 404, 422, 500, 503])
def test_set_total_other_statuses_return_none(status):
    assert map_set_total_error(_http_error(status, {"error": {"message": "x"}})) is None


def test_set_total_non_http_error_returns_none():
    assert map_set_total_error(ValueError("boom")) is None


_WRITE_CASES = json.loads(
    (
        Path(__file__).resolve().parents[2]
        / "shared-test-cases"
        / "project-budget-writes.json"
    ).read_text(encoding="utf-8")
)
_WRITE_GROUP = dict(
    group_id="g-1",
    project_name="p",
    name="p",
    budget_duration="30d",
    total_amount=2000.0,
    created_by="u",
    categories=[
        dict(
            budget_id="b-platform",
            category="platform",
            max_budget=10.0,
            soft_budget=8.0,
            budget_duration="30d",
            member_count=1,
            allocated_member_budget_total=5.0,
        ),
        dict(
            budget_id="b-cli",
            category="cli",
            max_budget=10.0,
            soft_budget=8.0,
            budget_duration="30d",
            member_count=1,
            allocated_member_budget_total=5.0,
        ),
    ],
)


def _run_write_case(case: dict) -> None:
    expect = case["expect"]
    respond = case["respond"]
    routes = _Routes(groups=_response(200, {"items": [_WRITE_GROUP], "total": 1}))
    if respond is None:
        put = MagicMock(return_value=_response(200, _WRITE_GROUP))
    else:
        envelope = {"error": {"message": respond["reason"], "details": None}}
        put = MagicMock(return_value=_response(respond["status"], envelope))
    service = ProjectBudgetGroupsService(_API, "token")
    args = case["input"]
    project = args["project"]

    def call():
        if case["call"] == "increase":
            return service.increase(project, args["amount"])
        if case["call"] == "decrease":
            return service.decrease(project, args["amount"])
        return service.set_total(
            project, args["total_amount"], categories=args.get("categories")
        )

    with (
        patch("codemie_sdk.utils.http.requests.get", side_effect=routes.get),
        patch("codemie_sdk.utils.http.requests.put", put),
    ):
        if expect.get("no_http"):
            with pytest.raises(ProjectBudgetError) as mapped:
                call()
            assert mapped.value.kind == expect["error"]["python"]
            assert routes.urls == []
            assert put.call_count == 0
            return
        if "raw_status" in expect:
            with pytest.raises(requests.exceptions.HTTPError) as raw:
                call()
            assert raw.value.response.status_code == expect["raw_status"]
            assert put.call_count == 1
            return
        with pytest.raises(ProjectBudgetError) as mapped:
            call()
    assert mapped.value.kind == expect["error"]["python"]
    assert mapped.value.status == expect["status"]
    assert mapped.value.project == project
    assert mapped.value.reason == respond["reason"]
    assert put.call_count == 1


@pytest.mark.parametrize("case", _WRITE_CASES, ids=[c["name"] for c in _WRITE_CASES])
def test_shared_write_case_maps_as_the_table_expects(case):
    _run_write_case(case)
