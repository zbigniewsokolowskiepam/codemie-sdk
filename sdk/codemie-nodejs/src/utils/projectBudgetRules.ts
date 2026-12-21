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

import {
  type ProjectBudgetCategoryName,
  ProjectBudgetError,
  type ProjectBudgetGroup,
} from "../models/projectBudget";

const CATEGORIES: readonly ProjectBudgetCategoryName[] = ["platform", "cli", "premium_models"];

const invalid = (message: string): ProjectBudgetError =>
  new ProjectBudgetError("invalid_request", message);

/** Rounds to nine decimals, which removes float noise from sums and percentages. */
const round9 = (value: number): number => Math.round(value * 1e9) / 1e9;

/**
 * Resolve a percentage split. No split means 100% platform. When every category is named the
 * percentages must sum to 100. Otherwise the part of 100 not given to the named categories goes to
 * platform, and is added to platform when platform is named. Categories at 0 are left out, but an
 * explicit platform of 0 is refused: leave platform out to give it the remainder.
 * Throws ProjectBudgetError (invalid_request).
 */
export function resolveSplit(categories?: Record<string, number> | null): Record<string, number> {
  const named = Object.entries(categories ?? {});
  if (named.length === 0) {
    return { platform: 100 };
  }
  for (const [name, pct] of named) {
    if (!(CATEGORIES as readonly string[]).includes(name)) {
      throw invalid(`unknown category: ${name} (expected one of ${CATEGORIES.join(", ")})`);
    }
    if (typeof pct !== "number" || !Number.isFinite(pct)) {
      throw invalid(`percentage for ${name} must be finite`);
    }
    if (pct < 0 || pct > 100) {
      throw invalid(`percentage for ${name} must be between 0 and 100`);
    }
    if (name === "platform" && pct === 0) {
      throw invalid("platform must be greater than 0; leave platform out to give it the remainder");
    }
  }
  const split: Record<string, number> = {};
  for (const [name, pct] of named) {
    if (pct > 0) {
      split[name] = pct;
    }
  }
  const sum = round9(named.reduce((acc, [, pct]) => acc + pct, 0));
  if (CATEGORIES.every((category) => named.some(([name]) => name === category))) {
    if (sum !== 100) {
      throw invalid(`category percentages must sum to 100, got ${sum}`);
    }
    return split;
  }
  const remainder = round9(100 - sum);
  if (!("platform" in split)) {
    if (remainder <= 0) {
      throw invalid(`nothing left for platform: the named categories already take ${sum}%`);
    }
    return { platform: remainder, ...split };
  }
  if (remainder < 0) {
    throw invalid(`named percentages exceed 100: they take ${sum}%`);
  }
  const platform = round9(split.platform + remainder);
  if (!(platform > 0)) {
    throw invalid("platform must be greater than 0");
  }
  return { ...split, platform };
}

/**
 * Resolve a split given as percentages or as amounts (not both). Amounts are the only source of
 * the total: it is their sum. A total given with amounts is accepted only when it equals that sum.
 * Each amount becomes a percentage of the sum, then goes through `resolveSplit`, so the same
 * rules apply. A named category whose share rounds to 0% is refused, not dropped: the platform
 * would skip it. An empty amount map is treated as absent by the caller.
 */
export function resolveAmounts(
  totalAmount: number | undefined,
  categoryAmounts: Record<string, number>,
  categories?: Record<string, number> | null,
): { total: number; split: Record<string, number> } {
  if (Object.keys(categories ?? {}).length > 0) {
    throw invalid("category_amounts and categories are mutually exclusive: give one of them");
  }
  const entries = Object.entries(categoryAmounts);
  for (const [name, amount] of entries) {
    if (!(CATEGORIES as readonly string[]).includes(name)) {
      throw invalid(`unknown category: ${name} (expected one of ${CATEGORIES.join(", ")})`);
    }
    if (typeof amount !== "number" || !Number.isFinite(amount)) {
      throw invalid(`amount for ${name} must be finite`);
    }
    if (amount <= 0) {
      throw invalid(`amount for ${name} must be positive`);
    }
  }
  const rawSum = entries.reduce((acc, [, amount]) => acc + amount, 0);
  if (!Number.isFinite(rawSum)) {
    throw invalid("total must be finite");
  }
  const total = round9(rawSum);
  if (totalAmount !== undefined) {
    if (typeof totalAmount !== "number" || !Number.isFinite(totalAmount)) {
      throw invalid("total must be finite");
    }
    if (round9(totalAmount - total) !== 0) {
      throw invalid(`total ${totalAmount} does not match the sum of the amounts ${total}`);
    }
  }
  if (!("platform" in categoryAmounts)) {
    throw invalid(
      "nothing left for platform: name platform among the amounts, the total is their sum",
    );
  }
  const percentages = Object.fromEntries(
    entries.map(([name, amount]) => [name, (amount / rawSum) * 100]),
  );
  const split = resolveSplit(percentages);
  const rounded = Object.fromEntries(
    Object.entries(split).map(([name, pct]) => [name, round9(pct)]),
  );
  for (const [name] of entries) {
    if (!(rounded[name] > 0)) {
      throw invalid(
        `amount for ${name} is too small to represent: its share rounds to 0% of the total`,
      );
    }
  }
  return { total, split: rounded };
}

/**
 * Validate and resolve an assign request: amounts when given (the total then comes from them),
 * otherwise a total with percentages. Throws ProjectBudgetError (invalid_request).
 */
export function resolveAssign(
  totalAmount: number | undefined,
  categories?: Record<string, number> | null,
  categoryAmounts?: Record<string, number> | null,
): { total: number; split: Record<string, number> } {
  const given = totalAmount ?? undefined;
  if (categoryAmounts && Object.keys(categoryAmounts).length > 0) {
    const resolved = resolveAmounts(given, categoryAmounts, categories);
    validateAssign(resolved.total);
    return resolved;
  }
  validateAssign(given);
  return { total: given, split: resolveSplit(categories) };
}

/** Validate the total of a new budget. Throws ProjectBudgetError (invalid_request). */
export function validateAssign(total: number | null | undefined): asserts total is number {
  if (total === undefined || total === null) {
    throw invalid("total is required unless category amounts are given");
  }
  if (typeof total !== "number" || !Number.isFinite(total)) {
    throw invalid("total must be finite");
  }
  if (total <= 0) {
    throw invalid("total must be positive");
  }
}

/**
 * Rounds to the nearest cent, which removes float noise from a sum of amounts. Throws
 * ProjectBudgetError (invalid_request) when the cents overflow to a non-finite number.
 */
export function roundCents(value: number): number {
  const cents = Math.round(value * 100) / 100;
  if (!Number.isFinite(cents)) {
    throw invalid("amount is too large to round to cents");
  }
  return cents;
}

/** Refuse an amount that rounds to zero cents. Throws ProjectBudgetError (invalid_request). */
export function requireCentAmount(value: number, name: string): void {
  if (roundCents(value) === 0) {
    throw invalid(`${name} must be at least one cent`);
  }
}

/** Refuse an amount that is not a positive finite number. Throws ProjectBudgetError (invalid_request). */
export function requirePositive(value: number, name: string): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw invalid(`${name} must be finite`);
  }
  if (value <= 0) {
    throw invalid(`${name} must be positive`);
  }
}

/**
 * Resolve an explicit percentage split over the categories a group currently has. It follows the
 * `resolveSplit` rules (the same remainder rule), then adds 0 for each current category the split
 * does not return, so the caller can send every category. The current categories are passed in.
 */
export function explicitSplit(
  categories: Record<string, number> | null | undefined,
  currentCategories: readonly string[],
): Record<string, number> {
  const full: Record<string, number> = { ...resolveSplit(categories) };
  for (const name of currentCategories) {
    if (!(name in full)) {
      full[name] = 0;
    }
  }
  return full;
}

/**
 * Pick the active group (`deleted_at` unset) from a list that also holds removed groups.
 * None: no_budget ("project has no budget"). Two or more: multiple_active_groups.
 */
export function activeGroup(items: ProjectBudgetGroup[], project: string): ProjectBudgetGroup {
  const active = items.filter((g) => g.deleted_at === null || g.deleted_at === undefined);
  if (active.length === 0) {
    throw new ProjectBudgetError("no_budget", `project has no budget: ${project}`, { project });
  }
  if (active.length > 1) {
    throw new ProjectBudgetError(
      "multiple_active_groups",
      `project ${project} has ${active.length} active budget groups (expected one)`,
      { project },
    );
  }
  return active[0];
}
