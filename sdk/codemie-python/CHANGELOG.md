# Changelog

Changes to the `codemie-sdk-python` package. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased (intended for 0.2.0)

The package is below 1.0, so the breaking changes below ship in a minor version.

### Breaking

- `ProjectListItem.spending` is now `ProjectSpendingSummary | None` (`current_spending`, `budget_limit`, `total_percent`, `spend_unavailable`, `spend_partial`, `spend_missing_amount`). It was `float | None`, which did not match the platform response.
- `ProjectListItem.budgets` defaults to `None` when the platform omits it. It defaulted to `[]`, which looked the same as "no budgets".
- `ProjectBudgetItem` gains the spend flags `spend_unavailable`, `spend_partial` and `spend_missing_amount`.
- `list_projects` with `has_assigned_budgets=True` or `budget_category` raises `ProjectBudgetError` (`kind="unavailable"`) when the platform has budget enforcement off, instead of the HTTP 400. Calls without a budget filter are unchanged.
- The spend flags `spend_unavailable`, `spend_partial` and `spend_missing_amount` on the project spend models default to `None` when the platform omits them. They defaulted to `False`. The cost center and user models keep `False`.

### Added

- `include_spending` on `list_projects` and `get_project_detail`. It is off by default. When it is set, each project row on the page asks the platform for a spending summary. A `spending` section that is `None` means "not provided". It cannot be told apart from "no access" or "budget management is off".
- `ProjectDetailResponse.spending` and `.spending_widget`. New models, exported from `codemie_sdk`: `ProjectSpendingSummary`, `ProjectSpendingDetail`, `ProjectSpendingWidget`, `SpendingWidgetColumn`, `SpendingWidgetRow`, `SpendingWidgetData`, `SpendAnnotations`.
- Typed methods on `ProjectBudgetGroupsService` (`client.project_budget_groups`), which address a project by name with the caller's own token:
  - `get_budget(project_name)` returns the active budget group.
  - `get_members(project_name)` returns the members of every category budget of the group.
  - `remove(project_name)` deletes the active group.
  - `assign(project_name, budget_duration, categories=None, category_amounts=None, *, total_amount=None)`. The total is keyword-only. With `category_amounts` the total is their sum, so `total_amount` must be `None`, or equal to the sum (otherwise `invalid_request`), and platform must be named.
    Creates a group from a total, a duration and either percentages (`categories`) or per-category amounts (`category_amounts`), never both. The part of 100 not given to the named categories goes to `platform`, and is added to `platform` when it is named; with all three categories named the percentages must sum to 100. No split means 100% `platform`. An explicit `platform` of 0 is refused; leave `platform` out to give it the remainder. Invalid input makes no HTTP call. An existing active group is refused.
  - `reset_project_budget(project_name)` and `rebalance_project_budget(project_name)` return the updated group.
  - `ProjectBudgetError` with `kind` (`invalid_request`, `no_budget`, `already_has_budget`, `multiple_active_groups`, `unavailable`, `access_denied`), `status`, `reason`, `has_ungrouped_budgets`, `project` and `cause`, plus the models `ProjectBudgetGroup` and `ProjectBudgetMember`. An unknown project raises `NotFoundError` naming the project, not a `ProjectBudgetError`.
  - Platform 403 answers map to `unavailable` (budget management is off) or `access_denied`. Other failures propagate unchanged, except that a failed `assign` create may carry a note in its message (see Known limitations). The SDK makes no role checks.
- The raw methods `list_by_project`, `get`, `create` and `delete` are unchanged.
- `update` accepts an optional `total_amount` as its third parameter, and `categories` is now optional. At least one of them must be given.

### Known limitations

- Other `ProjectService` methods still build unencoded `/v1/projects/{name}...` paths: `get_project_detail` (so `project_exists` too), `update_project`, `delete_project`, the allowed-models calls, the user model override calls, `transfer_ownership`, the user assignment calls and the CSV import calls. A project name with a reserved character fails there as before. The typed `project_budget_groups` methods encode the name.
- The SDK sets no request timeout on the budget calls, and the latency of `reset_project_budget` and `rebalance_project_budget` is unmeasured. A timed-out reset or rebalance POST propagates as the API error without a read-back, although the action may have been applied.
- A failed `assign` create is never retried or read back. The error is thrown as it arrived, apart from the note described below, and the group may still have been created. When budgets outside a group were listed, a 409 is `already_has_budget` with the message "project has budgets outside any budget group" and the platform reason, and `has_ungrouped_budgets` set to true. Any other failure except a 403 keeps its type and status, with a note appended to its message. A 403 is unchanged.
- A 409 on the `assign` create is reported as `already_has_budget`, with `status` 409 and the platform `reason`.
- Every budget action reads the project's full group list, and picks the active one. The SDK sends no active-only filter, and the SDK does not check whether removed groups appear in the list. Not verified against a live platform.
- The total of a project budget can be changed by project name with `increase(project, amount)`, `decrease(project, amount)` and `set_total(project_name, total_amount, categories=None)`. `increase` and `decrease` send one `PUT` with `total_delta`, which the platform applies to the total it reads under the group lock, so concurrent increases and decreases both apply. `set_total` resolves the group, reads it, and sends one `PUT` with the absolute total; `update` by group id sets a total without a project lookup. A caller's total is sent as given, so more than two decimal places is the platform's to refuse; the amount that `increase` and `decrease` send is rounded to the cent, and an amount or total that rounds to zero cents is refused. Each write returns the group from the PUT answer: its `total_amount` is the new total, and each category's `provider_sync_status` shows a failed provider sync. An answer that cannot be read after the write, or a transport failure after the send, surfaces the raw error: the write may have landed, so re-read with `get_budget` before a retry. A `decrease` whose amount is at or above the total is refused with `invalid_request` that points to `remove`, after the read and without a write; so is a `decrease` whose new total rounds to zero or less (a local decision, the spec does not state it). `set_total` with `categories` replaces the whole split, and on that explicit split a 409 is `invalid_request` with the platform reason. The three writes map a 400 and a 409 to `invalid_request` with the platform reason, and a 403 to `unavailable` or `access_denied`; `update` keeps the raw `HTTPError` on every platform error. All of them are last-write-wins: after a lost answer, re-read the group with `get_budget` before you send again.
- `assign` makes one extra project-list read before the create when the project has no active group. A budget outside any group whose category the request names is refused before the create (`already_has_budget`, `has_ungrouped_budgets` true), so no create is sent.
