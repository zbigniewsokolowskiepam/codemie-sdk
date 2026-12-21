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

import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "@jest/globals";
import { ProjectBudgetError, type ProjectBudgetGroup } from "../../../src/models/projectBudget";
import {
  activeGroup,
  explicitSplit,
  requirePositive,
  resolveSplit,
  roundCents,
  validateAssign,
} from "../../../src/utils/projectBudgetRules";

interface SplitCase {
  name: string;
  categories: Record<string, number | string> | null;
  total: number | string;
  expect: { split: Record<string, number> } | { error: string };
}

// JSON cannot hold NaN or Infinity: the case table writes them as strings.
const SPECIAL_NUMBERS: Record<string, number> = {
  NaN: Number.NaN,
  Infinity: Number.POSITIVE_INFINITY,
  "-Infinity": Number.NEGATIVE_INFINITY,
};
const num = (value: number | string): number =>
  typeof value === "string" ? SPECIAL_NUMBERS[value] : value;

const cases: SplitCase[] = JSON.parse(
  readFileSync(
    path.resolve(__dirname, "../../../../shared-test-cases/project-budget-split.json"),
    "utf-8",
  ),
);

describe("shared split case table", () => {
  it("is not empty", () => {
    expect(cases.length).toBeGreaterThan(0);
  });

  describe.each(cases)("$name", (c) => {
    const categories = c.categories
      ? Object.fromEntries(Object.entries(c.categories).map(([k, v]) => [k, num(v)]))
      : undefined;

    it("resolves or rejects as expected", () => {
      const run = () => {
        validateAssign(num(c.total));
        return resolveSplit(categories);
      };
      if ("split" in c.expect) {
        expect(run()).toEqual(c.expect.split);
      } else {
        const fragment = c.expect.error;
        let thrown: unknown;
        try {
          run();
        } catch (e) {
          thrown = e;
        }
        expect(thrown).toBeInstanceOf(ProjectBudgetError);
        expect((thrown as ProjectBudgetError).kind).toBe("invalid_request");
        expect((thrown as ProjectBudgetError).message).toContain(fragment);
      }
    });
  });
});

const group = (id: string, deletedAt?: string | null): ProjectBudgetGroup => ({
  group_id: id,
  project_name: "demo",
  name: id,
  budget_duration: "30d",
  total_amount: 100,
  created_by: "someone",
  deleted_at: deletedAt,
  categories: [],
});

describe("activeGroup", () => {
  it("reports no budget for an empty list, naming the project", () => {
    let thrown: ProjectBudgetError | undefined;
    try {
      activeGroup([], "demo");
    } catch (e) {
      thrown = e as ProjectBudgetError;
    }
    expect(thrown).toBeInstanceOf(ProjectBudgetError);
    expect(thrown?.kind).toBe("no_budget");
    expect(thrown?.project).toBe("demo");
    expect(thrown?.message).toContain("project has no budget");
    expect(thrown?.message).toContain("demo");
  });

  it("reports no budget when every group is removed", () => {
    expect(() => activeGroup([group("a", "2026-01-01T00:00:00Z")], "demo")).toThrow(
      expect.objectContaining({ kind: "no_budget" }),
    );
  });

  it("returns the one active group among removed ones", () => {
    const active = group("b", null);
    const result = activeGroup(
      [group("a", "2026-01-01T00:00:00Z"), active, group("c", "2026-02-01T00:00:00Z")],
      "demo",
    );
    expect(result).toBe(active);
  });

  it("treats an unset deleted_at as active", () => {
    const active = group("a");
    expect(activeGroup([active], "demo")).toBe(active);
  });

  it("rejects two active groups", () => {
    let thrown: ProjectBudgetError | undefined;
    try {
      activeGroup([group("a"), group("b", null)], "demo");
    } catch (e) {
      thrown = e as ProjectBudgetError;
    }
    expect(thrown).toBeInstanceOf(ProjectBudgetError);
    expect(thrown?.kind).toBe("multiple_active_groups");
    expect(thrown?.project).toBe("demo");
  });
});

describe("roundCents", () => {
  it("rounds a float artifact to two decimals", () => {
    expect(roundCents(0.1 + 0.2)).toBe(0.3);
    expect(roundCents(1.005 * 100 + 0.1)).toBe(100.6);
    expect(roundCents(10.126)).toBe(10.13);
  });
});

describe("requirePositive", () => {
  const kindOf = (value: number): string | undefined => {
    try {
      requirePositive(value, "amount");
    } catch (e) {
      return (e as ProjectBudgetError).kind;
    }
    return undefined;
  };

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "refuses %s with invalid_request",
    (value) => {
      expect(kindOf(value)).toBe("invalid_request");
    },
  );

  it("accepts a positive finite value", () => {
    expect(kindOf(0.01)).toBeUndefined();
  });
});

describe("explicitSplit", () => {
  const current = ["platform", "cli", "premium_models"];

  it("gives the remainder to platform and 0 to a category not returned", () => {
    expect(explicitSplit({ cli: 40 }, current)).toEqual({
      platform: 60,
      cli: 40,
      premium_models: 0,
    });
  });

  it("adds 0 for each current category the split leaves out", () => {
    expect(explicitSplit(undefined, current)).toEqual({
      platform: 100,
      cli: 0,
      premium_models: 0,
    });
  });

  it("refuses what resolveSplit refuses", () => {
    expect(() => explicitSplit({ platform: 0 }, current)).toThrow(ProjectBudgetError);
  });
});
