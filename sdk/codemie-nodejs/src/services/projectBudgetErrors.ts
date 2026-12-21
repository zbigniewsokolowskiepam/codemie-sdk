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

import { ApiError } from "../exceptions";
import { ProjectBudgetError } from "../models/projectBudget";

// Platform wording, matched in the reason text. Pinned by sdk/shared-test-cases/project-budget-platform-wording.json.
const BUDGET_OFF = "feature not available";
const BUDGET_SCOPE = "budget management";
const ENFORCEMENT_OFF = "budget enforcement";

const mentions = (reason: string, fragment: string): boolean =>
  reason.toLowerCase().includes(fragment);

/** The platform's message, then its details, from the error envelope; undefined for any other body. */
function envelopeReason(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const envelope = (body as { error?: unknown }).error;
  if (typeof envelope !== "object" || envelope === null) return undefined;
  const { message, details } = envelope as { message?: unknown; details?: unknown };
  const parts = [message, details].filter(
    (part): part is string => typeof part === "string" && part !== "",
  );
  return parts.length > 0 ? parts.join(": ") : undefined;
}

/** The raw body as text: a string as is, any other value as JSON. Never throws. */
function bodyText(body: unknown): string | undefined {
  if (typeof body === "string") return body || undefined;
  if (body === undefined || body === null) return undefined;
  try {
    return JSON.stringify(body);
  } catch {
    return undefined;
  }
}

/** Read from the response body, never from the SDK's joined message. Undefined when the body is empty. */
export function reasonOf(error: ApiError): string | undefined {
  return envelopeReason(error.body) ?? bodyText(error.body);
}

/**
 * Map a failure of a typed budget method to a budget error. A 403 becomes `unavailable` when the
 * platform says budget management is off, otherwise `access_denied` ("403 not recognised as
 * budget-off", not a missing role). Anything else, and any error that is already a budget error,
 * is returned unchanged. Never throws.
 */
export function mapBudgetError(error: unknown, project?: string): unknown {
  if (error instanceof ProjectBudgetError || !(error instanceof ApiError)) return error;
  if (error.statusCode !== 403) return error;
  const reason = reasonOf(error);
  const kind =
    reason !== undefined && mentions(reason, BUDGET_OFF) && mentions(reason, BUDGET_SCOPE)
      ? "unavailable"
      : "access_denied";
  return new ProjectBudgetError(kind, reason ?? error.message, {
    project,
    cause: error,
    status: 403,
    reason,
  });
}

/**
 * Map a failure of a group update. A 400 becomes `invalid_request` with the platform's reason and
 * no project. A 403 maps as in `mapBudgetError`. Anything else, a 404 and a 409 included, is
 * returned unchanged. Never throws.
 */
export function mapGroupBudgetError(error: unknown): unknown {
  if (error instanceof ApiError && error.statusCode === 400) {
    const reason = reasonOf(error);
    return new ProjectBudgetError("invalid_request", reason ?? error.message, {
      cause: error,
      status: 400,
      reason,
    });
  }
  return mapBudgetError(error);
}

/**
 * Map a failure of a set-total write. A 400 or a 409 becomes `invalid_request` with the platform's
 * reason and the project (a 409 on an explicit split is a bad request). A 403 maps as in
 * `mapBudgetError`. Anything else, a 404 included, is returned unchanged. Never throws.
 */
export function mapSetTotalError(error: unknown, project?: string): unknown {
  if (error instanceof ApiError && (error.statusCode === 400 || error.statusCode === 409)) {
    const reason = reasonOf(error);
    return new ProjectBudgetError("invalid_request", reason ?? error.message, {
      project,
      cause: error,
      status: error.statusCode,
      reason,
    });
  }
  return mapBudgetError(error, project);
}

/**
 * Map a failure of the project list. Only the enforcement answer changes: a 400 to a call that
 * sent a budget filter, whose reason says budget enforcement is not configured. Anything else is
 * returned unchanged. Never throws.
 */
export function mapProjectListError(error: unknown, filtered: boolean): unknown {
  if (!filtered || !(error instanceof ApiError) || error.statusCode !== 400) return error;
  const reason = reasonOf(error);
  if (reason === undefined || !mentions(reason, ENFORCEMENT_OFF)) return error;
  return new ProjectBudgetError("unavailable", reason, { cause: error, status: 400, reason });
}
