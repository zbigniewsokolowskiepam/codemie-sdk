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
import { describe, expect, it, jest } from "@jest/globals";
import { ApiError, NotFoundError } from "../../../src/exceptions";
import { ProjectBudgetError } from "../../../src/models/projectBudget";
import {
  mapBudgetError,
  mapProjectListError,
  mapSetTotalError,
} from "../../../src/services/projectBudgetErrors";
import { ProjectBudgetGroupService } from "../../../src/services/projectBudgetGroups";
import { ApiRequestHandler } from "../../../src/utils/http";

jest.mock("../../../src/utils/http", () => ({
  ApiRequestHandler: jest.fn(),
}));
jest.mock("../../../src/auth/credentials");

interface ErrorCase {
  name: string;
  call: "typed" | "list" | "existence_read" | "group_read";
  filter?: boolean;
  status: number;
  body?: unknown;
  body_text?: string;
  expect:
    | { kind: "unmapped" }
    | {
        kind: "unavailable" | "access_denied";
        status: number;
        reason?: string;
        reason_contains?: string;
      };
}

interface UpdateCase {
  name: string;
  call: "update";
  input: { group_id: string; categories?: Record<string, number>; total_amount?: number | string };
  respond: { status: number; reason: string } | null;
  expect: {
    body?: unknown;
    error?: { python: string; node: string };
    status?: number;
    raw_status?: number;
  };
}

const load = (file: string): unknown =>
  JSON.parse(readFileSync(path.resolve(__dirname, "../../../../shared-test-cases", file), "utf-8"));

const cases = load("project-budget-errors.json") as ErrorCase[];
const updateCases = load("project-budget-update.json") as UpdateCase[];

const toApiError = (c: ErrorCase): ApiError =>
  c.body_text !== undefined
    ? new ApiError("API request failed", c.status, undefined, undefined, c.body_text)
    : new ApiError("API request failed", c.status, undefined, undefined, c.body);

describe("shared error case table", () => {
  describe.each(cases)("$name", (c) => {
    it("maps as the table expects", () => {
      const error = toApiError(c);
      const result =
        c.call === "list"
          ? mapProjectListError(error, c.filter === true)
          : mapBudgetError(error, "demo");

      if (c.expect.kind === "unmapped") {
        expect(result).toBe(error);
        return;
      }
      expect(result).toBeInstanceOf(ProjectBudgetError);
      const mapped = result as ProjectBudgetError;
      expect(mapped.kind).toBe(c.expect.kind);
      expect(mapped.status).toBe(c.expect.status);
      expect(mapped.cause).toBe(error);
      if (c.expect.reason !== undefined) {
        expect(mapped.reason).toBe(c.expect.reason);
        expect(mapped.message).toBe(c.expect.reason);
      }
      if (c.expect.reason_contains !== undefined) {
        expect(mapped.reason).toContain(c.expect.reason_contains);
      }
    });
  });
});

describe("shared update case table", () => {
  const config = { apiDomain: "https://api.example.com", token: "t" };
  const NON_FINITE: Record<string, number> = {
    NaN: Number.NaN,
    Infinity: Number.POSITIVE_INFINITY,
  };

  describe.each(updateCases)("$name", (c) => {
    it("behaves as the table expects", async () => {
      const put = jest.fn<(...args: unknown[]) => Promise<unknown>>();
      if (c.respond === null) {
        put.mockResolvedValue({});
      } else if (c.respond.status === 404) {
        put.mockRejectedValue(
          new NotFoundError("Budget group", c.input.group_id, {
            body: { error: { message: c.respond.reason } },
          }),
        );
      } else {
        put.mockRejectedValue(
          new ApiError("API request failed", c.respond.status, undefined, undefined, {
            error: { message: c.respond.reason },
          }),
        );
      }
      (ApiRequestHandler as unknown as jest.Mock).mockImplementation(() => ({ put }));
      const service = new ProjectBudgetGroupService(config);

      const { group_id, ...rest } = c.input;
      const options: Record<string, unknown> = { ...rest };
      if (typeof rest.total_amount === "string") {
        options.total_amount = NON_FINITE[rest.total_amount];
      }

      const outcome = await service
        .update(group_id, options as { categories?: Record<string, number>; total_amount?: number })
        .then(
          () => undefined,
          (error: unknown) => ({ error }),
        );

      if (c.expect.body !== undefined) {
        expect(outcome).toBeUndefined();
        expect(put).toHaveBeenCalledTimes(1);
        expect(put.mock.calls[0][1]).toEqual(c.expect.body);
        return;
      }

      expect(outcome).toBeDefined();
      const thrown = (outcome as { error: unknown }).error;
      if (c.expect.raw_status !== undefined) {
        expect(thrown).toBeInstanceOf(ApiError);
        expect(thrown).not.toBeInstanceOf(ProjectBudgetError);
        expect((thrown as ApiError).statusCode).toBe(c.expect.raw_status);
        return;
      }

      expect(thrown).toBeInstanceOf(ProjectBudgetError);
      const mapped = thrown as ProjectBudgetError;
      expect(mapped.kind).toBe(c.expect.error?.node);
      if (c.expect.status !== undefined) {
        expect(put).toHaveBeenCalledTimes(1);
        expect(mapped.status).toBe(c.expect.status);
        expect(mapped.reason).toBe(c.respond?.reason);
      } else {
        expect(put).not.toHaveBeenCalled();
      }
    });
  });
});

describe("mapBudgetError", () => {
  it("passes a budget error through unchanged", () => {
    const original = new ProjectBudgetError("no_budget", "project has no budget: demo");
    expect(mapBudgetError(original, "demo")).toBe(original);
  });

  it("passes a non-API error through unchanged", () => {
    const original = new Error("connect ECONNREFUSED");
    expect(mapBudgetError(original, "demo")).toBe(original);
  });

  it("keeps a 403 without a body as access_denied with the SDK message", () => {
    const error = new ApiError("Forbidden here", 403);
    const mapped = mapBudgetError(error, "demo") as ProjectBudgetError;
    expect(mapped.kind).toBe("access_denied");
    expect(mapped.message).toBe("Forbidden here");
  });

  it("keeps the status and no reason for a body JSON cannot encode", () => {
    const error = new ApiError("Forbidden here", 403, undefined, undefined, { detail: BigInt(1) });
    const mapped = mapBudgetError(error, "demo") as ProjectBudgetError;
    expect(mapped.kind).toBe("access_denied");
    expect(mapped.reason).toBeUndefined();
    expect(mapped.message).toBe("Forbidden here");
  });

  it("takes the details as the reason when the message is empty", () => {
    const error = new ApiError("x", 403, {
      error: { message: "", details: "Only maintainers can change this budget." },
    });
    const mapped = mapBudgetError(error, "demo") as ProjectBudgetError;
    expect(mapped.kind).toBe("access_denied");
    expect(mapped.reason).toBe("Only maintainers can change this budget.");
    expect(mapped.message).toBe("Only maintainers can change this budget.");
  });

  it("keeps the JSON text of an envelope with neither message nor details as the reason", () => {
    const body = { error: { message: "", details: "" } };
    const error = new ApiError("Forbidden here", 403, body);
    const mapped = mapBudgetError(error, "demo") as ProjectBudgetError;
    expect(mapped.kind).toBe("access_denied");
    expect(mapped.reason).toBe(JSON.stringify(body));
  });

  it.each([
    ["an empty string", ""],
    ["null", null],
  ])("keeps no reason for a 403 whose body is %s", (_label, body) => {
    const error = new ApiError("Forbidden here", 403, undefined, undefined, body);
    const mapped = mapBudgetError(error, "demo") as ProjectBudgetError;
    expect(mapped.kind).toBe("access_denied");
    expect(mapped.reason).toBeUndefined();
    expect(mapped.message).toBe("Forbidden here");
  });

  it("keeps the mapped project name", () => {
    const error = new ApiError("x", 403, {
      error: { message: "Feature not available", details: "Budget management is off" },
    });
    const mapped = mapBudgetError(error, "demo") as ProjectBudgetError;
    expect(mapped.project).toBe("demo");
  });
});

describe("mapProjectListError", () => {
  it("passes a non-API error through unchanged", () => {
    const original = new Error("timeout");
    expect(mapProjectListError(original, true)).toBe(original);
  });
});

describe("mapSetTotalError", () => {
  const withReason = (status: number, message: string): ApiError =>
    new ApiError("API request failed", status, undefined, undefined, { error: { message } });

  it.each([400, 409])("maps a %i to invalid_request with the platform reason", (status) => {
    const error = withReason(status, "Split does not add up to the total");
    const mapped = mapSetTotalError(error, "demo") as ProjectBudgetError;
    expect(mapped).toBeInstanceOf(ProjectBudgetError);
    expect(mapped.kind).toBe("invalid_request");
    expect(mapped.status).toBe(status);
    expect(mapped.reason).toBe("Split does not add up to the total");
    expect(mapped.message).toBe("Split does not add up to the total");
    expect(mapped.project).toBe("demo");
    expect(mapped.cause).toBe(error);
  });

  it("falls back to the SDK message when a 400 has no body", () => {
    const mapped = mapSetTotalError(new ApiError("Bad request here", 400), "demo") as ProjectBudgetError;
    expect(mapped.kind).toBe("invalid_request");
    expect(mapped.message).toBe("Bad request here");
    expect(mapped.reason).toBeUndefined();
  });

  it("maps a 403 as mapBudgetError does", () => {
    const off = new ApiError("x", 403, {
      error: { message: "Feature not available", details: "Budget management is off" },
    });
    const denied = new ApiError("x", 403, { error: { message: "Only maintainers" } });
    for (const error of [off, denied]) {
      const mapped = mapSetTotalError(error, "demo") as ProjectBudgetError;
      const expected = mapBudgetError(error, "demo") as ProjectBudgetError;
      expect(mapped.kind).toBe(expected.kind);
      expect(mapped.status).toBe(403);
      expect(mapped.project).toBe("demo");
    }
    expect((mapSetTotalError(off, "demo") as ProjectBudgetError).kind).toBe("unavailable");
    expect((mapSetTotalError(denied, "demo") as ProjectBudgetError).kind).toBe("access_denied");
  });

  it("returns a 404 unchanged", () => {
    const error = new NotFoundError("Budget group", "g1", { body: { error: { message: "gone" } } });
    expect(mapSetTotalError(error, "demo")).toBe(error);
  });

  it("returns a 500, a non-API error and a budget error unchanged", () => {
    const server = withReason(500, "boom");
    const plain = new Error("connect ECONNREFUSED");
    const budget = new ProjectBudgetError("no_budget", "project has no budget: demo");
    expect(mapSetTotalError(server, "demo")).toBe(server);
    expect(mapSetTotalError(plain, "demo")).toBe(plain);
    expect(mapSetTotalError(budget, "demo")).toBe(budget);
  });
});

interface WriteCase {
  name: string;
  call: "increase" | "decrease" | "set_total";
  input: {
    project: string;
    amount?: number;
    total_amount?: number;
    categories?: Record<string, number>;
  };
  respond: { status: number; reason: string } | null;
  expect: {
    error?: { python: string; node: string };
    status?: number;
    raw_status?: number;
    no_http?: boolean;
  };
}

describe("shared by-name write case table", () => {
  const config = { apiDomain: "https://api.example.com", token: "t" };
  const writeCases = load("project-budget-writes.json") as WriteCase[];
  const GROUP = {
    group_id: "g-1",
    project_name: "p",
    name: "p",
    budget_duration: "30d",
    total_amount: 2000,
    created_by: "u",
    categories: [
      {
        budget_id: "b-platform",
        category: "platform",
        max_budget: 10,
        soft_budget: 8,
        budget_duration: "30d",
        member_count: 1,
        allocated_member_budget_total: 5,
      },
      {
        budget_id: "b-cli",
        category: "cli",
        max_budget: 10,
        soft_budget: 8,
        budget_duration: "30d",
        member_count: 1,
        allocated_member_budget_total: 5,
      },
    ],
  };

  describe.each(writeCases)("$name", (c) => {
    it("behaves as the table expects", async () => {
      const get = jest.fn(async (url: string): Promise<unknown> => {
        if (url.startsWith("/v1/projects/")) return { name: "p", members: [] };
        if (url === "/v1/admin/project-budget-groups") return { items: [GROUP], total: 1 };
        throw new Error(`unexpected GET ${url}`);
      });
      const put = jest.fn(async (): Promise<unknown> => {
        if (c.respond === null) return GROUP;
        throw new ApiError("API request failed", c.respond.status, {
          error: { message: c.respond.reason },
        });
      });
      (ApiRequestHandler as unknown as jest.Mock).mockImplementation(() => ({
        get,
        put,
        post: jest.fn(),
        delete: jest.fn(),
      }));
      const service = new ProjectBudgetGroupService(config);

      const { project, amount, total_amount, categories } = c.input;
      const call = (): Promise<unknown> => {
        if (c.call === "increase") return service.increase(project, amount as number);
        if (c.call === "decrease") return service.decrease(project, amount as number);
        return service.setTotal(project, { total_amount: total_amount as number, categories: categories as never });
      };
      let thrown: unknown;
      try {
        await call();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeDefined();

      if (c.expect.no_http) {
        expect(get).not.toHaveBeenCalled();
        expect(put).not.toHaveBeenCalled();
      } else {
        expect(put).toHaveBeenCalledTimes(1);
      }

      if (c.expect.raw_status !== undefined) {
        expect(thrown).toBeInstanceOf(ApiError);
        expect(thrown).not.toBeInstanceOf(ProjectBudgetError);
        expect((thrown as ApiError).statusCode).toBe(c.expect.raw_status);
        return;
      }

      expect(thrown).toBeInstanceOf(ProjectBudgetError);
      const mapped = thrown as ProjectBudgetError;
      expect(mapped.kind).toBe(c.expect.error?.node);
      if (c.expect.status !== undefined) {
        expect(mapped.project).toBe(project);
        expect(mapped.status).toBe(c.expect.status);
        expect(mapped.reason).toBe(c.respond?.reason);
      }
    });
  });
});
