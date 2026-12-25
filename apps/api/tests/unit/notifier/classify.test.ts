import { describe, expect, it } from "vitest";
import { classifyError } from "../../../src/notifier/classify.js";
import { BlockedTargetError } from "../../../src/notifier/http.js";

describe("classifyError", () => {
  it("blocked targets fail, transport errors retry", () => {
    expect(classifyError(new BlockedTargetError()).kind).toBe("failed");
    expect(classifyError(Object.assign(new Error("x"), { code: "EUNSAFEURL" })).kind).toBe("failed");
    expect(classifyError(Object.assign(new Error("x"), { code: "ECONNREFUSED" })).kind).toBe("retry");
    expect(classifyError(new DOMException("timed out", "TimeoutError")).kind).toBe("retry");
    expect(classifyError(new DOMException("aborted", "AbortError")).kind).toBe("retry");
  });
});
