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

"""Project budget groups service for the CodeMie SDK."""

import functools
from typing import Any, Callable, TypeVar
from urllib.parse import quote

import requests

from ..exceptions import NotFoundError
from ..models.project import ProjectBudgetItem
from ..models.project_budget import (
    ProjectBudgetError,
    ProjectBudgetGroup,
    ProjectBudgetGroupList,
    ProjectBudgetMember,
    ProjectBudgetMembersResponse,
)
from ..utils import ApiRequestHandler, TokenSource
from .project import ProjectService
from .project_budget_errors import (
    map_set_total_error,
    map_typed_error,
    platform_reason,
)
from .project_budget_rules import (
    _is_finite,
    active_group,
    explicit_split,
    require_cent,
    require_positive,
    resolve_amounts,
    resolve_split,
    round_cents,
    validate_assign,
)

_GROUPS_PATH = "/v1/admin/project-budget-groups"
_BUDGETS_PATH = "/v1/admin/project-budgets"

_Method = TypeVar("_Method", bound=Callable[..., Any])


def _maps_platform_errors(method: _Method) -> _Method:
    """Translate a platform 403 of a typed call into ``unavailable`` or ``access_denied``."""

    @functools.wraps(method)
    def wrapper(self: Any, *args: Any, **kwargs: Any) -> Any:
        try:
            return method(self, *args, **kwargs)
        except ProjectBudgetError:
            raise
        except requests.exceptions.HTTPError as error:
            mapped = map_typed_error(error)
            if mapped is None:
                raise
            project = (
                args[0] if args else kwargs.get("project", kwargs.get("project_name"))
            )
            mapped.project = project if isinstance(project, str) else None
            raise mapped from error

    return wrapper  # type: ignore[return-value]


_UNGROUPED_NOTE = "The project also has per-category budgets outside any group."


def _already_has_budget(
    project_name: str,
    cause: BaseException | None = None,
    *,
    has_ungrouped_budgets: bool | None = None,
) -> ProjectBudgetError:
    reason = platform_reason(cause) if cause is not None else None
    if has_ungrouped_budgets:
        message = f"project has budgets outside any budget group: {project_name}"
        if reason:
            message = f"{message}. {reason}"
    else:
        message = (
            f"project already has a budget: {project_name}. Assign refuses a project that already has a budget. "
            "Change it with increase, decrease or set total."
        )
    return ProjectBudgetError(
        "already_has_budget",
        message,
        project=project_name,
        cause=cause,
        status=_status_of(cause) if cause is not None else None,
        reason=reason,
        has_ungrouped_budgets=has_ungrouped_budgets,
    )


def _add_ungrouped_note(error: BaseException) -> None:
    """Append the note to a failed create's text; the error keeps its type, status and attributes."""
    error.args = (f"{error} {_UNGROUPED_NOTE}",)


def _no_budget(
    project_name: str, has_ungrouped_budgets: bool | None
) -> ProjectBudgetError:
    message = (
        f"project has budgets outside any budget group: {project_name}"
        if has_ungrouped_budgets
        else f"project has no budget: {project_name}"
    )
    return ProjectBudgetError(
        "no_budget",
        message,
        project=project_name,
        has_ungrouped_budgets=has_ungrouped_budgets,
    )


def _status_of(error: BaseException) -> int | None:
    """Response status of an ``HTTPError``; ``None`` when no response arrived."""
    if isinstance(error, requests.exceptions.HTTPError) and error.response is not None:
        return error.response.status_code
    return None


def _is_conflict(error: BaseException) -> bool:
    """True for an ``HTTPError`` whose response status is 409."""
    return _status_of(error) == 409


class ProjectBudgetGroupsService:
    """Service for managing project budget group distributions."""

    def __init__(
        self,
        api_domain: str,
        token: TokenSource,
        verify_ssl: bool = True,
        project_service: ProjectService | None = None,
    ):
        """Initialize the project budget groups service.

        Args:
            api_domain: Base URL for the CodeMie API
            token: Authentication token
            verify_ssl: Whether to verify SSL certificates
            project_service: Service used for the project-list read of the typed
                methods; built from the same arguments when omitted
        """
        self._api = ApiRequestHandler(api_domain, token, verify_ssl)
        self._projects = project_service or ProjectService(
            api_domain, token, verify_ssl
        )

    @_maps_platform_errors
    def get_budget(self, project_name: str) -> ProjectBudgetGroup:
        """Get the active budget group of a project.

        Raises:
            ProjectBudgetError: ``invalid_request`` (blank name, no HTTP call),
                ``no_budget`` or ``multiple_active_groups``, and ``NotFoundError`` for an
                unknown project. ``no_budget`` has ``has_ungrouped_budgets``: True when
                budgets exist outside a group, False when none do, None when the check
                could not decide. A platform 403 is ``unavailable`` (budget management
                off) or ``access_denied`` (any other 403, which does not prove a missing
                role), with ``status`` and ``reason``.
            requests.exceptions.HTTPError: Any other platform failure, unchanged.
        """
        return self._resolve(project_name)

    @_maps_platform_errors
    def get_members(self, project_name: str) -> list[ProjectBudgetMember]:
        """Get the members of every category budget of the active group.

        Categories are read one at a time, in category order, and the rows are returned
        flattened. Rows with ``sync_status`` ``FAILED`` are kept.

        Raises:
            ProjectBudgetError: As ``get_budget``, including a 403 on the member read.
            requests.exceptions.HTTPError: Other platform failures, unchanged.
        """
        return self._read_members(self._resolve(project_name))

    @_maps_platform_errors
    def reset_project_budget(self, project_name: str) -> ProjectBudgetGroup:
        """Reset the spend counters of the active budget group.

        Order: project existence check, active group check (no budget means no POST), then ONE POST
        to ``/{group_id}/reset`` with no body. The POST is never retried.

        Returns:
            The updated ``ProjectBudgetGroup`` the platform answers with.

        Raises:
            ProjectBudgetError: As ``get_budget``. A 403 on the POST is ``unavailable`` or
                ``access_denied``, as in ``get_budget``.
            requests.exceptions.HTTPError: A failed POST with another status, or any other
                platform failure before it, unchanged.
            pydantic.ValidationError: The POST answer is not a budget group.
        """
        return self._act(project_name, "reset")

    @_maps_platform_errors
    def rebalance_project_budget(self, project_name: str) -> ProjectBudgetGroup:
        """Rebalance the member allocations of the active budget group.

        Same order, result and errors as ``reset_project_budget``, on ``/{group_id}/rebalance``.
        """
        return self._act(project_name, "rebalance")

    def _act(self, project_name: str, action: str) -> ProjectBudgetGroup:
        """POST a group action (no body, no retry) and return the group the platform answers with."""
        group = self._resolve(project_name)
        response = self._api.post(
            f"{_GROUPS_PATH}/{quote(group.group_id, safe='')}/{action}",
            dict,
            wrap_response=False,
        )
        return ProjectBudgetGroup.model_validate(response)

    def _read_members(self, group: ProjectBudgetGroup) -> list[ProjectBudgetMember]:
        """Members of every category budget of ``group``, one read at a time, flattened."""
        members: list[ProjectBudgetMember] = []
        for category in group.categories:
            response = self._api.get(
                f"{_BUDGETS_PATH}/{quote(category.budget_id, safe='')}/members",
                dict,
                wrap_response=False,
            )
            members.extend(ProjectBudgetMembersResponse.model_validate(response).data)
        return members

    @_maps_platform_errors
    def remove(self, project_name: str) -> None:
        """Remove (soft-delete) the active budget group of a project.

        Afterwards the group stays in the list with ``deleted_at`` set, so a later
        ``get_budget`` reports ``no_budget``.

        Raises:
            ProjectBudgetError: As ``get_budget``, including a 403 on the DELETE.
            requests.exceptions.HTTPError: Other platform failures, unchanged.
        """
        group = self._resolve(project_name)
        self._api.delete(
            f"{_GROUPS_PATH}/{quote(group.group_id, safe='')}",
            dict,
            wrap_response=False,
        )

    @_maps_platform_errors
    def assign(
        self,
        project_name: str,
        budget_duration: str,
        categories: dict[str, float] | None = None,
        category_amounts: dict[str, float] | None = None,
        *,
        total_amount: float | None = None,
    ) -> ProjectBudgetGroup:
        """Create the budget group of a project from a total, a duration and a split.

        The split is either percentages (``categories``) or amounts (``category_amounts``), never
        both. With amounts the total is their sum: pass ``total_amount`` as None, or the sum. Any other given
        total is refused with ``invalid_request``. Platform must be named among the amounts. An unnamed
        remainder of percentages goes to ``platform``; no split means 100% ``platform``. Order:
        local validation (zero HTTP calls on failure), project existence check, active group check
        (an existing group is refused), then, only when no group is active, one project-list read
        for budgets outside a group (refused before the POST when a listed budget's category is one
        the request names), then ONE create POST.
        The POST is never retried or read back. A 409 is ``already_has_budget``. Any other failure
        of the POST is raised as it arrived (a 403 as ``unavailable`` or ``access_denied``, as in
        ``get_budget``), even when the group may have been created. When budgets outside a group
        were listed, a 409 is ``already_has_budget`` with the message "project has budgets outside
        any budget group" and the platform reason, and ``has_ungrouped_budgets`` True. It is False
        when the read found no budgets outside a group, and None when the read could not decide.
        Any other failure except a 403 keeps its type and status, with the note appended to its message.

        Args:
            project_name: The project to give a budget.
            budget_duration: Budget period, for example ``"30d"``. The platform validates it.
            categories: Optional ``{category: percentage}``.
            category_amounts: Optional ``{category: amount}``, each amount positive and finite.
            total_amount: Keyword-only. Total budget, positive and finite; leave it out when
                ``category_amounts`` is given.

        Returns:
            ``ProjectBudgetGroup`` of the created budget.

        Raises:
            ProjectBudgetError: ``invalid_request``,
                ``already_has_budget`` (an active group, 409 on create, or budgets outside a
                group whose category the request names: ``has_ungrouped_budgets`` is True and
                nothing is created), ``multiple_active_groups``. A 403 is ``unavailable`` or
                ``access_denied``, as in ``get_budget``.
            requests.exceptions.HTTPError: Failures before the create, and a create that failed
                with any other status, unchanged apart from the note appended to its message.
        """
        if categories and category_amounts:
            raise ProjectBudgetError(
                "invalid_request",
                "categories and category_amounts are mutually exclusive: give one of them",
            )
        if category_amounts:
            total_amount, split = resolve_amounts(category_amounts, total_amount)
            validate_assign(total_amount)
        else:
            validate_assign(total_amount)
            split = resolve_split(categories)
        self._ensure_project(project_name)
        if self._find_active(self._read_groups(project_name), project_name) is not None:
            raise _already_has_budget(project_name)
        ungrouped = self._ungrouped_budgets(project_name)
        has_ungrouped = None if ungrouped is None else len(ungrouped) > 0
        if ungrouped and {budget.budget_category for budget in ungrouped} & set(split):
            raise ProjectBudgetError(
                "already_has_budget",
                f"project has budgets outside any budget group: {project_name}",
                project=project_name,
                has_ungrouped_budgets=True,
            )

        body: dict = {
            "project_name": project_name,
            "name": project_name,
            "total_amount": total_amount,
            "budget_duration": budget_duration,
            "categories": {category: {"pct": pct} for category, pct in split.items()},
        }

        try:
            created = self._api.post(
                _GROUPS_PATH, dict, json_data=body, wrap_response=False
            )
        except Exception as error:  # noqa: BLE001 - every failed create is annotated, then re-raised
            if _is_conflict(error):
                raise _already_has_budget(
                    project_name, error, has_ungrouped_budgets=has_ungrouped
                ) from error
            if ungrouped and _status_of(error) != 403:
                _add_ungrouped_note(error)
            raise
        return ProjectBudgetGroup.model_validate(created)

    def _ensure_project(self, project_name: str) -> None:
        """Check the name is not blank, then that the project exists.

        A 404 on the project detail read (``HTTPError`` whose ``response.status_code`` is 404)
        becomes ``NotFoundError`` naming the project, and no group call is made.
        Any other HTTP error propagates unchanged.
        """
        if not isinstance(project_name, str) or not project_name.strip():
            raise ProjectBudgetError(
                "invalid_request", "project name must be a non-empty string"
            )
        try:
            self._api.get(
                f"/v1/projects/{quote(project_name, safe='')}",
                response_model=requests.Response,
            )
        except requests.exceptions.HTTPError as error:
            if error.response is not None and error.response.status_code == 404:
                raise NotFoundError("Project", project_name) from error
            raise

    def _read_groups(self, project_name: str) -> ProjectBudgetGroupList:
        """One read of the group list (removed groups included), as models."""
        return ProjectBudgetGroupList.model_validate(self.list_by_project(project_name))

    @staticmethod
    def _find_active(
        groups: ProjectBudgetGroupList, project_name: str
    ) -> ProjectBudgetGroup | None:
        """The single active group, or None when there is none (not an error here).

        Two or more active groups raise ``multiple_active_groups`` through ``active_group``.
        """
        if not any(group.deleted_at is None for group in groups.items):
            return None
        return active_group(groups.items, project_name)

    def _resolve(self, project_name: str) -> ProjectBudgetGroup:
        """Check the project exists, then pick its single active group.

        ``no_budget`` when none, with ``has_ungrouped_budgets`` from one project-list read (see
        ``_ungrouped_budgets``); see ``_ensure_project`` for the existence check.
        """
        self._ensure_project(project_name)
        group = self._find_active(self._read_groups(project_name), project_name)
        if group is None:
            budgets = self._ungrouped_budgets(project_name)
            has_ungrouped = None if budgets is None else len(budgets) > 0
            raise _no_budget(project_name, has_ungrouped)
        return group

    def _ungrouped_budgets(self, project_name: str) -> list[ProjectBudgetItem] | None:
        """The project's listed budgets, from one project-list read, or None when undecidable.

        The platform search matches the display name, the technical name and the description, so
        the technical name is sent and the exact ``name`` match picks the project. ``None`` covers
        a read that failed in any way, a project not on the one page read, and a list without
        ``budgets`` (budget enforcement off). The error of a failed read is dropped.
        """
        try:
            page = self._projects.list_projects(
                search=project_name, per_page=100, include_budgets=True
            )
        except Exception:  # noqa: BLE001 - an unreadable list only leaves the answer undecided
            return None
        for item in page.data:
            if item.name == project_name:
                return item.budgets
        return None

    def list_by_project(self, project_name: str) -> dict:
        """List project budget groups for a given project.

        Args:
            project_name: The project name to filter by.

        Returns:
            Response dict containing ``items`` list and ``total``.
        """
        if not project_name:
            raise ValueError("project_name must be a non-empty string")
        return self._api.get(
            "/v1/admin/project-budget-groups",
            dict,
            params={"project_name": project_name},
            wrap_response=False,
        )

    def get(self, group_id: str) -> dict:
        """Get a project budget group by ID.

        Args:
            group_id: The budget group identifier

        Returns:
            Budget group data as dict
        """
        if not group_id:
            raise ValueError("group_id must be a non-empty string")
        return self._api.get(
            f"/v1/admin/project-budget-groups/{group_id}",
            dict,
            wrap_response=False,
        )

    def update(
        self,
        group_id: str,
        categories: dict | None = None,
        total_amount: float | None = None,
    ) -> dict:
        """Update the total, the category percentages, or both, of a budget group.

        A categories-only update sets the category amounts. A total-only update
        rescales the categories only on a platform that has the rescale change;
        the SDK does not detect it. A total alone rescales the group's categories
        by the platform's rule and keeps soft-limit ratios approximately. The
        total must have at most two decimal places. Writes are last-write-wins.

        Updates are absolute sets, so the last write wins and a retry can
        overwrite a newer total. After a lost answer, re-read the group before
        you send the update again. The platform decides who may send a total.
        ``set_total``, provisioning's ``set_budget`` and ``adjust_budget`` also write amounts; the
        route on a group-managed project is not verified.

        Args:
            group_id: The budget group identifier
            categories: Mapping of category name to percentage, e.g.
                        ``{"platform": 60.0, "cli": 40.0}``
            total_amount: New total of the group. Pass at most two decimal
                places; it is sent as given.

        Returns:
            Updated budget group data as dict

        Raises:
            ValueError: ``group_id`` is blank, or neither a total nor categories
                is given.
            ProjectBudgetError: kind ``invalid_request`` when ``categories`` is
                empty together with a total, or when the total is not finite.
                Nothing is sent in either case.
            requests.exceptions.HTTPError: Any platform failure, unchanged.
        """
        if not group_id:
            raise ValueError("group_id must be a non-empty string")
        if not categories and total_amount is None:
            raise ValueError("pass total_amount, a non-empty categories dict, or both")
        if categories is not None and not categories:
            raise ProjectBudgetError(
                "invalid_request",
                "categories must not be empty when total_amount is given",
            )
        if total_amount is not None and not _is_finite(total_amount):
            raise ProjectBudgetError(
                "invalid_request", "total_amount must be a finite number"
            )
        payload: dict[str, Any] = {}
        if categories is not None:
            payload["categories"] = {
                cat: {"pct": pct} for cat, pct in categories.items()
            }
        if total_amount is not None:
            payload["total_amount"] = total_amount
        return self._api.put(
            f"{_GROUPS_PATH}/{quote(group_id, safe='')}",
            dict,
            json_data=payload,
            wrap_response=False,
        )

    @_maps_platform_errors
    def increase(self, project: str, amount: float) -> ProjectBudgetGroup:
        """Raise the total of the active group of a project by ``amount`` and return the group after the write.

        Order: ``amount`` must be a positive finite number (no HTTP call otherwise), then the
        project is checked and its single active group resolved (``no_budget`` when it has none,
        ``NotFoundError`` when the project does not exist), and ONE
        ``PUT /v1/admin/project-budget-groups/{group_id}`` sends ``{"total_delta": amount}`` rounded
        to cents. The platform adds the delta to the total it reads under the group's row lock, so
        two concurrent increases both apply. The platform rescales the categories. The returned
        group is the PUT answer: its ``total_amount`` is the new total. After a lost answer, do not
        send the call again blindly: re-read the group with ``get_budget`` and compare its
        ``total_amount`` with the total you expect, then send only if it has not moved. A second
        send after the first one landed adds the amount twice.
        A category whose ``provider_sync_status`` is ``FAILED`` in the answer does not fail the
        call: the group is returned with that status, and the cap has not moved at the provider for
        that category.

        Args:
            project: The project name.
            amount: Positive finite amount to add to the total; it must round to at least one cent.

        Returns:
            The group after the write, from the PUT answer: its ``total_amount`` is the new total,
            and each category's ``provider_sync_status`` shows whether the provider cap moved.

        Raises:
            ProjectBudgetError: kind ``invalid_request`` for a bad amount, or for a 400 or 409 of
                the write (with the platform's reason); ``no_budget``; ``unavailable`` or
                ``access_denied`` for a 403, with ``project`` set.
            NotFoundError: The project does not exist.
            requests.exceptions.HTTPError: Any other platform failure, unchanged.
        """
        require_positive(amount, "amount")
        require_cent(amount, "amount")
        group = self._resolve(project)
        return self._put_delta(group, round_cents(amount), project)

    @_maps_platform_errors
    def decrease(self, project: str, amount: float) -> ProjectBudgetGroup:
        """Lower the total of the active group of a project by ``amount`` and return the group after the write.

        Order: ``amount`` must be a positive finite number (no HTTP call otherwise), then the
        project is checked and its single active group resolved (``no_budget`` when it has none,
        ``NotFoundError`` when the project does not exist), and the group's ``total_amount`` is
        read. An ``amount`` equal to or above that total is refused with ``invalid_request`` after
        the read and sends no write: to take the whole budget away, call ``remove``. A decrease
        whose new total rounds to zero cents is refused the same way. Otherwise ONE
        ``PUT /v1/admin/project-budget-groups/{group_id}`` sends ``{"total_delta": -amount}`` rounded
        to cents. The platform subtracts it from the total it reads under the group's row lock, so
        two concurrent decreases both apply. The platform rescales the categories. The returned
        group is the PUT answer: its ``total_amount`` is the new total. After a lost answer, do not
        send the call again blindly: re-read the group with ``get_budget`` and compare its
        ``total_amount`` with the total you expect, then send only if it has not moved. A second
        send after the first one landed lowers the total twice.
        A category whose ``provider_sync_status`` is ``FAILED`` in the answer does not fail the
        call: the group is returned with that status, and the cap has not moved at the provider for
        that category.

        Args:
            project: The project name.
            amount: Positive finite amount to take off the total; it must round to at least one cent.

        Returns:
            The group after the write, from the PUT answer: its ``total_amount`` is the new total,
            and each category's ``provider_sync_status`` shows whether the provider cap moved.

        Raises:
            ProjectBudgetError: kind ``invalid_request`` for a bad amount, for an amount that
                leaves no budget (use ``remove``), or for a 400 or 409 of the write (with the
                platform's reason); ``no_budget``; ``unavailable`` or ``access_denied`` for a
                403, with ``project`` set.
            NotFoundError: The project does not exist.
            requests.exceptions.HTTPError: Any other platform failure, unchanged.
        """
        require_positive(amount, "amount")
        require_cent(amount, "amount")
        group = self._resolve(project)
        if amount >= group.total_amount:
            raise ProjectBudgetError(
                "invalid_request",
                f"amount {amount} is not below the budget total {group.total_amount} of "
                f"project {project}. To take the whole budget away, use remove.",
                project=project,
            )
        total = round_cents(group.total_amount - amount)
        if total <= 0:
            raise ProjectBudgetError(
                "invalid_request",
                f"the total of project {project} would be zero after rounding to cents. "
                "To take the whole budget away, use remove.",
                project=project,
            )
        return self._put_delta(group, -round_cents(amount), project)

    @_maps_platform_errors
    def set_total(
        self,
        project_name: str,
        total_amount: float,
        categories: dict | None = None,
    ) -> ProjectBudgetGroup:
        """Set the total of the active group of a project, and optionally its split, and return the group after the write.

        Order: ``total_amount`` must be a positive finite number (no HTTP call otherwise), then the
        project is checked and its single active group resolved (``no_budget`` when it has none,
        ``NotFoundError`` when the project does not exist). Without ``categories`` ONE
        ``PUT /v1/admin/project-budget-groups/{group_id}`` sends ``{"total_amount": ...}`` exactly as
        given, and the platform rescales the categories; a total with more than two decimal places is
        the platform's to refuse. With ``categories`` (a percentage per
        category), the split is checked after the read: an unknown category, or percentages that do
        not add up, are refused with ``invalid_request`` and send no write. The part of 100 you do
        not name goes to ``platform``. Then ONE PUT sends the total and the full split over the
        categories the group has now. The returned group is the PUT answer.

        A category the group has now and you do not name is sent as 0, which removes that
        category's budget: the categories you name are the ones the group keeps. The named soft
        limits are reset to 80% of the new maximum of each category. A category you name that the
        group does not have yet is added.

        Which writer to use: ``update`` writes by group id, with no project lookup, and rescales a
        total alone by the platform's rule; the provisioning ``set_budget`` is the platform's
        provisioning route for a client that provisions projects; this ``set_total`` works by
        project name and replaces the whole split when you give one.

        The write is an absolute set and is last-write-wins. After a lost answer, do not send the
        call again blindly: re-read the group with ``get_budget`` and compare its ``total_amount``
        and categories with what you meant to reach, then send only if they have not moved.

        A category whose ``provider_sync_status`` is ``FAILED`` in the answer does not fail the
        call: the group is returned with that status, and the cap has not moved at the provider for
        that category.

        Args:
            project_name: The project name.
            total_amount: Positive finite new total of the group; it must round to at least one cent.
            categories: Optional mapping of category name to percentage, e.g.
                ``{"platform": 60, "cli": 40}``. Omit it to keep the platform's rescale.

        Returns:
            The group after the write, from the PUT answer: its ``total_amount`` is the new total,
            and each category's ``provider_sync_status`` shows whether the provider cap moved.

        Raises:
            ProjectBudgetError: kind ``invalid_request`` for a bad total, a bad split, or a 400
                or 409 of the write (with the platform's reason); ``no_budget``; ``unavailable``
                or ``access_denied`` for a 403, with ``project`` set.
            NotFoundError: The project does not exist.
            requests.exceptions.HTTPError: Any other platform failure, unchanged.
        """
        require_positive(total_amount, "total_amount")
        require_cent(total_amount, "total_amount")
        group = self._resolve(project_name)
        if not categories:
            return self._put_total(group, total_amount, project_name)
        split = explicit_split(categories, [c.category for c in group.categories])
        wrapped = {name: {"pct": pct} for name, pct in split.items()}
        return self._put_total(group, total_amount, project_name, wrapped)

    def _put_total(
        self,
        group: ProjectBudgetGroup,
        total: float,
        project: str,
        categories: dict | None = None,
    ) -> ProjectBudgetGroup:
        """Set the total of the group to ``total`` (and ``categories`` when given). Used by ``set_total``."""
        body: dict[str, Any] = {"total_amount": total}
        if categories is not None:
            body["categories"] = categories
        return self._write_total(group, body, project)

    def _put_delta(
        self, group: ProjectBudgetGroup, delta: float, project: str
    ) -> ProjectBudgetGroup:
        """Add ``delta`` (negative to lower) to the group total. The platform applies it under the group lock."""
        return self._write_total(group, {"total_delta": delta}, project)

    def _write_total(
        self, group: ProjectBudgetGroup, body: dict[str, Any], project: str
    ) -> ProjectBudgetGroup:
        """The one total write of the project-name operations; returns the group of the answer.

        PUTs ``body`` to the group. A failure is mapped with ``map_set_total_error`` and raised with
        ``project`` set; an unmapped one is re-raised as it came. An answer that cannot be read after
        the write, or a transport failure after it was sent, surfaces the raw error: the write may
        have landed, so re-read with ``get_budget`` before a retry. It does not go through ``update``,
        which keeps raw errors.
        """
        try:
            answer = self._api.put(
                f"{_GROUPS_PATH}/{quote(group.group_id, safe='')}",
                dict,
                json_data=body,
                wrap_response=False,
            )
        except requests.exceptions.HTTPError as error:
            mapped = map_set_total_error(error)
            if mapped is None:
                raise
            mapped.project = project
            raise mapped from error
        return ProjectBudgetGroup.model_validate(answer)

    def _update_raw(self, group_id: str, body: dict) -> dict:
        """Update a project budget group with an arbitrary request body.

        Internal helper used by test utilities to verify field-level
        restrictions — pass any fields to check that non-allowed fields are
        rejected with HTTP 403.  Not part of the intended public API contract.

        Args:
            group_id: The budget group identifier
            body: Arbitrary JSON body for the PUT request

        Returns:
            Updated budget group data as dict
        """
        if not group_id:
            raise ValueError("group_id must be a non-empty string")
        return self._api.put(
            f"/v1/admin/project-budget-groups/{group_id}",
            dict,
            json_data=body,
            wrap_response=False,
        )

    def create(
        self,
        project_name: str,
        name: str,
        total_amount: float,
        budget_duration: str,
        categories: dict,
    ) -> dict:
        """Create a new project budget group.

        Args:
            project_name: The project this group belongs to.
            name: Human-readable name for the budget group.
            total_amount: Total budget amount (hard limit).
            budget_duration: Budget period, e.g. ``"30d"``.
            categories: Flat mapping of category name to percentage,
                        e.g. ``{"platform": 100.0}``.  Auto-wrapped to the
                        ``{"platform": {"pct": 100.0}}`` format the API expects.

        Returns:
            Created budget group data as dict (includes ``group_id`` UUID).
        """
        if not project_name:
            raise ValueError("project_name must be a non-empty string")
        if not categories:
            raise ValueError("categories must be a non-empty dict")
        payload = {
            "project_name": project_name,
            "name": name,
            "total_amount": total_amount,
            "budget_duration": budget_duration,
            "categories": {cat: {"pct": pct} for cat, pct in categories.items()},
        }
        return self._api.post(
            "/v1/admin/project-budget-groups",
            dict,
            json_data=payload,
            wrap_response=False,
        )

    def reset(self, group_id: str) -> dict:
        """Reset the spend counters of every category budget of a project budget group.

        Maintainer only: a caller who is not a maintainer (403) and an unknown group id
        (404) raise ``requests.HTTPError``.

        Args:
            group_id: The budget group identifier

        Returns:
            The budget group after the reset, as the API returns it (``group_id``,
            ``project_name``, ``categories`` with each category's ``budget_reset_at``).
        """
        if not group_id:
            raise ValueError("group_id must be a non-empty string")
        return self._api.post(
            f"/v1/admin/project-budget-groups/{group_id}/reset",
            dict,
            wrap_response=False,
        )

    def delete(self, group_id: str) -> None:
        """Delete a project budget group by its UUID.

        The server returns 204 No Content on success.

        Args:
            group_id: The UUID of the budget group to delete.
        """
        if not group_id:
            raise ValueError("group_id must be a non-empty string")
        self._api.delete(
            f"/v1/admin/project-budget-groups/{group_id}",
            dict,
            wrap_response=False,
        )
