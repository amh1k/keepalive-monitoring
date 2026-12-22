import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { VerdictAnnouncer } from "../../src/components/VerdictAnnouncer";
import { VerdictBadge } from "../../src/components/VerdictBadge";
import { joinCities } from "../../src/components/regions";

describe("verdict word", () => {
  it("rolls from the old word only when the verdict changes", () => {
    const { rerender } = render(<VerdictBadge verdict="UP" />);
    const badge = screen.getByTestId("verdict-badge");
    expect(badge.querySelector("[data-was]")).toBeNull();
    rerender(<VerdictBadge verdict="DOWN" />);
    expect(badge.querySelector("[data-was]")).toHaveAttribute("data-was", "Up");
    expect(badge.textContent).toBe("Down");
  });

  it("the first verdict after No data has nothing to roll from", () => {
    const { rerender } = render(<VerdictBadge verdict={null} />);
    rerender(<VerdictBadge verdict="UP" />);
    expect(screen.getByTestId("verdict-badge").querySelector("[data-was]")).toBeNull();
  });
});

describe("verdict announcer", () => {
  it("announces a change, but not the first verdict", () => {
    const at = (verdict: "UP" | "DOWN") => <VerdictAnnouncer monitors={[{ id: "1", name: "Shop", verdict }]} />;
    const { rerender } = render(at("UP"));
    expect(screen.getByTestId("verdict-news")).toHaveTextContent("");
    rerender(at("DOWN"));
    expect(screen.getByTestId("verdict-news")).toHaveTextContent("Shop is Down. It was Up.");
  });
});

it("joins city names as a sentence would", () => {
  expect(joinCities(["Frankfurt"])).toBe("Frankfurt");
  expect(joinCities(["Frankfurt", "Virginia", "Singapore"])).toBe("Frankfurt, Virginia and Singapore");
});
