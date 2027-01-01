import type { AuthSession } from "./auth-proxy.js";
import type {
  TaskDispatchAuthorization,
  TaskDispatchAuthRoute,
  TaskDispatchPublication,
} from "./task-queue-store.js";

export type TaskDispatchAuthObservation =
  | { kind: "registered"; auth: AuthSession }
  | { kind: "cooldown"; retryAt: number }
  | { kind: "absent" }
  | { kind: "unresolved" };

interface AuthorizationActions {
  select(): Promise<TaskDispatchAuthRoute | undefined>;
  register(route: TaskDispatchAuthRoute): Promise<TaskDispatchAuthObservation>;
  observe(route: TaskDispatchAuthRoute): Promise<TaskDispatchAuthObservation>;
  persist(
    current: TaskDispatchPublication,
    authorization: TaskDispatchAuthorization | undefined,
    retryAt?: number,
  ): Promise<TaskDispatchPublication | null>;
  forget(): void;
  revoke(current: TaskDispatchPublication, route: TaskDispatchAuthRoute): Promise<boolean>;
  finish(current: TaskDispatchPublication): Promise<boolean>;
}

export async function advanceTaskDispatchAuthorization(
  publication: TaskDispatchPublication,
  actions: AuthorizationActions,
): Promise<TaskDispatchPublication | null> {
  const authorization = publication.authorization;
  if (authorization?.kind === "direct" || authorization?.kind === "managed") return publication;

  if (authorization?.kind === "retiring") {
    const binding = authorization.binding;
    let current = publication;
    if (binding?.kind === "binding") {
      const observation = await actions.observe(binding.route);
      if (observation.kind === "unresolved") return null;
      const retired = await actions.persist(publication, {
        ...authorization,
        binding:
          observation.kind === "registered"
            ? { kind: "managed", route: binding.route, auth: observation.auth }
            : null,
      });
      if (!retired) return null;
      actions.forget();
      current = retired;
    }
    const retiring = current.authorization;
    if (retiring?.kind !== "retiring" || retiring.binding?.kind === "binding")
      throw new Error("Task dispatch retirement changed");
    if (retiring.binding && !(await actions.revoke(current, retiring.binding.route))) return null;
    if (await actions.finish(current)) actions.forget();
    return null;
  }

  let current = publication;
  let route: TaskDispatchAuthRoute;
  let observation: TaskDispatchAuthObservation;
  if (authorization?.kind === "binding") {
    route = authorization.route;
    observation = await actions.observe(route);
  } else {
    const selected = await actions.select();
    if (!selected) return actions.persist(publication, { kind: "direct" });
    const intent = await actions.persist(publication, { kind: "binding", route: selected });
    if (!intent) return null;
    current = intent;
    route = selected;
    observation = await actions.register(route);
  }
  if (observation.kind === "unresolved") return null;
  if (observation.kind === "registered") {
    return actions.persist(current, { kind: "managed", route, auth: observation.auth });
  }
  const ready = await actions.persist(
    current,
    undefined,
    observation.kind === "cooldown" ? observation.retryAt : undefined,
  );
  if (ready) actions.forget();
  return null;
}
