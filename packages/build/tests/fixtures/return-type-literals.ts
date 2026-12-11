/**
 * Fixture for issue #629: string literals nested in an inferred method return
 * type must survive return-schema generation.
 */
declare function refuse<C extends string>(code: C): { fail: { code: C } };

declare function wrap<T>(value: T): { value: T };

export default class Task {
  async reschedule(params: { due: string }) {
    await Promise.resolve();
    if (Date.parse(params.due) < Date.now()) return refuse("due_in_past");
    return { ok: { due: params.due } };
  }

  cancel() {
    return refuse("already_cancelled");
  }

  label() {
    return wrap({ tone: "warning" as const });
  }
}
