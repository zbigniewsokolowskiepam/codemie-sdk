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

"""Local rules for project budgets: percentage split, assign inputs, active group.

Behaviour matches the Node SDK; one shared case table runs in both test suites.
"""

import math
from typing import Any, Mapping, Sequence

from ..models.project_budget import ProjectBudgetError, ProjectBudgetGroup

CATEGORIES = ("platform", "cli", "premium_models")


def _invalid(message: str) -> ProjectBudgetError:
    return ProjectBudgetError("invalid_request", message)


def _is_finite(value: Any) -> bool:
    if not isinstance(value, (int, float)) or isinstance(value, bool):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:  # an int too large for a float
        return False


def _fmt(value: float) -> str:
    return str(int(value)) if float(value).is_integer() else repr(value)


def _round9(value: float) -> float:
    scaled = value * 1e9
    if not math.isfinite(scaled):
        return value
    return math.floor(scaled + 0.5) / 1e9


def resolve_split(categories: Mapping[str, float] | None = None) -> dict[str, float]:
    """Resolve a percentage split.

    No split (None or empty) means 100% platform. When every category is named the percentages
    must sum to 100. Otherwise the part of 100 not given to the named categories goes to platform,
    and is added to platform when platform is named. Categories at 0 are left out, but an
    explicit platform of 0 is refused: leave platform out to give it the remainder.

    Raises:
        ProjectBudgetError: kind ``invalid_request``.
    """
    named = list((categories or {}).items())
    if not named:
        return {"platform": 100}
    for name, pct in named:
        if name not in CATEGORIES:
            raise _invalid(
                f"unknown category: {name} (expected one of {', '.join(CATEGORIES)})"
            )
        if not _is_finite(pct):
            raise _invalid(f"percentage for {name} must be finite")
        if pct < 0 or pct > 100:
            raise _invalid(f"percentage for {name} must be between 0 and 100")
        if name == "platform" and pct == 0:
            raise _invalid(
                "platform must be greater than 0; leave platform out to give it the remainder"
            )
    split = {name: pct for name, pct in named if pct > 0}
    total = _round9(sum(pct for _, pct in named))
    if all(category in dict(named) for category in CATEGORIES):
        if total != 100:
            raise _invalid(f"category percentages must sum to 100, got {_fmt(total)}")
        return split
    remainder = _round9(100 - total)
    if "platform" not in split:
        if remainder <= 0:
            raise _invalid(
                f"nothing left for platform: the named categories already take {_fmt(total)}%"
            )
        return {"platform": remainder, **split}
    if remainder < 0:
        raise _invalid(f"named percentages exceed 100: they take {_fmt(total)}%")
    platform = _round9(split["platform"] + remainder)
    if not platform > 0:
        raise _invalid("platform must be greater than 0")
    return {**split, "platform": platform}


def explicit_split(
    categories: Mapping[str, float] | None,
    current_categories: Sequence[str],
) -> dict[str, float]:
    """Resolve an explicit percentage split over the categories a group currently has.

    Follows the ``resolve_split`` rules (the same remainder rule), then adds 0 for each current
    category the split does not return, so the caller can send every category. The current
    categories are passed in, not read here.

    Raises:
        ProjectBudgetError: kind ``invalid_request``.
    """
    full = dict(resolve_split(categories))
    for name in current_categories:
        full.setdefault(name, 0)
    return full


def resolve_amounts(
    amounts: Mapping[str, float], total: float | None = None
) -> tuple[float, dict[str, float]]:
    """Resolve per-category amounts into the total and a percentage split.

    The total is the sum of the amounts, rounded to 9 decimals. A total given with amounts is
    accepted only when it equals that sum. Platform must be named, because the total is the sum:
    an unnamed platform would get nothing.

    Raises:
        ProjectBudgetError: kind ``invalid_request``. Also when a named category's share rounds to
            0%: the platform would skip it, so it is refused rather than dropped.
    """
    for name, amount in amounts.items():
        if name not in CATEGORIES:
            raise _invalid(
                f"unknown category: {name} (expected one of {', '.join(CATEGORIES)})"
            )
        if not _is_finite(amount):
            raise _invalid(f"amount for {name} must be finite")
        if amount <= 0:
            raise _invalid(f"amount for {name} must be positive")
    amount_sum = _round9(sum(amounts.values()))
    if total is not None:
        if not _is_finite(total):
            raise _invalid("total must be finite")
        if _round9(total - amount_sum) != 0:
            raise _invalid(
                f"total {_fmt(total)} does not match the sum of the amounts {_fmt(amount_sum)}"
            )
    if "platform" not in amounts:
        raise _invalid(
            "nothing left for platform: name platform among the amounts, the total is their sum"
        )
    raw_sum = sum(amounts.values())
    split = resolve_split(
        {name: amount * 100 / raw_sum for name, amount in amounts.items()}
    )
    rounded = {name: _round9(pct) for name, pct in split.items()}
    for name in amounts:
        if rounded.get(name, 0) == 0:
            raise _invalid(
                f"amount for {name} is too small to represent: its share rounds to 0% of the total"
            )
    return amount_sum, rounded


def round_cents(value: float) -> float:
    """Round to the nearest cent (two decimals), halves up.

    Raises:
        ProjectBudgetError: kind ``invalid_request`` when the cents overflow a float.
    """
    try:
        cents = math.floor(value * 100 + 0.5)
    except OverflowError as error:
        raise _invalid("amount is too large to round to cents") from error
    return cents / 100


def require_cent(value: float, name: str) -> None:
    """Refuse an amount that rounds to zero cents.

    Raises:
        ProjectBudgetError: kind ``invalid_request``.
    """
    if round_cents(value) == 0:
        raise _invalid(f"{name} must be at least one cent")


def require_positive(value: Any, name: str) -> None:
    """Refuse an amount that is not a positive finite number (a bool is refused too).

    Raises:
        ProjectBudgetError: kind ``invalid_request``.
    """
    if not _is_finite(value):
        raise _invalid(f"{name} must be finite")
    if value <= 0:
        raise _invalid(f"{name} must be positive")


def validate_assign(total_amount: float | None) -> None:
    """Validate the total of a new budget.

    Raises:
        ProjectBudgetError: kind ``invalid_request``.
    """
    if total_amount is None:
        raise _invalid("total is required unless category amounts are given")
    if not _is_finite(total_amount):
        raise _invalid("total must be finite")
    if total_amount <= 0:
        raise _invalid("total must be positive")


def _deleted_at(item: ProjectBudgetGroup | Mapping[str, Any]) -> Any:
    if isinstance(item, Mapping):
        return item.get("deleted_at")
    return getattr(item, "deleted_at", None)


def active_group(
    items: Sequence[ProjectBudgetGroup | Mapping[str, Any]], project: str
) -> ProjectBudgetGroup | Mapping[str, Any]:
    """Pick the active group (``deleted_at`` unset) from a list that also holds removed groups.

    ``items`` may hold group models or plain dicts (the raw list returns dicts); the picked
    item is returned as given.

    Raises:
        ProjectBudgetError: ``no_budget`` when none is active, ``multiple_active_groups`` for two
            or more.
    """
    active = [item for item in items if _deleted_at(item) is None]
    if not active:
        raise ProjectBudgetError(
            "no_budget", f"project has no budget: {project}", project=project
        )
    if len(active) > 1:
        raise ProjectBudgetError(
            "multiple_active_groups",
            f"project {project} has {len(active)} active budget groups (expected one)",
            project=project,
        )
    return active[0]
