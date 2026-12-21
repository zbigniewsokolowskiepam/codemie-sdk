// Copyright 2026 EPAM Systems, Inc. ("EPAM")
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import { ApiError, NotFoundError } from "../exceptions";
import type { AuthConfig } from "../models/common";
import type { ProjectBudgetItem } from "../models/project";
import {
  ProjectBudgetError,
  type ProjectBudgetGroup,
  type ProjectBudgetMember,
  type ProjectBudgetSplit,
} from "../models/projectBudget";
import {
  ProjectBudgetGroupListSchema,
  ProjectBudgetGroupSchema,
  ProjectBudgetMembersResponseSchema,
} from "../schemas/projectBudget";
import { ApiRequestHandler } from "../utils/http";
import {
  activeGroup,
  explicitSplit,
  requireCentAmount,
  requirePositive,
  resolveAssign,
  roundCents,
} from "../utils/projectBudgetRules";
import { ProjectService } from "./project";
import {
  mapBudgetError,
  mapGroupBudgetError,
  mapSetTotalError,
  reasonOf,
} from "./projectBudgetErrors";

const GROUPS_PATH = "/v1/admin/project-budget-groups";
const BUDGETS_PATH = "/v1/admin/project-budgets";

const enc = (v: string): string => {
  if (!v) throw new Error("path id must not be empty");
  return encodeURIComponent(v);
};

/** Input of `assign`: a total and a duration, with percentages (`categories`) or amounts (`category_amounts`). */
export interface ProjectBudgetAssignInput {
  /** Total budget. May be left out only with `category_amounts`, where the total is their sum. */
  total_amount?: number;
  budget_duration: string;
  /** Percentage per category; an unnamed remainder goes to `platform`. Not with `category_amounts`. */
  categories?: ProjectBudgetSplit;
  /**
   * Amount per category. The total is their sum, and `platform` must be named, since an unnamed
   * part of the total would otherwise be left for it. Not with `categories`.
   */
  category_amounts?: ProjectBudgetSplit;
}

/** A blank or non-string project name makes no HTTP call. */
const ensureProjectName = (project: unknown): void => {
  if (typeof project !== "string" || project.trim() === "") {
    throw new ProjectBudgetError("invalid_request", "project name must be a non-empty string");
  }
};

const UNGROUPED_NOTE = "The project also has per-category budgets outside any group.";

/** `hasUngrouped` is true or false when the list read decided, undefined when it could not decide or was not made. */
const alreadyHasBudget = (
  project: string,
  cause?: unknown,
  hasUngrouped?: boolean,
): ProjectBudgetError => {
  const reason = cause instanceof ApiError ? reasonOf(cause) : undefined;
  const message = hasUngrouped
    ? `project has budgets outside any budget group: ${project}${reason ? `. ${reason}` : ""}`
    : `project already has a budget: ${project}. Assign refuses a project that already has a budget. Change it with increase, decrease or set total.`;
  return new ProjectBudgetError("already_has_budget", message, {
    project,
    cause,
    status: cause instanceof ApiError ? cause.statusCode : undefined,
    reason,
    has_ungrouped_budgets: hasUngrouped,
  });
};

/** Appends the note to a failed create's message; the error keeps its class, status and body. */
const addUngroupedNote = (error: Error): void => {
  error.message = `${error.message} ${UNGROUPED_NOTE}`;
};

const ungroupedMessage = (project: string): string =>
  `project has budgets outside any budget group: ${project}`;

/** No active group: the plain message, or the ungrouped one when budgets were found outside any group. */
const noBudget = (
  project: string,
  budgets: ProjectBudgetItem[] | undefined,
): ProjectBudgetError => {
  if (budgets === undefined) {
    return new ProjectBudgetError("no_budget", `project has no budget: ${project}`, { project });
  }
  const ungrouped = budgets.length > 0;
  return new ProjectBudgetError(
    "no_budget",
    ungrouped ? ungroupedMessage(project) : `project has no budget: ${project}`,
    { project, has_ungrouped_budgets: ungrouped },
  );
};

const hasActive = (items: ProjectBudgetGroup[], project: string): boolean => {
  try {
    activeGroup(items, project);
    return true;
  } catch (error) {
    if (error instanceof ProjectBudgetError && error.kind === "no_budget") return false;
    throw error;
  }
};

/**
 * Project budget operations. Every call first checks that the project exists, then
 * resolves its single active budget group (removed groups stay in the list with
 * `deleted_at` set). A platform 403 maps to `unavailable` (budget management is off) or
 * `access_denied`; other failures propagate unchanged. No role checks are made here.
 */
export class ProjectBudgetGroupService {
  private api: ApiRequestHandler;
  private projects: ProjectService;

  constructor(config: AuthConfig) {
    this.api = new ApiRequestHandler(config);
    this.projects = new ProjectService(config);
  }

  /** GET /v1/admin/project-budget-groups?project_name=: the active group of the project. */
  async getBudget(project: string): Promise<ProjectBudgetGroup> {
    return this.guard(project, () => this.resolve(project));
  }

  /**
   * GET /v1/admin/project-budgets/{budget_id}/members for each category budget of the
   * active group. Rows keep user_id, allocation_mode, allocated_soft_budget,
   * allocated_max_budget, sync_status and budget_id; `FAILED` sync rows are included.
   */
  async getMembers(project: string): Promise<ProjectBudgetMember[]> {
    return this.guard(project, async () => this.readMembers(await this.resolve(project)));
  }

  /** DELETE /v1/admin/project-budget-groups/{group_id} on the active group (soft delete). */
  async remove(project: string): Promise<void> {
    return this.guard(project, async () => {
      const group = await this.resolve(project);
      await this.api.delete<unknown>(`${GROUPS_PATH}/${enc(group.group_id)}`);
    });
  }

  /** POST /v1/admin/project-budget-groups/{group_id}/reset on the active group (no body). */
  async resetProjectBudget(project: string): Promise<ProjectBudgetGroup> {
    return this.guard(project, () => this.act(project, "reset"));
  }

  /** POST .../{group_id}/rebalance on the active group (no body). */
  async rebalanceProjectBudget(project: string): Promise<ProjectBudgetGroup> {
    return this.guard(project, () => this.act(project, "rebalance"));
  }

  /**
   * PUT /v1/admin/project-budget-groups/{group_id}: set the total, the category percentages, or both.
   *
   * A total alone rescales the group's categories by the platform's rule and keeps soft-limit
   * ratios approximately. The total must have at most two decimal places. Writes are last-write-wins.
   *
   * A total-only update rescales the categories only on a platform that has the rescale change;
   * the SDK does not detect it. A categories-only update sets the category amounts. Updates are
   * absolute sets, so a retry can overwrite a newer total: after a lost answer, re-read the group
   * with `getBudget` before you send the update again. The platform decides who may send a total.
   * `setTotal` also writes amounts, and the route on a group-managed project is not verified; this
   * SDK does not expose provisioning's `set_budget`. Pass a total with at most two decimal places; it is sent as given.
   *
   * A total is given when the key `total_amount` is present in `options`, and it must be a finite
   * number. Categories are given when present and non-empty, as a percentage per category.
   *
   * @throws ProjectBudgetError of kind `invalid_request` when a present total is not a finite
   * number, when neither field is given, or when `categories` is empty together with a total. A
   * 400 maps to `invalid_request` and a 403 to `unavailable` or `access_denied`; a 404 and a 409
   * are thrown as they arrived. These checks run before any HTTP call.
   */
  async update(
    groupId: string,
    options: { categories?: Record<string, number>; total_amount?: number },
  ): Promise<unknown> {
    const hasTotal = "total_amount" in options;
    if (hasTotal && !Number.isFinite(options.total_amount)) {
      throw new ProjectBudgetError("invalid_request", "total_amount must be a finite number");
    }
    const hasCategories =
      options.categories !== undefined && Object.keys(options.categories).length > 0;
    if (!hasTotal && !hasCategories) {
      throw new ProjectBudgetError(
        "invalid_request",
        "pass total_amount, a non-empty categories object, or both",
      );
    }
    if (options.categories !== undefined && !hasCategories) {
      throw new ProjectBudgetError(
        "invalid_request",
        "categories must not be empty when total_amount is given",
      );
    }

    const body: Record<string, unknown> = {};
    if (options.categories !== undefined) {
      const categories: Record<string, { pct: number }> = {};
      for (const [name, pct] of Object.entries(options.categories)) {
        categories[name] = { pct };
      }
      body.categories = categories;
    }
    if (hasTotal) body.total_amount = options.total_amount;

    try {
      return await this.api.put<unknown>(`${GROUPS_PATH}/${enc(groupId)}`, body);
    } catch (error) {
      throw mapGroupBudgetError(error);
    }
  }

  /**
   * Raise the total of the active group of a project by `amount` and return the group after the write.
   *
   * Order: `amount` must be a positive finite number that rounds to at least one cent (no HTTP call
   * otherwise), then the project is checked and its single active group resolved (`no_budget` when it
   * has none, the project's `NotFoundError` when it does not exist), the group's `total_amount` is read,
   * and ONE `PUT /v1/admin/project-budget-groups/{group_id}` sends `{ total_amount }` with the new total
   * rounded to cents, and no categories. The platform rescales the categories. The returned group is the
   * PUT answer: its `total_amount` is the new total, not the sum computed here, and each category's
   * `provider_sync_status` shows whether the provider cap moved.
   *
   * The write is an absolute set, not a delta, and is last-write-wins. After a lost answer, do not
   * send the call again blindly: re-read the group with `getBudget` and compare its `total_amount`
   * with the total you meant to reach, then send only if it has not moved. A second send after the
   * first one landed adds the amount twice.
   *
   * A category whose `provider_sync_status` is `FAILED` in the answer does not fail the call: the group
   * is returned with that status, and the cap has not moved at the provider for that category.
   *
   * @throws ProjectBudgetError of kind `invalid_request` for a bad amount, for a 400 or 409 of the write
   * (with the platform's reason), or for a computed total too large to round; `no_budget`;
   * `unavailable` or `access_denied` for a 403. A 404 is thrown as it arrived, and so is an answer
   * that cannot be read after the write was sent: re-read with `getBudget` before a retry.
   */
  async increase(project: string, amount: number): Promise<ProjectBudgetGroup> {
    requirePositive(amount, "amount");
    requireCentAmount(amount, "amount");
    return this.guard(project, async () => {
      const active = await this.resolve(project);
      return this.writeDelta(active, roundCents(amount), project);
    });
  }

  /**
   * Lower the total of the active group of a project by `amount` and return the group after the write.
   *
   * Order: `amount` must be a positive finite number that rounds to at least one cent (no HTTP call
   * otherwise), then the project is checked and its single active group resolved (`no_budget` when it
   * has none, the project's `NotFoundError` when it does not exist), and the group's `total_amount` is
   * read. An `amount` equal to or above that total is refused with `invalid_request` after the read and
   * sends no write: to take the whole budget away, call `remove`. A decrease whose new total rounds to
   * zero cents is refused the same way. Otherwise ONE `PUT /v1/admin/project-budget-groups/{group_id}`
   * sends `{ total_amount }` rounded to cents, with no categories. The platform rescales the
   * categories. The returned group is the PUT answer: its `total_amount` is the new total, not the
   * difference computed here, and each category's `provider_sync_status` shows whether the provider cap moved.
   *
   * The write is an absolute set, not a delta, and is last-write-wins. After a lost answer, do not
   * send the call again blindly: re-read the group with `getBudget` and compare its `total_amount`
   * with the total you meant to reach, then send only if it has not moved. A second send after the
   * first one landed lowers the total twice.
   *
   * A category whose `provider_sync_status` is `FAILED` in the answer does not fail the call: the group
   * is returned with that status, and the cap has not moved at the provider for that category.
   *
   * @throws ProjectBudgetError of kind `invalid_request` for a bad amount, for an amount that
   * leaves no budget (use `remove`), or for a 400 or 409 of the write (with the platform's reason);
   * `no_budget`; `unavailable` or `access_denied` for a 403. A 404 is thrown as it arrived, and so is
   * an answer that cannot be read after the write was sent: re-read with `getBudget` before a retry.
   */
  async decrease(project: string, amount: number): Promise<ProjectBudgetGroup> {
    requirePositive(amount, "amount");
    requireCentAmount(amount, "amount");
    return this.guard(project, async () => {
      const active = await this.resolve(project);
      if (amount >= active.total_amount) {
        throw new ProjectBudgetError(
          "invalid_request",
          `amount ${amount} is not below the budget total ${active.total_amount} of project ${project}. To take the whole budget away, use remove.`,
          { project },
        );
      }
      const total = roundCents(active.total_amount - amount);
      if (total <= 0) {
        throw new ProjectBudgetError(
          "invalid_request",
          `the total of project ${project} would be zero after rounding to cents. To take the whole budget away, use remove.`,
          { project },
        );
      }
      return this.writeDelta(active, -roundCents(amount), project);
    });
  }

  /**
   * Set the total of the active group of a project, and optionally its category split, and return
   * the group after the write.
   *
   * Order: `total_amount` must be a positive finite number that rounds to at least one cent (no HTTP
   * call otherwise), then the project is checked and its single active group resolved (`no_budget` when
   * it has none, the project's `NotFoundError` when it does not exist). Without `categories` ONE
   * `PUT /v1/admin/project-budget-groups/{group_id}` sends `{ total_amount }` exactly as given, and the
   * platform rescales the categories; a total with more than two decimal places is the platform's to
   * refuse. With `categories` (a percentage per category), the split is checked after the read: an
   * unknown category, or percentages that do not add up, are refused with `invalid_request` and send no
   * write. The part of 100 you do not name goes to `platform`. Then ONE PUT sends the total and the full
   * split over the categories the group has now. The returned group is the PUT answer.
   *
   * A category the group has now and you do not name is sent as 0, which removes that category's
   * budget: the categories you name are the ones the group keeps. The named soft limits are reset
   * to 80% of the new maximum of each category. A category you name that the group does not have
   * yet is added.
   *
   * Which writer to use: `update` writes by group id, with no project lookup, and rescales a total
   * alone by the platform's rule; the provisioning `set_budget` is the platform's provisioning
   * route for a client that provisions projects; this `setTotal` works by project name and
   * replaces the whole split when you give one.
   *
   * The write is an absolute set and is last-write-wins. After a lost answer, do not send the
   * call again blindly: re-read the group with `getBudget` and compare its `total_amount` and
   * categories with what you meant to reach, then send only if they have not moved.
   *
   * A category whose `provider_sync_status` is `FAILED` in the answer does not fail the call: the group
   * is returned with that status, and the cap has not moved at the provider for that category.
   *
   * @throws ProjectBudgetError of kind `invalid_request` for a bad total, a bad split, or a 400 or
   * 409 of the write (with the platform's reason); `no_budget`; `unavailable` or `access_denied`
   * for a 403. A 404 is thrown as it arrived, and so is an answer that cannot be read after the write
   * was sent: re-read with `getBudget` before a retry.
   */
  async setTotal(
    project: string,
    options: { total_amount: number; categories?: ProjectBudgetSplit },
  ): Promise<ProjectBudgetGroup> {
    requirePositive(options.total_amount, "total_amount");
    requireCentAmount(options.total_amount, "total_amount");
    return this.guard(project, async () => {
      const active = await this.resolve(project);
      if (options.categories == null || Object.keys(options.categories).length === 0) {
        return this.writeTotal(active, options.total_amount, project);
      }
      const split = explicitSplit(
        options.categories,
        active.categories.map((c) => c.category),
      );
      const categories: Record<string, { pct: number }> = {};
      for (const [name, pct] of Object.entries(split)) {
        categories[name] = { pct };
      }
      return this.writeTotal(active, options.total_amount, project, categories);
    });
  }

  /**
   * The one total write of the project-name operations: PUT `{ total_amount }` (and `categories`
   * when given) to the group, mapped with `mapSetTotalError`. Returns the group of the answer. An
   * answer that cannot be parsed after the write was sent is thrown as the raw parse error: the write
   * may have landed, so the caller re-reads with `getBudget` before a retry.
   */
  private async writeTotal(
    active: ProjectBudgetGroup,
    total: number,
    project: string,
    categories?: Record<string, { pct: number }>,
  ): Promise<ProjectBudgetGroup> {
    const body: Record<string, unknown> = { total_amount: total };
    if (categories !== undefined) body.categories = categories;
    return this.sendGroupWrite(active, body, project);
  }

  private async writeDelta(active: ProjectBudgetGroup, delta: number, project: string): Promise<ProjectBudgetGroup> {
    return this.sendGroupWrite(active, { total_delta: delta }, project);
  }

  private async sendGroupWrite(
    active: ProjectBudgetGroup,
    body: Record<string, unknown>,
    project: string,
  ): Promise<ProjectBudgetGroup> {
    let answer: unknown;
    try {
      answer = await this.api.put<unknown>(`${GROUPS_PATH}/${enc(active.group_id)}`, body);
    } catch (error) {
      throw mapSetTotalError(error, project);
    }
    return ProjectBudgetGroupSchema.parse(answer);
  }

  private async act(project: string, action: "reset" | "rebalance"): Promise<ProjectBudgetGroup> {
    const active = await this.resolve(project);
    const answer = await this.api.post<unknown>(`${GROUPS_PATH}/${enc(active.group_id)}/${action}`);
    return ProjectBudgetGroupSchema.parse(answer);
  }

  private async readMembers(group: ProjectBudgetGroup): Promise<ProjectBudgetMember[]> {
    const rows: ProjectBudgetMember[] = [];
    for (const category of group.categories) {
      const response = ProjectBudgetMembersResponseSchema.parse(
        await this.api.get<unknown>(`${BUDGETS_PATH}/${enc(category.budget_id)}/members`),
      );
      rows.push(...response.data);
    }
    return rows;
  }

  /**
   * Create the budget group of a project from a total, a duration and percentages or amounts.
   *
   * Order: local validation (zero HTTP calls on failure), project existence check, active group
   * check (an existing group is refused with `already_has_budget`), then, only when no active
   * group exists, one project-list read for budgets outside any group, then ONE create POST. A
   * listed budget whose category this request names is refused before the POST with
   * `already_has_budget` and `has_ungrouped_budgets` true. The POST is never retried and never
   * reconciled: a 409 is `already_has_budget`, a 403 maps to `unavailable` or `access_denied`, and
   * any other failure is thrown as it arrived, even when the group may have been created. When
   * budgets outside a group were listed, a 409 is `already_has_budget` with the message "project has
   * budgets outside any budget group" and the platform reason, and `has_ungrouped_budgets` true. It
   * is false when the list read found no budgets outside a group, and undefined when the read
   * could not decide. Any other failure except a 403 keeps its class and status, with the note appended to
   * its message.
   */
  async assign(project: string, input: ProjectBudgetAssignInput): Promise<ProjectBudgetGroup> {
    return this.guard(project, () => this.createGroup(project, input));
  }

  private async createGroup(
    project: string,
    input: ProjectBudgetAssignInput,
  ): Promise<ProjectBudgetGroup> {
    const { total, split } = resolveAssign(
      input.total_amount,
      input.categories,
      input.category_amounts,
    );
    ensureProjectName(project);

    await this.readProject(project);
    if (hasActive(await this.readGroups(project), project)) {
      throw alreadyHasBudget(project);
    }
    const requested = Object.keys(split);
    const ungrouped = await this.ungroupedBudgets(project);
    const hasUngrouped = ungrouped === undefined ? undefined : ungrouped.length > 0;
    if (ungrouped?.some((budget) => requested.includes(budget.budget_category))) {
      throw new ProjectBudgetError("already_has_budget", ungroupedMessage(project), {
        project,
        has_ungrouped_budgets: true,
      });
    }

    const categories: Record<string, { pct: number }> = {};
    for (const [category, pct] of Object.entries(split)) {
      categories[category] = { pct };
    }
    const body = {
      project_name: project,
      name: project,
      total_amount: total,
      budget_duration: input.budget_duration,
      categories,
    };

    let answer: unknown;
    try {
      answer = await this.api.post<unknown>(GROUPS_PATH, body);
    } catch (error) {
      if (error instanceof ApiError && error.statusCode === 409) {
        throw alreadyHasBudget(project, error, hasUngrouped);
      }
      if (
        hasUngrouped &&
        error instanceof Error &&
        !(error instanceof ApiError && error.statusCode === 403)
      ) {
        addUngroupedNote(error);
      }
      throw error;
    }
    return ProjectBudgetGroupSchema.parse(answer);
  }

  /** Existence check. A 404 here is the project's NotFoundError, and no group call follows it. */
  private async readProject(project: string): Promise<void> {
    ensureProjectName(project);
    try {
      await this.projects.getProjectDetail(project);
    } catch (error) {
      if (error instanceof NotFoundError) {
        throw new NotFoundError("Project", project, {
          response: error.response,
          body: error.body,
          request: error.request,
          headers: error.headers,
        });
      }
      throw error;
    }
  }

  /** Existence check, then the single active group; with none, checks for budgets outside any group. */
  private async resolve(project: string): Promise<ProjectBudgetGroup> {
    await this.readProject(project);
    try {
      return activeGroup(await this.readGroups(project), project);
    } catch (error) {
      if (error instanceof ProjectBudgetError && error.kind === "no_budget") {
        throw noBudget(project, await this.ungroupedBudgets(project));
      }
      throw error;
    }
  }

  /**
   * One project-list read, with budgets, for budgets outside any group. The search term is the
   * technical name: the platform search matches the display name, the technical name and the
   * description, and the exact `name` match below picks the project. Undefined when the read
   * fails, the project is not on the page, or the platform omits budgets: the check cannot decide.
   */
  private async ungroupedBudgets(project: string): Promise<ProjectBudgetItem[] | undefined> {
    try {
      const page = await this.projects.listProjects({
        search: project,
        include_budgets: true,
        per_page: 100,
        page: 0,
      });
      const item = page.data.find((listed) => listed.name === project);
      return item?.budgets ?? undefined;
    } catch {
      return undefined;
    }
  }

  /** Maps a platform failure of a public method to a budget error; budget errors pass through. */
  private async guard<T>(project: string, call: () => Promise<T>): Promise<T> {
    try {
      return await call();
    } catch (error) {
      throw mapBudgetError(error, project);
    }
  }

  /** One read of the group list (removed groups included), validated. */
  private async readGroups(project: string): Promise<ProjectBudgetGroup[]> {
    const list = ProjectBudgetGroupListSchema.parse(
      await this.api.get<unknown>(GROUPS_PATH, { project_name: project }),
    );
    return list.items;
  }
}
