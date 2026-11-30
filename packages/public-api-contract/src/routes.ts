// Paths of the public `/api/v1` endpoints, shared by the server's routes and
// every client, so a path is spelled once. The trailing slash on collection
// paths is part of the route: the server's file routes are `.../index.ts`.

const V1 = "/api/v1";

export const publicApiRoutes = {
  me: `${V1}/me`,
  targets: `${V1}/targets`,
  schedules: `${V1}/schedules/`,
  meetings: `${V1}/meetings/`,
  /** One schedule, addressed by its id. */
  schedule: (scheduleId: string) => `${V1}/schedules/${encodeURIComponent(scheduleId)}`,
} as const;

/** `path` with `params` as its query string, or `path` alone when there are none. */
export function withQuery(path: string, params?: URLSearchParams): string {
  return params && params.size > 0 ? `${path}?${params.toString()}` : path;
}
