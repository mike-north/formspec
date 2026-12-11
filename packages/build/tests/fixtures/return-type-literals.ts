/**
 * Fixture for issue #629: string literals nested in an inferred method return
 * type must survive return-schema generation.
 */
declare function refuse<C extends string>(code: C): { fail: { code: C } };

declare function wrap<T>(value: T): { value: T };

declare function nest<C extends string>(code: C): { a: { b: { c: { code: C } } } };

declare function list<T>(items: T[]): { items: T[] };

declare function count<N extends number>(n: N): { count: N };

declare function maybe<C extends string>(code: C): { code?: C };

declare function labelled<S extends "a" | "b">(
  status: S
): {
  /**
   * @displayName :a Alpha
   * @displayName :b Beta
   */
  status: S;
};

declare function fixedStatus(): {
  /** @displayName :open Open */
  status: "open";
};

declare const urgent: boolean;

declare function labelledCode<C extends string>(
  code: C
): {
  /** @displayName :x Ex */
  code: C;
};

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

  deep() {
    return nest("deep_code");
  }

  listed() {
    return list(["listed_code" as const]);
  }

  counted() {
    return count(5);
  }

  optionalCode() {
    return maybe("optional_code");
  }

  labelledStatus() {
    return labelled("a");
  }

  labelledWideCode() {
    return labelledCode("x");
  }

  labelledEitherStatus() {
    return labelled(urgent ? "a" : "b");
  }

  fixedStatus() {
    return fixedStatus();
  }
}
