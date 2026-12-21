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

import { beforeEach, describe, expect, it, jest } from "@jest/globals";
import { KeycloakCredentials } from "../../../src/auth/credentials";
import { CodeMieClient } from "../../../src/client/client";
import { ApiError, NotFoundError } from "../../../src/exceptions";
import { ProjectBudgetError } from "../../../src/models/projectBudget";
import {
  type ProjectBudgetAssignInput,
  ProjectBudgetGroupService,
} from "../../../src/services/projectBudgetGroups";
import { ApiRequestHandler } from "../../../src/utils/http";
import { reasonOf } from "../../../src/services/projectBudgetErrors";

jest.mock("../../../src/utils/http", () => ({
  ApiRequestHandler: jest.fn(),
}));
jest.mock("../../../src/auth/credentials");

const GROUPS = "/v1/admin/project-budget-groups";
const PROJECTS_PATH = "/v1/projects";

const category = (budget_id: string, name: string) => ({
  budget_id,
  category: name,
  max_budget: 10,
  soft_budget: 8,
  budget_duration: "30d",
  member_count: 1,
  allocated_member_budget_total: 5,
});

const group = (group_id: string, extra: Record<string, unknown> = {}) => ({
  group_id,
  project_name: "p",
  name: "g",
  budget_duration: "30d",
  total_amount: 100,
  created_by: "u",
  categories: [category(`${group_id}-b1`, "platform"), category(`${group_id}-b2`, "cli")],
  ...extra,
});

const member = (user_id: string, budget_id: string) => ({
  user_id,
  allocation_mode: "auto",
  allocated_soft_budget: 1,
  allocated_max_budget: 2,
  sync_status: null,
  budget_id,
});

/** Await a promise that must reject and hand back the rejection. */
// biome-ignore lint/suspicious/noExplicitAny: callers read arbitrary error fields
async function caught(promise: Promise<unknown>): Promise<any> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to reject");
}

/** A 403 that the platform did not tie to budget management is access_denied, with the original as cause. */
const expectAccessDenied = (err: unknown, denied: unknown): void => {
  expect(err).toBeInstanceOf(ProjectBudgetError);
  expect((err as ProjectBudgetError).kind).toBe("access_denied");
  expect((err as ProjectBudgetError).status).toBe(403);
  expect((err as ProjectBudgetError).cause).toBe(denied);
};

describe("ProjectBudgetGroupService", () => {
  const config = { apiDomain: "https://api.example.com", token: "t" };
  let service: ProjectBudgetGroupService;
  // biome-ignore lint/suspicious/noExplicitAny: loose test double of ApiRequestHandler
  let api: any;

  /** Answer of the project-list read; undefined makes that read fail. */
  let projectList: unknown;
  const answerProjects = (): unknown => {
    if (projectList === undefined) throw new Error(`unexpected GET ${PROJECTS_PATH}`);
    if (projectList instanceof Error) throw projectList;
    return projectList;
  };
  const projectsPage = (budgets: unknown[]) => ({
    data: [{ name: "p", project_type: "standard", user_count: 1, admin_count: 1, budgets }],
    pagination: { total: 1, page: 0, per_page: 100 },
  });

  /** Route GET calls: project detail answers, list answers. */
  const routeGets = (items: unknown[], detail: unknown = { name: "p", members: [] }) => {
    api.get.mockImplementation(async (url: string) => {
      if (url.startsWith("/v1/projects/")) {
        if (detail instanceof Error) throw detail;
        return detail;
      }
      if (url === GROUPS) return { items, total: items.length };
      if (url === PROJECTS_PATH) return answerProjects();
      throw new Error(`unexpected GET ${url}`);
    });
  };

  const callsTo = (prefix: string) =>
    api.get.mock.calls.filter((c: unknown[]) => String(c[0]).startsWith(prefix));

  beforeEach(() => {
    api = { get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), delete: jest.fn() };
    (ApiRequestHandler as unknown as jest.Mock).mockImplementation(() => api);
    service = new ProjectBudgetGroupService(config);
    projectList = undefined;
  });

  describe("getBudget", () => {
    it("checks the project, lists groups by encoded project_name and returns the active one", async () => {
      routeGets([group("old", { deleted_at: "2026-01-01T00:00:00Z" }), group("live")]);

      const result = await service.getBudget("p");

      expect(result.group_id).toBe("live");
      expect(api.get.mock.calls[0][0]).toBe("/v1/projects/p");
      expect(api.get).toHaveBeenCalledWith(GROUPS, { project_name: "p" });
    });

    it("reports no_budget when the only group is removed", async () => {
      routeGets([group("old", { deleted_at: "2026-01-01T00:00:00Z" })]);

      const err = await caught(service.getBudget("p"));

      expect(err).toBeInstanceOf(ProjectBudgetError);
      expect(err.kind).toBe("no_budget");
      expect(err.message).toContain("project has no budget");
      expect(err.message).toContain("p");
    });

    it("reports multiple_active_groups for two active groups", async () => {
      routeGets([group("a"), group("b")]);

      const err = await caught(service.getBudget("p"));

      expect(err).toBeInstanceOf(ProjectBudgetError);
      expect(err.kind).toBe("multiple_active_groups");
    });

    it("makes no group call for an unknown project and names the project", async () => {
      routeGets([group("live")], new NotFoundError("Resource", "/v1/projects/ghost"));

      const err = await caught(service.getBudget("ghost"));

      expect(err).toBeInstanceOf(NotFoundError);
      expect(err.statusCode).toBe(404);
      expect(err.message).toContain("Project");
      expect(err.message).toContain("ghost");
      expect(callsTo(GROUPS)).toHaveLength(0);
    });

    it("maps an API 403 from the list to access_denied", async () => {
      const denied = new ApiError("Access denied", 403, { error: { message: "Access denied" } });
      api.get.mockImplementation(async (url: string) => {
        if (url.startsWith("/v1/projects/")) return { name: "p", members: [] };
        throw denied;
      });

      const err = await caught(service.getBudget("p"));

      expectAccessDenied(err, denied);
    });

    it("maps a non-404 project detail 403 to access_denied with no group call", async () => {
      const denied = new ApiError("Feature not available", 403);
      routeGets([], denied);

      const err = await caught(service.getBudget("p"));

      expectAccessDenied(err, denied);
      expect(callsTo(GROUPS)).toHaveLength(0);
    });
  });

  describe("getMembers", () => {
    it("reads members of each category budget of the active group", async () => {
      api.get.mockImplementation(async (url: string, ...rest: unknown[]) => {
        if (url.startsWith("/v1/projects/")) return { name: "p", members: [] };
        if (url === GROUPS)
          return { items: [group("old", { deleted_at: "x" }), group("live")], total: 2 };
        if (url === "/v1/admin/project-budgets/live-b1/members")
          return { data: [member("u1", "live-b1")] };
        if (url === "/v1/admin/project-budgets/live-b2/members")
          return { data: [{ ...member("u2", "live-b2"), sync_status: "FAILED" }] };
        throw new Error(`unexpected GET ${url} ${rest}`);
      });

      const rows = await service.getMembers("p");

      expect(rows).toEqual([
        member("u1", "live-b1"),
        { ...member("u2", "live-b2"), sync_status: "FAILED" },
      ]);
      expect(callsTo("/v1/admin/project-budgets/")).toHaveLength(2);
    });

    it("returns an empty list for a group without categories", async () => {
      routeGets([group("live", { categories: [] })]);

      expect(await service.getMembers("p")).toEqual([]);
    });

    it("makes no group call for an unknown project and names the project", async () => {
      routeGets([group("live")], new NotFoundError("Resource", "/v1/projects/ghost"));

      const err = await caught(service.getMembers("ghost"));

      expect(err).toBeInstanceOf(NotFoundError);
      expect(err.message).toContain("ghost");
      expect(callsTo(GROUPS)).toHaveLength(0);
      expect(callsTo("/v1/admin/project-budgets/")).toHaveLength(0);
    });

    it("reports no_budget before any member read", async () => {
      routeGets([]);

      const err = await caught(service.getMembers("p"));

      expect(err.kind).toBe("no_budget");
      expect(callsTo("/v1/admin/project-budgets/")).toHaveLength(0);
    });
  });

  describe("remove", () => {
    it("deletes the active group by encoded id and returns nothing", async () => {
      routeGets([group("old", { deleted_at: "x" }), group("a/b?c#d")]);
      api.delete.mockResolvedValue(undefined);

      const result = await service.remove("p");

      expect(result).toBeUndefined();
      expect(api.delete).toHaveBeenCalledTimes(1);
      expect(api.delete).toHaveBeenCalledWith(`${GROUPS}/a%2Fb%3Fc%23d`);
    });

    it("reports no_budget naming the project with zero DELETE calls when no group is active", async () => {
      routeGets([]);

      const err = await caught(service.remove("p"));

      expect(err.kind).toBe("no_budget");
      expect(err.message).toContain("p");
      expect(err.project).toBe("p");
      expect(api.delete).not.toHaveBeenCalled();
    });

    it("makes no delete for an unknown project", async () => {
      routeGets([], new NotFoundError("Resource", "/v1/projects/ghost"));

      await expect(service.remove("ghost")).rejects.toBeInstanceOf(NotFoundError);
      expect(api.delete).not.toHaveBeenCalled();
      expect(callsTo(GROUPS)).toHaveLength(0);
    });

    it("maps an API 403 from the delete to access_denied", async () => {
      const denied = new ApiError("Access denied", 403);
      routeGets([group("live")]);
      api.delete.mockRejectedValue(denied);

      expectAccessDenied(await caught(service.remove("p")), denied);
    });

    it("remove, list with only a removed group, then read reports no_budget", async () => {
      const live = group("live");
      let items: unknown[] = [live];
      routeGets(items);
      api.get.mockImplementation(async (url: string) => {
        if (url.startsWith("/v1/projects/")) return { name: "p", members: [] };
        return { items, total: items.length };
      });
      api.delete.mockImplementation(async () => {
        items = [{ ...live, deleted_at: "2026-01-02T00:00:00Z" }];
      });

      await service.remove("p");
      const err = await caught(service.getBudget("p"));

      expect(err).toBeInstanceOf(ProjectBudgetError);
      expect(err.kind).toBe("no_budget");
    });
  });

  describe("assign", () => {
    beforeEach(() => {
      projectList = projectsPage([]);
    });

    const input = { total_amount: 100, budget_duration: "30d" };
    const created = (extra: Record<string, unknown> = {}) =>
      group("new", {
        name: "p",
        categories: [category("new-b1", "platform"), category("new-b2", "cli")],
        ...extra,
      });
    const postsCount = () => api.post.mock.calls.length;

    /** Group list that is empty before the create and answers `after` once it has been attempted. */
    const listAfterCreate = (after: unknown[] | Error) => {
      api.get.mockImplementation(async (url: string) => {
        if (url.startsWith("/v1/projects/")) return { name: "p", members: [] };
        if (url === GROUPS) {
          if (api.post.mock.calls.length === 0) return { items: [], total: 0 };
          if (after instanceof Error) throw after;
          return { items: after, total: after.length };
        }
        if (url === PROJECTS_PATH) return answerProjects();
        throw new Error(`unexpected GET ${url}`);
      });
    };

    it.each([
      [{ total_amount: 0, budget_duration: "30d" }, "total must be positive"],
      [{ total_amount: Number.NaN, budget_duration: "30d" }, "must be finite"],
      [{ ...input, categories: { gpu: 10 } }, "unknown category"],
      [{ ...input, categories: { cli: 100 } }, "nothing left for platform"],
      [{ ...input, categories: { platform: 70, cli: 40 } }, "exceed 100"],
    ])("makes zero HTTP calls for invalid input %#", async (bad, fragment) => {
      routeGets([]);

      const err = await caught(service.assign("p", bad as never));

      expect(err).toBeInstanceOf(ProjectBudgetError);
      expect(err.kind).toBe("invalid_request");
      expect(err.message).toContain(fragment);
      expect(api.get).not.toHaveBeenCalled();
      expect(api.post).not.toHaveBeenCalled();
    });

    it("rejects an unknown project without a group read or a POST", async () => {
      routeGets([], new NotFoundError("Resource", "/v1/projects/ghost"));

      const err = await caught(service.assign("ghost", input));

      expect(err).toBeInstanceOf(NotFoundError);
      expect(callsTo(GROUPS)).toHaveLength(0);
      expect(postsCount()).toBe(0);
    });

    it("reports multiple_active_groups for two active groups and makes no POST", async () => {
      routeGets([group("a"), group("b")]);

      const err = await caught(service.assign("p", input));

      expect(err).toBeInstanceOf(ProjectBudgetError);
      expect(err.kind).toBe("multiple_active_groups");
      expect(postsCount()).toBe(0);
    });

    it("refuses an active group with already_has_budget and makes no POST", async () => {
      routeGets([group("old", { deleted_at: "x" }), group("live")]);

      const err = await caught(service.assign("p", input));

      expect(err).toBeInstanceOf(ProjectBudgetError);
      expect(err.kind).toBe("already_has_budget");
      expect(err.project).toBe("p");
      expect(err.message).toMatch(/increase/i);
      expect(err.message).toMatch(/decrease/i);
      expect(err.message).toMatch(/does not offer by project name yet/i);
      expect(err.message).toContain("Change it with increase, decrease or set total, which this SDK does not offer by project name yet.");
      expect(postsCount()).toBe(0);
    });

    it("creates when the only group is removed and returns the created group", async () => {
      routeGets([group("old", { deleted_at: "x" })]);
      api.post.mockResolvedValue(created());

      const result = await service.assign("p", input);

      expect(result).toEqual(created());
      expect(postsCount()).toBe(1);
    });

    it("posts project_name, name defaulting to the project, total, duration and {pct} per category", async () => {
      routeGets([]);
      api.post.mockResolvedValue(created());

      await service.assign("p", { ...input, categories: { cli: 30, premium_models: 20 } });

      expect(api.post).toHaveBeenCalledWith(GROUPS, {
        project_name: "p",
        name: "p",
        total_amount: 100,
        budget_duration: "30d",
        categories: {
          platform: { pct: 50 },
          cli: { pct: 30 },
          premium_models: { pct: 20 },
        },
      });
    });

    it("sends 100% platform without a split and names the group after the project", async () => {
      routeGets([]);
      api.post.mockResolvedValue(created());

      await service.assign("p", input);

      expect(api.post).toHaveBeenCalledWith(GROUPS, {
        project_name: "p",
        name: "p",
        total_amount: 100,
        budget_duration: "30d",
        categories: { platform: { pct: 100 } },
      });
    });

    it("sends no amount fields", async () => {
      routeGets([]);
      api.post.mockResolvedValue(created());

      await service.assign("p", { ...input, categories: { cli: 30 } });

      const body = api.post.mock.calls[0][1];
      expect(JSON.stringify(body)).not.toMatch(/max_budget|soft_budget|amount_/);
      expect(Object.keys(body).sort()).toEqual(
        ["budget_duration", "categories", "name", "project_name", "total_amount"].sort(),
      );
    });

    it("encodes the project name in the detail path and the list query, not in the body", async () => {
      routeGets([]);
      api.post.mockResolvedValue(created());

      await service.assign("a/b?c#d e", input);

      expect(api.get.mock.calls[0][0]).toBe(`/v1/projects/${encodeURIComponent("a/b?c#d e")}`);
      expect(api.get).toHaveBeenCalledWith(GROUPS, { project_name: "a/b?c#d e" });
      expect(api.post.mock.calls[0][1].project_name).toBe("a/b?c#d e");
    });

    it("maps a create 409 to already_has_budget with no read afterwards", async () => {
      routeGets([]);
      const conflict = new ApiError("Conflict", 409, { error: { message: "exists" } });
      api.post.mockRejectedValue(conflict);

      const err = await caught(service.assign("p", input));

      expect(err).toBeInstanceOf(ProjectBudgetError);
      expect(err.kind).toBe("already_has_budget");
      expect(err.cause).toBe(conflict);
      expect(err.message).toMatch(/increase/i);
      expect(err.message).toMatch(/decrease/i);
      expect(err.message).toContain("Change it with increase, decrease or set total, which this SDK does not offer by project name yet.");
      expect(postsCount()).toBe(1);
      expect(callsTo(GROUPS)).toHaveLength(1);
    });

    it("accepts a huge total and posts it unchanged", async () => {
      routeGets([]);
      api.post.mockResolvedValue(group("new", { name: "p" }));

      await service.assign("p", { total_amount: 1e21, budget_duration: "30d" });

      expect(api.post.mock.calls[0][1]).toMatchObject({ total_amount: 1e21 });
    });

    it.each([400, 401, 403, 404, 422])(
      "throws a create refused with %i unchanged, with no read after it",
      async (status) => {
        const refusal =
          status === 404
            ? new NotFoundError("Resource", "/v1/admin/project-budget-groups")
            : new ApiError("refused", status, { error: { message: "refused", help: "h" } });
        api.post.mockRejectedValue(refusal);
        listAfterCreate([created()]);

        const err = await caught(service.assign("p", input));

        if (status === 403) {
          expectAccessDenied(err, refusal);
        } else {
          expect(err).toBe(refusal);
        }
        expect(postsCount()).toBe(1);
        expect(callsTo(GROUPS)).toHaveLength(1);
      },
    );

    it("throws a 5xx create unchanged and makes no read after it", async () => {
      const failure = new ApiError("Bad gateway", 502);
      api.post.mockRejectedValue(failure);
      routeGets([]);

      const err = await caught(service.assign("p", input));

      expect(err).toBe(failure);
      expect(postsCount()).toBe(1);
      expect(callsTo(GROUPS)).toHaveLength(1);
    });

    it("throws a create that got no answer unchanged and never retries it", async () => {
      const dropped = new Error("socket hang up");
      api.post.mockRejectedValue(dropped);
      routeGets([]);

      const err = await caught(service.assign("p", input));

      expect(err).toBe(dropped);
      expect(postsCount()).toBe(1);
      expect(callsTo(GROUPS)).toHaveLength(1);
    });

    it("assign, remove, assign again, read", async () => {
      let items: unknown[] = [];
      api.get.mockImplementation(async (url: string) => {
        if (url.startsWith("/v1/projects/")) return { name: "p", members: [] };
        return { items, total: items.length };
      });
      api.post.mockImplementation(async () => {
        const g = created({ group_id: `g${items.length}` });
        items = [...items, g];
        return g;
      });
      api.delete.mockImplementation(async () => {
        items = items.map((g) => ({ ...(g as object), deleted_at: "x" }));
      });

      await service.assign("p", input);
      await service.remove("p");
      const second = await service.assign("p", input);
      const read = await service.getBudget("p");

      expect(second.group_id).toBe("g1");
      expect(read.group_id).toBe("g1");
    });
  });

  describe.each(["reset", "rebalance"] as const)("%s", (action) => {
    const method = action === "reset" ? "resetProjectBudget" : "rebalanceProjectBudget";
    const answered = group("live", {
      categories: [category("live-b1", "platform"), category("live-b2", "cli")],
    });
    const membersUrl = (id: string) => `/v1/admin/project-budgets/${id}/members`;

    /** Detail and list answer; no member read is expected. */
    const routeAll = (items: unknown[]) => {
      api.get.mockImplementation(async (url: string) => {
        if (url.startsWith("/v1/projects/")) return { name: "p", members: [] };
        if (url === GROUPS) return { items, total: items.length };
        throw new Error(`unexpected GET ${url}`);
      });
    };
    const memberCalls = () => callsTo("/v1/admin/project-budgets/").map((c: unknown[]) => c[0]);

    it("posts to the encoded active group id without a body and returns the updated group", async () => {
      api.post.mockResolvedValue(answered);
      api.get.mockImplementation(async (url: string) => {
        if (url.startsWith("/v1/projects/")) return { name: "p", members: [] };
        if (url === GROUPS)
          return { items: [group("old", { deleted_at: "x" }), group("a/b?c#d")], total: 2 };
        throw new Error(`unexpected GET ${url}`);
      });

      const result = await service[method]("p");

      expect(api.post).toHaveBeenCalledTimes(1);
      expect(api.post.mock.calls[0]).toEqual([`${GROUPS}/a%2Fb%3Fc%23d/${action}`]);
      expect(result).toEqual(answered);
      expect(memberCalls()).toEqual([]);
    });

    it("reports no_budget and makes no POST when the project has no active group", async () => {
      routeAll([group("old", { deleted_at: "x" })]);

      const err = await caught(service[method]("p"));

      expect(err).toBeInstanceOf(ProjectBudgetError);
      expect(err.kind).toBe("no_budget");
      expect(api.post).not.toHaveBeenCalled();
    });

    it("makes no group call and no POST for an unknown project", async () => {
      routeGets([], new NotFoundError("Resource", "/v1/projects/ghost"));

      await expect(service[method]("ghost")).rejects.toBeInstanceOf(NotFoundError);
      expect(api.post).not.toHaveBeenCalled();
      expect(callsTo(GROUPS)).toHaveLength(0);
    });

    it.each([[undefined], [{}], [{ unexpected: true }]])(
      "throws the schema error when the POST answer cannot be read (%j)",
      async (body) => {
        routeAll([group("live")]);
        api.post.mockResolvedValue(body);

        await expect(service[method]("p")).rejects.toThrow();

        expect(api.post).toHaveBeenCalledTimes(1);
        expect(memberCalls()).toEqual([]);
      },
    );

    it("maps a POST 403 to access_denied, with no retry and no member read", async () => {
      const denied = new ApiError("Access denied", 403, { error: { message: "Access denied" } });
      routeAll([group("live")]);
      api.post.mockRejectedValue(denied);

      const err = await caught(service[method]("p"));

      expectAccessDenied(err, denied);
      expect(api.post).toHaveBeenCalledTimes(1);
      expect(memberCalls()).toEqual([]);
    });
  });

  describe("response validation", () => {
    it("rejects a group list item of an unexpected shape at the boundary", async () => {
      routeGets([{ group_id: "g", categories: "none" }]);

      await expect(service.getBudget("p")).rejects.toThrow();
    });

    it("rejects a members response without data", async () => {
      routeGets([group("live")]);
      api.get.mockImplementationOnce(async () => ({ name: "p", members: [] }));
      api.get.mockImplementationOnce(async () => ({ items: [group("live")], total: 1 }));
      api.get.mockImplementationOnce(async () => ({ rows: [] }));

      await expect(service.getMembers("p")).rejects.toThrow();
    });

    it("rejects a group list without items", async () => {
      api.get.mockImplementation(async (url: string) => {
        if (url.startsWith("/v1/projects/")) return { name: "p", members: [] };
        return { total: 0 };
      });

      await expect(service.getBudget("p")).rejects.toThrow();
    });

    it("keeps fields the SDK does not model", async () => {
      routeGets([group("live", { future_field: 7 })]);

      expect(await service.getBudget("p")).toMatchObject({ future_field: 7 });
    });

    it("throws the schema error for an unparseable create answer, with no read after it", async () => {
      api.post.mockResolvedValue({ unexpected: true });
      routeGets([]);

      await expect(service.assign("p", { total_amount: 100, budget_duration: "30d" })).rejects.toThrow();

      expect(api.post).toHaveBeenCalledTimes(1);
      expect(callsTo(GROUPS)).toHaveLength(1);
    });
  });

  describe("blank project name", () => {
    const methods = ["getBudget", "getMembers", "remove", "resetProjectBudget", "rebalanceProjectBudget"] as const;

    it.each(
      methods.flatMap((method) => ["", "   ", undefined].map((name) => [method, name] as const)),
    )("%s(%p) is invalid_request with zero HTTP calls", async (method, name) => {
      const err = await caught(service[method](name as never));

      expect(err).toBeInstanceOf(ProjectBudgetError);
      expect(err.kind).toBe("invalid_request");
      expect(err.message).toContain("project name must be a non-empty string");
      expect(api.get).not.toHaveBeenCalled();
      expect(api.post).not.toHaveBeenCalled();
      expect(api.delete).not.toHaveBeenCalled();
    });

    it.each(["", "   ", undefined])(
      "assign(%p) is invalid_request with zero HTTP calls",
      async (name) => {
        const err = await caught(
          service.assign(name as never, { total_amount: 100, budget_duration: "30d" }),
        );

        expect(err).toBeInstanceOf(ProjectBudgetError);
        expect(err.kind).toBe("invalid_request");
        expect(api.get).not.toHaveBeenCalled();
        expect(api.post).not.toHaveBeenCalled();
      },
    );
  });

  describe("encoding", () => {
    it.each(["a/b", "a?b", "a#b", "a b", "a/b?c#d e"])(
      "encodes the project name %p in the detail path and the query value",
      async (name) => {
        routeGets([group("live")]);

        await service.getBudget(name);

        expect(api.get.mock.calls[0][0]).toBe(`/v1/projects/${encodeURIComponent(name)}`);
        expect(api.get.mock.calls[0][0]).not.toMatch(/[?#]/);
        expect(api.get).toHaveBeenCalledWith(GROUPS, { project_name: name });
      },
    );

    it("encodes a name with a space and a slash in the detail path", async () => {
      routeGets([group("live")]);

      await service.getBudget("team a/b");

      expect(api.get.mock.calls[0][0]).toBe("/v1/projects/team%20a%2Fb");
    });
  });

  describe("budgets outside any group", () => {
    const PROJECTS = "/v1/projects";
    const listPage = (rows: unknown[]) => ({
      data: rows,
      pagination: { total: rows.length, page: 0, per_page: 100 },
    });
    const row = (name: string, budgets: unknown) => ({
      name,
      project_type: "standard",
      user_count: 1,
      admin_count: 1,
      budgets,
    });
    const budget = (budget_category: string) => ({
      budget_id: `b-${budget_category}`,
      name: `p/${budget_category}`,
      budget_category,
      soft_budget: 8,
      max_budget: 10,
      budget_duration: "30d",
      member_count: 1,
      allocated_member_budget_total: 5,
    });
    const routeWithList = (
      items: unknown[],
      list: unknown,
      detail: Record<string, unknown> = { name: "p", display_name: null, members: [] },
    ) => {
      api.get.mockImplementation(async (url: string) => {
        if (url.startsWith("/v1/projects/")) return detail;
        if (url === GROUPS) return { items, total: items.length };
        if (url === PROJECTS) {
          if (list instanceof Error) throw list;
          return list;
        }
        throw new Error(`unexpected GET ${url}`);
      });
    };
    const listReads = () => api.get.mock.calls.filter((c: unknown[]) => c[0] === PROJECTS);
    const input = { total_amount: 100, budget_duration: "30d" };
    const methods: Record<string, (s: ProjectBudgetGroupService) => Promise<unknown>> = {
      getBudget: (s) => s.getBudget("p"),
      getMembers: (s) => s.getMembers("p"),
      remove: (s) => s.remove("p"),
      resetProjectBudget: (s) => s.resetProjectBudget("p"),
      rebalanceProjectBudget: (s) => s.rebalanceProjectBudget("p"),
    };

    it.each(Object.keys(methods))(
      "%s reports ungrouped budgets with one list read and no write",
      async (method) => {
        routeWithList([], listPage([row("p", [budget("cli")])]));

        const err = await caught(methods[method](service));

        expect(err.kind).toBe("no_budget");
        expect(err.message).toBe("project has budgets outside any budget group: p");
        expect(err.project).toBe("p");
        expect(err.has_ungrouped_budgets).toBe(true);
        expect(listReads()).toHaveLength(1);
        expect(listReads()[0][1]).toMatchObject({ search: "p", per_page: 100, page: 0 });
        expect(api.delete).not.toHaveBeenCalled();
        expect(api.post).not.toHaveBeenCalled();
      },
    );

    it("keeps the plain message and a false flag when the project has no budgets", async () => {
      routeWithList([], listPage([row("p", [])]));

      const err = await caught(service.getBudget("p"));

      expect(err.message).toBe("project has no budget: p");
      expect(err.has_ungrouped_budgets).toBe(false);
    });

    it.each([
      ["a display name", { name: "p", display_name: "Project P", members: [] }],
      ["no display name", { name: "p", display_name: null, members: [] }],
    ])("searches the technical name for a project with %s", async (_label, detail) => {
      routeWithList([], listPage([row("p", [])]), detail);

      await caught(service.getBudget("p"));

      expect(listReads()).toHaveLength(1);
      expect(listReads()[0][1]).toMatchObject({ search: "p" });
    });

    it("matches the project by exact name, not by another row of the page", async () => {
      routeWithList([], listPage([row("p-other", [budget("cli")]), row("p", [])]));

      const err = await caught(service.getBudget("p"));

      expect(err.has_ungrouped_budgets).toBe(false);
    });

    it("leaves the flag unset when the project is not on the page", async () => {
      routeWithList([], listPage([row("other", [budget("cli")])]));

      const err = await caught(service.getBudget("p"));

      expect(err.message).toBe("project has no budget: p");
      expect(err.has_ungrouped_budgets).toBeUndefined();
    });

    it("leaves the flag unset when the platform omits budgets", async () => {
      routeWithList([], listPage([row("p", undefined)]));

      const err = await caught(service.getBudget("p"));

      expect(err.message).toBe("project has no budget: p");
      expect(err.has_ungrouped_budgets).toBeUndefined();
    });

    it.each([
      ["a rejected read", new ApiError("server error", 500)],
      ["a malformed body", { items: [] }],
      ["a connection error", new Error("connect ECONNREFUSED 127.0.0.1:443")],
      ["a timeout", new Error("timeout of 1000ms exceeded")],
    ])(
      "keeps the original no_budget on %s, drops the secondary failure and sets no flag",
      async (_label, answer) => {
        routeWithList([], answer);

        const err = await caught(service.remove("p"));

        expect(err.kind).toBe("no_budget");
        expect(err.message).toBe("project has no budget: p");
        expect(err.has_ungrouped_budgets).toBeUndefined();
        expect(err.cause).toBeUndefined();
        expect(api.delete).not.toHaveBeenCalled();
      },
    );

    it("reads nothing extra when an active group exists", async () => {
      routeWithList([group("live")], listPage([row("p", [budget("cli")])]));

      const result = await service.getBudget("p");

      expect(result.group_id).toBe("live");
      expect(listReads()).toHaveLength(0);
    });

    it.each(Object.keys(methods))(
      "%s keeps the plain message and a false flag when the project has no budgets",
      async (method) => {
        routeWithList([], listPage([row("p", [])]));

        const err = await caught(methods[method](service));

        expect(err.kind).toBe("no_budget");
        expect(err.message).toBe("project has no budget: p");
        expect(err.has_ungrouped_budgets).toBe(false);
        expect(listReads()).toHaveLength(1);
        expect(api.delete).not.toHaveBeenCalled();
        expect(api.post).not.toHaveBeenCalled();
      },
    );

    const unsetAnswers: Array<[string, unknown]> = [
      ["the project not on the page", listPage([row("other", [budget("cli")])])],
      ["budgets absent from the row", listPage([row("p", undefined)])],
      ["a rejected read", new ApiError("server error", 500)],
      ["a malformed body", { items: [] }],
      ["a connection error", new Error("connect ECONNREFUSED 127.0.0.1:443")],
      ["a timeout", new Error("timeout of 1000ms exceeded")],
    ];
    it.each(
      Object.keys(methods).flatMap((method) =>
        unsetAnswers.map(([label, answer]) => [method, label, answer]),
      ) as Array<[string, string, unknown]>,
    )(
      "%s leaves the flag unset on %s, keeps the plain no_budget and makes no write",
      async (method, _label, answer) => {
        routeWithList([], answer);

        const err = await caught(methods[method](service));

        expect(err.kind).toBe("no_budget");
        expect(err.message).toBe("project has no budget: p");
        expect(err.has_ungrouped_budgets).toBeUndefined();
        expect(err.cause).toBeUndefined();
        expect(api.delete).not.toHaveBeenCalled();
        expect(api.post).not.toHaveBeenCalled();
      },
    );

    it("mocked remove then assign again is not blocked by ungrouped budgets", async () => {
      let items: unknown[] = [];
      api.get.mockImplementation(async (url: string) => {
        if (url.startsWith("/v1/projects/")) return { name: "p", display_name: null, members: [] };
        if (url === GROUPS) return { items, total: items.length };
        if (url === PROJECTS) {
          const live = (items as Array<{ deleted_at?: string; categories: { category: string }[] }>)
            .filter((g) => !g.deleted_at);
          return listPage([row("p", live.flatMap((g) => g.categories.map((c) => budget(c.category))))]);
        }
        throw new Error(`unexpected GET ${url}`);
      });
      api.post.mockImplementation(async () => {
        const created = group(`g${items.length}`, { name: "p" });
        items = [...items, created];
        return created;
      });
      api.delete.mockImplementation(async () => {
        items = items.map((g) => ({ ...(g as object), deleted_at: "2026-12-14T00:00:00Z" }));
      });
      const input = { total_amount: 100, budget_duration: "30d", categories: { cli: 30 } };

      const first = await service.assign("p", input);
      await service.remove("p");
      const err = await caught(service.getBudget("p"));
      const second = await service.assign("p", input);

      expect(first.group_id).toBe("g0");
      expect(err.kind).toBe("no_budget");
      expect(err.has_ungrouped_budgets).toBe(false);
      expect(second.group_id).toBe("g1");
      expect(api.post).toHaveBeenCalledTimes(2);
      expect(api.delete).toHaveBeenCalledTimes(1);
      expect(listReads()).toHaveLength(3);
    });
  });

  describe("assign with ungrouped budgets", () => {
    const PROJECTS = "/v1/projects";
    const input = { total_amount: 100, budget_duration: "30d" };
    const row = (name: string, budgets: unknown) => ({
      name,
      project_type: "standard",
      user_count: 1,
      admin_count: 1,
      budgets,
    });
    const budget = (budget_category: string) => ({
      budget_id: `b-${budget_category}`,
      name: `p/${budget_category}`,
      budget_category,
      soft_budget: 8,
      max_budget: 10,
      budget_duration: "30d",
      member_count: 1,
      allocated_member_budget_total: 5,
    });
    const routeAssign = (items: unknown[], list: unknown) => {
      api.get.mockImplementation(async (url: string) => {
        if (url.startsWith("/v1/projects/")) return { name: "p", display_name: null, members: [] };
        if (url === GROUPS) return { items, total: items.length };
        if (url === PROJECTS) {
          if (list instanceof Error) throw list;
          return list;
        }
        throw new Error(`unexpected GET ${url}`);
      });
    };
    const listReads = () => api.get.mock.calls.filter((c: unknown[]) => c[0] === PROJECTS);
    const page = (rows: unknown[]) => ({
      data: rows,
      pagination: { total: rows.length, page: 0, per_page: 100 },
    });

    it("refuses before the POST when a listed ungrouped budget has a requested category", async () => {
      routeAssign([], page([row("p", [budget("cli")])]));

      const err = await caught(service.assign("p", { ...input, categories: { cli: 30 } }));

      expect(err.kind).toBe("already_has_budget");
      expect(err.message).toBe("project has budgets outside any budget group: p");
      expect(err.has_ungrouped_budgets).toBe(true);
      expect(api.post).not.toHaveBeenCalled();
      expect(listReads()).toHaveLength(1);
    });

    it("treats the default platform split as a requested category", async () => {
      routeAssign([], page([row("p", [budget("platform")])]));

      const err = await caught(service.assign("p", input));

      expect(err.has_ungrouped_budgets).toBe(true);
      expect(api.post).not.toHaveBeenCalled();
    });

    it("posts when the ungrouped budgets are in other categories", async () => {
      routeAssign([], page([row("p", [budget("cli")])]));
      api.post.mockResolvedValue(group("new", { name: "p" }));

      const result = await service.assign("p", { ...input, categories: { premium_models: 20 } });

      expect(result.group_id).toBe("new");
      expect(api.post).toHaveBeenCalledTimes(1);
      expect(listReads()).toHaveLength(1);
    });

    const NOTE = "The project also has per-category budgets outside any group.";
    const outside = (categories: Record<string, number>) => ({ ...input, categories });

    it("names the budgets outside any group in a 409 and keeps the kind", async () => {
      routeAssign([], page([row("p", [budget("cli")])]));
      const conflict = new ApiError("Conflict", 409, { error: { message: "exists" } });
      api.post.mockRejectedValue(conflict);

      const err = await caught(service.assign("p", outside({ premium_models: 20 })));

      expect(err).toBeInstanceOf(ProjectBudgetError);
      expect(err.kind).toBe("already_has_budget");
      expect(err.message).toBe("project has budgets outside any budget group: p. exists");
      expect(err.message).not.toMatch(/Increase/);
      expect(err.status).toBe(409);
      expect(err.reason).toBe("exists");
      expect(err.has_ungrouped_budgets).toBe(true);
      expect(err.cause).toBe(conflict);
    });

    it("adds no note to a 409 when no budgets are outside any group", async () => {
      routeAssign([], page([row("p", [])]));
      const conflict = new ApiError("Conflict", 409, { error: { message: "exists" } });
      api.post.mockRejectedValue(conflict);

      const err = await caught(service.assign("p", outside({ premium_models: 20 })));

      expect(err.kind).toBe("already_has_budget");
      expect(err.message).not.toContain(NOTE);
      expect(err.has_ungrouped_budgets).toBe(false);
      expect(err.status).toBe(409);
      expect(err.reason).toBe("exists");
    });

    it.each([
      ["the budgets are omitted", page([row("p", undefined)])],
      ["the project is not on the page", page([row("other", [])])],
      ["the list read fails", new ApiError("server error", 500)],
    ])("leaves has_ungrouped_budgets unset on a 409 when %s", async (_label, answer) => {
      routeAssign([], answer);
      const conflict = new ApiError("Conflict", 409, { error: { message: "exists" } });
      api.post.mockRejectedValue(conflict);

      const err = await caught(service.assign("p", outside({ premium_models: 20 })));

      expect(err.kind).toBe("already_has_budget");
      expect(err.message).not.toContain(NOTE);
      expect(err.has_ungrouped_budgets).toBeUndefined();
      expect(err.status).toBe(409);
      expect(err.cause).toBe(conflict);
    });

    it("keeps a 400 as its own error, with the platform reason and the note appended", async () => {
      routeAssign([], page([row("p", [budget("cli")])]));
      const refusal = new ApiError("refused", 400, { error: { message: "bad name" } });
      api.post.mockRejectedValue(refusal);

      const err = await caught(service.assign("p", outside({ premium_models: 20 })));

      expect(err).toBe(refusal);
      expect(err).not.toBeInstanceOf(ProjectBudgetError);
      expect(err.statusCode).toBe(400);
      expect(reasonOf(err)).toBe("bad name");
      expect(err.message).toBe(`refused ${NOTE}`);
      expect(err.has_ungrouped_budgets).toBeUndefined();
    });

    it("keeps a 5xx as its own error, with the platform reason and the note appended", async () => {
      routeAssign([], page([row("p", [budget("cli")])]));
      const failure = new ApiError("Server error", 500, { error: { message: "boom", details: "d" } });
      api.post.mockRejectedValue(failure);

      const err = await caught(service.assign("p", outside({ premium_models: 20 })));

      expect(err).toBe(failure);
      expect(err).not.toBeInstanceOf(ProjectBudgetError);
      expect(err.statusCode).toBe(500);
      expect(reasonOf(err)).toBe("boom: d");
      expect(err.message).toBe(`Server error ${NOTE}`);
      expect(err.has_ungrouped_budgets).toBeUndefined();
      expect(api.post).toHaveBeenCalledTimes(1);
    });

    it("keeps a network failure as it was, with the note appended", async () => {
      routeAssign([], page([row("p", [budget("cli")])]));
      const dropped = new Error("socket hang up");
      api.post.mockRejectedValue(dropped);

      const err = await caught(service.assign("p", outside({ premium_models: 20 })));

      expect(err).toBe(dropped);
      expect(err.message).toBe(`socket hang up ${NOTE}`);
      expect(err.has_ungrouped_budgets).toBeUndefined();
      expect(api.post).toHaveBeenCalledTimes(1);
    });

    it("maps a 403 with budgets outside any group to access_denied, with no note", async () => {
      routeAssign([], page([row("p", [budget("cli")])]));
      const denied = new ApiError("forbidden", 403, { error: { message: "forbidden" } });
      api.post.mockRejectedValue(denied);

      const err = await caught(service.assign("p", outside({ premium_models: 20 })));

      expect(err).toBeInstanceOf(ProjectBudgetError);
      expect(err.kind).toBe("access_denied");
      expect(err.status).toBe(403);
      expect(err.reason).toBe("forbidden");
      expect(err.message).toBe("forbidden");
      expect(err.has_ungrouped_budgets).toBeUndefined();
      expect(err.cause).toBe(denied);
    });

    it.each([
      ["the list read fails with 500", new ApiError("server error", 500)],
      ["the list read is forbidden", new ApiError("forbidden", 403)],
      ["the list body is malformed", { items: [] }],
    ])("posts when %s", async (_label, answer) => {
      routeAssign([], answer);
      api.post.mockResolvedValue(group("new", { name: "p" }));

      const result = await service.assign("p", { ...input, categories: { cli: 30 } });

      expect(result.group_id).toBe("new");
      expect(api.post).toHaveBeenCalledTimes(1);
    });

    it("refuses an active group with the plain already_has_budget and reads no list", async () => {
      routeAssign([group("live")], page([row("p", [budget("cli")])]));

      const err = await caught(service.assign("p", { ...input, categories: { cli: 30 } }));

      expect(err.kind).toBe("already_has_budget");
      expect(err.message).toContain("already has a budget");
      expect(err.has_ungrouped_budgets).toBeUndefined();
      expect(listReads()).toHaveLength(0);
      expect(api.post).not.toHaveBeenCalled();
    });
  });

  describe("platform answers on every typed method", () => {
    const BUDGET_OFF = {
      error: {
        message: "Feature not available",
        details: "Budget management is not enabled for this customer.",
        help: null,
      },
    };
    const invoke: Record<string, (s: ProjectBudgetGroupService) => Promise<unknown>> = {
      getBudget: (s) => s.getBudget("p"),
      getMembers: (s) => s.getMembers("p"),
      remove: (s) => s.remove("p"),
      resetProjectBudget: (s) => s.resetProjectBudget("p"),
      rebalanceProjectBudget: (s) => s.rebalanceProjectBudget("p"),
      assign: (s) => s.assign("p", { total_amount: 100, budget_duration: "30d" }),
    };

    it.each(Object.keys(invoke))(
      "%s maps a budget-off 403 from the project read to unavailable, with no group call",
      async (method) => {
        const denied = new ApiError("Feature not available", 403, BUDGET_OFF);
        routeGets([], denied);

        const err = await caught(invoke[method](service));

        expect(err).toBeInstanceOf(ProjectBudgetError);
        expect(err.kind).toBe("unavailable");
        expect(err.status).toBe(403);
        expect(err.reason).toBe(
          "Feature not available: Budget management is not enabled for this customer.",
        );
        expect(err.message).toBe(err.reason);
        expect(err.cause).toBe(denied);
        expect(callsTo(GROUPS)).toHaveLength(0);
      },
    );

    it.each(["getBudget", "getMembers", "remove", "resetProjectBudget", "rebalanceProjectBudget", "assign"])(
      "%s maps a budget-off 403 from the group list to unavailable",
      async (method) => {
        const denied = new ApiError("Feature not available", 403, BUDGET_OFF);
        api.get.mockImplementation(async (url: string) => {
          if (url.startsWith("/v1/projects/")) return { name: "p", members: [] };
          throw denied;
        });

        const err = await caught(invoke[method](service));

        expect(err.kind).toBe("unavailable");
        expect(err.cause).toBe(denied);
      },
    );

    it.each([401, 500])("%i from a read is not remapped on getBudget", async (status) => {
      const failure = new ApiError("failed", status, { error: { message: "failed" } });
      routeGets([], failure);

      expect(await caught(service.getBudget("p"))).toBe(failure);
    });

    it("a 404 from a group read is not remapped to a budget error", async () => {
      const missing = new NotFoundError("Resource", "/v1/admin/project-budget-groups");
      api.get.mockImplementation(async (url: string) => {
        if (url.startsWith("/v1/projects/")) return { name: "p", members: [] };
        throw missing;
      });

      const err = await caught(service.getBudget("p"));

      expect(err).toBe(missing);
      expect(err).toBeInstanceOf(NotFoundError);
    });

    it("a 409 from the create is not remapped and keeps already_has_budget", async () => {
      const conflict = new ApiError("Conflict", 409, { error: { message: "exists" } });
      api.post.mockRejectedValue(conflict);
      routeGets([]);

      const err = await caught(service.assign("p", { total_amount: 100, budget_duration: "30d" }));

      expect(err.kind).toBe("already_has_budget");
      expect(err.cause).toBe(conflict);
    });

    it("a non-API failure is not turned into a budget error", async () => {
      const zodFailure = new Error("unexpected shape");
      api.get.mockRejectedValue(zodFailure);

      expect(await caught(service.getBudget("p"))).toBe(zodFailure);
    });
  });

  describe("assign with amounts", () => {
    const noCalls = () => {
      expect(api.get).not.toHaveBeenCalled();
      expect(api.post).not.toHaveBeenCalled();
    };

    it("posts the sum as total and the percentages, with no amount fields", async () => {
      routeGets([]);
      api.post.mockResolvedValue(group("new", { name: "p" }));

      const result = await service.assign("p", {
        budget_duration: "30d",
        category_amounts: { platform: 1400, cli: 600 },
      });

      expect(result.group_id).toBe("new");
      expect(api.post).toHaveBeenCalledTimes(1);
      const body = api.post.mock.calls[0][1];
      expect(body).toEqual({
        project_name: "p",
        name: "p",
        total_amount: 2000,
        budget_duration: "30d",
        categories: { platform: { pct: 70 }, cli: { pct: 30 } },
      });
      expect(body).not.toHaveProperty("category_amounts");
    });

    it("keeps a given total that equals the sum of the amounts", async () => {
      routeGets([]);
      api.post.mockResolvedValue(group("new", { name: "p" }));

      await service.assign("p", {
        total_amount: 2000,
        budget_duration: "30d",
        category_amounts: { platform: 1400, cli: 600 },
      });

      expect(api.post.mock.calls[0][1]).toMatchObject({ total_amount: 2000 });
    });

    it("refuses a given total that differs from the sum, showing both numbers, before any HTTP call", async () => {
      const err = await caught(
        service.assign("p", {
          total_amount: 1500,
          budget_duration: "30d",
          category_amounts: { platform: 1400, cli: 600 },
        }),
      );

      expect(err.kind).toBe("invalid_request");
      expect(err.message).toContain("1500");
      expect(err.message).toContain("2000");
      expect(err.message).toContain("does not match the sum");
      noCalls();
    });

    it("refuses a category whose share rounds to zero, naming it, before any HTTP call", async () => {
      const err = await caught(
        service.assign("p", {
          budget_duration: "30d",
          category_amounts: { platform: 1e9, cli: 0.001 },
        }),
      );

      expect(err).toBeInstanceOf(ProjectBudgetError);
      expect(err.kind).toBe("invalid_request");
      expect(err.message).toContain("amount for cli is too small to represent");
      noCalls();
    });

    it.each([
      ["platform left out", { cli: 500 }, "nothing left for platform"],
      ["a zero amount", { platform: 100, cli: 0 }, "must be positive"],
      ["a negative amount", { platform: 100, cli: -5 }, "must be positive"],
      ["a NaN amount", { platform: Number.NaN, cli: 10 }, "must be finite"],
      ["an infinite amount", { platform: Number.POSITIVE_INFINITY }, "must be finite"],
      ["an unknown category", { platform: 100, gpu: 10 }, "unknown category"],
    ])("rejects %s before any HTTP call", async (_label, amounts, message) => {
      const err = await caught(
        service.assign("p", { budget_duration: "30d", category_amounts: amounts }),
      );

      expect(err.kind).toBe("invalid_request");
      expect(err.message).toContain(message);
      noCalls();
    });

    it("rejects amounts together with percentages before any HTTP call", async () => {
      const err = await caught(
        service.assign("p", {
          budget_duration: "30d",
          categories: { cli: 30 },
          category_amounts: { platform: 1400, cli: 600 },
        }),
      );

      expect(err.message).toContain("mutually exclusive");
      noCalls();
    });

    it.each([
      ["left out", { budget_duration: "30d" }],
      ["null", { total_amount: null, budget_duration: "30d" }],
    ])("needs a total when no amounts are given, with the total %s", async (_label, input) => {
      const err = await caught(service.assign("p", input as unknown as ProjectBudgetAssignInput));

      expect(err.kind).toBe("invalid_request");
      expect(err.message).toContain("total is required unless category amounts are given");
      noCalls();
    });

    it("sums the amounts when the total is null", async () => {
      routeGets([]);
      api.post.mockResolvedValue(group("new", { name: "p" }));

      await service.assign("p", {
        total_amount: null,
        budget_duration: "30d",
        category_amounts: { platform: 1400, cli: 600 },
      } as unknown as ProjectBudgetAssignInput);

      expect(api.post.mock.calls[0][1]).toMatchObject({ total_amount: 2000 });
    });
  });

  describe("client wiring", () => {
    const clientConfig = {
      auth_server_url: "https://auth.example.com",
      auth_realm_name: "test-realm",
      codemie_api_domain: "https://api.example.com",
      auth_client_id: "test-client",
      auth_client_secret: "test-secret",
      username: "test-user",
      password: "test-password",
    };

    it("exposes projectBudgetGroups and rebuilds it on refresh", async () => {
      const creds = { getToken: jest.fn<() => Promise<string>>(), clearCache: jest.fn() };
      creds.getToken.mockResolvedValue("token");
      (KeycloakCredentials as unknown as jest.Mock).mockImplementation(() => creds);
      const client = new CodeMieClient(clientConfig);
      const before = client.projectBudgetGroups;
      expect(before).toBeInstanceOf(ProjectBudgetGroupService);

      await client.refreshToken();

      expect(client.projectBudgetGroups).toBeInstanceOf(ProjectBudgetGroupService);
      expect(client.projectBudgetGroups).not.toBe(before);
    });
  });
});
