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

"""Unit tests for the project-name total operations: increase and decrease."""

from datetime import UTC, datetime
from unittest.mock import MagicMock, patch

import pytest
import requests
from pydantic import ValidationError

from codemie_sdk.exceptions import NotFoundError
from codemie_sdk.models.project_budget import ProjectBudgetError
from codemie_sdk.services.project_budget_groups import ProjectBudgetGroupsService

_API = "https://api.example.com"
_GROUPS = f"{_API}/v1/admin/project-budget-groups"
_PUT_URL = f"{_GROUPS}/g-1"

_DETAIL = dict(
    name="p",
    project_type="shared",
    created_by="u",
    created_at=datetime(2026, 1, 1, tzinfo=UTC).isoformat(),
    user_count=0,
    admin_count=0,
    members=[],
)


def _category(budget_id: str, category: str, **extra) -> dict:
    return dict(
        budget_id=budget_id,
        category=category,
        max_budget=10.0,
        soft_budget=8.0,
        budget_duration="30d",
        member_count=1,
        allocated_member_budget_total=5.0,
        **extra,
    )


def _group(total: float, deleted_at=None, categories=None) -> dict:
    return dict(
        group_id="g-1",
        project_name="p",
        name="p",
        budget_duration="30d",
        total_amount=total,
        created_by="u",
        deleted_at=deleted_at,
        categories=categories
        if categories is not None
        else [_category("b-platform", "platform"), _category("b-cli", "cli")],
    )


def _response(status: int, body=None, content=b"{}") -> MagicMock:
    response = MagicMock()
    response.status_code = status
    response.content = content
    response.json.return_value = body
    if status >= 400:
        response.raise_for_status.side_effect = requests.exceptions.HTTPError(
            f"{status} error", response=response
        )
    return response


class Api:
    """Routes the patched GET and PUT by URL and records every call."""

    def __init__(self, groups=None, detail_status=200, put_response=None):
        self.groups = groups if groups is not None else [_group(2000)]
        self.detail_status = detail_status
        self.put_response = put_response
        self.gets: list[str] = []

    def get(self, url, **kwargs):
        self.gets.append(url)
        if "/v1/projects/" in url:
            return _response(self.detail_status, _DETAIL)
        if url == _GROUPS:
            return _response(200, {"items": self.groups, "total": len(self.groups)})
        raise AssertionError(f"unexpected GET {url}")


@pytest.fixture
def service() -> ProjectBudgetGroupsService:
    return ProjectBudgetGroupsService(_API, "token")


def _increase(service, api, amount, project="p"):
    """Run increase with GET routed by ``api`` and PUT answering ``api.put_response``."""
    with (
        patch("codemie_sdk.utils.http.requests.get", side_effect=api.get),
        patch(
            "codemie_sdk.utils.http.requests.put", return_value=api.put_response
        ) as put,
    ):
        try:
            result = service.increase(project, amount)
        finally:
            api.put = put
    return result


def test_increase_puts_one_total_only_body_and_returns_the_new_total(service):
    api = Api(put_response=_response(200, _group(2500)))

    result = _increase(service, api, 500)

    assert result.total_amount == 2500
    assert api.put.call_count == 1
    assert api.put.call_args.kwargs["url"] == _PUT_URL
    assert api.put.call_args.kwargs["json"] == {"total_amount": 2500}
    assert "categories" not in api.put.call_args.kwargs["json"]


@pytest.mark.parametrize("amount", [0, -5, float("nan"), float("inf"), True, "5"])
def test_increase_refuses_a_bad_amount_before_any_http_call(service, amount):
    with (
        patch("codemie_sdk.utils.http.requests.get") as get,
        patch("codemie_sdk.utils.http.requests.put") as put,
    ):
        with pytest.raises(ProjectBudgetError) as raised:
            service.increase("p", amount)
    assert raised.value.kind == "invalid_request"
    assert not get.called
    assert not put.called


def test_increase_rounds_the_sum_to_cents(service):
    api = Api(groups=[_group(0.1)], put_response=_response(200, _group(0.3)))

    _increase(service, api, 0.2)

    assert api.put.call_args.kwargs["json"] == {"total_amount": 0.3}


def test_increase_returns_the_total_when_the_answer_has_a_failed_category(service):
    answer = _group(
        2500,
        categories=[
            _category("b-platform", "platform"),
            _category("b-cli", "cli", provider_sync_status="FAILED"),
        ],
    )
    api = Api(put_response=_response(200, answer))

    group = _increase(service, api, 500)
    assert group.total_amount == 2500
    assert group.categories[1].provider_sync_status == "FAILED"


def test_increase_raises_no_budget_and_writes_nothing_without_an_active_group(service):
    api = Api(groups=[_group(2000, deleted_at="2026-01-01T00:00:00Z")])
    with patch("codemie_sdk.utils.http.requests.put") as put:
        with (
            patch("codemie_sdk.utils.http.requests.get", side_effect=api.get),
            pytest.raises(ProjectBudgetError) as raised,
        ):
            service.increase("p", 500)
    assert raised.value.kind == "no_budget"
    assert not put.called


def test_increase_raises_not_found_and_writes_nothing_for_an_unknown_project(service):
    api = Api(detail_status=404)
    with patch("codemie_sdk.utils.http.requests.put") as put:
        with (
            patch("codemie_sdk.utils.http.requests.get", side_effect=api.get),
            pytest.raises(NotFoundError),
        ):
            service.increase("p", 500)
    assert not put.called


def _write_error(service, status, body):
    api = Api(put_response=_response(status, body))
    with pytest.raises(ProjectBudgetError) as raised:
        _increase(service, api, 500)
    return raised.value


@pytest.mark.parametrize("status", [400, 409])
def test_a_400_or_409_of_the_write_is_invalid_request_with_the_platform_reason(
    service, status
):
    error = _write_error(service, status, {"error": {"message": "total below spend"}})

    assert error.kind == "invalid_request"
    assert error.project == "p"
    assert error.status == status
    assert "total below spend" in error.reason


def test_a_403_of_the_write_maps_as_access_denied_with_the_project(service):
    error = _write_error(service, 403, {"error": {"message": "not allowed"}})

    assert error.kind == "access_denied"
    assert error.project == "p"
    assert error.status == 403


def test_a_404_of_the_write_propagates_as_the_raw_http_error(service):
    api = Api(put_response=_response(404, {"error": {"message": "gone"}}))
    with pytest.raises(requests.exceptions.HTTPError) as raised:
        _increase(service, api, 500)
    assert raised.value.response.status_code == 404


def _decrease(service, api, amount, project="p"):
    """Run decrease with GET routed by ``api`` and PUT answering ``api.put_response``."""
    with (
        patch("codemie_sdk.utils.http.requests.get", side_effect=api.get),
        patch(
            "codemie_sdk.utils.http.requests.put", return_value=api.put_response
        ) as put,
    ):
        try:
            result = service.decrease(project, amount)
        finally:
            api.put = put
    return result


def test_decrease_puts_one_total_only_body_and_returns_the_new_total(service):
    api = Api(put_response=_response(200, _group(1500)))

    result = _decrease(service, api, 500)

    assert result.total_amount == 1500
    assert api.put.call_count == 1
    assert api.put.call_args.kwargs["url"] == _PUT_URL
    assert api.put.call_args.kwargs["json"] == {"total_amount": 1500}
    assert "categories" not in api.put.call_args.kwargs["json"]


@pytest.mark.parametrize("amount", [0, -5, float("nan"), float("inf"), True, "5"])
def test_decrease_refuses_a_bad_amount_before_any_http_call(service, amount):
    with (
        patch("codemie_sdk.utils.http.requests.get") as get,
        patch("codemie_sdk.utils.http.requests.put") as put,
    ):
        with pytest.raises(ProjectBudgetError) as raised:
            service.decrease("p", amount)
    assert raised.value.kind == "invalid_request"
    assert not get.called
    assert not put.called


@pytest.mark.parametrize("amount", [1000, 1500])
def test_decrease_at_or_above_the_total_names_remove_after_the_read_and_sends_no_put(
    service, amount
):
    api = Api(groups=[_group(1000)])
    with (
        patch("codemie_sdk.utils.http.requests.get", side_effect=api.get),
        patch("codemie_sdk.utils.http.requests.put") as put,
        pytest.raises(ProjectBudgetError) as raised,
    ):
        service.decrease("p", amount)

    assert raised.value.kind == "invalid_request"
    assert "remove" in str(raised.value)
    assert api.gets
    assert not put.called


def test_decrease_to_a_total_that_rounds_to_zero_is_refused_after_the_read(service):
    api = Api(groups=[_group(1000)])
    with (
        patch("codemie_sdk.utils.http.requests.get", side_effect=api.get),
        patch("codemie_sdk.utils.http.requests.put") as put,
        pytest.raises(ProjectBudgetError) as raised,
    ):
        service.decrease("p", 999.996)

    assert raised.value.kind == "invalid_request"
    assert "remove" in str(raised.value)
    assert api.gets
    assert not put.called


def test_decrease_rounds_the_difference_to_cents(service):
    api = Api(groups=[_group(0.3)], put_response=_response(200, _group(0.1)))

    _decrease(service, api, 0.2)

    assert api.put.call_args.kwargs["json"] == {"total_amount": 0.1}


def test_decrease_returns_the_total_when_the_answer_has_a_failed_category(service):
    answer = _group(
        1500,
        categories=[
            _category("b-platform", "platform"),
            _category("b-cli", "cli", provider_sync_status="FAILED"),
        ],
    )
    api = Api(put_response=_response(200, answer))

    group = _decrease(service, api, 500)
    assert group.total_amount == 1500
    assert group.categories[1].provider_sync_status == "FAILED"


def test_decrease_raises_no_budget_and_writes_nothing_without_an_active_group(service):
    api = Api(groups=[_group(2000, deleted_at="2026-01-01T00:00:00Z")])
    with patch("codemie_sdk.utils.http.requests.put") as put:
        with (
            patch("codemie_sdk.utils.http.requests.get", side_effect=api.get),
            pytest.raises(ProjectBudgetError) as raised,
        ):
            service.decrease("p", 500)
    assert raised.value.kind == "no_budget"
    assert not put.called


def test_decrease_raises_not_found_and_writes_nothing_for_an_unknown_project(service):
    api = Api(detail_status=404)
    with patch("codemie_sdk.utils.http.requests.put") as put:
        with (
            patch("codemie_sdk.utils.http.requests.get", side_effect=api.get),
            pytest.raises(NotFoundError),
        ):
            service.decrease("p", 500)
    assert not put.called


def test_a_400_of_the_decrease_write_is_invalid_request_with_the_platform_reason(
    service,
):
    api = Api(put_response=_response(400, {"error": {"message": "total below spend"}}))
    with pytest.raises(ProjectBudgetError) as raised:
        _decrease(service, api, 500)

    assert raised.value.kind == "invalid_request"
    assert raised.value.project == "p"
    assert raised.value.status == 400
    assert "total below spend" in raised.value.reason


def _set_total(service, api, total, categories=None, project="p"):
    """Run set_total with GET routed by ``api`` and PUT answering ``api.put_response``."""
    with (
        patch("codemie_sdk.utils.http.requests.get", side_effect=api.get),
        patch(
            "codemie_sdk.utils.http.requests.put", return_value=api.put_response
        ) as put,
    ):
        try:
            result = service.set_total(project, total, categories=categories)
        finally:
            api.put = put
    return result


_THREE_CATEGORIES = [
    _category("b-platform", "platform"),
    _category("b-cli", "cli"),
    _category("b-premium", "premium_models"),
]


def test_set_total_with_categories_puts_the_full_split_and_returns_the_new_total(
    service,
):
    api = Api(
        groups=[_group(2000, categories=_THREE_CATEGORIES)],
        put_response=_response(200, _group(1500)),
    )

    result = _set_total(service, api, 1500, categories={"cli": 40})

    assert result.total_amount == 1500
    assert api.put.call_count == 1
    assert api.put.call_args.kwargs["url"] == _PUT_URL
    assert api.put.call_args.kwargs["json"] == {
        "total_amount": 1500,
        "categories": {
            "platform": {"pct": 60},
            "cli": {"pct": 40},
            "premium_models": {"pct": 0},
        },
    }


def test_set_total_without_categories_puts_the_total_only(service):
    api = Api(put_response=_response(200, _group(1500)))

    result = _set_total(service, api, 1500)

    assert result.total_amount == 1500
    assert api.put.call_count == 1
    assert api.put.call_args.kwargs["json"] == {"total_amount": 1500}
    assert "categories" not in api.put.call_args.kwargs["json"]


@pytest.mark.parametrize("total", [0, -5, float("nan"), float("inf"), True, "5"])
def test_set_total_refuses_a_bad_total_before_any_http_call(service, total):
    with (
        patch("codemie_sdk.utils.http.requests.get") as get,
        patch("codemie_sdk.utils.http.requests.put") as put,
    ):
        with pytest.raises(ProjectBudgetError) as raised:
            service.set_total("p", total)
    assert raised.value.kind == "invalid_request"
    assert not get.called
    assert not put.called


def test_set_total_refuses_an_unknown_category_and_sends_no_put(service):
    api = Api()
    with (
        patch("codemie_sdk.utils.http.requests.get", side_effect=api.get),
        patch("codemie_sdk.utils.http.requests.put") as put,
        pytest.raises(ProjectBudgetError) as raised,
    ):
        service.set_total("p", 1500, categories={"bogus": 40})

    assert raised.value.kind == "invalid_request"
    assert "bogus" in str(raised.value)
    assert not put.called


def test_a_409_of_the_set_total_write_is_invalid_request_with_the_platform_reason(
    service,
):
    api = Api(put_response=_response(409, {"error": {"message": "total below spend"}}))
    with pytest.raises(ProjectBudgetError) as raised:
        _set_total(service, api, 1500, categories={"cli": 40})

    assert raised.value.kind == "invalid_request"
    assert raised.value.project == "p"
    assert raised.value.status == 409
    assert "total below spend" in raised.value.reason


def test_the_returned_group_is_the_answer_not_the_sum_computed_here(service):
    api = Api(put_response=_response(200, _group(2400)))
    assert _increase(service, api, 500).total_amount == 2400

    api = Api(put_response=_response(200, _group(1400)))
    assert _decrease(service, api, 500).total_amount == 1400

    api = Api(put_response=_response(200, _group(1600)))
    assert _set_total(service, api, 1500).total_amount == 1600


def test_set_total_sends_a_caller_total_of_more_than_two_decimals_as_given(service):
    api = Api(put_response=_response(200, _group(1500.005)))

    _set_total(service, api, 1500.005)

    assert api.put.call_args.kwargs["json"] == {"total_amount": 1500.005}


@pytest.mark.parametrize("amount", [0.001, 0.004])
@pytest.mark.parametrize("method", ["increase", "decrease", "set_total"])
def test_a_sub_cent_amount_or_total_is_refused_before_any_http_call(
    service, method, amount
):
    with (
        patch("codemie_sdk.utils.http.requests.get") as get,
        patch("codemie_sdk.utils.http.requests.put") as put,
    ):
        with pytest.raises(ProjectBudgetError) as raised:
            getattr(service, method)("p", amount)
    assert raised.value.kind == "invalid_request"
    assert not get.called
    assert not put.called


def test_a_computed_total_too_large_to_round_is_refused_before_the_write(service):
    api = Api(groups=[_group(2000)])

    with pytest.raises(ProjectBudgetError) as raised:
        _increase(service, api, 1e307)

    assert raised.value.kind == "invalid_request"
    assert not api.put.called


def test_a_keyword_project_on_a_403_read_is_set_on_the_error(service):
    api = Api(detail_status=403)
    with (
        patch("codemie_sdk.utils.http.requests.get", side_effect=api.get),
        pytest.raises(ProjectBudgetError) as raised,
    ):
        service.increase(project="p", amount=500)

    assert raised.value.kind == "access_denied"
    assert raised.value.project == "p"


def test_an_answer_that_cannot_be_read_after_the_write_surfaces_the_raw_error(service):
    api = Api(put_response=_response(200, {"bogus": True}))

    with pytest.raises(ValidationError):
        _increase(service, api, 500)

    assert api.put.call_count == 1


def test_a_transport_failure_after_the_send_surfaces_the_raw_error(service):
    api = Api()
    with (
        patch("codemie_sdk.utils.http.requests.get", side_effect=api.get),
        patch(
            "codemie_sdk.utils.http.requests.put",
            side_effect=requests.exceptions.ConnectionError("connection reset"),
        ) as put,
        pytest.raises(requests.exceptions.ConnectionError),
    ):
        service.increase("p", 500)

    assert put.call_count == 1
