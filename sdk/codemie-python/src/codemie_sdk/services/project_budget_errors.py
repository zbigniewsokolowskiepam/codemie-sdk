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

"""Maps platform failures of the project budget calls to budget error kinds.

Shared by the budget groups service and the project service, so neither imports the other.
Never raises: a failure it does not recognise is returned as ``None`` and left unchanged.
"""

import requests

from ..models.project_budget import ProjectBudgetError

# Platform wording, matched in the reason text. Pinned by sdk/shared-test-cases/project-budget-platform-wording.json.
_BUDGET_OFF_PHRASES = ("feature not available", "budget management")
_ENFORCEMENT_PHRASE = "budget enforcement"


def _envelope_reason(response: requests.Response) -> str | None:
    """``error.message`` then ``error.details`` of the platform envelope, joined by ": "."""
    try:
        body = response.json()
    except ValueError:
        return None
    if not isinstance(body, dict) or not isinstance(body.get("error"), dict):
        return None
    parts = [
        value
        for value in (body["error"].get("message"), body["error"].get("details"))
        if isinstance(value, str) and value
    ]
    return ": ".join(parts) if parts else None


def _reason(error: requests.exceptions.HTTPError, response: requests.Response) -> str:
    """The platform reason, else the response text, else the transport message."""
    envelope = _envelope_reason(response)
    if envelope:
        return envelope
    text = getattr(response, "text", None)
    if isinstance(text, str) and text:
        return text
    return str(error)


def _mapped(
    error: requests.exceptions.HTTPError, kind: str, status: int, reason: str
) -> ProjectBudgetError:
    return ProjectBudgetError(kind, reason, cause=error, status=status, reason=reason)


def _answer(error: BaseException) -> tuple[requests.Response, int] | None:
    if not isinstance(error, requests.exceptions.HTTPError):
        return None
    response = getattr(error, "response", None)
    status = getattr(response, "status_code", None)
    if response is None or not isinstance(status, int):
        return None
    return response, status


def platform_reason(error: BaseException) -> str | None:
    """The platform reason of a failed HTTP call, or None when no response arrived."""
    answer = _answer(error)
    if answer is None:
        return None
    response, _ = answer
    return _reason(error, response)


def map_typed_error(error: BaseException) -> ProjectBudgetError | None:
    """Map a 403 of a typed budget call: ``unavailable`` for budget-off, else ``access_denied``.

    ``access_denied`` means "403 not recognised as budget-off"; it does not prove a role was
    missing. Any other status is not remapped and gives ``None``.
    """
    answer = _answer(error)
    if answer is None:
        return None
    response, status = answer
    if status != 403:
        return None
    reason = _reason(error, response)
    lowered = reason.casefold()
    if all(phrase in lowered for phrase in _BUDGET_OFF_PHRASES):
        return _mapped(error, "unavailable", status, reason)
    return _mapped(error, "access_denied", status, reason)


def map_set_total_error(error: BaseException) -> ProjectBudgetError | None:
    """Map a failed set-total write: a 400 or 409 is ``invalid_request`` with the platform reason.

    Any other answer goes to ``map_typed_error``, so a 403 maps as there and the rest give ``None``.
    """
    answer = _answer(error)
    if answer is not None and answer[1] in (400, 409):
        response, status = answer
        return _mapped(error, "invalid_request", status, _reason(error, response))
    return map_typed_error(error)


def map_list_error(
    error: BaseException, *, filtered: bool
) -> ProjectBudgetError | None:
    """Map the project list's enforcement 400: ``unavailable`` only when a budget filter was sent.

    Every other answer, including a 403, gives ``None``.
    """
    answer = _answer(error)
    if answer is None or not filtered:
        return None
    response, status = answer
    if status != 400:
        return None
    reason = _reason(error, response)
    if _ENFORCEMENT_PHRASE not in reason.casefold():
        return None
    return _mapped(error, "unavailable", status, reason)
